import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { AdminAuthFields, AdminSecurity } from "./AdminSecurity";
import { adminError, canUseAdminPasskey, requestAdminGrant, type AdminAuthMethod } from "./admin-auth";
import { getAdminOverview, getAdminStatus, listAdminAudit, listAdminUsers, listAdminUserDevices, revokeAdminUserDevice, revokeAdminUserDevices, setAdminUserSuspension } from "./api";
import { BrandMark } from "./BrandMark";
import { ArrowLeft, ShieldCheck, Sliders, UserCircle, X } from "./Icons";
import type { AdminDevice, AdminPage, AdminStatus, AdminUser, Session } from "./types";
import "./admin-panel.css";

type Area = "overview" | "users" | "audit" | "security";
type UserFilter = "all" | "active" | "suspended" | "unverified" | "pending_devices";
type AuditFilter = "all" | "allowed" | "denied";
const navigation = { overview: "운영 현황", users: "사용자", audit: "감사 기록", security: "관리자 보안" } as const;
const userFilters: { value: UserFilter; label: string }[] = [
  { value: "all", label: "모든 상태" }, { value: "active", label: "정상" }, { value: "suspended", label: "정지됨" },
  { value: "unverified", label: "연락처 인증 미완료" }, { value: "pending_devices", label: "승인 대기 장치 있음" },
];
const auditFilters: { value: AuditFilter; label: string }[] = [
  { value: "all", label: "모든 결과" }, { value: "allowed", label: "허용됨" }, { value: "denied", label: "거부됨" },
];
const actionLabels: Record<string, string> = {
  "admin.local_owner_created": "로컬 관리자 계정 생성",
  "admin.user_suspend": "계정 정지", "admin.user_reactivate": "계정 재활성화",
  "admin.user_revoke_devices": "모든 장치 폐기", "admin.user_revoke_device": "장치 폐기",
  "admin.totp_enable": "인증 앱 등록", "admin.passkey_register": "패스키 등록",
  "admin.step_up_totp": "인증 앱으로 추가 확인", "admin.step_up_passkey": "패스키로 추가 확인",
};
const deviceLabels: Record<string, string> = { approved: "승인됨", pending: "승인 대기", revoked: "폐기됨" };
const dates = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short" });
const numbers = new Intl.NumberFormat("ko-KR");

function date(value: string | null) {
  if (!value) return "기록 없음";
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? dates.format(parsed) : "기록 없음";
}

function useAdminQuery<T>(load: ((signal: AbortSignal) => Promise<T>) | null, revision: number, keepData = false) {
  const [state, setState] = useState<{ load: typeof load; data: T | null; error: string; loading: boolean }>(
    { load: null, data: null, error: "", loading: false },
  );
  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    setState(current => ({ load, data: keepData || current.load === load ? current.data : null, error: "", loading: true }));
    void load(controller.signal).then(data => {
      if (!controller.signal.aborted) setState({ load, data, error: "", loading: false });
    }, error => {
      if (!controller.signal.aborted) setState({ load, data: null, error: adminError(error), loading: false });
    });
    return () => controller.abort();
  }, [load, revision, keepData]);
  return state.load === load ? state : { data: keepData && load ? state.data : null, error: "", loading: Boolean(load) };
}

function AdminPageControls({ data, loading, onPage }: { data: AdminPage; loading: boolean; onPage: (page: number) => void }) {
  const start = (data.page - 1) * data.limit + 1;
  const end = Math.min(data.total, data.page * data.limit);
  return <footer className="ops-pagination">
    <span>{numbers.format(data.total)}개{start <= end && ` 중 ${numbers.format(start)}–${numbers.format(end)}`}</span>
    <div className="ops-actions">
      <button type="button" onClick={() => onPage(data.page - 1)} disabled={loading || data.page <= 1}>이전 페이지</button>
      <button type="button" onClick={() => onPage(data.page + 1)} disabled={loading || !data.has_more}>다음 페이지</button>
    </div>
  </footer>;
}

function QueryMessage({ loading, error, empty, onRetry }: { loading: boolean; error: string; empty: string; onRetry: () => void }) {
  if (error) return <div className="ops-state" role="alert"><p>{error}</p><button type="button" onClick={onRetry}>다시 불러오기</button></div>;
  return <p className="ops-state" role="status">{loading ? "불러오는 중…" : empty}</p>;
}

type UserAction = { kind: "suspend" | "reactivate" | "revoke-all" } | { kind: "revoke-device"; device: AdminDevice };

