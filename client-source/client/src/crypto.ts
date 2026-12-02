import { invoke } from "@tauri-apps/api/core";
import { apiBase } from "./api";
import type { LocalIdentity, PeerIdentityStatus, PreKeyPublic } from "./types";
import {
  lockWebProfile, unlockWebProfile, webBindServerDevice, webClearServerDeviceBinding, webConsumePrekey,
  webDecryptFile, webDecryptOwn, webDecryptText, webEncryptFile, webEncryptText,
  webEnsureBundle, webEnsureIdentity, webHasRatchet, webPeerStatus, webRetireOutboundRatchetSession,
  webSignCallSignal, webSignDeviceProof, webSignSecretGate, webVerifyCallSignal, webVerifySecretGate, webVerifyPeer,
} from "./web-crypto";

function isTauri(){return "__TAURI_INTERNALS__" in window}
function profile(username:string){return `${apiBase()}|${username.trim().toLowerCase()}`}
export function isTauriRuntime(){return isTauri()}
export async function unlockCryptoProfile(username:string,password:string){if(!isTauri())await unlockWebProfile(profile(username),password)}
export function lockCryptoProfile(){if(!isTauri())lockWebProfile()}
export function bytesToBase64(data:Uint8Array){let binary="";for(let i=0;i<data.length;i+=0x8000)binary+=String.fromCharCode(...data.subarray(i,i+0x8000));return btoa(binary)}
export interface E2eeBundle { identityPublicKey:string;devicePublicKey:string;deviceKeySignature:string;signedPrekeyId:number;signedPrekeyPublicKey:string;signedPrekeySignature:string;oneTimePrekeys:PreKeyPublic[];serverDeviceId:string|null; }
export interface RatchetEncryptedPayload {ciphertext:string;nonce:string;e2ee_version:4;ratchet_version:number;message_number:number;ratchet_session_id:string;signed_prekey_id:number;one_time_prekey_id:number|null;ephemeral_public_key:string|null;}
export async function ensureIdentity(username:string){return isTauri()?invoke<LocalIdentity>("ensure_device_identity",{profile:profile(username)}):webEnsureIdentity(profile(username))}
export async function ensureE2eeBundle(username:string){return isTauri()?invoke<E2eeBundle>("ensure_e2ee_bundle",{profile:profile(username)}):webEnsureBundle(profile(username))}
export async function bindServerDevice(username:string,serverDeviceId:string){if(isTauri())await invoke("bind_server_device",{profile:profile(username),serverDeviceId});else await webBindServerDevice(profile(username),serverDeviceId)}
export async function clearServerDeviceBinding(username:string){if(isTauri())await invoke("clear_server_device_binding",{profile:profile(username)});else await webClearServerDeviceBinding(profile(username))}
export async function peerIdentityStatus(username:string,peerUserId:string,key:{device_id:string;identity_public_key:string;device_public_key:string|null;device_key_signature:string|null}){if(!key.device_public_key||!key.device_key_signature)throw new Error("상대 장치 키 서명이 없습니다.");return isTauri()?invoke<PeerIdentityStatus>("peer_identity_status",{profile:profile(username),peerUserId,peerDeviceId:key.device_id,identityPublicKey:key.identity_public_key,devicePublicKey:key.device_public_key,deviceKeySignature:key.device_key_signature}):webPeerStatus(profile(username),peerUserId,key)}
export async function verifyPeerIdentity(username:string,peerUserId:string,key:{device_id:string;identity_public_key:string;device_public_key:string|null;device_key_signature:string|null},confirmedSafetyNumber:string){if(!key.device_public_key||!key.device_key_signature)throw new Error("상대 장치 키 서명이 없습니다.");return isTauri()?invoke<PeerIdentityStatus>("verify_peer_identity",{profile:profile(username),peerUserId,peerDeviceId:key.device_id,identityPublicKey:key.identity_public_key,devicePublicKey:key.device_public_key,deviceKeySignature:key.device_key_signature,confirmedSafetyNumber}):webVerifyPeer(profile(username),peerUserId,key,confirmedSafetyNumber)}
export async function hasRatchetSession(args:{username:string;conversationId:string;localDeviceId:string;remoteDeviceId:string}){const {username,...rest}=args;return isTauri()?invoke<boolean>("has_ratchet_session",{profile:profile(username),...rest}):webHasRatchet(profile(username),rest.conversationId,rest.localDeviceId,rest.remoteDeviceId)}
export async function retireOutboundRatchetSession({ username, conversationId, localDeviceId, remoteDeviceId, sessionId }: {
  username: string;
  conversationId: string;
  localDeviceId: string;
  remoteDeviceId: string;
  sessionId: string;
}): Promise<void> {
  const localProfile = profile(username);
  if (isTauri()) {
    await invoke("retire_outbound_ratchet_session", { profile: localProfile, conversationId, localDeviceId, remoteDeviceId, sessionId });
  } else {
    await webRetireOutboundRatchetSession(localProfile, conversationId, localDeviceId, remoteDeviceId, sessionId);
  }
}
export async function encryptTextWithRatchet(args:{username:string;plaintext:string;peerUserId:string;peerIdentityPublicKey:string;peerDevicePublicKey:string;peerDeviceKeySignature:string;signedPrekeyId:number;signedPrekeyPublicKey:string;signedPrekeySignature:string;oneTimePrekey:PreKeyPublic|null;conversationId:string;localDeviceId:string;remoteDeviceId:string;logicalMessageId:string;messageType:"text"|"file"|"secret_text"|"secret_file"}){const {username,...rest}=args;return isTauri()?invoke<RatchetEncryptedPayload>("encrypt_text_with_ratchet",{profile:profile(username),...rest}):webEncryptText(profile(username),rest)}
export async function decryptTextWithRatchet(args:{username:string;ciphertext:string;nonce:string;senderDevicePublicKey:string;signedPrekeyId:number;oneTimePrekeyId:number|null;ephemeralPublicKey:string|null;ratchetSessionId:string;conversationId:string;localDeviceId:string;remoteDeviceId:string;senderMessageNumber:number;logicalMessageId:string;messageType:string}){const {username,...rest}=args;return isTauri()?invoke<string>("decrypt_text_with_ratchet",{profile:profile(username),...rest}):webDecryptText(profile(username),rest)}
export async function decryptOwnSentRatchet(args:{username:string;ciphertext:string;nonce:string;conversationId:string;localDeviceId:string;remoteDeviceId:string;senderMessageNumber:number;ratchetSessionId:string;logicalMessageId:string;messageType:string}){const {username,...rest}=args;return isTauri()?invoke<string>("decrypt_own_sent_ratchet",{profile:profile(username),...rest}):webDecryptOwn(profile(username),rest)}
export async function consumeLocalOneTimePrekey(username:string,keyId:number){return isTauri()?invoke<E2eeBundle>("consume_local_one_time_prekey",{profile:profile(username),keyId}):webConsumePrekey(profile(username),keyId)}
export interface EncryptedFilePayload{ciphertext:string;nonce:string;fileKey:string;sha256:string;plaintextSize:number}
export async function encryptFileBytes(data:Uint8Array){return isTauri()?invoke<EncryptedFilePayload>("encrypt_file_bytes",{plaintextB64:bytesToBase64(data)}):webEncryptFile(data)}
export async function decryptFileBytes(payload:{ciphertextB64:string;nonceB64:string;fileKeyB64:string;sha256B64:string}){if(!isTauri())return webDecryptFile(payload);const r=await invoke<{plaintextB64:string}>("decrypt_file_bytes",{args:payload});const b=atob(r.plaintextB64);return Uint8Array.from(b,c=>c.charCodeAt(0))}
export async function arduinoChallenge(port:string,nonce:string,keypad=false){if(!isTauri())throw new Error("Arduino 관리는 Windows 앱에서만 지원합니다.");return invoke<string>("arduino_challenge",{port,nonce,keypad})}
export async function arduinoEnrollPin(port:string){if(!isTauri())throw new Error("Arduino 관리는 Windows 앱에서만 지원합니다.");return invoke<string>("arduino_enroll_pin",{port})}
export interface ArduinoPortInfo{port:string;label:string;board:string|null;supported:boolean}
export interface ArduinoProvisionResult{port:string;board:string;sketchPath:string;firmwareVerified:boolean}
export interface ArduinoKeypadConfig{columns:3|4;rowPins:number[];columnPins:number[];keymap:string;clearKey:string;confirmKey:string}
export async function listArduinoPorts(){if(!isTauri())return[];return invoke<ArduinoPortInfo[]>("list_arduino_ports")}
export async function arduinoFirmwareAvailable(){return isTauri() && invoke<boolean>("arduino_firmware_available")}
export async function provisionLocalArduino(username:string,deviceId:string,port:string,deviceSecretHex:string,keypadConfig:ArduinoKeypadConfig){if(!isTauri())throw new Error("펌웨어 관리는 Windows 앱에서만 지원합니다.");return invoke<ArduinoProvisionResult>("provision_local_arduino",{profile:profile(username),deviceId,port,deviceSecretHex,keypadConfig})}
export async function upgradeLocalArduinoKeypad(username:string,deviceId:string,port:string,keypadConfig:ArduinoKeypadConfig){if(!isTauri())throw new Error("펌웨어 관리는 Windows 앱에서만 지원합니다.");return invoke<ArduinoProvisionResult>("upgrade_local_arduino_keypad",{profile:profile(username),deviceId,port,keypadConfig})}
export async function signDeviceProof(username:string,challengeId:string,nonce:string,deviceId:string){return isTauri()?invoke<string>("sign_device_proof",{profile:profile(username),accountUsername:username,challengeId,nonce,deviceId}):webSignDeviceProof(profile(username),username,challengeId,nonce,deviceId)}
export async function signSecretGate(username:string,deviceId:string,publicKey:string){return isTauri()?invoke<string>("sign_secret_gate",{profile:profile(username),deviceId,publicKey}):webSignSecretGate(profile(username),deviceId,publicKey)}
export async function verifySecretGate(identityPublicKey:string,deviceId:string,publicKey:string,signature:string){return isTauri()?invoke<boolean>("verify_secret_gate",{identityPublicKey,deviceId,publicKey,signature}):webVerifySecretGate(identityPublicKey,deviceId,publicKey,signature)}
export async function signCallSignal(username:string,payload:string){return isTauri()?invoke<string>("sign_call_signal",{profile:profile(username),payload}):webSignCallSignal(profile(username),payload)}
export async function verifyCallSignal(identityPublicKey:string,payload:string,signature:string){return isTauri()?invoke<boolean>("verify_call_signal",{identityPublicKey,payload,signature}):webVerifyCallSignal(identityPublicKey,payload,signature)}
