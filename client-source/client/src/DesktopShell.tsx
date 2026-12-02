import { createContext, useEffect, useState, type ReactNode } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { BrandMark } from "./BrandMark";
import { checkMacSharedServer } from "./api";

export const localMacDesktop = import.meta.env.VITE_AKFES_MACOS_DESKTOP === "true" && isTauri();
export const LocalDesktopContext = createContext({ local: false, inviteCode: "" });
let startup: Promise<string> | undefined;

export function DesktopShell({ children }: { children: ReactNode }) {
  const [invite, setInvite] = useState<string>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    startup ??= invoke<string>("start_local_backend").then(async code => {
      try {
        await checkMacSharedServer();
      } catch {
        throw new Error("Mac 앱에서 공유 서버에 연결할 수 없습니다. 서버 상태를 확인한 뒤 다시 연결하세요.");
      }
      return code;
    });
    void startup.then(code => { if (active) setInvite(code); }).catch(reason => {
      if (active) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { active = false; };
  }, [attempt]);
  const retry = () => { startup = undefined; setAttempt(value => value + 1); };
  const ready = invite !== undefined;
  const connectionLabel = error ? "연결 확인 필요" : ready ? "공유 서버 연결됨" : "연결 준비 중";

  return (
    <div className="akfes-shell mac-desktop">
      <header className="mac-titlebar" data-tauri-drag-region>
        <div className="mac-title"><BrandMark/><span>AKFES Messenger</span></div>
        <div className="mac-local-status" role="status">
          <span className={error ? "error" : ready ? "ready" : "preparing"} aria-hidden="true"/>
          {connectionLabel}
        </div>
      </header>
      <div className="mac-workspace">
        {invite !== undefined ? (
          <LocalDesktopContext.Provider value={{ local: true, inviteCode: invite }}>
            {children}
          </LocalDesktopContext.Provider>
        ) : (
          <main className="mac-launch">
            <BrandMark className="mac-launch-mark" tile/>
            <h1>{error ? "연결을 준비하지 못했어요" : "로컬 서버에 연결하는 중입니다"}</h1>
            {error ? (
              <><p role="alert">{error}</p><button className="primary" onClick={retry}>다시 연결</button></>
            ) : <div className="mac-loading" aria-hidden="true"/>}
          </main>
        )}
      </div>
    </div>
  );
}
