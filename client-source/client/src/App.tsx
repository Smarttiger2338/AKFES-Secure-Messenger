import { Fragment, useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LocalDesktopContext } from "./DesktopShell";
import { TrustedDevicePanel } from "./TrustedDevicePanel";
import { BrandMark } from "./BrandMark";
import { isAndroidApp, saveAndroidDocument } from "./android-runtime";
import { AndroidConnectionCard, useAndroidConnection } from "./AndroidConnection";
import { useAndroidBack } from "./android-navigation";
import { ArrowLeft, Check, DotsThree, MagnifyingGlass, Paperclip, PaperPlane, Phone, Reply, ShieldCheck, Sliders, UserCircle, UsersThree, VideoCamera, X } from "./Icons";
import {
  apiBase, apiIsConfigurable, productionApiConfigured, setApiBase, register, login, logout, refreshSession,
  createDeviceChallenge, listConversations, searchUsers, openDirect, acceptConversation, rejectConversation, getMessages, getUserKeys,
  updateConversationSettings,
  claimDevicePreKey, uploadPreKeys, sendMessageBatch, messageDeliveryStatus, websocketUrl, uploadEncryptedFile, discardEncryptedFile, registerSecretGate,
  downloadEncryptedFile, getDeviceStatus, getEnrollmentStatus, firstEnrollmentChallenge, startFirstEnrollment, rebindArduino,
  createArduinoChallenge, verifyArduinoChallenge,
  startArduinoPinProvisioning, commitArduinoPinProvisioning,
  getAdminStatus, getProfile,
  onUnauthorized, RequestTimeoutError, HttpResponseError, DeviceProofRequiredError,
} from "./api";
import type { DeviceEnvelope, EnrollmentMode } from "./api";
import { AdminPanel } from "./AdminPanel";
import { ProfilePanel } from "./ProfilePanel";
import { PeerProfileDialog } from "./PeerProfileDialog";
import { ProfileAvatar } from "./ProfileAvatar";
import { ShareHandle } from "./ShareHandle";
import { parseContactFragment } from "./contact-link";
import { ContactLinkNotice } from "./ContactLinkNotice";
import { SocialPanel } from "./SocialPanel";
import { ServerChannelList, WorkspaceRail } from "./CommunityWorkspace";
import { workspaceServers } from "./workspace-servers";
import { communityAuthors } from "./community-authors";
import { CallPanel } from "./CallPanel";
import { ensureWebArduinoPort, selectWebArduinoPort, webArduinoChallenge } from "./web-arduino";
import { createSecretPayload, ensureSecretGate, hasSecretGate, openSecretGate, openSecretPayload } from "./secret-gate";
import { coversParticipants, otherParticipants, verifiedSyncDevices, verifiedReceivingDevice } from "./device-sync";
import {
  ensureIdentity, ensureE2eeBundle, bindServerDevice, peerIdentityStatus, verifyPeerIdentity,
  hasRatchetSession, retireOutboundRatchetSession, encryptTextWithRatchet, decryptTextWithRatchet, decryptOwnSentRatchet,
  consumeLocalOneTimePrekey, encryptFileBytes, decryptFileBytes, bytesToBase64,
  arduinoChallenge, arduinoEnrollPin, arduinoFirmwareAvailable, listArduinoPorts, provisionLocalArduino, upgradeLocalArduinoKeypad, signDeviceProof, signSecretGate, verifySecretGate,
  isTauriRuntime, lockCryptoProfile, unlockCryptoProfile,
} from "./crypto";
import type { ArduinoKeypadConfig } from "./crypto";
import type { ChatMessage, Conversation, DeviceKey, FileMessageEnvelope, PeerIdentityStatus, Profile, Session, UserPublic, WireMessage } from "./types";
import { clearDraft, loadDraft, loadDraftReply, loadLastConversation, saveDraft, saveDraftReply, saveLastConversation } from "./ux-storage";
import { checkCompatibility } from "./compatibility";
import type { CompatibilityResult } from "./compatibility";
import { secureRandomId } from "./secure-id";
import { compareMessagePositions, receiptCoversMessage } from "./read-position";
import { useVisibleRead } from "./use-visible-read";
import { decodeReplyToken, decodeTextReply, encodeReplyToken, encodeTextReply, isReplyId, type ReplyReference } from "./message-reply";

import { calendarDayLabel, formatConversationTime, formatTime, withinAuthorRun } from "./conversation-time";

function roomDescription(room: Conversation) {
  if (room.type === "direct") return room.peer?.username ? `@${room.peer.username}` : "개인 대화";
  if (room.type === "channel") return room.server_name || "서버 채널";
  return room.members?.length ? `${room.members.length}명 그룹방` : "그룹방";
}

function RoomAvatar({ room, session, label, large = false }: {
  room: Conversation; session: Session; label: string; large?: boolean;
}) {
  const classes = large ? "avatar large" : "avatar";
  if (room.type === "direct" && room.peer) {
    return <ProfileAvatar className={classes} session={session} userId={room.peer.user_id} label={label}/>;
  }
  return <span aria-hidden="true" className={`${classes} room-avatar ${room.type}`}>
    {room.type === "channel" ? "#" : room.type === "group" ? <UsersThree size={23}/> : <UserCircle size={23}/>}
  </span>;
}

function ConversationHeading({ room, session, title, typing, onViewProfile }: {
  room: Conversation; session: Session; title: string; typing: boolean; onViewProfile: (id: string) => void;
}) {
  const description = room.type === "direct" ? roomDescription(room)
    : [roomDescription(room), room.type === "channel" && room.members?.length ? `${room.members.length}명` : null, "장치별 E2EE"].filter(Boolean).join(" · ");
  const heading = <>
    <RoomAvatar room={room} session={session} label={title} large/>
    <span className="chat-title"><strong>{room.type === "channel" ? `# ${title}` : title}</strong>
      <span className={typing ? "typing-label" : ""}>{typing ? "입력 중…" : description}</span>
    </span>
  </>;
  const peer = room.type === "direct" && room.request_status === "accepted" ? room.peer : null;
  return peer ? <button className="chat-peer-identity" type="button" aria-label="상대 프로필 보기"
    title="상대 프로필 보기" onClick={() => onViewProfile(peer.user_id)}>{heading}</button> : heading;
}

