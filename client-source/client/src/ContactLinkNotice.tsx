import { useRef } from "react";
import { MagnifyingGlass, X } from "./Icons";
import "./contact-link-notice.css";

type ContactLinkNoticeProps = {
  kind: "contact" | "invalid" | "self" | "current";
  handle?: string;
  surface: "auth" | "chat" | "inbox";
  authMode?: "login" | "register";
  onDismiss: () => void;
  onFind?: () => void;
};

export function ContactLinkNotice({ kind, handle, surface, authMode, onDismiss, onFind }: ContactLinkNoticeProps) {
  const previousFocus = useRef<HTMLElement | null>(null);
  const hasContact = kind === "contact" && !!handle;
  const canFind = hasContact && !!onFind;
  const title = hasContact ? <><bdi dir="ltr">@{handle}</bdi>{surface === "auth" && " 대화 링크"}</>
    : kind === "current" ? "이미 이 대화가 열려 있습니다"
    : kind === "self" ? "내 대화 링크입니다" : "대화 링크를 확인해 주세요";
  let description = "";
  if (kind === "self") {
    description = "친구가 이 링크로 로그인하면 내 아이디가 검색창에 입력됩니다.";
  } else if (kind === "invalid") {
    description = "아이디를 읽을 수 없습니다. 링크를 보낸 사람에게 전체 주소를 다시 요청하세요.";
  } else if (hasContact && surface === "auth") {
    description = authMode === "register"
      ? "별도로 받은 초대 코드로 가입하면 이 아이디가 검색창에 입력됩니다."
      : "로그인하면 이 아이디가 대화 목록의 검색창에 입력됩니다.";
  }

  function dismiss() {
    const target = previousFocus.current;
    onDismiss();
    if (target) {
      requestAnimationFrame(() => {
        if (target.isConnected && document.activeElement === document.body) target.focus({preventScroll: true});
      });
    }
  }

  return <section className={`contact-notice ${surface === "chat" ? "contact-switch" : "contact-link-note"}`}
    data-surface={surface} data-kind={kind} aria-label="대화 링크 안내"
    onFocusCapture={event => {
      const target = event.relatedTarget;
      if (target instanceof HTMLElement && !event.currentTarget.contains(target)) previousFocus.current = target;
    }}>
    <div className="contact-notice-copy" aria-live="polite" aria-atomic="true">
      <strong>{title}</strong>
      {description && <p>{description}</p>}
    </div>
    {canFind && <button type="button" className="contact-notice-find" aria-label={`@${handle} 찾기`} onClick={onFind}>
      <MagnifyingGlass size={16}/>찾기
    </button>}
    <button type="button" className="contact-notice-dismiss" aria-label="대화 링크 닫기" title="대화 링크 닫기" onClick={dismiss}>
      <X size={16}/>
    </button>
  </section>;
}
