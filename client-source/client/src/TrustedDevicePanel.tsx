import { useEffect, useRef, useState, type FormEvent } from "react";
import { HttpResponseError, listDevices, revokeDevice, revokeAllOtherDevices, approveLoginDevice, changeDeviceApprovalPolicy, getDeviceStatus } from "./api";
import type { DeviceInfo, Session } from "./types";
import "./trusted-devices.css";

const labels: Record<string, string> = {approved: "연결됨", pending: "로그인 확인 대기", revoked: "연결 해제됨"};

type GrantAction = "device.approve" | "device.approval_policy";
type Target = {kind: "disconnect"; device?: DeviceInfo} | {kind: "approve"; device: DeviceInfo} | {kind: "policy"; enable: boolean};
interface Props {
  session: Session;
  policyEnabled: boolean;
  setupRequired: boolean;
  hardwareGrant?: (action: GrantAction) => Promise<string>;
  onPolicyChange: (enabled: boolean) => void;
  onEnroll: () => void;
  onClose: () => void;
}

export function TrustedDevicePanel({session, policyEnabled, setupRequired, hardwareGrant, onPolicyChange, onEnroll, onClose}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const working = useRef(false);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [target, setTarget] = useState<Target | null>(null);
  const [code, setCode] = useState("");
  const [needsEnrollment, setNeedsEnrollment] = useState(setupRequired);
  const [password, setPassword] = useState("");
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    Promise.all([listDevices(session, controller.signal), getDeviceStatus(session)]).then(([items, account]) => {
      if (!controller.signal.aborted) {
        setDevices(items); setNeedsEnrollment(account.arduino_setup_required === true);
        onPolicyChange(account.arduino_device_approval === true);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setError("기기 목록을 가져오지 못했습니다. 다시 시도하세요.");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [session.token, revision]);

  function choose(device: typeof target) {
    setTarget(device); setCode("");
    setPassword("");
    setError("");
    setMessage("");
  }
  async function confirm(event: FormEvent) {
    event.preventDefault();
    if (!target || !password || working.current) return;
    if (target.kind === "approve" && !/^[A-F0-9]{8}$/.test(code)) return;
    working.current = true;
    setBusy(true); setError(""); setPassword("");
    try {
      if (target.kind === "disconnect") {
        if (target.device) await revokeDevice(target.device.device_id, session, password);
        else await revokeAllOtherDevices(session, password);
        setMessage("선택한 기기의 연결을 해제했습니다.");
      } else {
        if (!hardwareGrant) throw new Error("보드를 연결할 수 있는 기기에서 확인해 주세요.");
        setMessage("등록된 보드에 키패드 PIN을 입력하세요.");
        if (target.kind === "approve") {
          const grant = await hardwareGrant("device.approve");
          await approveLoginDevice(session, target.device, code, password, grant);
          setMessage("새 기기를 확인했습니다. 해당 기기에서 다시 로그인하세요.");
        } else {
          const grant = await hardwareGrant("device.approval_policy");
          const policy = await changeDeviceApprovalPolicy(session, target.enable, password, grant);
          onPolicyChange(policy.enabled);
          setMessage(policy.enabled ? "새 기기 로그인 시 Arduino 확인을 켰습니다." : "새 기기 로그인 시 Arduino 확인을 껐습니다.");
        }
      }
      setTarget(null); setCode(""); setRevision(value => value + 1);
    } catch (e) {
      setMessage("");
      setError(e instanceof HttpResponseError && e.status === 409 && e.message === "Disable new-device Arduino approval before removing the last enrolled device"
        ? "마지막 보드가 등록된 기기입니다. 먼저 ‘새 기기 로그인 시 Arduino 확인’을 끈 뒤 연결을 해제하세요."
        : e instanceof HttpResponseError && e.status === 403 ? "계정 비밀번호와 인증 정보를 확인해 주세요."
        : e instanceof HttpResponseError && e.status === 409 ? "기기 상태 또는 확인 코드가 바뀌었습니다. 새로고침 후 다시 시도하세요."
        : e instanceof HttpResponseError && e.status === 429 ? "요청이 많습니다. 잠시 후 다시 시도하세요."
        : "완료하지 못했습니다. 연결과 보드 상태를 확인한 뒤 다시 시도하세요.");
    } finally {
      working.current = false; setBusy(false);
    }
  }
  const otherDevices = devices.filter(d => !d.is_current && d.status !== "revoked");
  return <dialog className="device-modal trusted-device-dialog" ref={dialog} aria-label="기기 관리"
    onCancel={e => { e.preventDefault(); if (!working.current) onClose(); }}>
    <header><strong>기기 관리</strong><button type="button" onClick={onClose} disabled={busy}>닫기</button></header>
    <div className="trusted-device-toolbar">
      <span>이 계정으로 로그인한 기기</span>
      <button type="button" disabled={loading || busy} onClick={() => { choose(null); setRevision(v => v + 1); }}>새로고침</button>
    </div>
    <p role="status">{message || (loading ? "기기를 불러오는 중…" : "")}</p>
    {error && <p role="alert">{error}</p>}
    {target ? <form onSubmit={confirm} className="trusted-approval-form">
      <strong>{target.kind === "disconnect" ? (target.device?.device_name || "다른 모든 기기") + " 연결 해제"
        : target.kind === "approve" ? target.device.device_name + " 로그인 확인" : "새 기기 로그인 시 Arduino 확인 " + (target.enable ? "켜기" : "끄기")}</strong>
      {target.kind === "disconnect" && <p>선택한 기기의 로그인 세션이 종료됩니다.</p>}
      {target.kind === "policy" && target.enable && <p>등록된 보드를 분실하면 새 기기 로그인을 승인할 수 없습니다.</p>}
      {target.kind === "approve" && <label>새 기기 확인 코드<input required maxLength={8} autoComplete="off"
        autoCapitalize="characters" spellCheck={false} value={code} onChange={e => setCode(e.target.value.trim().toUpperCase())}/></label>}
      <label>계정 비밀번호<input autoFocus required autoComplete="current-password" type="password" value={password}
        onChange={e => setPassword(e.target.value)}/></label>
      <div className="trusted-approval-actions"><button type="button" disabled={busy} onClick={() => choose(null)}>취소</button>
        <button type="submit" className={target.kind === "disconnect" ? "danger-button" : "primary"} disabled={busy || !password || (target.kind === "approve" && !/^[0-9A-F]{8}$/.test(code))}>{busy ? "확인 중…" : target.kind === "disconnect" ? "연결 해제 확인" : "Arduino로 확인"}</button></div>
    </form> : <>
      <section className="device-login-policy" aria-label="새 기기 로그인 설정">
        <strong>새 기기 로그인 시 Arduino 확인</strong>
        <span>{policyEnabled ? "켜짐" : "꺼짐"}</span>
        {policyEnabled ? <p>새 기기에서 로그인할 때 등록된 보드로 확인합니다.</p>
          : <p>새 기기는 비밀번호로 로그인합니다. 보드 확인을 추가할 수 있습니다.</p>}
        {needsEnrollment && !policyEnabled
          ? <button type="button" onClick={onEnroll}>Arduino 먼저 등록</button>
          : hardwareGrant ? <button type="button" disabled={loading} onClick={() => choose({kind: "policy", enable: !policyEnabled})}>
            {policyEnabled ? "Arduino 확인 끄기" : "Arduino 확인 켜기"}</button>
          : <small>등록된 보드를 컴퓨터에 연결하고 Mac·Windows 앱이나 USB 직렬 연결을 지원하는 브라우저에서 변경하세요.</small>}
      </section>
      <div className="device-list">{devices.map(device =>
        <article key={device.device_id} className={`device-card device-${device.status}`}>
          <div className="trusted-device-info"><strong>{device.device_name}{device.is_current && " · 현재 기기"}</strong>
            <span className={`device-status status-${device.status}`}>{labels[device.status] || device.status}</span>
            <small>기기 ID {device.device_id}</small><small>키 지문 {device.key_fingerprint}</small>
          </div>
          {device.status === "pending" && policyEnabled && hardwareGrant && <button type="button" disabled={loading}
            onClick={() => choose({kind: "approve", device})}>새 기기 로그인 확인</button>}
          {!device.is_current && device.status !== "revoked" && <button type="button" disabled={loading}
            aria-label={`${device.device_name} 연결 해제`} onClick={() => choose({kind: "disconnect", device})}>연결 해제</button>}
        </article>)}</div>
      {otherDevices.length > 0 && <button type="button" className="danger-button"
        disabled={loading} onClick={() => choose({kind: "disconnect"})}>다른 모든 기기 연결 해제</button>}
    </>}
  </dialog>;
}