function AdminUserDialog({ user, session, status, onClose, onUpdated }: {
  user: AdminUser; session: Session; status: AdminStatus | null; onClose: () => void;
  onUpdated: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const performing = useRef(false);
  const [account, setAccount] = useState(user);
  const [devicePage, setDevicePage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [action, setAction] = useState<UserAction | null>(null);
  const [reason, setReason] = useState("");
  const [code, setCode] = useState("");
  const [method, setMethod] = useState<AdminAuthMethod>("totp");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const totp = Boolean(status?.totp_enabled);
  const passkey = Boolean(status?.passkey_count && canUseAdminPasskey(status.origin));
  const editable = !user.is_admin && user.user_id !== session.userId;
  const canManage = editable && Boolean(status?.step_up_available && (totp || passkey));
  const loadDevices = useCallback((signal: AbortSignal) => listAdminUserDevices(session, user.user_id, devicePage, signal), [session, user.user_id, devicePage]);
  const devices = useAdminQuery(loadDevices, revision);
  const reload = () => setRevision(value => value + 1);
  const label = action?.kind === "suspend" ? "계정 정지" : action?.kind === "reactivate" ? "계정 재활성화"
    : action?.kind === "revoke-all" ? "모든 장치 폐기" : "장치 폐기";

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    return () => modal?.close();
  }, []);

  function chooseAction(next: UserAction | null) {
    setAction(next);
    setReason("");
    setCode("");
    setError("");
    setNotice("");
    setMethod(totp ? "totp" : "passkey");
  }

  function goBack() {
    if (performing.current) return;
    if (action) chooseAction(null);
    else onClose();
  }

  async function execute(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!action || !canManage || performing.current || reason.trim().length < 3) return;
    performing.current = true;
    setBusy(true);
    setError("");
    setCode("");
    try {
      const grantAction = action.kind === "suspend" ? "admin.user_suspend" : action.kind === "reactivate" ? "admin.user_reactivate"
        : action.kind === "revoke-all" ? "admin.user_revoke_devices" : "admin.user_revoke_device";
      const target = action.kind === "revoke-device" ? action.device.device_id : user.user_id;
      const grant = await requestAdminGrant(session, method, code, grantAction, target);
      let message: string;
      if (action.kind === "suspend" || action.kind === "reactivate") {
        const result = await setAdminUserSuspension(session, user.user_id, action.kind === "suspend", reason.trim(), grant);
        setAccount(current => ({ ...current, suspended: result.suspended }));
        message = result.suspended ? "계정이 정지됐습니다." : "계정이 재활성화됐습니다.";
      } else if (action.kind === "revoke-device") {
        const result = await revokeAdminUserDevice(session, user.user_id, action.device.device_id, reason.trim(), grant);
        setAccount(current => ({ ...current, active_devices: Math.max(0, current.active_devices - result.revoked_count) }));
        message = result.revoked_count ? "선택한 장치를 폐기했습니다." : "이미 폐기된 장치입니다.";
      } else {
        const result = await revokeAdminUserDevices(session, user.user_id, reason.trim(), grant);
        setAccount(current => ({ ...current, active_devices: 0 }));
        message = `${numbers.format(result.revoked_count)}개 장치를 폐기했습니다.`;
      }
      chooseAction(null);
      setNotice(message);
      reload();
      onUpdated(message);
    } catch (failure) {
      setError(adminError(failure));
    } finally {
      setBusy(false);
      performing.current = false;
    }
  }

  return <dialog ref={dialog} className="ops-dialog" aria-labelledby="ops-dialog-title"
    onCancel={event => { event.preventDefault(); goBack(); }}>
    <header className="ops-dialog-header"><div><p>@{user.username}</p><h2 id="ops-dialog-title">{action ? label : "사용자 상세"}</h2></div>
      <button type="button" aria-label={action ? "사용자 상세로 돌아가기" : "상세 닫기"} onClick={goBack} disabled={busy}><X size={20}/></button>
    </header>
    {action ? <form className="ops-form" onSubmit={execute}>
      <fieldset disabled={busy}>
        <p className="ops-target"><strong>{user.nickname}</strong> @{user.username}
          {action.kind === "revoke-device" && <><br/>{action.device.device_name} <small>{action.device.device_id}</small></>}
        </p>
        <p className={action.kind === "reactivate" ? "admin-muted" : "ops-warning"}>
          {action.kind === "suspend" ? "기존 세션이 종료되고, 계정을 재활성화할 때까지 로그인할 수 없습니다."
            : action.kind === "reactivate" ? "계정의 로그인 제한을 해제합니다. 폐기된 장치는 계속 폐기 상태로 남습니다."
            : action.kind === "revoke-all" ? "이 계정의 승인 및 승인 대기 장치를 모두 폐기합니다. 폐기는 되돌릴 수 없습니다."
            : "선택한 장치의 접속을 차단합니다. 폐기는 되돌릴 수 없습니다."}
        </p>
        <label className="admin-field">작업 사유
          <input type="text" value={reason} minLength={3} maxLength={300} required autoComplete="off"
            aria-describedby="ops-reason-help" onChange={event => setReason(event.target.value)} />
        </label>
        <p className="admin-muted" id="ops-reason-help">감사 기록에 남습니다. 비밀번호와 대화 내용은 입력하지 마세요.</p>
        <AdminAuthFields totp={totp} passkey={passkey} method={method} code={code}
          onMethodChange={next => { setMethod(next); setCode(""); }} onCodeChange={setCode} />
        {error && <p className="ops-warning" role="alert">{error}</p>}
        <div className="ops-actions">
          <button type="submit" className={action.kind === "reactivate" ? "primary" : "ops-danger"} disabled={!canManage || reason.trim().length < 3}>
            {busy ? "처리 중…" : `${label} 확정`}
          </button>
          <button type="button" onClick={goBack}>취소</button>
        </div>
      </fieldset>
    </form> : <div className="ops-dialog-body">
      <div className="ops-account-title"><strong>{account.nickname}</strong><span className="ops-pill" data-state={account.suspended ? "denied" : "allowed"}>{account.suspended ? "정지됨" : "정상"}</span></div>
      <dl className="ops-facts ops-account-facts">
        <div><dt>사용자 ID</dt><dd>{account.user_id}</dd></div>
        <div><dt>가입일</dt><dd>{date(account.created_at)}</dd></div>
        <div><dt>이메일 인증</dt><dd>{account.email_verified ? "완료" : "미완료"}</dd></div>
        <div><dt>휴대전화 인증</dt><dd>{account.phone_verified ? "완료" : "미완료"}</dd></div>
      </dl>
      {!editable && <p className="admin-muted">관리자 계정은 보호된 서버 설정에서 관리합니다.</p>}
      {editable && !canManage && <p className="ops-warning">관리자 보안에서 추가 인증을 준비하면 계정과 장치를 변경할 수 있습니다.</p>}
      {editable && <div className="ops-actions">
        <button type="button" onClick={() => chooseAction({ kind: account.suspended ? "reactivate" : "suspend" })} disabled={!canManage}>
          {account.suspended ? "계정 재활성화" : "계정 정지"}
        </button>
        <button type="button" className="ops-danger" onClick={() => chooseAction({ kind: "revoke-all" })}
          disabled={!canManage || (account.active_devices === 0 && !devices.data?.devices.some(device => device.status !== "revoked"))}>모든 장치 폐기</button>
      </div>}
      {notice && <p className="ops-success" role="status">{notice}</p>}
      <section className="ops-device-section" aria-label="등록된 장치">
        <h3>등록된 장치</h3>
        {devices.data ? <>
          {!devices.data.devices.length && <p className="ops-state">이 페이지에 장치가 없습니다.</p>}
          <ul className="ops-device-list">{devices.data.devices.map(device => <li key={device.device_id} data-device-id={device.device_id}>
            <div><strong>{device.device_name}</strong><small>최근 접속 {date(device.last_seen)}</small></div>
            <span className="ops-pill" data-state={device.status === "approved" ? "allowed" : device.status === "revoked" ? "denied" : "waiting"}>
              {deviceLabels[device.status] ?? device.status}
            </span>
            {editable && device.status !== "revoked" && <button type="button" onClick={() => chooseAction({ kind: "revoke-device", device })} disabled={!canManage}
              aria-label={`${device.device_name} 폐기`}>폐기</button>}
          </li>)}</ul>
          <AdminPageControls data={devices.data} loading={devices.loading} onPage={setDevicePage} />
        </> : <QueryMessage loading={devices.loading} error={devices.error} empty="등록된 장치가 없습니다." onRetry={reload} />}
      </section>
    </div>}
  </dialog>;
}

