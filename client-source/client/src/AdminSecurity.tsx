import { useRef, useState, type FormEvent } from "react";
import QRCode from "qrcode";
import { confirmAdminTotp, HttpResponseError, setupAdminTotp } from "./api";
import { adminError, canRegisterAdminPasskey, canUseAdminPasskey, registerAdminPasskey, requestAdminGrant, type AdminAuthMethod } from "./admin-auth";
import { LockKey, ShieldCheck } from "./Icons";
import type { AdminStatus, Session } from "./types";

export function AdminAuthFields({ totp, passkey, method, code, onMethodChange, onCodeChange }: {
  totp: boolean;
  passkey: boolean;
  method: AdminAuthMethod;
  code: string;
  onMethodChange: (method: AdminAuthMethod) => void;
  onCodeChange: (code: string) => void;
}) {
  return <>
    {totp && passkey && <label className="admin-field">인증 방법
      <select value={method} onChange={event => onMethodChange(event.target.value === "passkey" ? "passkey" : "totp")}>
        <option value="totp">인증 앱 (TOTP)</option>
        <option value="passkey">패스키</option>
      </select>
    </label>}
    {method === "totp" && <label className="admin-field">인증 코드
      <input type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required
        value={code} onChange={event => onCodeChange(event.target.value.replace(/\D/g, "").slice(0, 6))} />
    </label>}
    {method === "passkey" && <p className="admin-muted">기기의 패스키로 이 작업을 승인합니다.</p>}
  </>;
}