function sessionFromAuth(p:{user_id:string;username:string;device_id:string;session_token:string}):Session{return{userId:p.user_id,username:p.username,deviceId:p.device_id,token:p.session_token}}
function accessTokenExpiryMs(token:string):number|null{try{const part=token.split('.')[1];if(!part)return null;const normalized=part.replace(/-/g,'+').replace(/_/g,'/').padEnd(Math.ceil(part.length/4)*4,'=');const payload=JSON.parse(atob(normalized)) as {exp?:unknown};return typeof payload.exp==='number'&&Number.isFinite(payload.exp)?payload.exp*1000:null}catch{return null}}
function safeFileName(name:string){const cleaned=name.replace(/[\\/:*?"<>|\u0000-\u001f]/g,"_").trim();return cleaned.slice(0,180)||"encrypted-file"}
const LAST_USERNAME_KEY="akfes.last-username.v1";
const inboxFilters = [
  { id: "all", label: "전체" },
  { id: "groups", label: "그룹" },
  { id: "unread", label: "안 읽음" },
  { id: "archived", label: "보관함" },
] as const;

const registrationFields = ["username", "password", "invite"] as const;
type RegistrationField = typeof registrationFields[number];
const registrationHints: Record<RegistrationField, string> = {
  username: "영문·숫자와 점(.), 밑줄(_), 하이픈(-)을 사용할 수 있어요. 3~64자",
  password: "10~128자로 입력하세요.",
  invite: "이 서버의 운영자에게 받은 가입용 코드를 입력하세요.",
};
function registrationIssue(field: RegistrationField, value: string): string {
  if (field === "username") {
    const username = value.trim();
    if (!username) return "사용할 아이디를 입력하세요.";
    if (username.length < 3 || username.length > 64) return "아이디 길이를 3~64자로 맞춰 주세요.";
    if (!/^[A-Za-z0-9_.-]+$/.test(username)) return "아이디에는 영문·숫자와 점(.), 밑줄(_), 하이픈(-)만 사용할 수 있어요.";
  } else if (field === "password") {
    if (!value) return "사용할 비밀번호를 입력하세요.";
    const length = Array.from(value).length;
    if (length < 10 || length > 128) return "비밀번호 길이를 10~128자로 맞춰 주세요.";
    if (new TextEncoder().encode(value).length > 256) return "한글이나 이모지가 많아 비밀번호가 256바이트를 넘었어요. 조금 줄여 주세요.";
  } else {
    const length = Array.from(value.trim()).length;
    if (!length) return "운영자에게 받은 초대 코드를 입력하세요.";
    if (length < 16 || length > 256) return "초대 코드의 길이가 맞지 않아요. 받은 코드 전체를 복사해 붙여넣으세요.";
  }
  return "";
}
function loadLastUsername(){try{return localStorage.getItem(LAST_USERNAME_KEY)?.slice(0,64)??""}catch{return ""}}
function saveLastUsername(username:string,remember:boolean){try{if(remember)localStorage.setItem(LAST_USERNAME_KEY,username.trim().toLowerCase());else localStorage.removeItem(LAST_USERNAME_KEY)}catch{}}
function showSystemNotification(title:string,body:string){try{if("Notification" in window&&Notification.permission==="granted")new Notification(title,{body})}catch{/* OS/browser notification integration is optional */}}
function friendlyError(error:unknown){const message=String(error).replace(/^Error:\s*/,"");if(message.includes("additionalData")||message.includes("BufferSource"))return "브라우저 암호화 입력 형식이 맞지 않습니다. 페이지를 새로고침한 뒤 다시 시도하세요.";if(message.includes("Failed to fetch"))return "서버에 연결하지 못했습니다. 연결 상태를 확인한 뒤 다시 시도하세요.";if(message.length>220)return `${message.slice(0,220)}…`;return message}
function parseFileEnvelope(value: string): FileMessageEnvelope & { akfesReply?: unknown } {
  const file = JSON.parse(value) as Partial<FileMessageEnvelope> & { akfesReply?: unknown };
  if (file?.kind !== "file" || typeof file.fileId !== "string" || typeof file.fileName !== "string"
      || typeof file.fileKey !== "string" || typeof file.fileNonce !== "string"
      || typeof file.sha256 !== "string" || typeof file.size !== "number") throw new Error("파일 정보를 읽을 수 없습니다.");
  return { kind: "file", fileId: file.fileId, fileName: safeFileName(file.fileName),
    mimeType: typeof file.mimeType === "string" ? file.mimeType : "application/octet-stream", size: file.size,
    sha256: file.sha256, fileKey: file.fileKey, fileNonce: file.fileNonce, akfesReply: file.akfesReply };
}
type KeypadPreferences={columns:3|4;rowPins:string;columnPins:string;keymap:string;clearKey:string;confirmKey:string};

function messageKey(senderId: string, logicalId: string): string {
  return senderId.toLowerCase() + ":" + logicalId.toLowerCase();
}

function rowKey(message: WireMessage): string {
  return messageKey(message.sender_device_id, message.logical_message_id);
}

function canQuote(message: ChatMessage): boolean {
  return isReplyId(message.sender_device_id) && isReplyId(message.logical_message_id)
    && !message.decryptError && !message.secretLocked && (message.message_type === "text"
    || (message.message_type === "file" && Boolean(message.fileEnvelope)));
}

function ReplySummary({ author, message, id }: { author: string; message: ChatMessage; id?: string }) {
  const preview = message.fileEnvelope ? `파일 · ${message.fileEnvelope.fileName}` : message.plaintext;
  return <span className="reply-summary" id={id}><strong>{author}에게 답장</strong>
    <small>{Array.from(preview.slice(0, 280)).slice(0, 140).join("").replace(/\s+/g, " ")}</small></span>;
}
type DeliveryAttempt = {
  id: string;
  envelopes: DeviceEnvelope[];
  recipients: Map<string, { owner: string; identity: string; device: string | null }>;
  draft: string;
  replyKey: string | null;
  attachmentId: symbol | null;
  secret: boolean;
};
const FIRMWARE_SETUP_NOTICE = "새 Arduino를 설정하거나 키패드를 변경하려면 Windows에서 개인 펌웨어 폴더를 지정해야 합니다.";
const MAX_PENDING_DELIVERIES = 8;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
type DraftFile = { id: symbol; file: File; secret: boolean };
type DraftFiles = Map<string, DraftFile>;

function withoutDraftFiles(files: DraftFiles, remove: (id: string, entry: DraftFile) => boolean): DraftFiles {
  let updated = files;
  for (const [id, entry] of files) {
    if (!remove(id, entry)) continue;
    if (updated === files) updated = new Map(files);
    updated.delete(id);
  }
  return updated;
}

function attachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const mib = bytes >= 1024 * 1024;
  const value = bytes / (mib ? 1024 * 1024 : 1024);
  return `${value.toLocaleString("ko-KR", { maximumFractionDigits: 1 })} ${mib ? "MiB" : "KiB"}`;
}

function uncertainSendError(error: unknown): boolean {
  return error instanceof RequestTimeoutError || error instanceof TypeError || error instanceof SyntaxError
    || (error instanceof HttpResponseError && (error.status >= 500 || error.status === 408 || error.status === 409));
}

function confirmedSend(messages: WireMessage[], attempt: DeliveryAttempt, conversationId: string, senderDeviceId: string): WireMessage {
  const expected = new Map(attempt.envelopes.map(envelope => [envelope.recipient_device_id, envelope]));
  if (Array.isArray(messages) && messages.length === expected.size && messages.every(message => {
    const recipient = message?.recipient_device_id;
    const envelope = recipient ? expected.get(recipient) : undefined;
    if (!envelope || message.logical_message_id !== attempt.id || message.conversation_id !== conversationId
      || message.sender_device_id !== senderDeviceId || message.message_type !== envelope.message_type
      || message.ratchet_session_id !== envelope.ratchet_session_id || message.message_number !== envelope.message_number
      || message.ciphertext !== envelope.ciphertext || message.nonce !== envelope.nonce) return false;
    expected.delete(envelope.recipient_device_id);
    return true;
  })) return messages[0];
  throw new SyntaxError("서버가 전송 확인 정보를 반환하지 않았습니다.");
}

async function retireNewOutboundSessions(conversationId: string, envelopes: DeviceEnvelope[], session: Session) {
  for (const envelope of envelopes) {
    if (!envelope.ephemeral_public_key) continue;
    await retireOutboundRatchetSession({ username: session.username, conversationId, localDeviceId: session.deviceId,
      remoteDeviceId: envelope.recipient_device_id, sessionId: envelope.ratchet_session_id });
  }
}
const defaultKeypadPreferences:KeypadPreferences={columns:3,rowPins:"2,3,4,5",columnPins:"6,7,8",keymap:"123456789*0#",clearKey:"*",confirmKey:"#"};
function loadKeypadPreferences():KeypadPreferences{try{const saved=JSON.parse(localStorage.getItem("akfes.keypad.preferences.v1")||"null") as Partial<KeypadPreferences>|null;if(saved&&(saved.columns===3||saved.columns===4)&&typeof saved.rowPins==="string"&&typeof saved.columnPins==="string"&&typeof saved.keymap==="string"&&typeof saved.clearKey==="string"&&typeof saved.confirmKey==="string")return{columns:saved.columns,rowPins:saved.rowPins,columnPins:saved.columnPins,keymap:saved.keymap,clearKey:saved.clearKey,confirmKey:saved.confirmKey}}catch{}return defaultKeypadPreferences}

function readContactIntent(openedWhileSignedIn: boolean) {
  const hash = window.location.hash;
  const contact = parseContactFragment(hash);
  return contact ? {...contact, hash, openedWhileSignedIn} : null;
}

function App(){
  const desktop = isTauriRuntime() && !isAndroidApp;
  const deviceName = isAndroidApp ? "AKFES Android" : desktop ? "AKFES Desktop" : "AKFES Web";
  const localDesktop=useContext(LocalDesktopContext);
  const macKeyboard = localDesktop.local || (/^Mac/.test(navigator.platform) && navigator.maxTouchPoints < 2);
  const searchShortcut = macKeyboard ? "⌘K" : "Ctrl+K";
  const messageSearchShortcut = macKeyboard ? "⌘F" : "Ctrl+F";
  const [compatibility,setCompatibility]=useState<CompatibilityResult|null>(null);
  const [session, setRenderedSession] = useState<Session | null>(null);
  const activeSession = useRef<Session | null>(null); // Access tokens are intentionally memory-only.
  const sessionEpoch = useRef(0);
  const [draftFiles, setDraftFiles] = useState<DraftFiles>(() => new Map());
  const socialBusy=useRef(false);
  const pendingLogout = useRef<Promise<void> | null>(null);
  const setSession = useCallback((next: Session | null) => {
    const previous = activeSession.current;
    if (previous?.userId !== next?.userId || previous?.deviceId !== next?.deviceId) {
      sessionEpoch.current += 1;
      setDraftFiles(new Map());
    }
    activeSession.current = next;
    setRenderedSession(next);
  }, []);
  const androidConnection = useAndroidConnection(!session);
  const [privacyPreferences,setPrivacyPreferences]=useState<Pick<Profile,"share_typing_indicators">>({share_typing_indicators:true});
  const [authMode,setAuthMode]=useState<"login"|"register">("login");
  const [username,setUsername]=useState(()=>loadLastUsername());const [password,setPassword]=useState("");const [inviteCode,setInviteCode]=useState(localDesktop.inviteCode);
  const [checkedFields, setCheckedFields] = useState<Partial<Record<RegistrationField, boolean>>>({});
  const [registrationFeedback, setRegistrationFeedback] = useState("");
  const [rememberUsername,setRememberUsername]=useState(()=>Boolean(loadLastUsername()));const [showPassword,setShowPassword]=useState(false);
  const [serverUrl,setServerUrl]=useState(apiBase());const [busy,setBusy]=useState(false);const [notice,setNotice]=useState("");
  useEffect(()=>{if(!notice)return;const timer=window.setTimeout(()=>setNotice(current=>current===notice?"":current),6000);return()=>window.clearTimeout(timer)},[notice]);
  useEffect(()=>{let active=true;void checkCompatibility().then(result=>{if(active)setCompatibility(result)});return()=>{active=false}},[]);
  useEffect(()=>{const viewport=window.visualViewport;let frame=0;const apply=()=>{frame=0;document.documentElement.style.setProperty("--akfes-viewport-height",`${Math.round(viewport?.height??window.innerHeight)}px`)};const schedule=()=>{if(!frame)frame=requestAnimationFrame(apply)};apply();viewport?.addEventListener("resize",schedule);viewport?.addEventListener("scroll",schedule);window.addEventListener("resize",schedule);window.addEventListener("orientationchange",schedule);return()=>{if(frame)cancelAnimationFrame(frame);viewport?.removeEventListener("resize",schedule);viewport?.removeEventListener("scroll",schedule);window.removeEventListener("resize",schedule);window.removeEventListener("orientationchange",schedule);document.documentElement.style.removeProperty("--akfes-viewport-height")}},[]);
  const [arduinoSetupRequired,setArduinoSetupRequired]=useState(false);
  const [approvalPolicy, setApprovalPolicy] = useState(false);
  const [pendingLogin, setPendingLogin] = useState<{session: Session; code: string} | null>(null);
  const [registerBoardNow, setRegisterBoardNow] = useState(false);
  const [enrollmentMode, setEnrollmentMode] = useState<EnrollmentMode | null>(null);
  const [enrollmentRevision, setEnrollmentRevision] = useState(0);
  const [boardPassword, setBoardPassword] = useState("");
  const setupOperation = useRef(false);
  const [conversations,setConversations]=useState<Conversation[]>([]);const [selected,setSelected]=useState<Conversation|null>(null);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const lastServerChannels = useRef(new Map<string, string>());
  const newlyCreatedServer = useRef<string | null>(null);
  const [socialEntry, setSocialEntry] = useState<{
    section?: "groups" | "servers"; serverId?: string; action?: "create-channel";
  }>({});
  const [conversationView,setConversationView]=useState<(typeof inboxFilters)[number]["id"]>("all");const [sendState,setSendState]=useState<"idle"|"encrypting"|"uploading"|"sending"|"failed">("idle");
  const [deliveryAttempts, setDeliveryAttempts] = useState<Map<string, DeliveryAttempt>>(() => new Map());
  const [deliveryAction, setDeliveryAction] = useState<"check" | "retry" | null>(null);
  const [forgetDeliveryPrompt, setForgetDeliveryPrompt] = useState<string | null>(null);
  const deliveryOperation = useRef<symbol | null>(null);
  const [notificationPermission,setNotificationPermission]=useState<NotificationPermission>(()=>typeof Notification==="undefined"?"denied":Notification.permission);
  const [showMainMenu,setShowMainMenu]=useState(false);const [showChatMenu,setShowChatMenu]=useState(false);const [showMessageSearch,setShowMessageSearch]=useState(false);const [showComposerOptions,setShowComposerOptions]=useState(false);
  const [peerKeys,setPeerKeys]=useState<DeviceKey[]>([]);const [ownKeys,setOwnKeys]=useState<DeviceKey[]>([]);const [peerTrust,setPeerTrust]=useState<Record<string,PeerIdentityStatus>>({});
  const [peerKeyOwners,setPeerKeyOwners]=useState<Record<string,string>>({});
  const [peerLoadState,setPeerLoadState]=useState<"idle"|"loading"|"ready"|"error">("idle");
  const [peerLoadError,setPeerLoadError]=useState("");
  const selectedRequestRef=useRef(0);
  const selectedId = useRef<string | null>(null);
  const [keyConversationId, setKeyConversationId] = useState<string | null>(null);
  const listRequest = useRef(0);
  const olderRequest = useRef<symbol | null>(null);
  const historyPaged = useRef(false);
  const searchRequest = useRef<AbortController | null>(null);
  const conversationsRef=useRef<Conversation[]>([]);
  const wsRef=useRef<WebSocket|null>(null);const typingSentRef=useRef<string|null>(null);const typingLastSentRef=useRef(0);const typingStopTimerRef=useRef<number|undefined>();const peerTypingTimerRef=useRef<number|undefined>();const messageSyncTimerRef=useRef<number|undefined>();
  const messageListRef=useRef<HTMLDivElement|null>(null);const messageListNearBottomRef=useRef(true);const searchInputRef=useRef<HTMLInputElement|null>(null);const composerInputRef=useRef<HTMLTextAreaElement|null>(null);const restoredConversationRef=useRef(false);
  const [messages,setMessages]=useState<ChatMessage[]>([]);const [draft,setDraft]=useState("");
  const [draftReplyKey, setDraftReplyKey] = useState<string | null>(null);
  const [jumpTarget, setJumpTarget] = useState<{ conversation: string; messageId: string } | null>(null);
  const [messagesHasMore,setMessagesHasMore]=useState(false);const [loadingOlderMessages,setLoadingOlderMessages]=useState(false);
  const [peerTypingConversation,setPeerTypingConversation]=useState<string|null>(null);
  const [messageSearch,setMessageSearch]=useState("");
  const messageSearchField = useRef<HTMLInputElement>(null);
  const messageSearchTrigger = useRef<HTMLButtonElement>(null);
  const closeMessageSearch = useCallback(() => {
    setShowMessageSearch(false);
    setMessageSearch("");
    messageSearchTrigger.current?.focus({ preventScroll: true });
  }, []);
  const [secretSend,setSecretSend]=useState(false);const [secretAccessUntil,setSecretAccessUntil]=useState(0);
  const [secretGatePrivate,setSecretGatePrivate]=useState("");const [secretGatePublic,setSecretGatePublic]=useState("");
  const [secretPreview,setSecretPreview]=useState<{url:string;name:string;mime:string}|null>(null);
  const [search, setSearch] = useState("");
  const [contactIntent, setContactIntent] = useState(() => readContactIntent(false));
  const [returnRoomId, setReturnRoomId] = useState<string | null>(null);
  const directoryRevision = useRef(0);
  const [inboxLoadState, setInboxLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [openingPeer, setOpeningPeer] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<UserPublic[]>([]);
  const [userSearchState, setUserSearchState] = useState<"idle" | "loading" | "complete" | "error" | "limited" | "invalid">("idle");
  const [wsState,setWsState]=useState<"offline"|"connecting"|"online">("offline");
  const [wsRetryNonce,setWsRetryNonce]=useState(0);const [showJumpToLatest,setShowJumpToLatest]=useState(false);
  const [syncVersion,setSyncVersion]=useState(0);const [showDevices,setShowDevices]=useState(false);
  const [arduinoPort,setArduinoPort]=useState("");const [arduinoDetecting,setArduinoDetecting]=useState(false);const [arduinoBusy,setArduinoBusy]=useState(false);const [arduinoStatus,setArduinoStatus]=useState("미인증");
  const [keypadColumns,setKeypadColumns]=useState<3|4>(()=>loadKeypadPreferences().columns);const [keypadRowPins,setKeypadRowPins]=useState(()=>loadKeypadPreferences().rowPins);const [keypadColumnPins,setKeypadColumnPins]=useState(()=>loadKeypadPreferences().columnPins);
  const [keypadKeymap,setKeypadKeymap]=useState(()=>loadKeypadPreferences().keymap);const [keypadClearKey,setKeypadClearKey]=useState(()=>loadKeypadPreferences().clearKey);const [keypadConfirmKey,setKeypadConfirmKey]=useState(()=>loadKeypadPreferences().confirmKey);
  const [showArduino,setShowArduino]=useState(false);
  const boardDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = boardDialog.current;
    if (showArduino && dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, [showArduino]);
  const [firmwareAvailable, setFirmwareAvailable] = useState<boolean | null>(null);
  const [showPeerSecurity,setShowPeerSecurity]=useState(false);
  const [securityViewMode,setSecurityViewMode]=useState<"general"|"security">(()=>localStorage.getItem("akfes.protection.view")==="security"?"security":"general");
  const chooseSecurityView=(mode:"general"|"security")=>{setSecurityViewMode(mode);localStorage.setItem("akfes.protection.view",mode)};
  const [verification,setVerification]=useState<{key:DeviceKey;userId:string;safetyNumber:string}|null>(null);
  const [verificationInput,setVerificationInput]=useState("");
  const [verificationError,setVerificationError]=useState("");
  const endSession = useCallback((message: string) => {
    lockCryptoProfile();
    setSession(null);
    setAuthMode("login");
    setCheckedFields({});
    setRegistrationFeedback("");
    setUsername(loadLastUsername());
    setPassword("");
    setShowPassword(false);
    setInviteCode(localDesktop.inviteCode);
    socialBusy.current=false;
    selectedId.current = null;
    selectedRequestRef.current += 1;
    listRequest.current += 1;
    searchRequest.current?.abort();
    searchRequest.current = null;
    restoredConversationRef.current = false;
    setConversations([]);
    setWorkspaceId(null);
    setSocialEntry({});
    setConversationView("all");
    lastServerChannels.current.clear();
    newlyCreatedServer.current = null;
    setInboxLoadState("loading");
    setOpeningPeer(null);
    setSelected(null);
    setMessages([]);
    setKeyConversationId(null);
    setDraft("");
    setDraftReplyKey(null);
    setJumpTarget(null);
    setSearch("");
    setSearchResults([]);
    setContactIntent(null);
    setReturnRoomId(null);
    if (parseContactFragment(window.location.hash)) {
      history.replaceState(history.state, "", window.location.pathname + window.location.search);
    }
    setUserSearchState("idle");
    setShowMessageSearch(false);
    setMessageSearch("");
    setApprovalPolicy(false); setPendingLogin(null); setRegisterBoardNow(false);
    setBoardPassword("");
    setEnrollmentMode(null);
    setArduinoSetupRequired(false);
    setShowMainMenu(false);
    setShowChatMenu(false);
    setShowDevices(false);
    setShowArduino(false);
    setShowProfile(false);
    setShowSocial(false);
    setPeerProfileId(null);
    setBusy(false);
    setSendState("idle");
    deliveryOperation.current = null;
    setDeliveryAttempts(new Map());
    setDeliveryAction(null);
    setForgetDeliveryPrompt(null);
    setWsState("offline");
    setNotice(message);
  }, [setSession, localDesktop.inviteCode]);
  const expireSession = useCallback((token: string) => {
    if (activeSession.current?.token === token) endSession("세션이 만료되었거나 폐기되었습니다. 다시 로그인하세요.");
  }, [endSession]);
  useEffect(() => onUnauthorized(expireSession), [expireSession]);
  useEffect(()=>{
    if(!session){setPrivacyPreferences({share_typing_indicators:true});return}
    let active=true;
    const apply=(profile:Profile)=>{if(active)setPrivacyPreferences({share_typing_indicators:profile.share_typing_indicators})};
    void getProfile(session).then(apply).catch(()=>{});
    const onUpdate=(event:Event)=>{const profile=(event as CustomEvent<Profile>).detail;if(profile)apply(profile)};
    window.addEventListener("akfes:profile-updated",onUpdate);
    return()=>{active=false;window.removeEventListener("akfes:profile-updated",onUpdate)};
  },[session?.userId,session?.deviceId]);
  useEffect(()=>{
    if(!session)return;
    let stopped=false;let timer:number|undefined;
    const schedule=(delay:number)=>{if(!stopped)timer=window.setTimeout(renew,delay)};
    const renew=async()=>{try{const payload=await refreshSession(session);if(stopped)return;if(activeSession.current?.token!==session.token||payload.user_id!==session.userId||payload.device_id!==session.deviceId)return;setSession({...session,token:payload.session_token});setArduinoSetupRequired(Boolean(payload.arduino_setup_required));setApprovalPolicy(payload.arduino_device_approval === true)}catch(e){if(stopped)return;const expires=accessTokenExpiryMs(session.token);if(expires&&expires>Date.now()+90_000){setNotice(`세션 갱신을 잠시 후 다시 시도합니다: ${String(e)}`);schedule(60_000)}}};
    const expires=accessTokenExpiryMs(session.token);schedule(expires?Math.max(30_000,expires-Date.now()-5*60_000):10*60_000);
    return()=>{stopped=true;if(timer)clearTimeout(timer)};
  },[session,setSession]);
  const [verificationBusy,setVerificationBusy]=useState(false);
  useEffect(()=>{selectedRequestRef.current+=1;olderRequest.current=null;historyPaged.current=false;setLoadingOlderMessages(false);setKeyConversationId(null);setPeerKeys([]);setOwnKeys([]);setPeerTrust({});setPeerKeyOwners({});setPeerLoadState("idle");setPeerLoadError("");setMessages([]);setMessagesHasMore(false);setVerification(null);setShowPeerSecurity(false);setShowComposerOptions(false);setSecretAccessUntil(0);setSecretGatePrivate("");setSecretPreview(p=>{if(p)URL.revokeObjectURL(p.url);return null})},[selected?.conversation_id,session?.deviceId]);
  const [showProfile,setShowProfile]=useState(false);
  const [adminMode,setAdminMode]=useState(()=>window.location.pathname==="/admin");
  const [adminAccess,setAdminAccess]=useState<{ userId: string; deviceId: string; state: "allowed" | "denied" | "unavailable" } | null>(null);
  const [adminCheckRevision,setAdminCheckRevision]=useState(0);
  const adminAccessState = session && adminAccess?.userId === session.userId && adminAccess.deviceId === session.deviceId
    ? adminAccess.state : "checking";
  const isAdmin = adminAccessState === "allowed";
  const [peerProfileId, setPeerProfileId] = useState<string | null>(null);
  const [showSocial,setShowSocial]=useState(false);

  useAndroidBack(() => {
    if (pendingLogin) {
      if (!busy) leavePending("계정 비밀번호를 입력해 다시 로그인하세요.");
      return true;
    }
    if (document.querySelector(".call-overlay")) return true;
    if (verification) {
      if (!verificationBusy) setVerification(null);
      return true;
    }
    if (peerProfileId) { setPeerProfileId(null); return true; }
    if (showPeerSecurity) { setShowPeerSecurity(false); return true; }
    if (showProfile) { setShowProfile(false); return true; }
    if (showSocial) {
      const confirmation = document.querySelector<HTMLDialogElement>(".community-removal[open]");
      if (confirmation) confirmation.dispatchEvent(new Event("cancel", {cancelable: true}));
      else if (!socialBusy.current) setShowSocial(false);
      return true;
    }
    if (showArduino) { if (!arduinoBusy) setShowArduino(false); return true; }
    if (showDevices) {
      const dialog = document.querySelector<HTMLDialogElement>(".trusted-device-dialog[open]");
      dialog?.dispatchEvent(new Event("cancel", {cancelable: true}));
      return true;
    }
    if (adminMode) { history.replaceState(null, "", "/"); setAdminMode(false); return true; }
    if (showMainMenu || showChatMenu) { setShowMainMenu(false); setShowChatMenu(false); return true; }
    if (showMessageSearch) { closeMessageSearch(); return true; }
    if (busy) return true;
    if (selected) { chooseConversation(null); return true; }
    if (workspaceId) { setWorkspaceId(null); newlyCreatedServer.current = null; return true; }
    return false;
  });

  const refreshArduinoPorts=useCallback(async()=>{setArduinoDetecting(true);try{const found=await listArduinoPorts();const supported=found.filter(item=>item.supported);setArduinoPort(current=>supported.some(item=>item.port===current)?current:(supported.length===1?supported[0].port:""));if(found.length===0)setArduinoStatus("연결된 Arduino를 찾지 못했습니다.");else if(supported.length===0)setArduinoStatus("자동 업로드를 지원하는 Arduino를 찾지 못했습니다.");else if(supported.length===1)setArduinoStatus(`${supported[0].label} 자동 선택`);else setArduinoStatus("지원되는 Arduino가 여러 대입니다. 다른 Arduino를 분리한 뒤 다시 찾으세요.")}catch(e){setArduinoStatus(`Arduino 검색 실패: ${String(e)}`)}finally{setArduinoDetecting(false)}},[]);
  useEffect(() => {
    if (!showArduino) { setBoardPassword(""); setEnrollmentMode(null); return; }
    if (!session) return;
    let active = true;
    setEnrollmentMode(null);
    getEnrollmentStatus(session).then(result => {
      if (active) {
        setEnrollmentMode(result.mode);
        setArduinoSetupRequired(result.mode !== "configured");
      }
    }).catch(() => { if (active) setArduinoStatus("등록 상태를 확인하지 못했습니다. 다시 확인해 주세요."); });
    if (desktop) {
      arduinoFirmwareAvailable().then(
        available => { if (active) setFirmwareAvailable(available); },
        () => { if (active) setFirmwareAvailable(false); },
      );
    }
    return () => { active = false; };
  }, [desktop, showArduino, session?.token, enrollmentRevision]);
  useEffect(()=>{if(!secretAccessUntil)return;const remaining=Math.max(0,secretAccessUntil-Date.now());const timer=window.setTimeout(()=>{setSecretAccessUntil(0);setSecretGatePrivate("");setMessages(current=>current.map(m=>m.message_type==="secret_text"||m.message_type==="secret_file"?{...m,plaintext:"비밀 내용 · Arduino PIN 승인 후 열기",secretLocked:true,fileEnvelope:undefined}:m));setSecretPreview(p=>{if(p)URL.revokeObjectURL(p.url);return null});setNotice("비밀 내용 열람 시간이 만료되었습니다.")},remaining);return()=>clearTimeout(timer)},[secretAccessUntil]);
  useEffect(()=>{
    if(!secretAccessUntil&&!secretPreview)return;
    const lockSecretContent=(reason:string)=>{
      setSecretAccessUntil(0);setSecretGatePrivate("");
      setMessages(current=>current.map(m=>m.message_type==="secret_text"||m.message_type==="secret_file"?{...m,plaintext:"비밀 내용 · Arduino PIN 승인 후 열기",secretLocked:true,fileEnvelope:undefined}:m));
      setSecretPreview(p=>{if(p)URL.revokeObjectURL(p.url);return null});
      setNotice(reason);
    };
    const onVisibility=()=>{if(document.visibilityState!=="visible")lockSecretContent("화면이 숨겨져 비밀 내용을 즉시 잠갔습니다.")};
    const onBlur=()=>lockSecretContent("다른 창으로 전환되어 비밀 내용을 즉시 잠갔습니다.");
    const onBeforePrint=()=>lockSecretContent("보안 정책상 비밀 내용은 인쇄할 수 없습니다.");
    const blockSensitiveAction=(event:Event)=>{const target=event.target;if(target instanceof Element&&target.closest(".secret-content")){event.preventDefault();setNotice("비밀 내용은 복사·드래그·컨텍스트 메뉴를 사용할 수 없습니다.")}};
    document.addEventListener("visibilitychange",onVisibility);window.addEventListener("blur",onBlur);window.addEventListener("pagehide",onBlur);window.addEventListener("beforeprint",onBeforePrint);
    document.addEventListener("copy",blockSensitiveAction);document.addEventListener("cut",blockSensitiveAction);document.addEventListener("contextmenu",blockSensitiveAction);document.addEventListener("dragstart",blockSensitiveAction);
    return()=>{document.removeEventListener("visibilitychange",onVisibility);window.removeEventListener("blur",onBlur);window.removeEventListener("pagehide",onBlur);window.removeEventListener("beforeprint",onBeforePrint);document.removeEventListener("copy",blockSensitiveAction);document.removeEventListener("cut",blockSensitiveAction);document.removeEventListener("contextmenu",blockSensitiveAction);document.removeEventListener("dragstart",blockSensitiveAction)};
  },[secretAccessUntil,secretPreview]);
  useEffect(()=>{try{localStorage.setItem("akfes.keypad.preferences.v1",JSON.stringify({columns:keypadColumns,rowPins:keypadRowPins,columnPins:keypadColumnPins,keymap:keypadKeymap,clearKey:keypadClearKey,confirmKey:keypadConfirmKey}))}catch{}},[keypadColumns,keypadRowPins,keypadColumnPins,keypadKeymap,keypadClearKey,keypadConfirmKey]);
  useEffect(() => {
    if (!session) { setAdminAccess(null); return; }
    const controller = new AbortController();
    const setAccess = (state: "allowed" | "denied" | "unavailable") => {
      if (controller.signal.aborted) return;
      setAdminAccess(current => state === "unavailable" && current?.userId === session.userId && current.deviceId === session.deviceId
        ? current : { userId: session.userId, deviceId: session.deviceId, state });
    };
    void getAdminStatus(session, controller.signal).then(status => setAccess(status.is_admin ? "allowed" : "denied"), error => {
      setAccess(error instanceof HttpResponseError && error.status === 403 ? "denied" : "unavailable");
    });
    return () => controller.abort();
  }, [session, adminCheckRevision]);

  const securePeerKeys=useMemo(()=>peerKeys.filter(k=>Boolean(k.device_public_key&&k.device_key_signature&&k.signed_prekey)),[peerKeys]);
  const keysMatchConversation = selected !== null && selected.conversation_id === keyConversationId;
  const remoteUsers=useMemo(()=>selected&&session?otherParticipants(selected,session.userId):[],[selected,session]);
  const rosterCovered=keysMatchConversation && coversParticipants(remoteUsers,peerKeys,peerKeyOwners);
  const allPeerDevicesVerified=rosterCovered && !peerLoadError && peerLoadState==="ready" && securePeerKeys.length>0 && securePeerKeys.every(k=>peerTrust[k.device_id]?.status==="verified") && securePeerKeys.length===peerKeys.length;
  // A background refresh must not freeze an already established ordinary chat.
  // Keep using the pinned, unchanged bundle while it is being revalidated; an
  // actual refresh error or identity change still fails closed.  Secret chat
  // and calls continue to require the fully refreshed `allPeerDevicesVerified`.
  const peerKeysStable=rosterCovered && !peerLoadError && (peerLoadState==="ready"||peerLoadState==="loading") && securePeerKeys.length>0 && securePeerKeys.length===peerKeys.length && securePeerKeys.every(k=>peerTrust[k.device_id]?.status==="verified");
  const conversationAccepted=selected?.request_status==="accepted";
  const fileDraft = selected && draftFiles.get(selected.conversation_id);
  const selectedAttachment = conversationAccepted && fileDraft?.secret === secretSend ? fileDraft : null;
  const selectedFile = selectedAttachment?.file ?? null;
  const pendingDelivery = selected ? deliveryAttempts.get(selected.conversation_id) : undefined;
  const attachmentTooLarge = Boolean(selectedFile && selectedFile.size > MAX_ATTACHMENT_BYTES);
  const attachmentLocked = busy || Boolean(pendingDelivery) || !conversationAccepted;
  const searchHandle = search.trim().replace(/^@/, "");
  const deferredConversationSearch = useDeferredValue(searchHandle.toLocaleLowerCase());
  const servers = useMemo(() => workspaceServers(conversations, session?.userId), [conversations, session?.userId]);
  const activeServer = servers.find(server => server.server_id === workspaceId);
  const unreadByServer = useMemo(() => new Map(servers.map(server => [server.server_id,
    server.channels.reduce((total, room) => total + (room.muted ? 0 : room.unread_count || 0), 0)])), [servers]);
  const visibleConversations = useMemo(() => conversations.filter(room => {
    if (conversationView === "archived" ? !room.archived : room.archived) return false;
    if (conversationView === "groups" && room.type !== "group") return false;
    if (conversationView === "unread" && !(room.unread_count > 0)) return false;
    if (!deferredConversationSearch) return true;
    const label = room.type === "direct" ? `${room.peer?.nickname ?? ""} ${room.peer?.username ?? ""}`
      : `${room.title ?? ""} ${room.server_name ?? ""} ${room.type}`;
    return label.toLocaleLowerCase().includes(deferredConversationSearch);
  }).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
    || (b.last_message?.created_at ?? "").localeCompare(a.last_message?.created_at ?? "")),
  [conversations, conversationView, deferredConversationSearch]);
  const totalUnread=useMemo(()=>conversations.reduce((sum,c)=>sum+(c.unread_count||0),0),[conversations]);
  const roomMessages = useMemo(() => messages.filter(message => message.conversation_id === selected?.conversation_id),
    [messages, selected?.conversation_id]);
  const streamAuthors = useMemo(() => {
    if (!selected || selected.type === "direct" || !session) return null;
    const keysBelongToRoom = keyConversationId === selected.conversation_id;
    return communityAuthors(selected.members ?? [], session, keysBelongToRoom ? ownKeys : [], keysBelongToRoom ? peerKeyOwners : {});
  }, [selected, session, keyConversationId, ownKeys, peerKeyOwners]);
  const messageQuery = showMessageSearch ? messageSearch.trim().toLocaleLowerCase() : "";
  const visibleMessages = useMemo(() => messageQuery ? roomMessages.filter(message => !message.secretLocked && !message.decryptError
    && (message.plaintext.toLocaleLowerCase().includes(messageQuery)
      || message.fileEnvelope?.fileName.toLocaleLowerCase().includes(messageQuery))) : roomMessages, [messageQuery, roomMessages]);
  const replySources = useMemo(() => {
    // Re-evaluate old decrypted pages against the current approved device list.
    // A rotation can happen before the next page of history replaces a cached bubble.
    const senders = new Set<string>();
    if (session) senders.add(session.deviceId.toLowerCase());
    if (keysMatchConversation && !peerLoadError && (peerLoadState === "ready" || peerLoadState === "loading")) {
      for (const key of [...peerKeys, ...ownKeys]) {
        if (key.device_public_key && key.device_key_signature && peerTrust[key.device_id]?.status === "verified") {
          senders.add(key.device_id.toLowerCase());
        }
      }
    }
    const sources = new Map<string, ChatMessage | null>();
    for (const message of messages) {
      if (message.conversation_id === selected?.conversation_id) {
        sources.set(rowKey(message), canQuote(message) && senders.has(message.sender_device_id.toLowerCase()) ? message : null);
      }
    }
    return sources;
  }, [messages, selected?.conversation_id, session?.deviceId, keysMatchConversation, peerLoadState,
    peerLoadError, peerKeys, ownKeys, peerTrust]);
  const draftReplySource = draftReplyKey ? replySources.get(draftReplyKey) : undefined;
  const lastOutgoingLogicalId=useMemo(()=>[...visibleMessages].reverse().find(m=>m.sender_device_id===session?.deviceId||ownKeys.some(k=>k.device_id===m.sender_device_id))?.logical_message_id??null,[visibleMessages,session?.deviceId,ownKeys]);
  const peerIsTyping=Boolean(selected&&peerTypingConversation===selected.conversation_id);
  const conversationTitle=selected?(selected.type==="direct"?(selected.peer?.nickname||selected.peer?.username||"대화"):(selected.title||"그룹")):"";
  useEffect(()=>{conversationsRef.current=conversations},[conversations]);
  const updateMessageScrollState = useCallback(() => {
    const pane = messageListRef.current;
    if (!pane) return;
    const atBottom = pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 4;
    messageListNearBottomRef.current = atBottom;
    setShowJumpToLatest(!atBottom);
  }, []);
  const scrollToLatest = useCallback((behavior: ScrollBehavior = "auto") => {
    const pane = messageListRef.current;
    if (pane) pane.scrollTo({ top: pane.scrollHeight, behavior });
  }, []);
  useLayoutEffect(() => {
    messageListNearBottomRef.current = true;
    setShowJumpToLatest(false);
  }, [selected?.conversation_id]);
  useLayoutEffect(() => {
    if (messageListNearBottomRef.current && !showMessageSearch) scrollToLatest("instant");
  }, [selected?.conversation_id, visibleMessages, peerIsTyping, showMessageSearch, scrollToLatest]);
  useLayoutEffect(() => {
    const pane = messageListRef.current;
    if (!pane || showMessageSearch) return;
    // The composer and protection notices can resize after history arrives.
    const observer = new ResizeObserver(() => {
      if (messageListNearBottomRef.current) scrollToLatest("instant");
      updateMessageScrollState();
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [selected?.conversation_id, adminMode, showMessageSearch, scrollToLatest, updateMessageScrollState]);
  useEffect(()=>{if(selected&&conversationAccepted&&!window.matchMedia("(max-width: 700px)").matches)requestAnimationFrame(()=>composerInputRef.current?.focus())},[selected?.conversation_id,conversationAccepted]);
  useLayoutEffect(() => {
    const input = composerInputRef.current;
    if (!input) return;
    const resize = () => {
      input.style.height = "auto";
      const borderHeight = input.offsetHeight - input.clientHeight;
      input.style.height = `${input.scrollHeight + borderHeight}px`;
    };
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [draft, selected?.conversation_id]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || adminMode
        || document.querySelector('dialog[open], [role="dialog"], .modal-backdrop, .call-overlay')) return;
      const modifier = event.ctrlKey || event.metaKey;
      if (modifier && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setWorkspaceId(null);
        newlyCreatedServer.current = null;
        if (window.matchMedia("(max-width: 700px)").matches) chooseConversation(null);
        requestAnimationFrame(() => searchInputRef.current?.focus());
      } else if (modifier && event.key.toLowerCase() === "f" && selected) {
        event.preventDefault();
        setShowMessageSearch(true);
        messageSearchField.current?.focus();
        messageSearchField.current?.select();
      } else if (event.key === "Escape") {
        if (showChatMenu || showMainMenu || showComposerOptions) {
          setShowChatMenu(false); setShowMainMenu(false); setShowComposerOptions(false);
        } else if (showMessageSearch) closeMessageSearch();
        else if (selected && window.matchMedia("(max-width: 700px)").matches) chooseConversation(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected, showMessageSearch, showChatMenu, showMainMenu, showComposerOptions, adminMode, closeMessageSearch]);

  const syncLocalPrekeys=useCallback(async(s:Session)=>{const b=await ensureE2eeBundle(s.username);await uploadPreKeys(s,s.deviceId,[{key_id:b.signedPrekeyId,public_key:b.signedPrekeyPublicKey,signature:b.signedPrekeySignature,kind:"signed"},...b.oneTimePrekeys.map(k=>({key_id:k.key_id,public_key:k.public_key,kind:"one_time" as const}))])},[]);
  const chooseConversation = useCallback((next: Conversation | null) => {
    if (next) {
      setReturnRoomId(null);
      newlyCreatedServer.current = null;
      if (next.type === "channel" && next.server_id) {
        lastServerChannels.current.set(next.server_id, next.conversation_id);
      } else {
        setWorkspaceId(null);
      }
    }
    const currentSession = activeSession.current;
    const nextId = next?.conversation_id ?? null;
    restoredConversationRef.current = true;
    const previousId = selectedId.current;
    if (nextId !== previousId) {
      selectedId.current = nextId;
      selectedRequestRef.current += 1;
      olderRequest.current = null;
      historyPaged.current = false;
      setLoadingOlderMessages(false);
      setDraft(currentSession && nextId ? loadDraft(currentSession.userId, nextId) : "");
      setDraftReplyKey(currentSession && nextId ? loadDraftReply(currentSession.userId, nextId) : null);
      setJumpTarget(null);
      if (previousId) setDraftFiles(files => withoutDraftFiles(files, (id, entry) => id === previousId && entry.secret));
      setSecretSend(false);
      setMessageSearch("");
      setShowMessageSearch(false);
      setShowChatMenu(false);
      setSendState("idle");
      setForgetDeliveryPrompt(null);
    }
    if (currentSession) saveLastConversation(currentSession.userId, nextId);
    setSelected(next);
  }, []);

  function openSocial(section?: "groups" | "servers", serverId?: string, action?: "create-channel") {
    setSocialEntry({section, serverId, action});
    setShowSocial(true);
    setShowMainMenu(false);
  }

  function enterServer(serverId: string, channels: Conversation[]) {
    setShowMainMenu(false);
    setWorkspaceId(serverId);
    newlyCreatedServer.current = null;
    const previous = lastServerChannels.current.get(serverId);
    const target = channels.find(room => room.conversation_id === previous)
      ?? channels.find(room => !room.archived) ?? channels[0];
    chooseConversation(window.matchMedia("(max-width: 700px)").matches ? null : target ?? null);
  }

  const changeSearch = useCallback((value: string) => {
    directoryRevision.current++;
    searchRequest.current?.abort();
    searchRequest.current = null;
    setSearch(value);
    setSearchResults([]);
    setUserSearchState("idle");
  }, []);

  useEffect(() => {
    const readLink = () => setContactIntent(readContactIntent(activeSession.current !== null));
    window.addEventListener("hashchange", readLink);
    return () => window.removeEventListener("hashchange", readLink);
  }, []);

  const clearContactLink = useCallback(() => {
    if (contactIntent && window.location.hash === contactIntent.hash) {
      history.replaceState(history.state, "", window.location.pathname + window.location.search);
      setContactIntent(null);
    }
  }, [contactIntent]);

  const contactHandle = contactIntent?.kind === "contact" ? contactIntent.handle : undefined;
  const contactKind = contactHandle && contactHandle === session?.username.toLowerCase() ? "self"
    : contactHandle && selected?.type === "direct" && selected.peer?.username?.toLowerCase() === contactHandle ? "current"
    : contactIntent?.kind;
  const showContactSearch = useCallback((focus: boolean) => {
    if (!contactHandle || !contactIntent || contactIntent.hash !== window.location.hash) return;
    if (selectedId.current) {
      setReturnRoomId(selectedId.current);
      chooseConversation(null);
    } else {
      // Leave the last saved room intact when a new tab opens directly into a lookup.
      restoredConversationRef.current = true;
    }
    setWorkspaceId(null);
    newlyCreatedServer.current = null;
    changeSearch("@" + contactHandle);
    setConversationView("all");
    clearContactLink();
    if (focus) requestAnimationFrame(() => searchInputRef.current?.focus());
  }, [contactHandle, contactIntent, changeSearch, chooseConversation, clearContactLink]);

  useEffect(() => {
    if (contactKind === "contact" && session && !adminMode
        && !contactIntent?.openedWhileSignedIn && !selectedId.current) showContactSearch(false);
  }, [contactKind, contactIntent, session, adminMode, showContactSearch]);

  const discardRoomDrafts = useCallback((userId: string, removed: Set<string>) => {
    if (!removed.size) return;
    for (const id of removed) {
      clearDraft(userId, id);
      saveDraftReply(userId, id, null);
    }
    if (selectedId.current && removed.has(selectedId.current)) {
      setDraft("");
      setDraftReplyKey(null);
      setSecretSend(false);
    }
    setDraftFiles(files => withoutDraftFiles(files, id => removed.has(id)));
    setDeliveryAttempts(attempts => new Map([...attempts].filter(([id]) => !removed.has(id))));
  }, []);

  const refreshConversations = useCallback(async () => {
    if (!session || activeSession.current?.token !== session.token) return;
    const requestId = ++listRequest.current;
    const isCurrent = () => requestId === listRequest.current && activeSession.current?.token === session.token;
    try {
      const next = await listConversations(session);
      if (!isCurrent()) return;
      setConversations(next);
      const acceptedRooms = new Set(next.filter(room => room.request_status === "accepted").map(room => room.conversation_id));
      const removed = conversationsRef.current.filter(room => room.request_status === "accepted" && !acceptedRooms.has(room.conversation_id));
      discardRoomDrafts(session.userId, new Set(removed.map(room => room.conversation_id)));
      setInboxLoadState("ready");
      const hasServer = (id: string) => next.some(room => room.server_id === id && room.type === "channel"
        && room.request_status === "accepted" && room.members?.some(person => person.user_id === session.userId));
      setWorkspaceId(id => id && !hasServer(id) ? null : id);
      const createdId = newlyCreatedServer.current;
      if (createdId) {
        newlyCreatedServer.current = null;
        const created = workspaceServers(next, session.userId).find(server => server.server_id === createdId);
        if (created && !window.matchMedia("(max-width: 700px)").matches) chooseConversation(created.channels[0]);
      }
      const currentId = selectedId.current;
      if (currentId) {
        const current = next.find(item => item.conversation_id === currentId);
        if (current) setSelected(current);
        else chooseConversation(null);
      } else if (!restoredConversationRef.current) {
        const previous = loadLastConversation(session.userId);
        chooseConversation(next.find(item => item.conversation_id === previous) ?? null);
      }
    } catch (error) {
      if (isCurrent()) {
        setInboxLoadState("error");
        setNotice(`대화 목록 오류: ${friendlyError(error)}`);
      }
    }
  }, [session, chooseConversation, discardRoomDrafts]);
  useEffect(()=>{void refreshConversations()},[refreshConversations]);

  const decryptWireMessages=useCallback(async(wire:WireMessage[],conversationId:string,s:Session,keys:DeviceKey[],own:DeviceKey[],trust:Record<string,PeerIdentityStatus>,starts:WireMessage[]=[])=>{
    const out:ChatMessage[]=[];let prekeysChanged=false;
    const visibleIds=new Set(wire.map(m=>m.message_id));
    for(const m of [...starts.filter(m=>!visibleIds.has(m.message_id)),...wire]){
      let plaintext="";let decryptError=false;let fileEnvelope:FileMessageEnvelope|undefined;
      let replyTo: ReplyReference | undefined;
      try{
        if(m.e2ee_version!==4||m.message_number==null||!m.ratchet_session_id)throw new Error("이전/알 수 없는 E2EE 프로토콜은 자동 복호화하지 않습니다.");
        if(m.sender_device_id===s.deviceId){
          if(!m.recipient_device_id)throw new Error("수신 장치 메타데이터 없음");
          plaintext=await decryptOwnSentRatchet({username:s.username,ciphertext:m.ciphertext,nonce:m.nonce,conversationId,localDeviceId:s.deviceId,remoteDeviceId:m.recipient_device_id,senderMessageNumber:m.message_number,ratchetSessionId:m.ratchet_session_id,logicalMessageId:m.logical_message_id,messageType:m.message_type});
        }else{
          const key=verifiedReceivingDevice(keys,own,trust,m.sender_device_id);
          plaintext=await decryptTextWithRatchet({username:s.username,ciphertext:m.ciphertext,nonce:m.nonce,senderDevicePublicKey:key.device_public_key,signedPrekeyId:m.signed_prekey_id??0,oneTimePrekeyId:m.one_time_prekey_id,ephemeralPublicKey:m.ephemeral_public_key,ratchetSessionId:m.ratchet_session_id,conversationId,localDeviceId:s.deviceId,remoteDeviceId:m.sender_device_id,senderMessageNumber:m.message_number,logicalMessageId:m.logical_message_id,messageType:m.message_type});
          if(m.one_time_prekey_id!=null){try{await consumeLocalOneTimePrekey(s.username,m.one_time_prekey_id);prekeysChanged=true}catch{/* already consumed or next login retries replenishment */}}
        }
        if(m.message_type==="secret_text"||m.message_type==="secret_file"){
          if(!secretGatePrivate||secretAccessUntil<=Date.now()){if(visibleIds.has(m.message_id))out.push({...m,plaintext:"비밀 내용 · Arduino PIN 승인 후 열기",secretLocked:true});continue}
          const payload=JSON.parse(plaintext);plaintext=await openSecretPayload(payload,secretGatePrivate,`AKFES-SECRET:${conversationId}:${m.logical_message_id}:${m.recipient_device_id}`,m.sender_device_id===s.deviceId)
        }
        if (m.message_type === "file" || m.message_type === "secret_file") {
          const { akfesReply, ...file } = parseFileEnvelope(plaintext);
          fileEnvelope = file;
          plaintext = file.fileName;
          if (m.message_type === "file") replyTo = decodeReplyToken(akfesReply, m.logical_message_id);
        } else if (m.message_type === "text") {
          const decoded = decodeTextReply(plaintext, m.logical_message_id);
          plaintext = decoded.body;
          replyTo = decoded.replyTo;
        }
      }catch(e){decryptError=true;plaintext=`복호화할 수 없음 · ${friendlyError(e)}`}
      if(visibleIds.has(m.message_id))out.push({...m,plaintext,decryptError,fileEnvelope,replyTo});
    }
    if(prekeysChanged)try{await syncLocalPrekeys(s)}catch{/* next login retries replenishment */}
    return out;
  },[secretAccessUntil,secretGatePrivate,syncLocalPrekeys]);

  const historyRoomId = selected?.conversation_id;
  // The list endpoint returns fresh objects even for a read receipt or a mute toggle.
  // Only the participant fields used by this request should invalidate room history.
  const historyParticipants = useMemo(() => JSON.stringify(remoteUsers.map(member => [member.user_id, member.username])), [remoteUsers]);
  useEffect(() => {
    const requestId=++selectedRequestRef.current;
    if(!session||!historyRoomId)return;
    if(!conversationAccepted){setKeyConversationId(null);setPeerKeys([]);setOwnKeys([]);setPeerTrust({});setMessages([]);setPeerLoadState("idle");return}
    const conversationId=historyRoomId;
    setPeerLoadState("loading");
    async function loadSelected(session: Session) {
      try{
        const [remoteKeyResults,ownKeyResult]=await Promise.all([
          Promise.allSettled(remoteUsers.map(async member=>({userId:member.user_id,keys:await getUserKeys(member.user_id,session)}))),
          Promise.allSettled([getUserKeys(session.userId,session)]),
        ]);
        const keyGroups=remoteKeyResults.flatMap(result=>result.status==="fulfilled"?[result.value]:[]);
        const unavailableMembers=remoteKeyResults.flatMap((result,index)=>result.status==="rejected"||!result.value.keys.length?[`@${remoteUsers[index].username}`]:[]);
        const own=ownKeyResult[0]?.status==="fulfilled"?ownKeyResult[0].value:[];
        const keys=keyGroups.flatMap(group=>group.keys);const allDeviceIds=[...keys,...own].map(key=>key.device_id);if(new Set(allDeviceIds).size!==allDeviceIds.length)throw new Error("서버 장치 목록에 중복 ID가 있어 안전하게 처리할 수 없습니다.");const owners=Object.fromEntries([...keyGroups.flatMap(group=>group.keys.map(key=>[key.device_id,group.userId])),...own.map(key=>[key.device_id,session.userId])]);
        if(requestId!==selectedRequestRef.current)return;
        const trust:Record<string,PeerIdentityStatus>={};
        for(const key of [...keys,...own.filter(k=>k.device_id!==session.deviceId)]){try{trust[key.device_id]=await peerIdentityStatus(session.username,owners[key.device_id],key)}catch(e){trust[key.device_id]={status:"changed",safetyNumber:"",pinnedIdentityPublicKey:null};setNotice(`참여자 장치 키 검증 실패: ${String(e)}`)}}
        if(requestId!==selectedRequestRef.current)return;
        setKeyConversationId(conversationId);setPeerKeys(keys);setOwnKeys(own);setPeerTrust(trust);setPeerKeyOwners(owners);
        const partialErrors=[...(unavailableMembers.length?[`${unavailableMembers.join(", ")} 장치 키를 불러오지 못했습니다.`]:[]),...(own.length===0?["현재 계정의 다른 장치 키를 불러오지 못했습니다."]:[])];
        setPeerLoadError(partialErrors.join(" "));
        const page=await getMessages(conversationId,session,{limit:50});
        if(requestId!==selectedRequestRef.current)return;
        const out=await decryptWireMessages(page.messages,conversationId,session,keys,own,trust,page.session_starts);
        if(requestId!==selectedRequestRef.current)return;
        setMessages(current=>{const merged=new Map(current.filter(message=>message.conversation_id===conversationId).map(message=>[rowKey(message),message]));for(const message of out)merged.set(rowKey(message),message);return[...merged.values()].sort((a,b)=>compareMessagePositions(a.created_at??"",a.logical_message_id,b.created_at??"",b.logical_message_id))});if(!historyPaged.current)setMessagesHasMore(page.has_more);setPeerLoadState("ready");
        if(partialErrors.length)setNotice(`대화 기록은 열었지만 일부 장치가 전송 준비되지 않았습니다: ${partialErrors.join(" ")}`);
      }catch(e){if(requestId===selectedRequestRef.current){const message=String(e);setPeerLoadState("error");setPeerLoadError(message);setNotice(`대화 보안 동기화 실패: ${message}`)}}
    }
    void loadSelected(session);
  },[session,historyRoomId,conversationAccepted,historyParticipants,decryptWireMessages,syncVersion]);
  async function loadOlderMessages(){
    const conversationId = selected?.conversation_id;
    const before = messages.find(message => message.conversation_id === conversationId)?.message_id;
    if (!session || !conversationId || !before || olderRequest.current || !messagesHasMore || peerLoadState !== "ready") return;
    const requestId = selectedRequestRef.current;
    const operation = Symbol();
    olderRequest.current = operation;
    setLoadingOlderMessages(true);
    try{
      const page=await getMessages(conversationId,session,{limit:50,before});
      if(requestId!==selectedRequestRef.current || selectedId.current !== conversationId)return;
      const older=await decryptWireMessages(page.messages,conversationId,session,peerKeys,ownKeys,peerTrust,page.session_starts);
      if(requestId!==selectedRequestRef.current || selectedId.current !== conversationId)return;
      setMessages(current=>{const ids=new Set(current.map(rowKey));return[...older.filter(message=>!ids.has(rowKey(message))),...current]});
      historyPaged.current = true;
      setMessagesHasMore(page.has_more);
    } catch (error) {
      if (requestId === selectedRequestRef.current) setNotice(`이전 메시지를 불러오지 못했습니다: ${friendlyError(error)}`);
    } finally {
      if (olderRequest.current === operation) {
        olderRequest.current = null;
        setLoadingOlderMessages(false);
      }
    }
  }
  const readingConversation = conversationAccepted && Boolean(selected?.unread_count)
    && !adminMode && !showMessageSearch && !messageSearch && !showPeerSecurity && !verification
    && !showDevices && !showArduino && !showProfile && !showSocial && !peerProfileId && !secretPreview;
  useVisibleRead(messageListRef, session, selected?.conversation_id, readingConversation,
    selected?.supports_read_marker === true, visibleMessages, refreshConversations);

  useEffect(()=>{
    if(!session)return;let socket:WebSocket|null=null;let retry:number|undefined;let heartbeat:number|undefined;let stopped=false;let attempt=0;
    const pendingRooms = new Set<string>();
    let syncAllRooms = false;
    const scheduleMessageSync = (conversationId?: string) => {
      if (conversationId) pendingRooms.add(conversationId);
      else syncAllRooms = true;
      if (messageSyncTimerRef.current !== undefined) return;
      messageSyncTimerRef.current = window.setTimeout(() => {
        messageSyncTimerRef.current = undefined;
        const activeRoom = selectedId.current;
        if (activeRoom && (syncAllRooms || pendingRooms.has(activeRoom))) setSyncVersion(value => value + 1);
        pendingRooms.clear();
        syncAllRooms = false;
        void refreshConversations();
      }, 120);
    };
    const connect=()=>{if(stopped)return;setWsState("connecting");const connection=new WebSocket(websocketUrl(session));socket=connection;wsRef.current=connection;
      connection.onopen=()=>{if(!stopped&&wsRef.current===connection)connection.send(JSON.stringify({type:"auth",token:session.token}))};
      connection.onmessage=e=>{if(stopped||wsRef.current!==connection)return;try{const d=JSON.parse(e.data) as {type?:string;device_id?:string;conversation_id?:string;server_id?:string;removed?:boolean;user_id?:string;reader_user_id?:string;read_at?:string;expires_in_ms?:number};if(d.type==="ready"){const reconnected=attempt>0||wsRetryNonce>0;attempt=0;setWsState("online");if(reconnected){scheduleMessageSync();window.dispatchEvent(new Event("akfes:friendship-changed"));window.dispatchEvent(new Event("akfes:community-changed"))}if(heartbeat)clearInterval(heartbeat);heartbeat=window.setInterval(()=>socket?.readyState===WebSocket.OPEN&&socket.send(JSON.stringify({type:"ping"})),25000)}if(d.type==="community_changed" && d.server_id){
        if(d.removed){
          const removed=new Set(conversationsRef.current.filter(room=>room.server_id===d.server_id).map(room=>room.conversation_id));
          discardRoomDrafts(session.userId, removed);
          if(removed.has(selectedId.current??""))chooseConversation(null);
          setWorkspaceId(id => id === d.server_id ? null : id);
          if (newlyCreatedServer.current === d.server_id) newlyCreatedServer.current = null;
          lastServerChannels.current.delete(d.server_id);
          setConversations(rooms=>rooms.filter(room=>room.server_id!==d.server_id));
        }
        window.dispatchEvent(new CustomEvent("akfes:community-changed",{detail:{serverId:d.server_id}}));void refreshConversations();
      }
      if(d.type==="friendship_changed") window.dispatchEvent(new Event("akfes:friendship-changed"));if(d.type==="conversation_request"||d.type==="conversation_accepted"){void refreshConversations();if(d.type==="conversation_request"&&document.hidden)showSystemNotification("AKFES 대화 요청","새 대화 요청이 도착했습니다.")}if(d.type==="new_message"){scheduleMessageSync(d.conversation_id);const conversation=conversationsRef.current.find(c=>c.conversation_id===d.conversation_id);if(document.hidden&&!conversation?.muted)showSystemNotification("AKFES 새 메시지","안전한 메시지가 도착했습니다.")}if(d.type==="read_receipt"&&d.conversation_id){void refreshConversations()}if((d.type==="typing_start"||d.type==="typing_stop")&&d.conversation_id&&d.user_id!==session.userId){if(peerTypingTimerRef.current)clearTimeout(peerTypingTimerRef.current);if(d.type==="typing_start"){setPeerTypingConversation(d.conversation_id);peerTypingTimerRef.current=window.setTimeout(()=>setPeerTypingConversation(cur=>cur===d.conversation_id?null:cur),Math.max(1000,d.expires_in_ms??5000))}else setPeerTypingConversation(cur=>cur===d.conversation_id?null:cur)}if(d.type==="session_revoked"&&(!d.device_id||d.device_id===session.deviceId))expireSession(session.token)}catch{}};
      connection.onclose=e=>{if(stopped||wsRef.current!==connection)return;if(heartbeat)clearInterval(heartbeat);wsRef.current=null;typingSentRef.current=null;setPeerTypingConversation(null);setWsState("offline");if(e.code===4001||e.code===4003){expireSession(session.token);return}if(e.code===1008||e.code===1009){setNotice(`실시간 연결 설정 오류: ${e.reason||e.code}`);return}attempt=Math.min(attempt+1,6);retry=window.setTimeout(connect,Math.min(30000,1000*2**attempt))};connection.onerror=()=>{if(!stopped&&connection.readyState!==WebSocket.CLOSED)connection.close()};
    };
    connect();return()=>{stopped=true;if(retry)clearTimeout(retry);if(heartbeat)clearInterval(heartbeat);if(messageSyncTimerRef.current){clearTimeout(messageSyncTimerRef.current);messageSyncTimerRef.current=undefined}if(peerTypingTimerRef.current)clearTimeout(peerTypingTimerRef.current);if(wsRef.current===socket)wsRef.current=null;socket?.close()};
  },[session,refreshConversations,wsRetryNonce,expireSession]);
  useEffect(()=>{const socket=wsRef.current;if(wsState!=="online"||!socket)return;const forward=(event:MessageEvent)=>{try{const detail=JSON.parse(String(event.data));if(typeof detail?.type==="string"&&detail.type.startsWith("call_"))window.dispatchEvent(new CustomEvent("akfes:call-signal",{detail}))}catch{}};socket.addEventListener("message",forward);return()=>socket.removeEventListener("message",forward)},[wsState,session?.deviceId]);
  useEffect(()=>{
    const conversationId=selected?.conversation_id??null;
    const send=(type:"typing_start"|"typing_stop",id:string)=>{const socket=wsRef.current;if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type,conversation_id:id}))};
    const stop=()=>{const active=typingSentRef.current;if(active)send("typing_stop",active);typingSentRef.current=null;typingLastSentRef.current=0};
    if(typingStopTimerRef.current)clearTimeout(typingStopTimerRef.current);
    if(typingSentRef.current&&typingSentRef.current!==conversationId)stop();
    if(!privacyPreferences.share_typing_indicators||!conversationId||!draft.trim()||busy||wsState!=="online"){stop();return}
    const now=Date.now();if(typingSentRef.current!==conversationId||now-typingLastSentRef.current>=1800){send("typing_start",conversationId);typingSentRef.current=conversationId;typingLastSentRef.current=now}
    typingStopTimerRef.current=window.setTimeout(stop,1400);
    return()=>{if(typingStopTimerRef.current)clearTimeout(typingStopTimerRef.current)};
  },[draft,selected?.conversation_id,busy,wsState,privacyPreferences.share_typing_indicators]);
  useEffect(()=>{
    if(!session||wsState==="online")return;
    const poll=window.setInterval(()=>{void refreshConversations();if(selected)setSyncVersion(v=>v+1)},15000);
    return()=>clearInterval(poll);
  },[session,wsState,selected?.conversation_id,refreshConversations]);

  function switchAuthMode(mode: "login" | "register") {
    setAuthMode(mode);
    setCheckedFields({});
    setRegistrationFeedback("");
    setNotice("");
  }
  const registering = authMode === "register";
  const registrationValues = {username, password, invite: inviteCode};
  function registrationField(field: RegistrationField) {
    const error = registering && checkedFields[field] ? registrationIssue(field, registrationValues[field]) : "";
    return {
      props: {
        name: field,
        "aria-describedby": registering ? `registration-${field}-hint` : undefined,
        "aria-invalid": error ? true as const : undefined,
        onBlur: () => { if (registering) setCheckedFields(previous => ({...previous, [field]: true})); },
      },
      hint: registering && <small id={`registration-${field}-hint`} className={error ? "registration-hint invalid" : "registration-hint"}>{error || registrationHints[field]}</small>,
    };
  }
  async function submitAuth(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();
    if (busy) return;
    if (registering) {
      setRegistrationFeedback("");
      const invalid = registrationFields.find(field => registrationIssue(field, registrationValues[field]));
      if (invalid) {
        setCheckedFields({username: true, password: true, invite: true});
        const input = e.currentTarget.elements.namedItem(invalid);
        if (input instanceof HTMLInputElement) input.focus();
        return;
      }
    }
    if(androidConnection.enabled&&androidConnection.status!=="ready"){void androidConnection.check();return}setBusy(true);try{
    await pendingLogout.current;
    if(!productionApiConfigured())throw new Error("Production VITE_AKFES_API_BASE가 설정되지 않았습니다.");if(apiIsConfigurable())setApiBase(serverUrl);
    const normalizedUsername=username.trim().toLowerCase();
    if(!/^[a-z0-9_.-]{3,64}$/.test(normalizedUsername))throw new Error("아이디는 영문, 숫자, 점, 밑줄, 하이픈만 사용해 3~64자로 입력하세요.");
    await unlockCryptoProfile(normalizedUsername,password);
    const identity=await ensureIdentity(normalizedUsername);let payload;
    if(authMode==="register"){
      payload=await register({username:normalizedUsername,password,invite_code:inviteCode.trim(),device_name:deviceName,identity_public_key:identity.identityPublicKey,device_public_key:identity.devicePublicKey,device_key_signature:identity.deviceKeySignature});
    }else{
      const credentials = {username: normalizedUsername, password, device_name: deviceName, identity_public_key: identity.identityPublicKey,
        device_public_key: identity.devicePublicKey, device_key_signature: identity.deviceKeySignature};
      const proveAndLogin = async (id: string) => {
        const challenge = await createDeviceChallenge(normalizedUsername, id);
        const proof = await signDeviceProof(normalizedUsername, challenge.challenge_id, challenge.nonce, id);
        return login({...credentials, device_id: id, device_challenge_id: challenge.challenge_id, device_proof_b64: proof});
      };
      try {
        payload = identity.serverDeviceId ? await proveAndLogin(identity.serverDeviceId) : await login(credentials);
      } catch (e) {
        if (!(e instanceof DeviceProofRequiredError)) throw e;
        payload = await proveAndLogin(e.deviceId);
      }
    }

    const next = sessionFromAuth(payload);
    await bindServerDevice(normalizedUsername, payload.device_id);
    saveLastUsername(payload.username, rememberUsername);
    setUsername(payload.username); setPassword("");
    if (payload.requires_approval) {
      if (!payload.arduino_device_approval) throw new Error("서버의 이전 기기 승인 정책을 사용 중입니다. 서버를 업데이트한 뒤 다시 로그인하세요.");
      setPendingLogin({session: next, code: payload.approval_code || ""}); setNotice("");
      return;
    }
    setApprovalPolicy(payload.arduino_device_approval === true);
    setSession(next);
    setArduinoSetupRequired(payload.arduino_setup_required !== false);
    if (registering && registerBoardNow && payload.arduino_setup_required !== false) setShowArduino(true);
    const completed = registering ? "계정을 만들었습니다." : "로그인했습니다.";
    try {
      await syncLocalPrekeys(next);
      setNotice(completed);
    } catch (error) {
      setNotice(`${completed} 장치 키를 동기화하지 못했습니다. ${friendlyError(error)}`);
    }
  } catch (error) {
    const message = friendlyError(error);
    lockCryptoProfile();
    if (error instanceof TypeError && androidConnection.enabled) void androidConnection.check();
    if (registering && error instanceof HttpResponseError && error.message === "Registration is not available") {
      setRegistrationFeedback("가입을 완료하지 못했습니다. 아이디와 초대 코드를 확인해 주세요. 이미 가입했다면 로그인할 수 있습니다.");
    } else if (registering && error instanceof HttpResponseError && error.status === 429) {
      setRegistrationFeedback("가입 시도가 많아 잠시 기다려야 합니다. 나중에 다시 시도해 주세요.");
    } else if (authMode === "login" && (message === "Invalid credentials" || message.startsWith("웹 장치 키를 열 수 없습니다."))) {
      setNotice("아이디와 비밀번호를 확인한 뒤 다시 시도해 주세요.");
    } else if (message.includes("Device revoked")) {
      setNotice("이 기기는 연결이 해제되어 로그인할 수 없습니다. 다른 기기에서 로그인하세요.");
    } else if (message.includes("Device proof service unavailable")) {
      setNotice("장치 재로그인 서비스를 사용할 수 없습니다. 로컬 서버를 최신 코드로 다시 시작하세요.");
    } else setNotice(`인증 실패: ${message}`);
  } finally { setBusy(false); }}

  function applyKeypadPreset(columns:3|4){setKeypadColumns(columns);setKeypadRowPins("2,3,4,5");setKeypadColumnPins(columns===3?"6,7,8":"6,7,8,9");setKeypadKeymap(columns===3?"123456789*0#":"123A456B789C*0#D");setKeypadClearKey("*");setKeypadConfirmKey("#")}
  function currentKeypadConfig():ArduinoKeypadConfig{const parsePins=(value:string)=>value.split(",").map(v=>Number(v.trim())).filter(Number.isInteger);const rowPins=parsePins(keypadRowPins),columnPins=parsePins(keypadColumnPins);if(rowPins.length!==4||columnPins.length!==keypadColumns)throw new Error(`행 GPIO 4개와 열 GPIO ${keypadColumns}개를 쉼표로 입력하세요.`);if(new Set([...rowPins,...columnPins]).size!==rowPins.length+columnPins.length)throw new Error("행과 열 GPIO 번호는 서로 겹칠 수 없습니다.");if(keypadKeymap.length!==4*keypadColumns||new Set([...keypadKeymap]).size!==keypadKeymap.length)throw new Error(`키 배치는 서로 다른 ${4*keypadColumns}글자여야 합니다.`);if(!keypadKeymap.includes(keypadClearKey)||!keypadKeymap.includes(keypadConfirmKey)||keypadClearKey===keypadConfirmKey)throw new Error("지우기 키와 확인 키는 키 배치 안의 서로 다른 키여야 합니다.");return{columns:keypadColumns,rowPins,columnPins,keymap:keypadKeymap.toUpperCase(),clearKey:keypadClearKey.toUpperCase(),confirmKey:keypadConfirmKey.toUpperCase()}}
  async function authArduino(action: string, selectedPort = arduinoPort.trim(), actor = session) {
    if (!actor) throw new Error("먼저 로그인하세요.");
    const challenge = await createArduinoChallenge(actor, action);
    if (!challenge.pin_required) throw new Error("키패드 PIN 확인이 필요합니다.");
    setNotice("보드의 키패드에 PIN을 입력하고 확인 키를 누르세요.");
    const proof = desktop ? await arduinoChallenge(selectedPort || await resolveArduinoPort(), challenge.nonce, true)
      : await webArduinoChallenge(challenge.nonce, true);
    const result = await verifyArduinoChallenge(challenge.challenge_id, proof, actor, action);
    if (!result.verified) throw new Error("보드를 확인하지 못했습니다.");
    setArduinoStatus("등록된 보드를 확인했습니다.");
    return result.grant_id;
  }
  async function getManagementGrant(action: "device.approve" | "device.approval_policy") {
    if (!desktop) await ensureWebArduinoPort();
    return authArduino(action);
  }
  function leavePending(message: string) {
    setPendingLogin(null); lockCryptoProfile(); setAuthMode("login"); setPassword(""); setNotice(message);
  }
  async function pendingAction(useBoard: boolean) {
    if (!pendingLogin || busy) return;
    setBusy(true); setNotice("");
    try {
      if (useBoard) {
        if (!desktop) await ensureWebArduinoPort();
        await authArduino("device.login", "", pendingLogin.session);
        leavePending("이 기기를 확인했습니다. 비밀번호를 입력해 로그인하세요.");
      } else {
        const status = await getDeviceStatus(pendingLogin.session);
        if (!status.requires_approval) leavePending("다시 로그인해 기기를 사용하세요.");
        else { setPendingLogin({...pendingLogin, code: status.approval_code || ""}); setNotice("다른 기기에서 아래 코드를 확인해 주세요."); }
      }
    } catch (e) {
      if (e instanceof HttpResponseError && e.status === 401) leavePending("확인 상태가 변경되었거나 세션이 만료됐습니다. 다시 로그인하세요.");
      else setNotice(friendlyError(e));
    } finally {setBusy(false);}
  }
  async function secretGateResponse(){if(!session)throw new Error("먼저 로그인하세요.");const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(`AKFES-SECRET-GATE-v1:${session.deviceId}`));const nonce=Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,"0")).join("");if(!desktop)setNotice("Arduino 키패드에서 PIN을 입력하고 Windows 앱에서 설정한 확인 키를 누르세요.");return desktop?arduinoChallenge(await resolveArduinoPort(),nonce,true):webArduinoChallenge(nonce,true)}
  async function unlockSecret(){if(!session)throw new Error("먼저 로그인하세요.");if(arduinoSetupRequired)throw new Error("비밀채팅용 Arduino를 먼저 등록하세요.");const response=await secretGateResponse();const profile=`${apiBase()}|${session.username.trim().toLowerCase()}`;const mine=(await getUserKeys(session.userId,session)).find(x=>x.device_id===session.deviceId);if(mine?.secret_gate_public_key&&!hasSecretGate(profile,session.deviceId))throw new Error("서버에는 이 장치의 비밀 게이트가 있지만 로컬 복구 키가 없습니다. 기존 비밀 대화를 보존하려면 이전 브라우저/PC에서 열거나 백업을 복구하세요.");const publicKey=await ensureSecretGate(profile,session.deviceId,response);if(mine?.secret_gate_public_key&&mine.secret_gate_public_key!==publicKey)throw new Error("이 장치의 비밀키가 현재 Arduino PIN과 일치하지 않습니다. 장치를 폐기한 뒤 다시 등록하세요.");if(!mine?.secret_gate_public_key){const grant=await authArduino("secret.gate_register");await registerSecretGate(publicKey,await signSecretGate(session.username,session.deviceId,publicKey),grant,session)}setSecretGatePublic(publicKey);setSecretGatePrivate(await openSecretGate(profile,session.deviceId,response));setSecretAccessUntil(Date.now()+5*60*1000);setNotice("비밀 내용 열람이 5분 동안 허용됩니다.");setSyncVersion(v=>v+1);return publicKey}
  async function resolveArduinoPort(){const found=await listArduinoPorts();const supported=found.filter(item=>item.supported);const selectedPort=arduinoPort.trim();if(selectedPort&&supported.some(item=>item.port===selectedPort))return selectedPort;if(supported.length===1){setArduinoPort(supported[0].port);return supported[0].port}setArduinoPort("");if(supported.length===0)throw new Error("지원되는 Arduino를 USB로 연결한 뒤 다시 찾기를 누르세요.");throw new Error("지원되는 Arduino가 여러 대입니다. 사용할 기기 하나만 USB에 연결한 뒤 다시 찾으세요.")}
  async function finishPhysicalPinSetup(selectedPort:string,setupId:string){setArduinoStatus(`키패드에서 새 PIN 입력 후 ${keypadConfirmKey}, 같은 PIN을 다시 입력 후 ${keypadConfirmKey} 키를 누르세요.`);setNotice("PIN은 앱이 아니라 Arduino 키패드에서 두 번 입력합니다.");let pinKey=await arduinoEnrollPin(selectedPort);try{if(!session)throw new Error("로그인 세션이 없습니다.");await commitArduinoPinProvisioning(session,setupId,pinKey)}finally{pinKey=""}}
  async function requireArduinoFirmware() {
    if (!await arduinoFirmwareAvailable()) throw new Error(FIRMWARE_SETUP_NOTICE);
  }
  async function changeArduinoPin() {
    if (!session || setupOperation.current || !enrollmentMode) return;
    const mode = enrollmentMode;
    if (mode === "first" && !boardPassword) { setArduinoStatus("등록을 위해 계정 비밀번호를 입력하세요."); return; }
    setupOperation.current = true;
    setArduinoBusy(true);
    setBoardPassword("");
    const checkSession = () => {
      if (activeSession.current?.token !== session.token) throw new Error("로그인이 변경되었습니다. 등록 상태를 다시 확인하세요.");
    };
    try {
      if (mode === "rebind") {
        if (!desktop) await ensureWebArduinoPort();
        const result = await rebindArduino(session, await authArduino("arduino.pin_setup"));
        checkSession();
        if (result.device_id !== session.deviceId || result.status !== "configured") throw new Error("보드 연결 상태를 다시 확인하세요.");
        setEnrollmentMode("configured"); setArduinoSetupRequired(false);
        setArduinoStatus("기존 보드를 이 기기에 다시 연결했습니다.");
        return;
      }
      await requireArduinoFirmware();
      const port = await resolveArduinoPort();
      let setup;
      if (mode === "first") {
        const challenge = await firstEnrollmentChallenge(session);
        const proof = await signDeviceProof(session.username, challenge.challenge_id, challenge.nonce, session.deviceId);
        checkSession();
        setup = await startFirstEnrollment(session, boardPassword, challenge.challenge_id, proof);
      } else {
        const grant = await authArduino("arduino.pin_setup", port);
        setup = await startArduinoPinProvisioning(session, grant);
      }
      try {
        checkSession();
        if (setup.device_id !== session.deviceId || !setup.setup_id) throw new Error("서버의 등록 기기 정보를 확인할 수 없습니다.");
        setArduinoStatus("보드에 펌웨어를 설치하고 있습니다. USB 연결을 유지하세요.");
        const board = await provisionLocalArduino(session.username, session.deviceId, port, setup.device_secret_hex, currentKeypadConfig());
        if (!board.firmwareVerified) throw new Error("설치한 펌웨어를 확인하지 못했습니다.");
      } finally { setup.device_secret_hex = ""; }
      checkSession();
      await finishPhysicalPinSetup(port, setup.setup_id);
      checkSession();
      setEnrollmentMode("configured"); setArduinoSetupRequired(false);
      setArduinoStatus("등록이 완료되었습니다. 보드를 이용해 비밀채팅을 열 수 있습니다.");
    } catch (e) {
      if (activeSession.current?.token !== session.token) return;
      if (e instanceof HttpResponseError && e.status === 409) setEnrollmentRevision(n => n + 1);
      setArduinoStatus(e instanceof HttpResponseError && e.status === 403
        ? "본인 확인에 실패했습니다. 계정 비밀번호와 현재 기기를 확인해 주세요." : friendlyError(e));
    } finally { setupOperation.current = false; setArduinoBusy(false); }
  }
  function openArduino() {
    setShowMainMenu(false); setArduinoStatus(""); setShowArduino(true);
  }
  async function openSecretChat() {
    if (arduinoSetupRequired || (!desktop && !compatibility?.capabilities.webSerial) || isAndroidApp) {
      openArduino(); return;
    }
    if (busy) return;
    setBusy(true);
    try {
      if (!desktop) await ensureWebArduinoPort();
      await unlockSecret();
    } catch (e) { setNotice(friendlyError(e)); }
    finally { setBusy(false); }
  }
  async function migrateLegacyKeypadFirmware(){if(!session)return;setArduinoBusy(true);try{const selectedPort=await resolveArduinoPort();setNotice("기존 장치 결속을 유지하면서 키패드 펌웨어로 전환 중입니다.");const result=await upgradeLocalArduinoKeypad(session.username,session.deviceId,selectedPort,currentKeypadConfig());if(!result.firmwareVerified)throw new Error("키패드 펌웨어 검증에 실패했습니다.");setNotice(`전환 완료 · 키패드에서 기존 PIN 입력 후 ${keypadConfirmKey} 키를 누르세요.`);await authArduino("arduino.connect",selectedPort);setArduinoStatus("기존 Arduino를 키패드 방식으로 전환하고 인증했습니다.");setNotice("키패드 펌웨어 전환 완료. 이제 PIN은 앱에 입력하지 않습니다.")}catch(e){setNotice(`기존 Arduino 키패드 전환 실패: ${String(e)}`)}finally{setArduinoBusy(false)}}
  function performLogout() {
    const current = activeSession.current;
    if (current) {
      const remoteLogout = logout(current).catch(() => {});
      pendingLogout.current = remoteLogout;
      void remoteLogout.finally(() => {
        if (pendingLogout.current === remoteLogout) pendingLogout.current = null;
      });
    }
    endSession("로그아웃했습니다.");
  }
  async function enableNotifications(){if(typeof Notification==="undefined"){setNotice("이 환경은 시스템 알림을 지원하지 않습니다.");return}const permission=await Notification.requestPermission();setNotificationPermission(permission);setNotice(permission==="granted"?"새 메시지 시스템 알림을 켰습니다.":"브라우저 설정에서 알림 권한을 허용할 수 있습니다.")}

  async function runSearch(event: React.FormEvent) {
    event.preventDefault();
    if (!session) return;
    if (searchRequest.current) return;
    setSearchResults([]);
    if (!/^[A-Za-z0-9_.-]{3,64}$/.test(searchHandle)) {
      setUserSearchState("invalid");
      return;
    }
    setUserSearchState("loading");
    const controller = new AbortController();
    searchRequest.current = controller;
    const epoch = sessionEpoch.current;
    try {
      const results = await searchUsers(searchHandle, session, controller.signal);
      if (searchRequest.current !== controller || sessionEpoch.current !== epoch) return;
      setSearchResults(results);
      setUserSearchState("complete");
    } catch (error) {
      if (searchRequest.current === controller && sessionEpoch.current === epoch) {
        setUserSearchState(error instanceof HttpResponseError && error.status === 429 ? "limited" : "error");
      }
    } finally {
      if (searchRequest.current === controller) searchRequest.current = null;
    }
  }

  function changeDraft(value: string) {
    setDraft(value);
    const current = activeSession.current;
    const conversationId = selectedId.current;
    if (current && conversationId && !secretSend) saveDraft(current.userId, conversationId, value);
  }

  function changeDraftReply(key: string | null) {
    const conversationId = selectedId.current;
    if (!session || !conversationId) return;
    setDraftReplyKey(key);
    saveDraftReply(session.userId, conversationId, key);
  }

  function replyAuthor(message: ChatMessage): string {
    if (message.sender_device_id === session?.deviceId || ownKeys.some(key => key.device_id === message.sender_device_id)) return "나";
    const owner = peerKeyOwners[message.sender_device_id];
    const sender = selected?.members?.find(member => member.user_id === owner) ?? selected?.peer;
    return sender?.nickname || sender?.username || "참여자";
  }

  function jumpToOriginal(message: ChatMessage) {
    if (selectedId.current !== message.conversation_id) return;
    messageListNearBottomRef.current = false;
    setShowMessageSearch(false);
    setMessageSearch("");
    setJumpTarget({ conversation: message.conversation_id, messageId: message.message_id });
  }

  useLayoutEffect(() => {
    if (!jumpTarget || selectedId.current !== jumpTarget.conversation) return;
    const original = document.getElementById("message-" + jumpTarget.messageId);
    if (original && messageListRef.current?.contains(original)) {
      original.focus({ preventScroll: true });
      original.scrollIntoView({ block: "center" });
    }
    setJumpTarget(null);
  }, [jumpTarget]);

  function changeSelectedFile(file: File | null, secret = secretSend) {
    const roomId = selected?.conversation_id;
    if (!roomId || selectedId.current !== roomId || !conversationAccepted || !session
        || activeSession.current?.deviceId !== session.deviceId || activeSession.current?.userId !== session.userId) return;
    const id = Symbol();
    setDraftFiles(files => file ? new Map(files).set(roomId, { id, file, secret })
      : withoutDraftFiles(files, id => id === roomId));
  }

  function changeSecretSend(enabled: boolean) {
    if (selectedFile) changeSelectedFile(selectedFile, enabled);
    setSecretSend(enabled);
    if (enabled && (arduinoSetupRequired || isAndroidApp || (!desktop && !compatibility?.capabilities.webSerial))) openArduino();
    if (enabled && session && selectedId.current) {
      changeDraftReply(null);
      clearDraft(session.userId, selectedId.current);
    }
  }
  async function startConversation(peer: UserPublic) {
    if (!session || openingPeer) return;
    setOpeningPeer(peer.user_id);
    const epoch = sessionEpoch.current;
    const originalSelection = selectedId.current;
    const originalSearch = directoryRevision.current;
    try {
      const conversation = await openDirect(peer.user_id, session);
      if (sessionEpoch.current !== epoch) return;
      if (selectedId.current === originalSelection && directoryRevision.current === originalSearch) {
        changeSearch("");
        chooseConversation({ ...conversation, unread_count: conversation.unread_count ?? 0 });
      }
      setNotice(conversation.request_status === "accepted" ? "대화를 열었습니다."
        : conversation.request_status === "rejected" ? "상대방이 이 대화 요청을 거절했습니다." : "대화 요청을 보냈습니다.");
      void refreshConversations();
    } catch (error) {
      if (sessionEpoch.current === epoch) setNotice(`대화 요청 실패: ${friendlyError(error)}`);
    } finally {
      if (sessionEpoch.current === epoch) setOpeningPeer(null);
    }
  }

  async function respondToConversation(accept: boolean) {
    if (!session || !selected || busy) return;
    const conversationId = selected.conversation_id;
    const epoch = sessionEpoch.current;
    setBusy(true);
    try {
      if (accept) {
        const next = await acceptConversation(conversationId, session);
        if (sessionEpoch.current !== epoch) return;
        setSelected(current => current?.conversation_id === conversationId
          ? { ...current, ...next, request_status: "accepted", incoming_request: false } : current);
        setNotice("대화 요청을 수락했습니다. 메시지를 보내기 전에 상대 장치의 안전번호를 확인하세요.");
      } else {
        await rejectConversation(conversationId, session);
        if (sessionEpoch.current !== epoch) return;
        if (selectedId.current === conversationId) chooseConversation(null);
        setNotice("대화 요청을 거절했습니다.");
      }
      void refreshConversations();
    } catch (error) {
      if (sessionEpoch.current === epoch) setNotice(`대화 요청 처리 실패: ${friendlyError(error)}`);
    } finally {
      if (sessionEpoch.current === epoch) setBusy(false);
    }
  }
  async function changeConversationSetting(change:Partial<Pick<Conversation,"pinned"|"muted"|"archived">>){if(!session||!selected)return;try{const next=await updateConversationSettings(selected.conversation_id,change,session);const apply=(c:Conversation)=>c.conversation_id===selected.conversation_id?{...c,...next}:c;setConversations(cur=>cur.map(apply));setSelected(cur=>cur?apply(cur):cur);setNotice(change.archived===true?"대화를 보관했습니다.":change.archived===false?"대화를 목록으로 복원했습니다.":change.muted===true?"이 대화의 알림을 껐습니다.":change.muted===false?"이 대화의 알림을 켰습니다.":change.pinned===true?"대화를 상단에 고정했습니다.":"대화 고정을 해제했습니다.")}catch(e){setNotice(`대화 설정 실패: ${String(e)}`)}}
  async function verifyPeerDevice(key:DeviceKey){
    if(!session||!selected)return;const owner=peerKeyOwners[key.device_id];if(!owner)return;
    try{const status=peerTrust[key.device_id]??await peerIdentityStatus(session.username,owner,key);
      if(!status.safetyNumber)throw new Error("이 장치의 Safety Number를 만들지 못했습니다. 장치 목록을 새로고침한 뒤 다시 시도하세요.");
      setVerification({key,userId:owner,safetyNumber:status.safetyNumber});setVerificationInput("");setVerificationError("");
    }catch(e){setNotice(`상대 장치 확인 실패: ${String(e)}`)}
  }
  async function confirmPeerVerification(e:React.FormEvent){
    e.preventDefault();if(!session||!verification||verificationBusy||!selected)return;
    setVerificationBusy(true);
    try{const verified=await verifyPeerIdentity(session.username,verification.userId,verification.key,verificationInput.trim());
      setPeerTrust(cur=>({...cur,[verification.key.device_id]:verified}));setVerification(null);setNotice("상대 장치의 안전번호를 확인했습니다.");setSyncVersion(v=>v+1);
    }catch(e){setVerificationError(String(e))}finally{setVerificationBusy(false)}
  }

  async function buildEnvelopes(envelopes: DeviceEnvelope[], logical: string, plaintext:string,messageType:"text"|"file"|"secret_text"|"secret_file",encryptedFileId:string|null=null,senderGateKey=secretGatePublic){
    if(!session||!selected)throw new Error("대화를 선택하세요.");if(!rosterCovered)throw new Error("모든 참여자의 승인 장치가 준비되어야 보낼 수 있습니다.");
    const unverified=peerKeys.find(k=>peerTrust[k.device_id]?.status!=="verified");if(unverified)throw new Error("모든 상대 장치의 Safety Number를 검증해야 메시지를 보낼 수 있습니다.");
    const syncKeys=verifiedSyncDevices(ownKeys,session.deviceId,peerTrust,messageType);
    const destinations=[...peerKeys.map(key=>({key,userId:peerKeyOwners[key.device_id]})),...syncKeys.map(key=>({key,userId:session.userId}))];
    if(destinations.length>100)throw new Error("이 대화의 승인 장치가 100개를 초과했습니다. 사용하지 않는 장치를 폐기한 뒤 다시 시도하세요.");
    for(const destination of destinations){let key=destination.key;if(!key.device_public_key||!key.device_key_signature||!key.signed_prekey)throw new Error("상대 장치 키 번들이 불완전합니다.");
      if(!await hasRatchetSession({username:session.username,conversationId:selected.conversation_id,localDeviceId:session.deviceId,remoteDeviceId:key.device_id})){const claimed = await claimDevicePreKey(destination.userId, key.device_id, session);
        if (claimed.device_id !== key.device_id || claimed.identity_public_key !== key.identity_public_key
          || claimed.device_public_key !== key.device_public_key) throw new Error("상대 장치 키가 바뀌었습니다. 안전번호를 다시 확인하세요.");
        key = claimed;
        if (activeSession.current?.deviceId === session.deviceId && selectedId.current === selected.conversation_id) {
          setPeerKeys(current => current.map(item => item.device_id === key.device_id ? key : item));
        }}
      const signed=key.signed_prekey;if(!signed||!key.device_public_key||!key.device_key_signature)throw new Error("Signed PreKey가 없습니다.");if(messageType.startsWith("secret_")){if(!key.secret_gate_public_key||!key.secret_gate_key_signature||!senderGateKey)throw new Error("비밀 수신 장치에 Arduino 비밀키가 설정되지 않았습니다.");await verifySecretGate(key.identity_public_key,key.device_id,key.secret_gate_public_key,key.secret_gate_key_signature)}const payload=messageType.startsWith("secret_")?JSON.stringify(await createSecretPayload(plaintext,key.secret_gate_public_key!,senderGateKey,`AKFES-SECRET:${selected.conversation_id}:${logical}:${key.device_id}`)):plaintext;
      const enc=await encryptTextWithRatchet({username:session.username,plaintext:payload,peerUserId:destination.userId,peerIdentityPublicKey:key.identity_public_key,peerDevicePublicKey:key.device_public_key,peerDeviceKeySignature:key.device_key_signature,signedPrekeyId:signed.key_id,signedPrekeyPublicKey:signed.public_key,signedPrekeySignature:signed.signature,oneTimePrekey:key.one_time_prekey?{key_id:key.one_time_prekey.key_id,public_key:key.one_time_prekey.public_key,kind:"one_time"}:null,conversationId:selected.conversation_id,localDeviceId:session.deviceId,remoteDeviceId:key.device_id,logicalMessageId:logical,messageType});
      envelopes.push({logical_message_id:logical,recipient_device_id:key.device_id,ciphertext:enc.ciphertext,nonce:enc.nonce,message_type:messageType,e2ee_version:4 as const,signed_prekey_id:enc.signed_prekey_id,one_time_prekey_id:enc.one_time_prekey_id,message_number:enc.message_number,ratchet_session_id:enc.ratchet_session_id,ephemeral_public_key:enc.ephemeral_public_key,encrypted_file_id:encryptedFileId});
    }
    return envelopes;
  }

  useEffect(()=>{if(!selected||!window.matchMedia("(max-width: 700px)").matches)return;const panel=document.querySelector<HTMLElement>(".chat-panel");if(!panel)return;let startX=0,startY=0,tracking=false;const begin=(event:TouchEvent)=>{const touch=event.touches[0];if(!touch||touch.clientX>28)return;startX=touch.clientX;startY=touch.clientY;tracking=true};const finish=(event:TouchEvent)=>{if(!tracking)return;tracking=false;const touch=event.changedTouches[0];if(touch&&touch.clientX-startX>72&&Math.abs(touch.clientY-startY)<60)chooseConversation(null)};panel.addEventListener("touchstart",begin,{passive:true});panel.addEventListener("touchend",finish,{passive:true});return()=>{panel.removeEventListener("touchstart",begin);panel.removeEventListener("touchend",finish)}},[selected?.conversation_id]);

  function finishDelivery(conversationId: string, attempt: DeliveryAttempt, userId: string) {
    if (attempt.attachmentId) {
      setDraftFiles(files => withoutDraftFiles(files, (id, entry) => id === conversationId && entry.id === attempt.attachmentId));
    }
    const matchesSavedDraft = attempt.attachmentId || attempt.secret || loadDraft(userId, conversationId) === attempt.draft;
    if (matchesSavedDraft && loadDraftReply(userId, conversationId) === attempt.replyKey) {
      if (!attempt.attachmentId && !attempt.secret) clearDraft(userId, conversationId);
      saveDraftReply(userId, conversationId, null);
    }
    setDeliveryAttempts(current => {
      if (current.get(conversationId)?.id !== attempt.id) return current;
      const next = new Map(current);
      next.delete(conversationId);
      return next;
    });
    if (selectedId.current === conversationId) {
      if (!attempt.attachmentId) setDraft(current => current === attempt.draft ? "" : current);
      if (attempt.attachmentId || draft === attempt.draft) setDraftReplyKey(current => current === attempt.replyKey ? null : current);
      setSendState("idle");
      setForgetDeliveryPrompt(null);
    }
  }

  async function reconcileDelivery(retry: boolean) {
    if (!session || !selected || !pendingDelivery || busy || deliveryOperation.current) return;
    if (retry && pendingDelivery.secret) return;
    const conversationId = selected.conversation_id;
    const attempt = pendingDelivery;
    const epoch = sessionEpoch.current;
    const operation = Symbol();
    deliveryOperation.current = operation;
    setBusy(true);
    setDeliveryAction(retry ? "retry" : "check");
    try {
      let status: Awaited<ReturnType<typeof messageDeliveryStatus>>;
      try {
        status = await messageDeliveryStatus(conversationId, attempt.id, session);
      } catch (error) {
        if (!(error instanceof HttpResponseError) || (error.status !== 404 && error.status !== 405)) throw error;
        const history = await getMessages(conversationId, session);
        status = history.messages.some(message => message.conversation_id === conversationId
          && message.sender_device_id === session.deviceId && message.logical_message_id === attempt.id)
          ? "committed" : "not_found";
      }
      if (sessionEpoch.current !== epoch) return;
      if (status === "not_found") {
        if (!retry) {
          setNotice("서버에서 아직 이 전송을 확인하지 못했습니다.");
          return;
        }
        if (!conversationAccepted || !peerKeysStable || selectedId.current !== conversationId) {
          throw new Error("상대 장치의 안전번호와 대화 상태를 먼저 확인하세요.");
        }
        const owners = [...new Set([...attempt.recipients.values()].map(key => key.owner))];
        const keyGroups = await Promise.all(owners.map(async owner => [owner, await getUserKeys(owner, session)] as const));
        const keysByOwner = new Map(keyGroups);
        for (const [id, expected] of attempt.recipients) {
          const key = keysByOwner.get(expected.owner)?.find(device => device.device_id === id);
          if (!key || key.identity_public_key !== expected.identity || key.device_public_key !== expected.device
            || (await peerIdentityStatus(session.username, expected.owner, key)).status !== "verified") {
            throw new Error("전송 대상 장치가 바뀌었습니다. 현재 안전번호를 확인한 뒤 새로 작성하세요.");
          }
        }
        if (sessionEpoch.current !== epoch || selectedId.current !== conversationId) return;
        confirmedSend(await sendMessageBatch(conversationId, attempt.envelopes, session), attempt, conversationId, session.deviceId);
      }
      if (sessionEpoch.current !== epoch) return;
      finishDelivery(conversationId, attempt, session.userId);
      setNotice("서버에서 메시지 전송을 확인했습니다.");
      void refreshConversations();
      setSyncVersion(value => value + 1);
    } catch (error) {
      if (sessionEpoch.current === epoch) {
        if(error instanceof HttpResponseError && error.status===412){
          setSyncVersion(value=>value+1);
          setNotice("대화 참여 장치가 바뀌었습니다. 기존 전송 상태를 확인한 뒤 새 장치의 안전번호를 확인하세요.");
        } else setNotice(`전송을 확인하지 못했습니다: ${friendlyError(error)}`);
      }
    } finally {
      if (deliveryOperation.current === operation) {
        deliveryOperation.current = null;
        setDeliveryAction(null);
        setBusy(false);
      }
    }
  }

  async function stopCheckingDelivery() {
    if (!session || !selected || !pendingDelivery || busy || deliveryOperation.current) return;
    const conversationId = selected.conversation_id;
    const attempt = pendingDelivery;
    const operation = Symbol();
    deliveryOperation.current = operation;
    const epoch = sessionEpoch.current;
    setBusy(true);
    try {
      await retireNewOutboundSessions(conversationId, attempt.envelopes, session);
      if (sessionEpoch.current !== epoch) return;
      setDeliveryAttempts(current => {
        if (current.get(conversationId)?.id !== attempt.id) return current;
        const next = new Map(current);
        next.delete(conversationId);
        return next;
      });
      setForgetDeliveryPrompt(null);
    } catch (error) {
      if (sessionEpoch.current === epoch) setNotice(`추적 종료 실패: ${friendlyError(error)}`);
    } finally {
      if (deliveryOperation.current === operation) {
        deliveryOperation.current = null;
        setBusy(false);
      }
    }
  }

  async function submitMessage(event: React.FormEvent) {
    event.preventDefault();
    if (!session || !selected || busy || deliveryOperation.current || pendingDelivery || attachmentTooLarge || (!draft.trim() && !selectedFile)) return;
    if (deliveryAttempts.size >= MAX_PENDING_DELIVERIES) {
      setNotice("확인이 필요한 전송이 많습니다. 기존 전송을 먼저 확인하세요.");
      return;
    }
    const operation = Symbol();
    deliveryOperation.current = operation;
    const epoch = sessionEpoch.current;
    const conversationId = selected.conversation_id;
    const text = draft.trim();
    const file = selectedFile;
    const replyTo = draftReplySource && !secretSend ? {
      senderDeviceId: draftReplySource.sender_device_id, logicalMessageId: draftReplySource.logical_message_id,
    } : null;
    const sameAccount = () => sessionEpoch.current === epoch;
    const sameConversation = () => sameAccount() && selectedId.current === conversationId;
    let pendingFileId: string | null = null;
    let submitted: DeliveryAttempt | undefined;
    const envelopes: DeviceEnvelope[] = [];
    setBusy(true);
    setSendState("encrypting");
    try {
      if (!conversationAccepted || !peerKeysStable) throw new Error("상대 장치와 전송 준비 상태를 다시 확인하세요.");
      if (secretSend && !allPeerDevicesVerified) throw new Error("비밀 메시지는 상대 장치 안전번호 확인이 필요합니다.");
      if (secretSend && !desktop) await ensureWebArduinoPort();
      const senderGateKey = secretSend ? await unlockSecret() : secretGatePublic;
      if (!sameAccount()) return;
      if (draftReplyKey && !replyTo) throw new Error("답장 원문을 불러오거나 답장을 취소한 뒤 보내세요.");
      const logical = secureRandomId();
      let content = secretSend || file ? text : encodeTextReply(text, replyTo, logical);
      let kind: "text" | "file" | "secret_text" | "secret_file" = secretSend ? "secret_text" : "text";
      let fileEnvelope: FileMessageEnvelope | undefined;
      if (file) {
        const encrypted = await encryptFileBytes(new Uint8Array(await file.arrayBuffer()));
        if (!sameAccount()) return;
        if (sameConversation()) setSendState("uploading");
        const upload = await uploadEncryptedFile(conversationId, Uint8Array.from(atob(encrypted.ciphertext), char => char.charCodeAt(0)), session);
        pendingFileId = upload.file_id;
        fileEnvelope = {
          kind: "file", fileId: upload.file_id, fileName: safeFileName(file.name),
          mimeType: file.type || "application/octet-stream", size: file.size,
          sha256: encrypted.sha256, fileKey: encrypted.fileKey, fileNonce: encrypted.nonce,
        };
        content = JSON.stringify(replyTo ? { ...fileEnvelope, akfesReply: encodeReplyToken(replyTo, logical) } : fileEnvelope);
        kind = secretSend ? "secret_file" : "file";
      }
      if (!sameAccount()) return;
      await buildEnvelopes(envelopes, logical, content, kind, fileEnvelope?.fileId ?? null, senderGateKey);
      if (!sameAccount()) return;
      const recipients: DeliveryAttempt["recipients"] = new Map();
      for (const envelope of envelopes) {
        const key = [...peerKeys, ...ownKeys].find(device => device.device_id === envelope.recipient_device_id);
        const owner = key && peerKeyOwners[key.device_id];
        if (!key || !owner) throw new Error("전송 대상 장치 정보를 찾을 수 없습니다.");
        recipients.set(key.device_id, { owner, identity: key.identity_public_key, device: key.device_public_key });
      }
      if (sameConversation()) setSendState("sending");
      submitted = { id: envelopes[0].logical_message_id, envelopes, recipients, draft: file ? "" : draft,
        replyKey: draftReplyKey, attachmentId: selectedAttachment?.id ?? null, secret: secretSend };
      const sent = confirmedSend(await sendMessageBatch(conversationId, envelopes, session), submitted, conversationId, session.deviceId);
      pendingFileId = null;
      if (!sameAccount()) return;
      finishDelivery(conversationId, submitted, session.userId);
      if (sameConversation()) {
        setMessages(current => current.some(message => rowKey(message) === rowKey(sent))
          ? current : [...current, { ...sent, plaintext: fileEnvelope?.fileName ?? text, fileEnvelope, replyTo: replyTo ?? undefined }]);
      }
      void refreshConversations();
    } catch (error) {
      const unknown = submitted && uncertainSendError(error) ? submitted : null;
      // A request can still be committing after a transport or upstream error.
      // Keep its upload available and let the server expire it if unreferenced.
      if (unknown) pendingFileId = null;
      if (sameAccount()) await retireNewOutboundSessions(conversationId, envelopes, session).catch(() => {});
      if (!sameAccount()) return;
      const rosterChanged=error instanceof HttpResponseError && error.status===412;
      if (sameConversation()) {
        setSendState(unknown ? "idle" : "failed");
        if(rosterChanged){setPeerLoadError("대화 참여자의 장치가 바뀌었습니다.");setSyncVersion(value=>value+1)}
      }
      setNotice(unknown ? "전송 결과를 확인하지 못했습니다. 대화의 전송 상태를 확인하세요."
        : rosterChanged ? "대화 참여자의 장치가 바뀌었습니다. 안전번호를 확인한 뒤 다시 보내세요. 작성한 내용은 보존했습니다."
        : `전송 실패 · 내용은 보존되었습니다: ${friendlyError(error)}`);
      if (unknown) {
        setDeliveryAttempts(current => new Map(current).set(conversationId, unknown));
        void refreshConversations();
        setSyncVersion(value => value + 1);
      }
    } finally {
      // The discard endpoint checks whether a message already references the upload.
      if (pendingFileId) void discardEncryptedFile(pendingFileId, session).catch(() => {});
      if (deliveryOperation.current === operation) {
        deliveryOperation.current = null;
        if (sameAccount()) setBusy(false);
      }
    }
  }
  async function downloadFile(message: ChatMessage) {
    const file = message.fileEnvelope;
    if (!session || !file || busy) return;
    const epoch = sessionEpoch.current;
    setBusy(true);
    try {
      const encrypted = await downloadEncryptedFile(file.fileId, session);
      if (sessionEpoch.current !== epoch) return;
      const plaintext = await decryptFileBytes({
        ciphertextB64: bytesToBase64(encrypted), nonceB64: file.fileNonce,
        fileKeyB64: file.fileKey, sha256B64: file.sha256,
      });
      if (sessionEpoch.current !== epoch) return;
      const mimeType = file.mimeType || "application/octet-stream";
      const fileName = safeFileName(file.fileName);
      if (isAndroidApp) {
        if (await saveAndroidDocument(fileName, mimeType, bytesToBase64(plaintext)) && sessionEpoch.current === epoch) {
          setNotice("파일을 저장했습니다.");
        }
        return;
      }
      const url = URL.createObjectURL(new Blob([plaintext], { type: mimeType }));
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      link.rel = "noopener";
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      if (sessionEpoch.current === epoch) setNotice(`파일 열기 또는 저장 실패: ${friendlyError(error)}`);
    } finally {
      if (sessionEpoch.current === epoch) setBusy(false);
    }
  }
  async function viewSecretFile(m:ChatMessage){if(!session||!m.fileEnvelope)return;if(secretAccessUntil<=Date.now()||!secretGatePrivate){setNotice("Arduino PIN으로 비밀 내용을 먼저 여세요.");return}setBusy(true);try{const encrypted=await downloadEncryptedFile(m.fileEnvelope.fileId,session);const plain=await decryptFileBytes({ciphertextB64:bytesToBase64(encrypted),nonceB64:m.fileEnvelope.fileNonce,fileKeyB64:m.fileEnvelope.fileKey,sha256B64:m.fileEnvelope.sha256});const blob=new Blob([plain],{type:m.fileEnvelope.mimeType});const url=URL.createObjectURL(blob);setSecretPreview(old=>{if(old)URL.revokeObjectURL(old.url);return{url,name:m.fileEnvelope!.fileName,mime:m.fileEnvelope!.mimeType}})}catch(e){setNotice(`비밀 첨부 복호화 실패: ${String(e)}`)}finally{setBusy(false)}}

  const keypadActionKeys=[...keypadKeymap].filter(key=>/^[A-D*#]$/.test(key));
  const keypadSettings=<div className="keypad-settings">
    <strong>키패드 설정</strong>
    <p>키패드 종류를 누르면 권장 배선과 키 동작을 자동으로 적용합니다. 직접 바꿀 필요가 없다면 고급 설정은 열지 않아도 됩니다.</p>
    <div className="keypad-preset-row">
      <button type="button" className={keypadColumns===3?"selected":""} onClick={()=>applyKeypadPreset(3)}>4×3 기본 자동 설정</button>
      <button type="button" className={keypadColumns===4?"selected":""} onClick={()=>applyKeypadPreset(4)}>4×4 기본 자동 설정</button>
    </div>
    <div className={`keypad-preview keypad-${keypadColumns}`}>{[...keypadKeymap].map((key,index)=><span key={`${index}-${key}`} className={key===keypadClearKey?"clear-key":key===keypadConfirmKey?"confirm-key":""}>{key}<small>{key===keypadClearKey?"지우기":key===keypadConfirmKey?"확인":""}</small></span>)}</div>
    <div className="keypad-binding-row">
      <label>지우기 키<select value={keypadClearKey} onChange={e=>setKeypadClearKey(e.target.value)}>{keypadActionKeys.map(key=><option key={`clear-${key}`} value={key}>{key}</option>)}</select></label>
      <label>확인 키<select value={keypadConfirmKey} onChange={e=>setKeypadConfirmKey(e.target.value)}>{keypadActionKeys.map(key=><option key={`confirm-${key}`} value={key}>{key}</option>)}</select></label>
    </div>
    <details><summary>고급 키 배치·GPIO 설정</summary>
      <label>물리 키 배치 (왼쪽 위부터 행 순서)<input value={keypadKeymap} maxLength={4*keypadColumns} onChange={e=>setKeypadKeymap(e.target.value.toUpperCase().replace(/[^0-9A-D*#]/g,"").slice(0,4*keypadColumns))}/></label>
      <label>행 R1,R2,R3,R4<input value={keypadRowPins} onChange={e=>setKeypadRowPins(e.target.value.replace(/[^0-9,]/g,""))}/></label>
      <label>열 {keypadColumns===3?"C1,C2,C3":"C1,C2,C3,C4"}<input value={keypadColumnPins} onChange={e=>setKeypadColumnPins(e.target.value.replace(/[^0-9,]/g,""))}/></label>
    </details>
  </div>;

  if(!compatibility)return <main className="auth-shell"><section className="auth-card compatibility-card" role="status"><BrandMark className="brand-mark"/><h1>실행 환경 확인 중</h1><p className="notice">이 기기에서 안전한 암호화와 실시간 연결을 사용할 수 있는지 확인합니다.</p></section></main>;
  if(compatibility.blocking.length>0)return <main className="auth-shell"><section className="auth-card compatibility-card" role="alert"><BrandMark className="brand-mark"/><h1>이 환경에서는 안전하게 실행할 수 없습니다</h1><p>다음 필수 기능을 사용할 수 없습니다.</p><ul>{compatibility.blocking.map(item=><li key={item}>{item}</li>)}</ul><p className="notice">브라우저를 최신 Chrome, Edge, Firefox 또는 Safari로 업데이트하고 HTTPS 주소로 접속하세요. Arduino 펌웨어 설정은 Windows 앱에서만 지원합니다.</p><button className="primary" onClick={()=>location.reload()}>환경을 바꾼 뒤 다시 확인</button></section></main>;
  const capabilities=compatibility.capabilities;

  if (pendingLogin) return <main className="auth-shell"><section className="auth-card">
    <BrandMark className="brand-mark"/><h1>새 기기 로그인 확인</h1>
    <p>이 계정은 새 기기 로그인에 Arduino 확인을 사용합니다.</p>
    {(desktop || capabilities.webSerial && !isAndroidApp) && <button type="button" className="primary"
      disabled={busy} onClick={() => void pendingAction(true)}>연결된 Arduino로 확인</button>}
    <p>이미 로그인한 기기의 ‘기기 관리’에서 이 기기를 선택하고 아래 코드를 입력하세요.</p>
    <code className="approval-code" aria-label="새 기기 확인 코드">{pendingLogin.code || "코드를 새로고침하세요"}</code>
    <button type="button" disabled={busy} onClick={() => void pendingAction(false)}>확인 상태 새로고침</button>
    <button type="button" disabled={busy} onClick={() => leavePending("계정 비밀번호를 입력해 다시 로그인하세요.")}>로그인으로 돌아가기</button>
    <p role="status">{notice}</p></section></main>;

  if (!session) {
    const usernameField = registrationField("username");
    const passwordField = registrationField("password");
    const inviteField = registrationField("invite");
    return <main className="auth-shell workspace-auth">
    <div className="auth-spread">
    <aside className="workspace-welcome" aria-label="AKFES Messenger">
      <img className="auth-sculpture" src="/brand/akfes-sculpture.jpg" width="960" height="1199" alt="" draggable={false}/>
      <div className="auth-wordmark"><strong>AKFES</strong><span>Messenger</span></div>
      <p className="workspace-welcome-footer"><ShieldCheck size={16}/>메시지와 파일은 종단간 암호화로 보호됩니다.</p>
    </aside>
    <section className="auth-card">
    <h1 className="workspace-auth-heading">{authMode === "login" ? "로그인" : "계정 만들기"}</h1>
    {contactIntent && <ContactLinkNotice kind={contactIntent.kind} handle={contactHandle} surface="auth"
      authMode={authMode} onDismiss={clearContactLink}/>}
    {androidConnection.enabled && <AndroidConnectionCard {...androidConnection}/>}
    <div className="auth-mode-tabs" role="group" aria-label="계정 시작 방법"><button type="button" aria-pressed={authMode==="login"} className={authMode==="login"?"selected":""} disabled={busy} onClick={()=>switchAuthMode("login")}>로그인</button><button type="button" aria-pressed={authMode==="register"} className={authMode==="register"?"selected":""} disabled={busy} onClick={()=>switchAuthMode("register")}>회원가입</button></div>
    {authMode==="register"&&<p className="auth-helper">중간에 멈췄다면 같은 아이디·비밀번호로 가입을 이어갈 수 있습니다.</p>}
    <form onSubmit={submitAuth} noValidate={registering}>
      {apiIsConfigurable()&&<label>개발 서버<input value={serverUrl} onChange={e=>setServerUrl(e.target.value)}/></label>}
      <div className="auth-input-group">
        <label>아이디<input {...usernameField.props} value={username} onChange={e=>setUsername(e.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus required placeholder="사용자 아이디"/></label>
        {usernameField.hint}
      </div>
      <div className="auth-input-group">
        <label>비밀번호<input {...passwordField.props} type={showPassword?"text":"password"} value={password} onChange={e=>setPassword(e.target.value)} minLength={10} autoComplete={registering?"new-password":"current-password"} required placeholder="10자 이상"/></label>
        {passwordField.hint}
      </div>
      <div className="auth-options">
        <label><input type="checkbox" checked={rememberUsername} onChange={e=>setRememberUsername(e.target.checked)}/>아이디 기억</label>
        <label><input type="checkbox" checked={showPassword} onChange={e=>setShowPassword(e.target.checked)}/>비밀번호 표시</label>
      </div>
      {registering && <div className="auth-input-group">
        <label>초대 코드<input {...inviteField.props} value={inviteCode} onChange={e=>setInviteCode(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} required placeholder="초대 코드 입력"/></label>
        {inviteField.hint}
      </div>}
      {registering && <fieldset className="signup-board-choice"><legend>비밀채팅용 Arduino</legend>
        <label><input type="radio" name="board-setup" checked={!registerBoardNow} onChange={() => setRegisterBoardNow(false)}/>건너뛰기</label>
        <label><input type="radio" name="board-setup" checked={registerBoardNow} onChange={() => setRegisterBoardNow(true)}/>가입 후 등록하기</label>
        <small>{registerBoardNow ? "Windows 앱에서 보드를 연결해 등록합니다." : "나중에 비밀채팅을 사용할 때 등록할 수 있습니다."}</small>
      </fieldset>}
      {registering && registrationFeedback && <p className="registration-feedback" role="alert">{registrationFeedback}</p>}
      <button className="primary auth-submit" disabled={busy || (androidConnection.enabled && androidConnection.status !== "ready")}>{busy?"처리 중…":registering?"계정 만들기":"로그인"}</button>
    </form>
    {!desktop&&!isAndroidApp&&<details className="auth-security-note"><summary>비밀 대화와 Arduino 안내</summary><p>일반 채팅은 웹에서 바로 사용할 수 있습니다. 비밀채팅용 보드는 Windows 앱에서 등록하세요. 새 기기 로그인에도 보드를 사용하려면 기기 관리에서 켜세요.</p></details>}
    {notice&&<p className="auth-notice" role="status">{notice}</p>}
  </section></div></main>;
  }
  if (adminMode && session) {
    const closeAdmin = () => { history.pushState({}, "", "/"); setAdminMode(false); };
    if (isAdmin) return <AdminPanel key={`${session.userId}:${session.deviceId}`} session={session} onClose={closeAdmin}/>;
    return <main className="auth-shell"><section className="auth-card">
      <h1>{adminAccessState === "checking" ? "관리자 권한 확인 중" : adminAccessState === "denied" ? "관리자 권한 없음" : "관리자 권한 확인 실패"}</h1>
      {adminAccessState === "denied" && <p className="warning">이 계정은 관리자 목록에 등록되어 있지 않습니다.</p>}
      {adminAccessState === "unavailable" && <button className="primary" onClick={() => {
        setAdminAccess(null); setAdminCheckRevision(value => value + 1);
      }}>다시 확인</button>}
      <button onClick={closeAdmin}>메신저로 돌아가기</button>
    </section></main>;
  }
  const renderRealtimeStatus = (chat = false) => (
    <div className={`connection-banner${chat ? " android-chat-connection" : ""}`}>
      <span role="status">{wsState === "connecting" ? "서버에 연결하는 중입니다…" : "연결이 끊겼습니다. 작성 중인 메시지는 그대로 유지됩니다."}</span>
      <button type="button" disabled={wsState === "connecting"} onClick={() => {
        setWsState("connecting"); setWsRetryNonce(value => value + 1);
      }}>{wsState === "connecting" ? "연결 중" : "다시 연결"}</button>
    </div>
  );

  const statusNotice = notice && <div className="toast" role="status" aria-live="polite">
    <span>{notice}</span>
    <button type="button" aria-label="알림 닫기" onClick={() => setNotice("")}>×</button>
  </div>;

  const returnRoom = returnRoomId ? conversations.find(room => room.conversation_id === returnRoomId) : null;
  function emptyInboxContents(username: string) {
    if (search.trim()) {
      if (userSearchState !== "idle") return null;
      return <><strong>일치하는 대화가 없습니다</strong>
        <button type="submit" className="directory-lookup" form="inbox-directory-search">이 아이디 검색</button></>;
    }
    if (inboxLoadState === "error") return <><strong>대화 목록을 불러오지 못했습니다</strong>
      <button type="button" onClick={() => void refreshConversations()}>목록 다시 불러오기</button></>;
    if (inboxLoadState === "loading") return <span role="status">대화 목록을 불러오는 중…</span>;
    if (conversationView === "archived") return <><strong>보관된 대화가 없습니다</strong><span>대화를 보관하면 이곳에서 다시 찾을 수 있습니다.</span></>;
    if (conversationView === "groups") return <strong>아직 그룹 대화가 없습니다</strong>;
    if (conversationView === "unread") return <><strong>모든 메시지를 읽었습니다</strong><span>새 메시지가 오면 이곳에 표시됩니다.</span></>;
    if (conversations.length) return <><strong>대화 목록이 비어 있습니다</strong><span>보관한 대화는 보관함에서 열 수 있습니다.</span></>;
    return <>
      <strong>아직 대화가 없습니다</strong>
      <span>친구의 @아이디를 찾거나 내 아이디를 친구에게 알려주세요.</span>
      <button type="button" className="first-contact-search" onClick={() => searchInputRef.current?.focus()}>
        <MagnifyingGlass size={16}/>친구 아이디 찾기
      </button>
      <ShareHandle username={username}/>
    </>;
  }

  return <main className={`messenger-shell community-workspace ${selected?"chat-selected":""}`}>
    <aside className="sidebar">
      <header className={workspaceId ? "sidebar-header space-server-header" : "sidebar-header"}>
        <div className="sidebar-identity">
          <h1><BrandMark className="inbox-heading-mark"/>{workspaceId ? <bdi>{activeServer?.name || "서버"}</bdi> : "대화"}{!workspaceId && totalUnread > 0 && <b className="unread-total" aria-label={`안 읽은 메시지 ${totalUnread}개`}>{totalUnread > 99 ? "99+" : totalUnread}</b>}</h1>
          <div className="inbox-account">{activeServer ? <span>멤버 {activeServer.member_count}명</span> : <bdi>@{session.username}</bdi>}<span className={`status ${wsState}`}>{wsState === "online" ? "온라인" : wsState === "connecting" ? "연결 중" : "오프라인"}</span></div>
        </div>
        <button type="button" className="menu-trigger account-menu" aria-label="메뉴" title="계정 메뉴" aria-expanded={showMainMenu} onClick={() => setShowMainMenu(v => !v)}>
          <ProfileAvatar session={session} userId={session.userId} label={session.username}/><DotsThree size={18}/>
        </button>
        {showMainMenu&&<div className="popover-menu sidebar-menu">
          <span className="menu-section">계정</span>
          <ShareHandle key={session.userId + ":" + session.deviceId} username={session.username} session={session}/>
          <button onClick={()=>{setShowMainMenu(false);setShowProfile(true)}}>프로필</button><button onClick={()=>openSocial()}>친구 · 그룹 · 서버</button>{capabilities.notifications&&notificationPermission!=="granted"&&<button onClick={()=>{setShowMainMenu(false);void enableNotifications()}}>알림 켜기</button>}<span className="menu-section">보안</span><button onClick={()=>{setShowMainMenu(false);setShowDevices(true)}}>기기 관리</button><button onClick={openArduino}>비밀채팅용 Arduino</button>{isAdmin&&<button onClick={()=>{setShowMainMenu(false);history.pushState({},"","/admin");setAdminMode(true)}}>관리자 패널</button>}<button className="menu-danger" onClick={()=>void performLogout()}>로그아웃</button>
        </div>}
      </header>
      {!selected && statusNotice}
      {!selected && contactKind && (contactKind !== "contact" || contactIntent?.openedWhileSignedIn) && <ContactLinkNotice kind={contactKind} handle={contactHandle} surface="inbox"
        onDismiss={clearContactLink} onFind={() => showContactSearch(true)}/>}
      {!selected && returnRoom && <button type="button" className="contact-return" onClick={() => {
        changeSearch("");
        setConversationView(returnRoom.archived ? "archived" : "all");
        chooseConversation(returnRoom);
      }}><ArrowLeft size={16}/>이전 대화로 돌아가기</button>}
      {wsState !== "online" && renderRealtimeStatus()}
      {workspaceId ? activeServer ? <ServerChannelList server={activeServer} channels={activeServer.channels}
        selectedId={selected?.conversation_id ?? null} onSelect={chooseConversation}
        onManage={() => openSocial("servers", workspaceId)} onAddChannel={() => openSocial("servers", workspaceId, "create-channel")}/>
        : <div className="sidebar-empty" role="status">{inboxLoadState === "error" ? <><strong>채널 목록을 불러오지 못했습니다.</strong>
          <button type="button" onClick={()=>void refreshConversations()}>목록 다시 불러오기</button></> : "채널을 불러오는 중…"}</div>
        : <><form id="inbox-directory-search" className="search-box" onSubmit={runSearch}>
        <MagnifyingGlass className="workspace-search-icon" size={16}/>
        <input
          ref={searchInputRef}
          aria-label="대화 또는 사용자 검색"
          aria-keyshortcuts={macKeyboard ? "Meta+K" : "Control+K"}
          placeholder="대화 또는 사용자 검색"
          enterKeyHint="search"
          autoCapitalize="none"
          autoCorrect="off"
          value={search}
          onChange={event => changeSearch(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Escape" && search && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
              event.preventDefault();
              event.stopPropagation();
              changeSearch("");
            }
          }}
        />
        {search ? (
          <div className="workspace-search-actions">
            <button type="button" aria-label="검색어 지우기" onClick={() => {
              changeSearch(""); searchInputRef.current?.focus();
            }}><X size={14}/></button>
            <button type="submit" aria-label="아이디로 사용자 찾기" title="아이디로 사용자 찾기" disabled={userSearchState === "loading"}>
              <MagnifyingGlass size={15}/>
            </button>
          </div>
        ) : <kbd className="workspace-search-shortcut" aria-hidden="true">{searchShortcut}</kbd>}
      </form>
      {searchResults.length > 0 && <div className="search-results" role="group" aria-label="사용자 검색 결과">
        {searchResults.map(user => {
          const room = conversations.find(item => item.type === "direct" && item.peer?.user_id === user.user_id);
          return <button key={user.user_id} type="button" disabled={openingPeer !== null} onClick={() => {
            if (room) {
              changeSearch("");
              setConversationView(room.archived ? "archived" : "all");
              chooseConversation(room);
            } else void startConversation(user);
          }}>
            <ProfileAvatar session={session} userId={user.user_id} label={user.nickname || user.username}/>
            <span className="directory-person"><strong>{user.nickname || user.username}</strong><small>@{user.username}</small></span>
            <span className="directory-action">{room ? "대화 열기" : openingPeer === user.user_id ? "요청 중…" : "대화 요청"}</span>
          </button>;
        })}
      </div>}
      {userSearchState !== "idle" && <div className="sidebar-search-status">
        <span role="status">{userSearchState === "loading" ? "사용자를 찾는 중…"
          : userSearchState === "invalid" ? "사용자 아이디는 영문, 숫자, 밑줄, 점, 하이픈으로 3~64자입니다."
          : userSearchState === "limited" ? "검색 요청이 많습니다. 잠시 후 다시 시도하세요."
          : userSearchState === "error" ? "사용자 검색을 완료하지 못했습니다."
          : searchResults.length ? "사용자를 찾았습니다." : "이 아이디로 찾을 수 있는 사용자가 없습니다. 철자와 상대방의 아이디 검색 허용 설정을 확인하세요."}</span>
        {(userSearchState === "error" || userSearchState === "limited") &&
          <button type="submit" form="inbox-directory-search" onClick={() => searchInputRef.current?.focus()}>다시 검색</button>}
      </div>}
      <div className="conversation-filter" role="tablist" aria-label="대화 필터">
        {inboxFilters.map(({id, label}, index) => <button type="button" role="tab" key={id} id={`inbox-tab-${id}`}
          aria-controls="inbox-conversations" aria-selected={conversationView === id}
          tabIndex={conversationView === id ? 0 : -1} className={conversationView === id ? "selected" : ""}
          onClick={() => setConversationView(id)} onKeyDown={event => {
            const last = inboxFilters.length - 1;
            const positions: Record<string, number> = {
              ArrowLeft: (index + last) % inboxFilters.length, ArrowRight: (index + 1) % inboxFilters.length,
              Home: 0, End: last,
            };
            const next = positions[event.key];
            if (next === undefined) return;
            event.preventDefault();
            const nextId = inboxFilters[next].id;
            setConversationView(nextId);
            document.getElementById(`inbox-tab-${nextId}`)?.focus();
          }}>{label}</button>)}
      </div>
      {conversationView === "groups" && <div className="group-list-heading"><h2>그룹 대화</h2>
        <button type="button" onClick={() => openSocial("groups")}>그룹 만들기</button></div>}
      <div className="conversation-list" id="inbox-conversations" role="tabpanel" aria-labelledby={`inbox-tab-${conversationView}`}>{visibleConversations.length === 0
        ? <div className="sidebar-empty">{emptyInboxContents(session.username)}</div>
        : visibleConversations.map(room => {
        const label = room.type === "direct" ? room.peer?.nickname || room.peer?.username || "대화" : room.title || (room.type === "channel" ? "채널" : "그룹");
        const savedDraft = loadDraft(session.userId, room.conversation_id).replace(/\s+/g, " ").trim();
        const pending = room.request_status === "pending";
        const typing = peerTypingConversation === room.conversation_id;
        const hasAttachmentDraft = draftFiles.get(room.conversation_id)?.secret === false;
        const detail = pending ? (room.incoming_request ? "새 대화 요청" : "수락 대기 중")
          : typing ? "입력 중…" : savedDraft ? `초안 · ${savedDraft.slice(0, 34)}` : hasAttachmentDraft ? "초안 · 첨부 파일" : "";
        const active = selected?.conversation_id === room.conversation_id;
        const timestamp = room.last_message?.created_at;
        return <button key={room.conversation_id} className={active ? "selected" : ""} data-unread={room.unread_count > 0}
          aria-current={active ? "true" : undefined} onClick={() => chooseConversation(room)}>
          <RoomAvatar room={room} session={session} label={label}/>
          <span className="conversation-copy">
            <strong>{room.pinned && <span className="pin-label">고정 · </span>}{room.type === "channel" ? `# ${label}` : label}</strong>
            <small>{roomDescription(room)}{room.muted && " · 알림 꺼짐"}</small>
            {detail && <small className={pending ? "request-label" : typing ? "typing-label" : "draft-label"}>{detail}</small>}
          </span>
          <span className="conversation-meta">
            {timestamp && <time dateTime={timestamp}>{formatConversationTime(timestamp)}</time>}
            {room.unread_count > 0 && <b className="unread-badge" aria-label={`안 읽은 메시지 ${room.unread_count}개`}>{room.unread_count > 99 ? "99+" : room.unread_count}</b>}
          </span>
        </button>;
      })}</div></>}
      <WorkspaceRail servers={servers} activeServerId={workspaceId} unreadByServer={unreadByServer}
        onHome={() => {
          setWorkspaceId(null); newlyCreatedServer.current = null; setShowMainMenu(false);
          chooseConversation(null);
        }}
        onSelectServer={id => { const server = servers.find(item => item.server_id === id); if (server) enterServer(id, server.channels); }}
        onCreateServer={() => openSocial("servers")} onCommunity={() => openSocial()}
        onProfile={() => setShowProfile(true)} onDevices={() => setShowDevices(true)}/>
    </aside>
    <section className="chat-panel">{selected?<><header className="chat-header"><button type="button" className="mobile-back header-icon" aria-label="대화 목록으로" onClick={()=>chooseConversation(null)}><ArrowLeft size={23}/></button><ConversationHeading room={selected} session={session} title={conversationTitle} typing={peerIsTyping} onViewProfile={setPeerProfileId}/><div className="chat-actions">{selected.type==="direct"&&selected.request_status==="accepted"&&<><button className="header-icon" type="button" title="음성 통화" aria-label="음성 통화" disabled={!capabilities.webRtc||wsState!=="online"||!allPeerDevicesVerified} onClick={()=>window.dispatchEvent(new CustomEvent("akfes:start-call",{detail:{conversation:selected,media:"audio"}}))}><Phone size={19}/></button><button className="header-icon" type="button" title="영상 통화" aria-label="영상 통화" disabled={!capabilities.webRtc||wsState!=="online"||!allPeerDevicesVerified} onClick={()=>window.dispatchEvent(new CustomEvent("akfes:start-call",{detail:{conversation:selected,media:"video"}}))}><VideoCamera size={20}/></button></>}<button className="header-icon" type="button" title={`대화에서 검색 (${messageSearchShortcut})`} ref={messageSearchTrigger} aria-label="대화에서 검색" aria-keyshortcuts={macKeyboard ? "Meta+F" : "Control+F"} aria-expanded={showMessageSearch} onClick={()=>showMessageSearch ? closeMessageSearch() : setShowMessageSearch(true)}><MagnifyingGlass size={20}/></button><button className="header-icon" type="button" title="대화 설정" aria-label="대화 설정" aria-expanded={showChatMenu} onClick={()=>setShowChatMenu(v=>!v)}><DotsThree size={22}/></button>{showChatMenu&&<div className="popover-menu chat-menu"><button type="button" onClick={()=>void changeConversationSetting({pinned:!selected.pinned})}>{selected.pinned?"고정 해제":"상단에 고정"}</button><button type="button" onClick={()=>void changeConversationSetting({muted:!selected.muted})}>{selected.muted?"알림 켜기":"알림 끄기"}</button><button type="button" onClick={()=>void changeConversationSetting({archived:!selected.archived})}>{selected.archived?"보관함에서 복원":"대화 보관"}</button></div>}</div></header>
      {contactKind && <ContactLinkNotice kind={contactKind} handle={contactHandle} surface="chat"
        onDismiss={clearContactLink} onFind={() => showContactSearch(true)}/>}
      {statusNotice}
      {isAndroidApp && wsState !== "online" && renderRealtimeStatus(true)}
      {selected.request_status==="pending"&&<div className="conversation-request-banner"><span>{selected.incoming_request?"이 사용자가 대화를 요청했습니다.":"상대방의 수락을 기다리는 중입니다."}</span>{selected.incoming_request&&<div><button className="primary" onClick={()=>void respondToConversation(true)} disabled={busy}>수락</button><button onClick={()=>void respondToConversation(false)} disabled={busy}>거절</button></div>}</div>}
      <button className={`security-summary ${allPeerDevicesVerified?"verified":"attention"}`} type="button" onClick={()=>setShowPeerSecurity(true)} disabled={!conversationAccepted||peerLoadState==="loading"}><ShieldCheck size={17}/><span>{!conversationAccepted?"대화 요청 처리 전":allPeerDevicesVerified?"안전번호 확인 완료 · 메시지 사용 가능":peerLoadState==="loading"&&peerKeysStable?"검증된 장치 키 재확인 중":peerLoadState==="loading"?"상대 장치 정보 불러오는 중…":peerLoadState==="error"?"상대 장치 정보를 불러오지 못함":"상대 장치 안전번호 확인 필요"}</span><b>보안 정보</b></button>
      {showMessageSearch && <section className="message-search" role="search" aria-label="대화 내용 검색">
        <input autoFocus ref={messageSearchField} value={messageSearch} onChange={event => setMessageSearch(event.target.value)}
          placeholder="메시지 또는 파일 이름 검색" aria-label="이 대화에서 검색"/>
        <button type="button" onClick={closeMessageSearch}>닫기</button>
        <div className="message-search-status">
          <small role="status" aria-atomic="true">{messageQuery && `결과 ${visibleMessages.length}개 · `}불러온 메시지 {roomMessages.length}개</small>
          {messagesHasMore && <button className="search-earlier" type="button" onClick={() => void loadOlderMessages()}
            disabled={loadingOlderMessages || peerLoadState !== "ready"}>{loadingOlderMessages ? "불러오는 중…" : "이전 메시지 더 찾기"}</button>}
        </div>
      </section>}
      {peerProfileId && <PeerProfileDialog key={session.userId + ":" + session.deviceId + ":" + peerProfileId} session={session} userId={peerProfileId} onClose={()=>setPeerProfileId(null)}/>}
      {showPeerSecurity&&<div className="modal-backdrop"><section className={`device-modal protection-mode-${securityViewMode}`} role="dialog" aria-modal="true" aria-label="상대 장치 신원 확인"><header><strong>대화 보호 정보</strong><button onClick={()=>setShowPeerSecurity(false)}>닫기</button></header><div className="protection-view-tabs" role="group" aria-label="보호 정보 표시 방식"><button aria-pressed={securityViewMode==="general"} onClick={()=>chooseSecurityView("general")}>일반 보기</button><button aria-pressed={securityViewMode==="security"} onClick={()=>chooseSecurityView("security")}>보안 보기</button></div><p>메시지·파일·통화는 안전번호를 확인한 장치와 주고받습니다. 표시 방식에 관계없이 같은 보호가 적용됩니다.</p>{securityViewMode==="general"&&<p className="protection-summary">확인된 상대 장치 {peerKeys.filter(k=>peerTrust[k.device_id]?.status==="verified").length}/{peerKeys.length}대 · 키 변경 경고 {peerKeys.filter(k=>peerTrust[k.device_id]?.status==="changed").length}대</p>}
<section className={!allPeerDevicesVerified?"security-blocker":"peer-security"}><strong>{allPeerDevicesVerified?"상대 장치 신원 확인 완료":peerLoadState==="loading"?"상대 장치 정보 불러오는 중":peerLoadState==="error"?"상대 장치 정보를 불러오지 못함":"전송 전 상대 장치 확인 필요"}</strong>{peerLoadError&&<p className="warning">{peerLoadError}</p>}{peerLoadState==="ready"&&peerKeys.length===0&&<p className="notice">상대방이 승인된 장치에서 한 번 로그인해야 전송할 수 있습니다.</p>}{peerKeys.map(k=>{const t=peerTrust[k.device_id];const member=remoteUsers.find(user=>user.user_id===peerKeyOwners[k.device_id]);return <div key={k.device_id} role="group" aria-label={`@${member?.username??"?"} 장치 ${k.device_id}`} className="member-device"><strong>{member?.nickname||member?.username||"참여자"}</strong> <small>@{member?.username}</small> <code>{k.device_id.slice(0,8)}</code> · <b>{t?.status==="verified"?"검증됨":t?.status==="changed"?"키 변경 감지":"검증 대기"}</b>{t?.safetyNumber&&<small style={{display:"block"}}>Safety Number: {t.safetyNumber}</small>}{t?.status!=="verified"&&<button className="primary" onClick={()=>void verifyPeerDevice(k)}>번호 비교하고 이 장치 검증</button>}</div>})}</section>
      <section className="peer-security"><strong>내 다른 장치 기록 동기화</strong><p>이 장치와 다른 내 장치에 표시된 안전번호를 비교한 뒤 확인하세요. 확인한 장치에만 일반 메시지와 파일 기록을 전송합니다.</p>{ownKeys.filter(k=>k.device_id!==session.deviceId).map(k=>{const t=peerTrust[k.device_id];return <div key={k.device_id}><code>{k.device_id.slice(0,8)}</code> · <b>{t?.status==="verified"?"동기화 허용":t?.status==="changed"?"키 변경 감지":"확인 필요"}</b>{t?.status!=="verified"&&<button onClick={()=>void verifyPeerDevice(k)}>내 장치 안전번호 확인</button>}</div>})}</section>
      <button onClick={()=>setSyncVersion(v=>v+1)}>장치 목록 새로고침</button></section></div>}
      <div className={streamAuthors ? "messages community-stream" : "messages"} ref={messageListRef} onScroll={updateMessageScrollState} aria-busy={peerLoadState==="loading"}>{messagesHasMore&&!showMessageSearch&&<button type="button" className="load-older" onClick={()=>void loadOlderMessages()} disabled={loadingOlderMessages}>{loadingOlderMessages?"이전 메시지 불러오는 중…":"이전 메시지 불러오기"}</button>}{peerLoadState==="loading"&&messages.length===0&&<div className="message-skeleton" role="status" aria-label="대화 내용을 불러오는 중"><i></i><i></i><i></i></div>}{peerLoadState==="ready"&&visibleMessages.length===0&&<div className="messages-empty"><strong>{messageQuery?"검색 결과가 없습니다":"아직 메시지가 없습니다"}</strong><span>{messageQuery?(messagesHasMore?"이전 메시지를 더 찾거나 검색어를 바꿔 보세요.":"다른 검색어를 입력해 보세요."):conversationAccepted?"첫 메시지를 보내 대화를 시작하세요.":"대화 요청이 수락되면 메시지를 보낼 수 있습니다."}</span></div>}{visibleMessages.map((m, index) => {
        const previous = visibleMessages[index - 1];
        const day = calendarDayLabel(m.created_at, previous?.created_at);
        const time = formatTime(m.created_at);
        const mine = m.sender_device_id === session.deviceId || ownKeys.some(k => k.device_id === m.sender_device_id);
        const secretFile = m.message_type === "secret_file";
        const secretMessage = m.message_type === "secret_text" || secretFile;
        const showStatus = mine && m.logical_message_id === lastOutgoingLogicalId;
        const read = showStatus && selected.type === "direct"
          && receiptCoversMessage(selected.peer_last_read_at, selected.peer_last_read_logical_message_id, m.created_at, m.logical_message_id);
        const author = streamAuthors?.get(m.sender_device_id);
        const previousAuthor = previous && streamAuthors?.get(previous.sender_device_id);
        const startsRun = streamAuthors && Boolean(messageQuery || !author || previousAuthor?.userId !== author.userId
          || !withinAuthorRun(m.created_at, previous?.created_at));
        const displayName = author?.label ?? "작성자 정보 없음";
        const showHandle = author && displayName !== author.username;
        const eligible = Boolean(replySources.get(rowKey(m)));
        const source = m.replyTo ? replySources.get(messageKey(m.replyTo.senderDeviceId, m.replyTo.logicalMessageId)) : undefined;
        return <Fragment key={m.message_id}>
          {day && <div className="timeline-day" role="separator" aria-label={day}><time dateTime={m.created_at ?? undefined}>{day}</time></div>}
          <article id={"message-" + m.message_id} tabIndex={-1}
          aria-label={streamAuthors ? `${displayName}${showHandle ? ` (@${author.username})` : ""} 메시지` : undefined}
          data-group-start={startsRun ?? undefined}
          className={`bubble ${mine ? "mine" : "theirs"} ${streamAuthors ? "community-message" : ""} ${m.decryptError ? "error" : ""} ${secretMessage ? "secret-content" : ""}`}>
          {startsRun && <>
            <span aria-hidden="true" className="stream-author-mark" data-tone={author?.tone ?? "unknown"}>{author?.initial ?? "?"}</span>
            <header className="stream-author"><strong className="message-sender"><bdi>{displayName}</bdi></strong>
              {showHandle && <bdi className="stream-author-handle">@{author.username}</bdi>}
              {mine && <span className="stream-self">나</span>}
            </header>
          </>}
          {m.replyTo && eligible && (source ? <button type="button" className="reply-quote" aria-label="원문으로 이동" aria-describedby={"quote-" + m.message_id}
            onClick={() => jumpToOriginal(source)}>
            <ReplySummary id={"quote-" + m.message_id} author={replyAuthor(source)} message={source}/>
          </button> : source === undefined && messagesHasMore ? <button type="button" className="reply-quote unavailable"
            disabled={loadingOlderMessages || peerLoadState !== "ready"} onClick={() => void loadOlderMessages()}>
            답장 원문 · 이전 메시지 불러오기
          </button> : <span className="reply-quote unavailable">이 기기에서 확인할 수 없는 원문</span>)}
          {(m.message_type === "file" || secretFile) && m.fileEnvelope ? <button className="file-bubble"
            onClick={() => secretFile ? void viewSecretFile(m) : void downloadFile(m)} disabled={busy}>
            <Paperclip size={20} className="file-glyph"/>
            <b id={"content-" + m.message_id}>{secretFile ? "비밀 파일" : "파일"} · {m.fileEnvelope.fileName}</b>
            <small>{Math.ceil(m.fileEnvelope.size / 1024)} KB · {secretFile ? "메모리 열람만" : "암호문 무결성 검증"}</small>
          </button> : m.secretLocked ? <button type="button" className="secret-unlock" id={"content-" + m.message_id}
            disabled={busy || !capabilities.localStorage} onClick={() => void openSecretChat()}>
            {arduinoSetupRequired ? "Arduino 등록하고 비밀 내용 열기" : "비밀 내용 열기"}
          </button> : <p id={"content-" + m.message_id} dir={streamAuthors ? "auto" : undefined}>{m.plaintext}</p>}
          <footer className="message-meta" data-incoming-id={!mine ? m.message_id : undefined}
            data-readable={!mine && !m.decryptError && !m.secretLocked}>
            {messageQuery && <button type="button" className="search-context-action" aria-describedby={"content-" + m.message_id}
              onClick={() => jumpToOriginal(m)}>대화에서 보기</button>}
            {eligible && !secretSend && <button type="button" className="reply-action" aria-label="답장" title="답장" aria-describedby={"content-" + m.message_id}
              disabled={busy || Boolean(pendingDelivery)} onClick={() => {
                changeDraftReply(rowKey(m));
                composerInputRef.current?.focus();
              }}><Reply size={15}/></button>}
            <time dateTime={m.created_at ?? undefined}>{time}</time>
            {showStatus && <span className={read ? "read" : "sent"}>{read && <Check size={13}/>} {read ? "읽음" : "전송됨"}</span>}
          </footer>
        </article></Fragment>;
      })}{peerIsTyping&&<div className="typing-indicator" aria-label={`${conversationTitle}에서 입력 중`}><i></i><i></i><i></i></div>}</div>
      {showJumpToLatest&&!showMessageSearch&&<button type="button" className="jump-to-latest" onClick={()=>scrollToLatest()}>새 메시지로 이동</button>}
      <div className="composer-area">
      {pendingDelivery && <section className="delivery-recovery" aria-label="전송 상태 확인">
        <div>
          <strong>{deliveryAction ? "전송 상태 확인 중…" : "전송 확인이 필요합니다"}</strong>
          <p>{pendingDelivery.secret ? "서버가 비밀 메시지를 받았는지 확인할 수 있습니다."
            : "서버에서 확인하거나, 같은 전송을 중복 없이 다시 시도할 수 있습니다."}</p>
        </div>
        <div className="delivery-actions">
          <button type="button" onClick={() => void reconcileDelivery(false)} disabled={busy}>전송 상태 확인</button>
          {!pendingDelivery.secret && <button type="button" onClick={() => void reconcileDelivery(true)} disabled={busy || !peerKeysStable}>같은 전송 재시도</button>}
          <button type="button" onClick={() => setForgetDeliveryPrompt(pendingDelivery.id)} disabled={busy}>추적 종료</button>
        </div>
        {forgetDeliveryPrompt === pendingDelivery.id && <div className="delivery-confirm">
          <p>서버에 이미 도착했을 수 있습니다. 추적을 종료하고 새로 보내면 중복될 수 있습니다.</p>
          <button type="button" onClick={() => setForgetDeliveryPrompt(null)} disabled={busy}>취소</button>
          <button type="button" onClick={() => void stopCheckingDelivery()} disabled={busy}>확인</button>
        </div>}
      </section>}
      {(!conversationAccepted||!peerKeysStable||secretSend&&!allPeerDevicesVerified)&&<div className="send-blocker" role="status"><span>{!conversationAccepted?"대화 요청이 수락되면 메시지를 보낼 수 있습니다.":peerLoadState==="loading"?"상대 장치 정보를 불러오는 중입니다.":peerLoadState==="error"?"상대 장치 정보를 불러오지 못했습니다.":!peerKeysStable?"상대 장치 안전번호를 확인해야 메시지를 보낼 수 있습니다.":"비밀 메시지는 상대 장치 안전번호 확인이 필요합니다."}</span>{conversationAccepted&&<button type="button" onClick={()=>setShowPeerSecurity(true)} disabled={peerLoadState==="loading"}>확인하기</button>}</div>}
      {draftReplyKey && !secretSend && <div className="composer-reply" role="group" aria-label="답장 대상">
        <Reply size={16}/>
        {draftReplySource ? <ReplySummary author={replyAuthor(draftReplySource)} message={draftReplySource}/>
          : <span className="reply-summary"><strong>답장 대상</strong><small>{messagesHasMore
            ? "이전 메시지를 불러와 원문을 확인하세요." : "현재 원문을 확인할 수 없습니다."}</small></span>}
        <button type="button" aria-label="답장 취소" title="답장 취소" disabled={busy || Boolean(pendingDelivery)}
          onClick={() => { changeDraftReply(null); composerInputRef.current?.focus(); }}><X size={16}/></button>
      </div>}
      {selectedFile && <div className="selected-file" role="group" aria-label="선택한 첨부 파일">
        <Paperclip size={20}/>
        <div className="attachment-details" id="attachment-details" aria-live="polite">
          <span className="attachment-name" title={selectedFile.name}>{selectedFile.name || "이름 없는 파일"}</span>
          <small>{attachmentSize(selectedFile.size)}</small>
          {attachmentTooLarge ? <p className="attachment-limit" role="alert">25 MiB 이하의 파일을 선택해 주세요.</p>
            : draft.trim() && <p>파일을 먼저 보내고 작성한 글은 입력창에 남깁니다.</p>}
        </div>
        <button type="button" onClick={() => { changeSelectedFile(null); composerInputRef.current?.focus(); }}
          disabled={attachmentLocked}>첨부 취소</button>
      </div>}
      {showComposerOptions && <div className="composer-options" id="composer-options-panel">
        {!capabilities.localStorage && <p className="compatibility-inline">이 브라우저의 로컬 저장소를 사용할 수 없어 Arduino 비밀 기능만 비활성화했습니다.</p>}
        <div className="secret-toolbar">
          <label className="secret-toggle" title="Arduino PIN 승인 후에만 전송·열람할 비밀 메시지"><input type="checkbox" checked={secretSend}
            onChange={e => changeSecretSend(e.target.checked)} disabled={!capabilities.localStorage || attachmentLocked}/><span>비밀 메시지로 보내기</span></label>
          <button className="secret-unlock" type="button" onClick={() => void openSecretChat()} disabled={!capabilities.localStorage || busy || !conversationAccepted}>{arduinoSetupRequired ? "비밀채팅용 Arduino 등록" : secretGatePublic ? "PIN으로 비밀 내용 열기" : "비밀 채팅 준비"}</button>
        </div>
      </div>}
      <form className="composer" onSubmit={submitMessage}>
        <div className="compose-tools">
          <button type="button" className="composer-options-trigger" aria-label="보안 옵션" title="보안 옵션" aria-expanded={showComposerOptions}
            aria-controls={showComposerOptions ? "composer-options-panel" : undefined} data-secret={secretSend} onClick={() => setShowComposerOptions(v => !v)}>
            <Sliders size={19}/>{secretSend && <b>비밀</b>}
          </button>
          <label className="file-button" title="파일 첨부"><Paperclip size={21}/><span>파일</span><input key={selected.conversation_id} type="file" aria-label="파일 첨부"
            disabled={attachmentLocked} onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) changeSelectedFile(file);
            }}/></label>
        </div>
        <div className="message-field">
          <textarea ref={composerInputRef} rows={1} maxLength={4000} aria-label="메시지"
            aria-describedby={selectedFile ? "composer-help attachment-details" : "composer-help"}
            value={draft} onChange={e => changeDraft(e.target.value)}
            onPaste={event => {
              const files = event.clipboardData.files;
              if (!files.length) return;
              event.preventDefault();
              if (attachmentLocked) return;
              if (files.length === 1) changeSelectedFile(files[0]);
              else setNotice("파일은 한 번에 하나씩 붙여넣어 주세요.");
            }}
            onKeyDown={e=>{if(e.key!=="Enter"||e.shiftKey||e.nativeEvent.isComposing)return;e.preventDefault();e.currentTarget.form?.requestSubmit()}}
            placeholder={!conversationAccepted ? "대화 요청 수락을 기다리는 중" : selectedFile ? "파일 다음에 보낼 메시지" : "메시지를 입력하세요"}
            disabled={busy || !conversationAccepted}/>
          {draft.length>3200&&<small className="draft-count">{draft.length}/4000</small>}
        </div>
        <button className="primary send-button" aria-label={secretSend?"비밀 메시지 전송":"메시지 전송"}
          aria-describedby={selectedFile ? "attachment-details" : undefined}
          disabled={attachmentLocked||attachmentTooLarge||Boolean(draftReplyKey && !draftReplySource)||!peerKeysStable||(secretSend&&(arduinoSetupRequired||!allPeerDevicesVerified||isAndroidApp||(!desktop&&!capabilities.webSerial)))||(!draft.trim()&&!selectedFile)}>
          <PaperPlane size={20}/><span>{busy?sendState==="uploading"?"업로드 중":sendState==="sending"?"전송 중":"암호화 중":sendState==="failed"?"다시 전송":secretSend?"비밀 전송":"전송"}</span>
        </button>
        <small id="composer-help" className="composer-help">Enter 전송 · Shift+Enter 줄바꿈</small>
      </form>{sendState==="failed"&&<p className="send-recovery">전송하지 못했습니다. 내용과 선택한 파일은 그대로 유지됩니다.</p>}</div>
    </>:<div className="empty-state">
      <div className="workspace-brand-field" aria-hidden="true"><BrandMark/></div>
      {workspaceId ? <h2>대화할 채널을 선택하세요</h2> : <>
      <h2>{inboxLoadState === "ready" && conversations.length === 0 ? "첫 대화를 시작하세요" : "대화를 선택하세요"}</h2>
      <p>{inboxLoadState === "ready" && conversations.length === 0 ? "친구의 아이디를 검색하고 대화를 요청하세요. 상대방이 수락하면 메시지를 보낼 수 있습니다." : "왼쪽 목록에서 대화를 열거나 새로운 사용자를 검색하세요."}</p>
      <button type="button" className="empty-action" onClick={() => searchInputRef.current?.focus()}>
        <MagnifyingGlass size={18}/>사용자 찾기<kbd aria-hidden="true">{searchShortcut}</kbd>
      </button></>}
    </div>}
    </section>
      {showArduino && <dialog ref={boardDialog} className="device-modal trusted-device-dialog board-dialog" aria-label="비밀채팅용 Arduino"
        onCancel={e => { e.preventDefault(); if (!arduinoBusy) setShowArduino(false); }}>
        <header><strong>비밀채팅용 Arduino</strong>
          <button type="button" disabled={arduinoBusy} onClick={() => setShowArduino(false)}>닫기</button></header>
        <div className="arduino-panel">
          {enrollmentMode === null ? <p>계정의 보드 등록 상태를 확인하고 있습니다.</p>
            : enrollmentMode === "configured" ? <p>등록된 보드를 USB로 연결하면 키패드 PIN으로 비밀채팅을 열 수 있습니다.</p>
            : enrollmentMode === "rebind" ? <p>이전 기기에 등록한 보드를 연결하고 기존 키패드 PIN으로 확인하세요.</p>
            : <p>비밀 메시지와 파일을 사용하려면 이 계정에 보드를 한 번 등록하세요. 일반 대화와 기기 로그인은 지금 바로 사용할 수 있습니다.</p>}
          {desktop && <>
            {firmwareAvailable === false && <p>{FIRMWARE_SETUP_NOTICE}</p>}
            {firmwareAvailable && enrollmentMode && enrollmentMode !== "rebind" && <details open={enrollmentMode !== "configured"}>
              <summary>{enrollmentMode === "first" ? "첫 보드 등록" : "키패드 PIN·키 배치 변경"}</summary>
              <form onSubmit={e => {e.preventDefault(); void changeArduinoPin();}}>
                <p>지원되는 보드 한 대를 USB에 연결하세요. 키패드 PIN은 보드에서 직접 입력합니다.</p>
                {enrollmentMode === "first" && <label>계정 비밀번호<input type="password" autoComplete="current-password"
                  required value={boardPassword} onChange={e => setBoardPassword(e.target.value)} disabled={arduinoBusy}/></label>}
                {keypadSettings}
                <button className="primary" type="submit" disabled={arduinoBusy || (enrollmentMode === "first" && !boardPassword)}>
                  {arduinoBusy ? "설정 중…" : enrollmentMode === "first" ? "Arduino 등록" : "현재 PIN으로 확인하고 변경"}
                </button>
              </form>
              {enrollmentMode === "configured" && <button type="button" disabled={arduinoBusy}
                onClick={() => void migrateLegacyKeypadFirmware()}>이전 펌웨어를 키패드용으로 전환</button>}
            </details>}
          </>}
          {enrollmentMode === "rebind" && (desktop || capabilities.webSerial && !isAndroidApp) && <button className="primary" type="button" disabled={arduinoBusy} onClick={() => void changeArduinoPin()}>기존 보드 다시 연결</button>}
          {!desktop && (enrollmentMode === "first" || enrollmentMode === "rebind" && (isAndroidApp || !capabilities.webSerial)) && <p>개인 펌웨어를 준비한 Windows 앱에 같은 계정으로 로그인한 뒤, 메뉴에서 ‘비밀채팅용 Arduino’를 여세요.</p>}
          {!desktop && enrollmentMode === "configured" && <p>{capabilities.webSerial && !isAndroidApp
            ? "아래에서 USB 보드를 선택하고 키패드에 PIN을 입력하세요."
            : "등록한 보드를 컴퓨터에 연결하고 Mac·Windows 앱이나 USB 직렬 연결을 지원하는 브라우저에서 비밀채팅을 여세요."}</p>}
          <div className="arduino-controls">
            <button type="button" disabled={arduinoBusy} onClick={() => {setArduinoStatus(""); setEnrollmentRevision(v => v + 1);}}>등록 상태 다시 확인</button>
            {desktop && <button type="button" disabled={arduinoBusy || arduinoDetecting} onClick={() => void refreshArduinoPorts()}>USB 보드 찾기</button>}
            {enrollmentMode === "configured" && (desktop || capabilities.webSerial && !isAndroidApp) &&
              <button type="button" disabled={arduinoBusy} onClick={() => {
                setArduinoBusy(true);
                const selectedPort = desktop ? Promise.resolve() : selectWebArduinoPort();
                void selectedPort.then(() => authArduino("arduino.connect")).catch(e => setArduinoStatus(friendlyError(e))).finally(() => setArduinoBusy(false));
              }}>보드 연결 확인</button>}
          </div>
          <small role="status">{arduinoStatus}</small>
        </div>
      </dialog>}
      {showDevices && <TrustedDevicePanel key={"trusted-devices:" + session.userId + ":" + session.deviceId} session={session}
        policyEnabled={approvalPolicy} onPolicyChange={setApprovalPolicy}
        setupRequired={arduinoSetupRequired} onEnroll={() => {setShowDevices(false); openArduino();}}
        hardwareGrant={desktop || capabilities.webSerial && !isAndroidApp ? getManagementGrant : undefined}
        onClose={() => setShowDevices(false)}/>}
      {verification&&<div className="modal-backdrop verification-backdrop"><section className="device-modal" role="dialog" aria-modal="true" aria-label="안전번호 확인"><header><strong>상대 안전번호 비교</strong><button disabled={verificationBusy} onClick={()=>setVerification(null)}>취소</button></header><p>상대방과 별도 채널에서 아래 번호를 비교하고, 상대방에게 확인한 번호를 입력하세요.</p><code className="safety-number">{verification.safetyNumber}</code><form onSubmit={confirmPeerVerification}><label>확인한 안전번호<input autoFocus value={verificationInput} onChange={e=>setVerificationInput(e.target.value)} required autoComplete="off"/></label><p role="alert">{verificationError}</p><button className="primary" disabled={verificationBusy||!verificationInput.trim()}>번호 확인 및 검증</button></form></section></div>}
      {secretPreview&&<div className="modal-backdrop secret-content"><section className="device-modal secret-preview"><header><strong>비밀 첨부 · 보호된 메모리 열람</strong><button onClick={()=>setSecretPreview(old=>{if(old)URL.revokeObjectURL(old.url);return null})}>닫기</button></header>{secretPreview.mime.startsWith("image/")?<img src={secretPreview.url} alt={secretPreview.name} draggable={false} style={{maxWidth:"100%",maxHeight:"70vh"}}/>:<iframe title={secretPreview.name} src={secretPreview.url} sandbox="" style={{width:"100%",height:"60vh",border:0}}/>}<p className="notice">다운로드·복사·인쇄를 제공하지 않으며, 창을 전환하거나 열람 시간이 끝나면 즉시 잠급니다.</p></section></div>}{showProfile&&<ProfilePanel session={session} onClose={()=>setShowProfile(false)}/>} <SocialPanel key={session.userId+":"+session.deviceId} session={session} open={showSocial}
        initialSection={socialEntry.section} initialServerId={socialEntry.serverId} initialAction={socialEntry.action}
        onServerCreated={socialEntry.section === "servers" && !socialEntry.serverId ? server => {
          if (activeSession.current?.token !== session.token) return;
          chooseConversation(null);
          newlyCreatedServer.current = server.server_id; setWorkspaceId(server.server_id); setShowSocial(false);
          void refreshConversations();
        } : undefined}
        onViewProfile={setPeerProfileId} onWorking={value=>{socialBusy.current=value}} onClose={()=>setShowSocial(false)} onChanged={()=>void refreshConversations()} onCreated={group=>{
        if(activeSession.current?.token!==session.token)return;
        listRequest.current++;
        setConversations(current=>[group,...current.filter(item=>item.conversation_id!==group.conversation_id)]);
        changeSearch("");
        setWorkspaceId(group.type === "channel" ? group.server_id : null);
        setConversationView(group.archived ? "archived" : group.type === "group" && socialEntry.section === "groups" ? "groups" : "all");
        chooseConversation(group);
        setShowSocial(false);
        void refreshConversations();
      }}/> {capabilities.webRtc&&<CallPanel session={session} conversations={conversations} socket={()=>wsRef.current} notify={setNotice}/>}
  </main>;
}
export default App;
