import { adminPasskeyAuthOptions, adminPasskeyRegister, adminPasskeyRegisterOptions, HttpResponseError, RequestTimeoutError, stepUpAdminPasskey, stepUpAdminTotp } from "./api";
import type { Session } from "./types";

export type AdminAuthMethod = "totp" | "passkey";

function encode(buffer: ArrayBuffer, urlSafe = false) {
  const value = btoa(String.fromCharCode(...new Uint8Array(buffer)));
  return urlSafe ? value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "") : value;
}

function decode(value: string) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")), character => character.charCodeAt(0));
}

export function canUseAdminPasskey(origin?: string) {
  return origin === window.location.origin && typeof PublicKeyCredential !== "undefined" && Boolean(navigator.credentials?.get);
}

export function canRegisterAdminPasskey(origin?: string) {
  return canUseAdminPasskey(origin) && typeof AuthenticatorAttestationResponse !== "undefined"
    && "getPublicKey" in AuthenticatorAttestationResponse.prototype;
}

export async function requestAdminGrant(session: Session, method: AdminAuthMethod, code: string, action: string, targetId: string) {
  if (method === "totp") return (await stepUpAdminTotp(session, code, action, targetId)).grant_token;
  const options = await adminPasskeyAuthOptions(session);
  const credential = await navigator.credentials.get({ publicKey: {
    challenge: decode(options.challenge),
    rpId: options.rp_id,
    allowCredentials: options.allow_credentials.map(id => ({ type: "public-key", id: decode(id) })),
    userVerification: "required",
    timeout: 60_000,
  } }) as PublicKeyCredential | null;
  if (!credential) throw new Error("패스키 인증을 취소했습니다.");
  const response = credential.response as AuthenticatorAssertionResponse;
  return (await stepUpAdminPasskey(session, {
    challenge_id: options.challenge_id,
    credential_id: encode(credential.rawId, true),
    client_data_json_b64: encode(response.clientDataJSON, true),
    authenticator_data_b64: encode(response.authenticatorData, true),
    signature_b64: encode(response.signature, true),
  }, action, targetId)).grant_token;
}

export async function registerAdminPasskey(session: Session, grant: string) {
  const options = await adminPasskeyRegisterOptions(session);
  const credential = await navigator.credentials.create({ publicKey: {
    challenge: decode(options.challenge),
    rp: options.rp,
    user: { ...options.user, id: decode(options.user.id) },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    attestation: "none",
    timeout: 60_000,
  } }) as PublicKeyCredential | null;
  if (!credential) throw new Error("패스키 등록을 취소했습니다.");
  const response = credential.response as AuthenticatorAttestationResponse;
  const publicKey = response.getPublicKey();
  if (!publicKey) throw new Error("이 브라우저에서 패스키를 등록할 수 없습니다.");
  await adminPasskeyRegister(session, {
    challenge_id: options.challenge_id,
    credential_id: encode(credential.rawId, true),
    public_key_spki_b64: encode(publicKey),
    client_data_json_b64: encode(response.clientDataJSON, true),
    name: "관리자 패스키",
  }, grant);
}

export function adminError(error: unknown): string {
  if (error instanceof RequestTimeoutError || error instanceof TypeError) return "서버에 연결할 수 없습니다. 연결 상태를 확인하고 다시 시도하세요.";
  if (error instanceof DOMException && error.name === "NotAllowedError") return "패스키 인증이 취소됐거나 시간이 초과됐습니다.";
  if (error instanceof HttpResponseError) {
    if (error.message === "Invalid TOTP code") return "인증 코드가 올바르지 않습니다. 인증 앱의 현재 코드를 확인하세요.";
    if (error.message === "This TOTP code was already used") return "이미 사용한 코드입니다. 인증 앱에 다음 코드가 표시되면 다시 시도하세요.";
    if (error.message === "Invalid password") return "계정 비밀번호가 올바르지 않습니다.";
    if (error.status === 503) return "관리 서비스에 연결할 수 없습니다. 운영 현황에서 연결을 확인하세요.";
    if (error.status === 403) return "이 작업에 필요한 권한 또는 추가 인증을 확인하세요.";
    if (error.status === 404) return "대상을 찾을 수 없습니다. 목록을 새로고침하세요.";
    if (error.status === 429) return "요청이 너무 많습니다. 잠시 후 다시 시도하세요.";
    if (error.status >= 500) return "서버에서 요청을 처리하지 못했습니다. 작업 상태를 확인한 뒤 다시 시도하세요.";
  }
  return error instanceof Error ? error.message : "요청을 처리하지 못했습니다.";
}
