import { useEffect, useRef, useState, type FormEvent } from "react";
import { confirmTrustedDevice, HttpResponseError, listDevices } from "./api";
import type { DeviceInfo, Session } from "./types";
import "./trusted-devices.css";

type HardwareAction = "approve" | "revoke" | "revoke-all";
const deviceLabels: Record<string, string> = {approved: "승인됨", pending: "승인 대기", revoked: "폐기됨"};
type Props = {
  session: Session;
  onClose: () => void;
  onHardwareAction?: (action: HardwareAction, deviceId?: string) => Promise<void>;
};

function approvalError(error: unknown) {
  if (error instanceof HttpResponseError) {
    if (error.status === 409) return "확인 코드와 장치 정보가 맞지 않습니다. 새 장치에서 코드를 다시 확인하세요. 키가 바뀌었다면 목록을 새로고침하세요.";
    if (error.status === 403) return "승인할 수 없습니다. 계정 비밀번호와 이 장치의 승인 권한을 확인하세요.";
    if (error.status === 404) return "장치 요청을 찾지 못했습니다. 목록을 새로고침하세요.";
    if (error.status === 429) return "승인 시도가 많습니다. 잠시 후 다시 시도하세요.";
  }
  return "승인 결과를 확인하지 못했습니다. 목록을 새로고침해 장치 상태를 확인하세요.";
}

function ApprovalForm({ device, session, onApproved, onCancel }: {
  device: DeviceInfo; session: Session; onApproved: () => void; onCancel: () => void;
}) {
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current || !/^[0-9A-F]{8}$/.test(code) || !password) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    setPassword("");
    try {
      await confirmTrustedDevice(device, code, password, session);
      onApproved();
    } catch (reason) {
      setError(approvalError(reason));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return <form className="trusted-approval-form" onSubmit={submit}>
    <label>새 장치의 확인 코드
      <input value={code} autoFocus maxLength={8} autoComplete="off" autoCapitalize="characters"
        spellCheck={false} required onChange={e => setCode(e.target.value.trim().toUpperCase())}/>
    </label>
    <label>계정 비밀번호
      <input type="password" value={password} autoComplete="current-password"
        required onChange={e => setPassword(e.target.value)}/>
    </label>
    {error && <p role="alert">{error}</p>}
    <div className="trusted-approval-actions">
      <button type="button" onClick={onCancel} disabled={busy}>취소</button>
      <button type="submit" className="primary" disabled={busy || !/^[0-9A-F]{8}$/.test(code) || !password}>
        {busy ? "승인 중…" : "승인하기"}
      </button>
    </div>
  </form>;
}

export function TrustedDevicePanel({ session, onClose, onHardwareAction }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [target, setTarget] = useState<DeviceInfo | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [hardwareBusy, setHardwareBusy] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    listDevices(session, controller.signal).then(items => {
      if (!controller.signal.aborted) setDevices(items);
    }).catch(() => {
      if (!controller.signal.aborted) setError("장치 목록을 가져오지 못했습니다. 연결을 확인하고 새로고침하세요.");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [session.token, revision]);
  function reload() {
    setTarget(null);
    setRevision(value => value + 1);
  }
  async function hardware(action: HardwareAction, deviceId?: string) {
    if (!onHardwareAction || hardwareBusy) return;
    setHardwareBusy(true);
    setError("");
    setMessage("");
    try {
      await onHardwareAction(action, deviceId);
      setMessage(action === "approve" ? "장치를 승인했습니다. 새 장치에서 다시 로그인하세요." : "장치를 폐기했습니다.");
      reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "장치 작업을 완료하지 못했습니다.");
    } finally { setHardwareBusy(false); }
  }
  return <dialog className="device-modal trusted-device-dialog" ref={dialog} aria-label="신뢰 장치 관리"
    onCancel={e => { e.preventDefault(); if (!hardwareBusy) onClose(); }}>
    <header><strong>신뢰 장치 관리</strong><button type="button" onClick={onClose} disabled={hardwareBusy}>닫기</button></header>
    <div className="trusted-device-toolbar">
      <span>이 계정으로 로그인한 장치</span>
      <button type="button" onClick={reload} disabled={loading || hardwareBusy}>목록 새로고침</button>
    </div>
    <p role="status">{message || (loading ? "장치를 불러오는 중…" : "")}</p>
    {error && <p role="alert">{error}</p>}
    <div className="device-list">{devices.map(device => {
      const pending = device.status === "pending" && !device.is_current;
      const trusted = device.trusted_approval_available === true;
      return <article key={device.device_id} className={`device-card device-${device.status}`}>
        <div className="trusted-device-info">
          <strong>{device.device_name}{device.is_current && " · 현재 장치"}</strong>
          <span className={`device-status status-${device.status}`}>{deviceLabels[device.status] || device.status}</span>
          <small>장치 ID {device.device_id}</small>
          <small>장치 키 지문 {device.key_fingerprint}</small>
          {device.status === "revoked" && <small>다시 사용하려면 새 장치로 등록하세요.</small>}
          {device.key_changed_at && pending && <small className="warning">장치 키가 변경되었습니다. 직접 요청한 변경인지 확인하세요.</small>}
          {pending && !trusted && <small>이 서버는 연결된 Arduino로 장치를 승인합니다.{device.approval_code && ` 확인 코드 ${device.approval_code}`}</small>}
        </div>
        {pending && target?.device_id === device.device_id ? <ApprovalForm device={target} session={session}
          onCancel={() => setTarget(null)} onApproved={() => { setMessage("장치를 승인했습니다. 새 장치에서 다시 로그인하세요."); reload(); }}/>
          : <div className="device-actions">
            {pending && (trusted || onHardwareAction) && <button type="button" className="primary approve-device" disabled={loading || hardwareBusy}
              onClick={() => { setMessage(""); if (trusted) setTarget(device); else void hardware("approve", device.device_id); }}>이 장치 승인</button>}
            {!device.is_current && device.status !== "revoked" && onHardwareAction && <button type="button" disabled={hardwareBusy}
              onClick={() => void hardware("revoke", device.device_id)}>폐기</button>}
          </div>}
      </article>;
    })}</div>
    {onHardwareAction && <button type="button" className="danger-button" onClick={() => void hardware("revoke-all")} disabled={hardwareBusy}>현재 장치 외 모두 폐기</button>}
  </dialog>;
}
