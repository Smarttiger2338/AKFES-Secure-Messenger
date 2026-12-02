import { useEffect, useRef, useState, type CSSProperties } from "react";
import { getPeerProfile, HttpResponseError } from "./api";
import { X } from "./Icons";
import type { PeerProfile, Session } from "./types";
import "./peer-profile.css";

type CardState = { kind: "loading" | "hidden" | "error" } | { kind: "ready"; profile: PeerProfile };

export function PeerProfileDialog({ session, userId, onClose }: {
  session: Session; userId: string; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<CardState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({preventScroll: true});
    };
  }, []);

  useEffect(() => {
    let active: AbortController | undefined;
    const refresh = () => {
      active?.abort();
      setState({ kind: "loading" });
      if (document.hidden) return;
      const request = new AbortController();
      active = request;
      getPeerProfile(session, userId, request.signal).then(profile => {
        if (!request.signal.aborted) setState({ kind: "ready", profile });
      }).catch(error => {
        if (!request.signal.aborted) {
          setState({ kind: error instanceof HttpResponseError && error.status === 404 ? "hidden" : "error" });
        }
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("akfes:friendship-changed", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active?.abort();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("akfes:friendship-changed", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [session, userId, attempt]);

  const card = state.kind === "ready" ? state.profile : null;
  return <dialog ref={dialog} className="peer-profile" aria-labelledby="peer-profile-title"
    onCancel={event => { event.preventDefault(); onClose(); }}
    style={card ? { "--peer-accent": card.accent_color } as CSSProperties : undefined}>
    <header>
      <h2 id="peer-profile-title">상대 프로필</h2>
      <button type="button" className="peer-profile-close" aria-label="프로필 닫기" onClick={onClose}><X size={20}/></button>
    </header>
    {card ? <>
      <div className="peer-profile-cover">{card.cover_data_url && <img alt="" src={card.cover_data_url}/>}</div>
      <section className="peer-profile-details">
        <div className="peer-profile-avatar" aria-hidden="true">{card.avatar_data_url
          ? <img alt="" src={card.avatar_data_url}/> : Array.from(card.nickname || card.username)[0]?.toUpperCase()}</div>
        <h3>{card.nickname}</h3>
        <p className="peer-profile-handle">@{card.username}</p>
        {card.status_text && <p className="peer-profile-status">{card.status_text}</p>}
        {card.bio && <p className="peer-profile-bio">{card.bio}</p>}
      </section>
    </> : <div className="peer-profile-feedback">
      <p role="status">{state.kind === "hidden" ? "볼 수 있는 프로필이 없습니다."
        : state.kind === "error" ? "프로필을 불러오지 못했습니다." : "프로필을 불러오는 중입니다."}</p>
      {state.kind === "error" && <button type="button" onClick={() => setAttempt(n => n + 1)}>다시 시도</button>}
    </div>}
  </dialog>;
}