export function AdminPanel({ session, onClose }: { session: Session; onClose: () => void }) {
  const [area, setArea] = useState<Area>("overview");
  const [revision, setRevision] = useState(0);
  const [userSearch, setUserSearch] = useState("");
  const [userQuery, setUserQuery] = useState({ q: "", status: "all" as UserFilter, page: 1 });
  const [auditSearch, setAuditSearch] = useState("");
  const [auditQuery, setAuditQuery] = useState({ q: "", result: "all" as AuditFilter, page: 1 });
  const [selectedUser, setSelectedUser] = useState<AdminUser | null>(null);
  const [notice, setNotice] = useState("");
  const loadStatus = useCallback((signal: AbortSignal) => getAdminStatus(session, signal), [session]);
  const loadOverview = useCallback((signal: AbortSignal) => getAdminOverview(session, signal), [session]);
  const loadUsers = useCallback((signal: AbortSignal) => listAdminUsers(session, { ...userQuery, page: String(userQuery.page), limit: "25" }, signal), [session, userQuery]);
  const loadAudit = useCallback((signal: AbortSignal) => listAdminAudit(session, { ...auditQuery, page: String(auditQuery.page), limit: "40" }, signal), [session, auditQuery]);
  const status = useAdminQuery(loadStatus, revision, true);
  const overview = useAdminQuery(area === "overview" ? loadOverview : null, revision);
  const users = useAdminQuery(area === "users" ? loadUsers : null, revision);
  const audit = useAdminQuery(area === "audit" ? loadAudit : null, revision);
  const refresh = () => setRevision(value => value + 1);
  const loading = status.loading || overview.loading || users.loading || audit.loading;

  function showUsers(filter: UserFilter) {
    setUserSearch("");
    setUserQuery({ q: "", status: filter, page: 1 });
    setArea("users");
  }

  return <div className="admin-shell ops-shell">
    <aside className="ops-sidebar">
      <div className="ops-brand"><BrandMark tile/><span><strong>AKFES</strong><small>운영 콘솔</small></span></div>
      <nav className="ops-navigation" aria-label="관리 영역">
        {(Object.keys(navigation) as Area[]).map(item => <button type="button" key={item} aria-current={area === item ? "page" : undefined}
          onClick={() => { setArea(item); setNotice(""); }}>{navigation[item]}</button>)}
      </nav>
      <div className="ops-sidebar-footer"><span><UserCircle size={19}/><strong>@{session.username}</strong></span>
        <button type="button" onClick={onClose}><ArrowLeft size={17}/>메신저로</button>
      </div>
    </aside>
    <main className="ops-main">
      <header className="ops-titlebar"><div><h1>{navigation[area]}</h1>
        {area === "overview" && overview.data && <p>집계 시각 {date(overview.data.generated_at)}</p>}
      </div><button type="button" className="ops-refresh" onClick={refresh} disabled={loading}>새로고침</button></header>
      {notice && <p className="ops-success" role="status">{notice}</p>}

      {area === "overview" && <>
        {overview.data ? <section className="ops-stats" aria-label="운영 지표">
          <article><span>전체 사용자</span><strong>{numbers.format(overview.data.total_users)}</strong><button type="button" onClick={() => showUsers("all")}>사용자 목록</button></article>
          <article><span>정상 계정</span><strong>{numbers.format(overview.data.active_users)}</strong><button type="button" onClick={() => showUsers("active")}>정상 계정 보기</button></article>
          <article><span>정지 계정</span><strong>{numbers.format(overview.data.suspended_users)}</strong><button type="button" onClick={() => showUsers("suspended")}>정지 계정 보기</button></article>
          <article><span>승인 장치</span><strong>{numbers.format(overview.data.approved_devices)}</strong></article>
          <article><span>승인 대기 장치</span><strong>{numbers.format(overview.data.pending_devices)}</strong><button type="button" onClick={() => showUsers("pending_devices")}>대기 계정 보기</button></article>
          <article><span>최근 24시간 감사 기록</span><strong>{numbers.format(overview.data.audit_events_24h)}</strong><button type="button" onClick={() => setArea("audit")}>감사 기록 열기</button></article>
        </section> : <QueryMessage loading={overview.loading} error={overview.error} empty="운영 지표를 불러올 수 없습니다." onRetry={refresh} />}
        <section className="ops-card ops-readiness" aria-label="관리 연결 상태">
          <div className="ops-card-heading"><ShieldCheck size={22}/><div><h2>관리 연결 상태</h2><p>관리 작업에 필요한 연결과 인증 설정을 확인합니다.</p></div></div>
          <dl className="ops-facts">
            <div><dt>운영 데이터 조회</dt><dd>{overview.data ? "조회됨" : overview.loading ? "확인 중" : "조회 실패"}</dd></div>
            <div><dt>추가 인증 저장소</dt><dd>{status.data ? status.data.step_up_available ? "연결됨" : "응답 없음" : status.loading ? "확인 중" : "확인 실패"}</dd></div>
            <div><dt>내 추가 인증</dt><dd>{status.data ? status.data.totp_enabled || status.data.passkey_count ? "설정됨" : "미설정" : "확인 대기"}</dd></div>
          </dl>
          <button type="button" onClick={() => setArea("security")}>관리자 보안 열기</button>
        </section>
      </>}

      {area === "users" && <section className="ops-card ops-list-card" aria-label="사용자 목록">
        <form className="ops-toolbar" onSubmit={event => { event.preventDefault(); setUserQuery(current => ({ ...current, q: userSearch.trim(), page: 1 })); }}>
          <label className="admin-field">사용자 검색<input type="search" placeholder="아이디 또는 닉네임" value={userSearch} maxLength={64} onChange={event => setUserSearch(event.target.value)} /></label>
          <label className="admin-field">사용자 상태<select value={userQuery.status} onChange={event => setUserQuery({ q: userSearch.trim(), status: event.target.value as UserFilter, page: 1 })}>
            {userFilters.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select></label>
          <button type="submit">검색</button>
        </form>
        {users.data ? <>
          {users.data.users.length ? <div className="ops-table-wrap"><table className="ops-table"><thead><tr><th scope="col">사용자</th><th scope="col">상태</th><th scope="col">장치</th><th scope="col">가입일</th></tr></thead>
            <tbody>{users.data.users.map(user => <tr key={user.user_id}>
              <td><button className="ops-account-link" type="button" onClick={() => setSelectedUser(user)}><strong>{user.nickname}</strong><small>@{user.username}</small></button></td>
              <td><span className="ops-pill" data-state={user.suspended ? "denied" : "allowed"}>{user.suspended ? "정지됨" : "정상"}</span>{user.is_admin && <small className="ops-cell-note">관리자</small>}</td>
              <td>{numbers.format(user.active_devices)}개{user.pending_devices > 0 && <small className="ops-cell-note">승인 대기 {numbers.format(user.pending_devices)}개</small>}</td>
              <td>{date(user.created_at)}</td>
            </tr>)}</tbody></table></div> : <p className="ops-state">조건에 맞는 사용자가 없습니다.</p>}
          <AdminPageControls data={users.data} loading={users.loading} onPage={page => setUserQuery(current => ({ ...current, page }))} />
        </> : <QueryMessage loading={users.loading} error={users.error} empty="조건에 맞는 사용자가 없습니다." onRetry={refresh} />}
      </section>}

      {area === "audit" && <section className="ops-card ops-list-card" aria-label="감사 기록 목록">
        <form className="ops-toolbar" onSubmit={event => { event.preventDefault(); setAuditQuery(current => ({ ...current, q: auditSearch.trim(), page: 1 })); }}>
          <label className="admin-field">감사 기록 검색<input type="search" placeholder="작업, 사용자, 장치 또는 사유" value={auditSearch} maxLength={100} onChange={event => setAuditSearch(event.target.value)} /></label>
          <label className="admin-field">감사 결과<select value={auditQuery.result} onChange={event => setAuditQuery({ q: auditSearch.trim(), result: event.target.value as AuditFilter, page: 1 })}>
            {auditFilters.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select></label>
          <button type="submit">검색</button>
        </form>
        {audit.data ? <>
          {audit.data.events.length ? <ul className="ops-audit-list">{audit.data.events.map(event => <li key={event.event_id}>
            <Sliders size={19}/><div><strong>{actionLabels[event.action] ?? event.action}</strong>
              <small>{event.username ? `@${event.username}` : event.user_id ?? "시스템"} · {date(event.created_at)}</small>
              {event.details && <p>{event.details}</p>}
            </div><span className="ops-pill" data-state={event.result}>{event.result === "allowed" ? "허용됨" : event.result === "denied" ? "거부됨" : event.result}</span>
          </li>)}</ul> : <p className="ops-state">조건에 맞는 감사 기록이 없습니다.</p>}
          <AdminPageControls data={audit.data} loading={audit.loading} onPage={page => setAuditQuery(current => ({ ...current, page }))} />
        </> : <QueryMessage loading={audit.loading} error={audit.error} empty="조건에 맞는 감사 기록이 없습니다." onRetry={refresh} />}
      </section>}

      {area === "security" && (status.data ? <AdminSecurity session={session} status={status.data} onUpdated={refresh}/>
        : <QueryMessage loading={status.loading} error={status.error} empty="관리자 보안을 불러올 수 없습니다." onRetry={refresh} />)}
    </main>
    {selectedUser && <AdminUserDialog user={selectedUser} session={session} status={status.data} onClose={() => setSelectedUser(null)}
      onUpdated={message => { setNotice(message); refresh(); }}/>}
  </div>;
}