export function AdminSecurity({ session, status, onUpdated }: { session: Session; status: AdminStatus; onUpdated: () => void }) {
  const [form, setForm] = useState<"totp" | "passkey" | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [method, setMethod] = useState<AdminAuthMethod>("totp");
  const [setup, setSetup] = useState<{ id: string; secret: string; qr: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const operation = useRef(false);
  const passkey = canUseAdminPasskey(status.origin) && status.passkey_count > 0;
  const registerPasskey = canRegisterAdminPasskey(status.origin);

  function chooseForm(next: typeof form) {
    setForm(next);
    setSetup(null);
    setPassword("");
    setCode("");
    setMethod(status.totp_enabled ? "totp" : "passkey");
    setError("");
    setNotice("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (operation.current || !form || !status.step_up_available) return;
    operation.current = true;
    setBusy(true);
    setError("");
    setPassword("");
    setCode("");
    try {
      if (setup) {
        await confirmAdminTotp(session, setup.id, code);
        chooseForm(null);
        setNotice("인증 앱을 등록했습니다.");
        onUpdated();
      } else if (form === "totp") {
        const grant = status.totp_enabled
          ? await requestAdminGrant(session, method, code, "admin.totp_rotate", session.userId) : undefined;
        const next = await setupAdminTotp(session, password, grant);
        const qr = await QRCode.toDataURL(next.otpauth_uri, { errorCorrectionLevel: "M", width: 220, margin: 2 }).catch(() => "");
        setSetup({ id: next.setup_id, secret: next.secret, qr });
      } else {
        const grant = await requestAdminGrant(session, method, code, "admin.passkey_register", session.userId);
        await registerAdminPasskey(session, grant);
        chooseForm(null);
        setNotice("관리자 패스키를 등록했습니다.");
        onUpdated();
      }
    } catch (failure) {
      if (setup && failure instanceof HttpResponseError && failure.status === 409) {
        chooseForm(null);
        setError("다른 창에서 인증 앱 설정이 바뀌었습니다. 현재 설정을 확인한 뒤 다시 시작하세요.");
        onUpdated();
      } else if (setup && failure instanceof HttpResponseError && (failure.status === 400 || failure.status === 403)) {
        setSetup(null);
        setError("등록 코드를 확인할 수 없습니다. QR 코드를 다시 만들어 등록하세요.");
      } else setError(adminError(failure));
    } finally {
      setBusy(false);
      operation.current = false;
    }
  }

  return <div className="admin-security-grid">
    <section className="ops-card">
      <div className="ops-card-heading"><LockKey size={22}/><div><h3>관리자 추가 인증</h3><p>계정 정지와 장치 폐기를 승인할 때 사용합니다.</p></div></div>
      <dl className="ops-facts">
        <div><dt>인증 앱</dt><dd>{status.totp_enabled ? "설정됨" : "미설정"}</dd></div>
        <div><dt>패스키</dt><dd>{status.passkey_count}개 등록</dd></div>
      </dl>
      {!status.step_up_available && <p className="ops-warning" role="status">보안 저장소 연결을 확인한 뒤 추가 인증을 설정하거나 사용할 수 있습니다.</p>}
      {status.step_up_available && !status.totp_setup_available && <p className="ops-warning">서버에서 관리자 MFA 암호화 키를 설정해야 인증 앱을 등록할 수 있습니다.</p>}
      {form === null ? <div className="ops-actions">
        <button type="button" className="primary" onClick={() => chooseForm("totp")} disabled={!status.totp_setup_available}>
          {status.totp_enabled ? "인증 앱 교체" : "TOTP 설정 시작"}
        </button>
        <button type="button" onClick={() => chooseForm("passkey")} disabled={!status.step_up_available || !registerPasskey || (!status.totp_enabled && !passkey)}>패스키 추가</button>
      </div> : <form className="ops-form" onSubmit={submit}>
        <fieldset disabled={busy}>
          {setup ? <>
            <p className="admin-muted">인증 앱에서 QR을 스캔하거나 설정 키를 입력한 뒤 코드를 등록하세요.</p>
            {setup.qr && <img className="ops-qr" src={setup.qr} alt="관리자 인증 앱 등록 QR 코드" />}
            <details><summary>설정 키 직접 입력</summary><code className="ops-secret">{setup.secret}</code></details>
            <label className="admin-field">등록 코드
              <input type="text" inputMode="numeric" autoComplete="one-time-code" value={code} pattern="[0-9]{6}" maxLength={6}
                onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} required />
            </label>
          </> : <>
            {form === "totp" && <label className="admin-field">계정 비밀번호
              <input type="password" autoComplete="current-password" value={password} minLength={10} maxLength={128} required
                onChange={event => setPassword(event.target.value)} />
            </label>}
            {(status.totp_enabled || form === "passkey") && <AdminAuthFields totp={status.totp_enabled} passkey={passkey} method={method}
              code={code} onMethodChange={next => { setMethod(next); setCode(""); }} onCodeChange={setCode} />}
          </>}
          <div className="ops-actions">
            <button type="submit" className="primary">{setup ? "TOTP 설정 완료" : form === "totp" ? "QR 코드 만들기" : "패스키 등록"}</button>
            <button type="button" onClick={() => chooseForm(null)}>취소</button>
          </div>
        </fieldset>
      </form>}
      {error && <p className="ops-warning" role="alert">{error}</p>}
      {notice && <p className="ops-success" role="status">{notice}</p>}
    </section>
    <section className="ops-card">
      <div className="ops-card-heading"><ShieldCheck size={22}/><div><h3>운영 권한</h3><p>관리자 지정은 서버 설정에서 제어합니다.</p></div></div>
      <p className="admin-muted">관리 화면에는 계정 상태, 장치 정보, 보안 작업 기록이 표시됩니다. 대화와 파일은 참여자의 장치에서만 복호화됩니다.</p>
      <dl className="ops-facts">
        <div><dt>패스키 등록 주소</dt><dd>{status.origin}</dd></div>
      </dl>
      {!registerPasskey && <p className="admin-muted">패스키를 추가하려면 등록 주소를 지원하는 브라우저에서 여세요. 이 화면에서는 인증 앱을 사용할 수 있습니다.</p>}
    </section>
  </div>;
}
