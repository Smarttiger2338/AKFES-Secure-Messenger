import { useCallback, useEffect, useRef, useState } from "react";
import { isAndroidLocalApp } from "./android-runtime";
import { apiBase } from "./api";

type ConnectionStatus = "checking" | "ready" | "not-ready" | "unreachable";

export function useAndroidConnection(showLogin: boolean) {
  const enabled = isAndroidLocalApp && showLogin;
  const [status, setStatus] = useState<ConnectionStatus>("checking");
  const pending = useRef<AbortController | null>(null);

  const check = useCallback(async () => {
    if (!enabled || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus("checking");
    const timeout = window.setTimeout(() => controller.abort(), 5_000);
    let result: ConnectionStatus = "unreachable";
    try {
      // No session, user name or device identifier is sent by this probe.
      const response = await fetch(`${apiBase()}/health/ready`, {
        signal: controller.signal,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      const body: unknown = response.ok ? await response.json() : null;
      const ready = typeof body === "object" && body !== null && "status" in body && body.status === "ready";
      result = ready ? "ready" : "not-ready";
    } catch {
      // Network, trust and CORS errors are indistinguishable to fetch.
    } finally {
      window.clearTimeout(timeout);
      if (pending.current === controller) {
        pending.current = null;
        setStatus(result);
      }
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const recheckWhenVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    void check();
    window.addEventListener("online", recheckWhenVisible);
    document.addEventListener("visibilitychange", recheckWhenVisible);
    return () => {
      const controller = pending.current;
      pending.current = null;
      controller?.abort();
      window.removeEventListener("online", recheckWhenVisible);
      document.removeEventListener("visibilitychange", recheckWhenVisible);
    };
  }, [enabled, check]);

  return { enabled, status, check };
}

export function AndroidConnectionCard({ status, check }: Pick<ReturnType<typeof useAndroidConnection>, "status" | "check">) {
  const unavailable = status === "unreachable" || status === "not-ready";
  const label = {
    checking: "Mac 서버 연결 확인 중",
    ready: "Mac 서버에 연결됨",
    "not-ready": "Mac 서버가 아직 준비되지 않았어요",
    unreachable: "Mac 서버에 연결할 수 없어요",
  }[status];

  return (
    <section className="android-connection" data-status={status} aria-label="로컬 서버 연결">
      <div className="android-connection-status" role="status">
        <span className="android-connection-dot" aria-hidden="true"/>
        <strong>{label}</strong>
      </div>
      {unavailable && <>
        <p>{status === "not-ready"
          ? "Mac에서 서버 연결 창을 확인하고, 준비가 끝나면 다시 확인하세요."
          : "Android와 Mac을 같은 Wi-Fi에 연결하고, Mac에서 START_ANDROID_SERVER.command를 열어 주세요."}</p>
        <p className="android-connection-address">연결 주소 <bdi>{new URL(apiBase()).host}</bdi></p>
        <button type="button" onClick={() => void check()}>연결 다시 확인</button>
      </>}
    </section>
  );
}
