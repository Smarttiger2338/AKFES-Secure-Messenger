import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { getContactSharing, getProfile, HttpResponseError } from "./api";
import { shareableContactUrl } from "./contact-link";
import type { Session } from "./types";
import "./share-handle.css";

type ShareItem = "handle" | "link";
type Feedback = { item: ShareItem; value: string; manual: boolean };
type Sharing = { url: string | null; hint?: string; retry?: boolean };

async function readSharing(session: Session, signal: AbortSignal): Promise<Sharing> {
  const publicLink = shareableContactUrl(session.username);
  let settings;
  try {
    settings = await getContactSharing(session, signal);
  } catch (error) {
    if (!(error instanceof HttpResponseError) || error.status !== 404) throw error;
    // Older web servers know the account's privacy setting but have no friend origin.
    if (!publicLink) return {url: null};
    const profile = await getProfile(session, signal);
    if (profile.user_id !== session.userId) throw new Error("Profile changed");
    settings = {discoverable: profile.discoverable_by_username, origin: null};
  }
  if (typeof settings?.discoverable !== "boolean") throw new Error("Invalid contact sharing settings");
  if (!settings.discoverable) return {url: null, hint: "친구가 나를 찾으려면 프로필에서 ‘아이디 검색 허용’을 켜세요."};
  const url = publicLink ?? shareableContactUrl(session.username, settings.origin);
  return url ? {url} : {url: null, hint: "친구 접속을 켜면 대화 링크도 복사할 수 있어요."};
}

/** Only the signed-in account menu receives a session and looks up a shareable address. */
export function ShareHandle({ username, session }: { username: string; session?: Session }) {
  const [sharing, setSharing] = useState<Sharing>({url: null});
  const [checking, setChecking] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const manualInput = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const currentUrl = useRef<string | null>(null);
  const latestClick = useRef(0);
  const feedbackId = useId();
  const itemName = feedback?.item === "link" ? "대화 링크" : "아이디";

  const refresh = useCallback(async (): Promise<string | null> => {
    if (!session) return null;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    let next: Sharing;
    try {
      next = await readSharing(session, controller.signal);
    } catch {
      next = {url: null, hint: "대화 링크 설정을 확인하지 못했어요.", retry: true};
    }
    if (controller.signal.aborted) return null;
    currentUrl.current = next.url;
    setSharing(next);
    setFeedback(current => current?.item === "link" && current.value !== next.url ? null : current);
    return next.url;
  }, [session]);

  useLayoutEffect(() => {
    if (!session) return;
    const update = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    setSharing({url: null});
    setFeedback(null);
    setChecking(false);
    update();
    window.addEventListener("focus", update);
    window.addEventListener("akfes:profile-updated", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      request.current?.abort();
      currentUrl.current = null;
      latestClick.current++;
      window.removeEventListener("focus", update);
      window.removeEventListener("akfes:profile-updated", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [session, refresh]);

  useLayoutEffect(() => {
    if (feedback?.manual && manualInput.current) {
      manualInput.current.focus();
      manualInput.current.select();
    }
  }, [feedback]);

  async function copy(item: ShareItem) {
    const click = ++latestClick.current;
    const isLink = item === "link";
    setChecking(isLink);
    setFeedback(null);
    const value = isLink ? refresh() : "@" + username;
    let manual = true;
    try {
      if (isLink && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        // Reserve clipboard activation in this click; release text only after a fresh check.
        const text = Promise.resolve(value).then(verified => {
          if (!verified || currentUrl.current !== verified || latestClick.current !== click) throw new DOMException("Sharing changed", "AbortError");
          return new Blob([verified], {type: "text/plain"});
        });
        // A browser can reject write() before it consumes the ClipboardItem promise.
        void text.catch(() => {});
        await navigator.clipboard.write([new ClipboardItem({"text/plain": text})]);
        manual = false;
      } else {
        const verified = typeof value === "string" ? value : await value;
        if (verified && latestClick.current === click && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(verified);
          manual = false;
        }
      }
    } catch {
      // Denied clipboard access falls back to selecting the freshly checked value.
    }
    const verified = await value;
    if (latestClick.current !== click) return;
    setChecking(false);
    if (verified && (!isLink || currentUrl.current === verified)) setFeedback({item, value: verified, manual});
  }

  return <div className="share-handle">
    <button type="button" onClick={() => void copy("handle")}>내 아이디 복사</button>
    {sharing.url && <button type="button" disabled={checking} onClick={() => void copy("link")}>내 대화 링크 복사</button>}
    {sharing.hint && <p className="share-handle-hint" aria-live="polite">{sharing.hint}</p>}
    {sharing.retry && <button type="button" onClick={() => void refresh()}>링크 설정 다시 확인</button>}
    <div id={feedbackId} role="status" className="share-handle-feedback">
      {checking && "대화 링크를 확인하는 중…"}
      {feedback && (feedback.manual ? `아래 ${itemName}를 직접 복사하세요.` : `${itemName}를 복사했어요.`)}
      {feedback?.item === "link" && (new URL(feedback.value).hostname.endsWith(".ts.net")
        ? " 친구가 Tailscale 장치 공유를 수락한 뒤 열 수 있어요."
        : " 같은 AKFES 서버에 접속할 수 있는 사람에게 보내세요.")}
    </div>
    {feedback?.manual && <input ref={manualInput} type="text" readOnly dir="ltr"
      aria-label={`복사할 내 ${itemName}`} aria-describedby={feedbackId} value={feedback.value}
      onFocus={event => event.currentTarget.select()}/>}
  </div>;
}
