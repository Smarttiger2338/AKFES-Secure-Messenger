import type { LocalIdentity, PeerIdentityStatus, PreKeyPublic } from "./types";
import { buildMessageAad, verifyProtocolVectors } from "./protocol";
import interopVector from "./interop-vectors.json";

const enc=new TextEncoder();
const dec=new TextDecoder();
const PREKEY_COUNT=20;
const SESSION_REKEY_MESSAGES=32;
const KEY_CACHE_LIMIT=512;
const MAX_SKIP=64;
const REPLAY_WINDOW=128;

type StoredPreKey={keyId:number;privatePkcs8:string;publicKey:string;createdAt:number};
type StoredRatchet={sessionId:string;rootKey:string;sendChain:string;recvChain:string;sendCount:number;recvCount:number;skipped:Record<string,string>;received:number[]};
type PeerTrust={identityPublicKey:string;verified:boolean;safetyNumber:string;verifiedAt:number|null};
type WebState={
  version:1;identityPrivatePkcs8:string;identityPublicKey:string;devicePrivatePkcs8:string;devicePublicKey:string;
  serverDeviceId:string|null;signedPrekey:StoredPreKey;signedPrekeySignature:string;previousSignedPrekeys:Array<{key:StoredPreKey;signature:string}>;
  oneTimePrekeys:StoredPreKey[];nextOneTimePrekeyId:number;ratchets:Record<string,StoredRatchet>;
  outboundSessions:Record<string,string>;
  outboundMessageKeys:Record<string,string>;outboundKeyOrder:string[];inboundMessageKeys:Record<string,string>;inboundKeyOrder:string[];
  peerIdentities:Record<string,PeerTrust>;
};
type EncryptedStore={version:1;salt:string;nonce:string;ciphertext:string};
type ActiveProfile={profile:string,key:CryptoKey,salt:Uint8Array,state:WebState,persisted:boolean};

let active:ActiveProfile|null=null;
let pendingRatchetWork = Promise.resolve();
let pendingWrites = Promise.resolve();

function b64(data:ArrayBuffer|Uint8Array){const bytes=data instanceof Uint8Array?data:new Uint8Array(data);let s="";for(let i=0;i<bytes.length;i+=0x8000)s+=String.fromCharCode(...bytes.subarray(i,i+0x8000));return btoa(s)}
function unb64(value:string){const s=atob(value);return Uint8Array.from(s,c=>c.charCodeAt(0))}
function concat(...parts:Uint8Array[]){const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let at=0;for(const p of parts){out.set(p,at);at+=p.length}return out}
function randomBytes(length:number){const b=new Uint8Array(length);crypto.getRandomValues(b);return b}
function raw(data:Uint8Array):ArrayBuffer{return Uint8Array.from(data).buffer}
function u32be(value:number){const b=new Uint8Array(4);new DataView(b.buffer).setUint32(0,value,false);return b}
function now(){return Math.floor(Date.now()/1000)}
function stateFor(profile:string){if(!active||active.profile!==profile)throw new Error("웹 암호화 저장소가 잠겨 있습니다. 다시 로그인하세요.");return active.state}

function withRatchetLock<T>(profile: string, work: (state: WebState) => Promise<T>): Promise<T> {
  const state = stateFor(profile);
  const result = pendingRatchetWork.then(() => {
    if (active?.state !== state) throw new Error("웹 암호화 저장소가 바뀌었습니다. 다시 시도하세요.");
    return work(state);
  });
  pendingRatchetWork = result.then(() => {}, () => {});
  return result;
}

async function openDb(){return new Promise<IDBDatabase>((resolve,reject)=>{const req=indexedDB.open("akfes-web-crypto",1);req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains("profiles"))req.result.createObjectStore("profiles")};req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)})}
async function dbGet(profile:string){const db=await openDb();return new Promise<EncryptedStore|undefined>((resolve,reject)=>{const tx=db.transaction("profiles","readonly");const req=tx.objectStore("profiles").get(profile);req.onsuccess=()=>resolve(req.result as EncryptedStore|undefined);req.onerror=()=>reject(req.error);tx.oncomplete=()=>db.close()})}
async function dbPut(context: ActiveProfile, value: EncryptedStore) {
  const db = await openDb();
  try {
    if (active !== context) throw new Error("웹 암호화 저장소가 바뀌었습니다. 다시 시도하세요.");
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("profiles", "readwrite");
      tx.objectStore("profiles").put(value, context.profile);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("웹 암호화 상태를 저장하지 못했습니다."));
    });
  } finally {
    db.close();
  }
}
async function deriveWrappingKey(password:string,salt:Uint8Array){const base=await crypto.subtle.importKey("raw",raw(enc.encode(password)),"PBKDF2",false,["deriveKey"]);return crypto.subtle.deriveKey({name:"PBKDF2",hash:"SHA-256",salt:raw(salt),iterations:310000},base,{name:"AES-GCM",length:256},false,["encrypt","decrypt"])}
async function persist(state: WebState) {
  const context = active;
  if (!context || context.state !== state) throw new Error("웹 암호화 저장소가 바뀌었습니다. 다시 시도하세요.");
  const result = pendingWrites.then(async () => {
    if (active !== context) throw new Error("웹 암호화 저장소가 바뀌었습니다. 다시 시도하세요.");
    // Keep the profile salt stable and use a fresh AES-GCM nonce per write.
    const nonce = randomBytes(12);
    const plaintext = enc.encode(JSON.stringify(state));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: raw(nonce), additionalData: raw(enc.encode(context.profile)) },
      context.key, raw(plaintext),
    );
    await dbPut(context, { version: 1, salt: b64(context.salt), nonce: b64(nonce), ciphertext: b64(ciphertext) });
    context.persisted = true;
    if (active !== context) throw new Error("웹 암호화 저장소가 바뀌었습니다. 다시 시도하세요.");
  });
  pendingWrites = result.then(() => {}, () => {});
  await result;
}

async function generateEd25519(){const pair=await crypto.subtle.generateKey({name:"Ed25519"},true,["sign","verify"]) as CryptoKeyPair;return{privatePkcs8:b64(await crypto.subtle.exportKey("pkcs8",pair.privateKey)),publicRaw:b64(await crypto.subtle.exportKey("raw",pair.publicKey))}}
async function generateX25519(){const pair=await crypto.subtle.generateKey({name:"X25519"},true,["deriveBits"]) as CryptoKeyPair;return{privatePkcs8:b64(await crypto.subtle.exportKey("pkcs8",pair.privateKey)),publicRaw:b64(await crypto.subtle.exportKey("raw",pair.publicKey))}}
async function importEdPrivate(v:string){return crypto.subtle.importKey("pkcs8",raw(unb64(v)),{name:"Ed25519"},false,["sign"])}
async function importEdPublic(v:string){return crypto.subtle.importKey("raw",raw(unb64(v)),{name:"Ed25519"},false,["verify"])}
async function importXPrivate(v:string){return crypto.subtle.importKey("pkcs8",raw(unb64(v)),{name:"X25519"},false,["deriveBits"])}
async function importXPublic(v:string){return crypto.subtle.importKey("raw",raw(unb64(v)),{name:"X25519"},false,[])}
async function sign(identityPkcs8:string,message:Uint8Array){return b64(await crypto.subtle.sign("Ed25519",await importEdPrivate(identityPkcs8),raw(message)))}
async function verify(identityPublic:string,signature:string,message:Uint8Array){return crypto.subtle.verify("Ed25519",await importEdPublic(identityPublic),raw(unb64(signature)),raw(message))}
async function dh(privatePkcs8:string,publicRaw:string){return new Uint8Array(await crypto.subtle.deriveBits({name:"X25519",public:await importXPublic(publicRaw)},await importXPrivate(privatePkcs8),256))}
async function hkdf(ikm:Uint8Array,salt:Uint8Array,info:string){const key=await crypto.subtle.importKey("raw",raw(ikm),"HKDF",false,["deriveBits"]);return new Uint8Array(await crypto.subtle.deriveBits({name:"HKDF",hash:"SHA-256",salt:raw(salt),info:raw(enc.encode(info))},key,256))}

async function makeSignedPrekey(identityPrivate:string,keyId:number){const key=await generateX25519();const signature=await sign(identityPrivate,concat(u32be(keyId),unb64(key.publicRaw)));return{key:{keyId,privatePkcs8:key.privatePkcs8,publicKey:key.publicRaw,createdAt:now()},signature}}
async function createState():Promise<WebState>{const identity=await generateEd25519();const device=await generateX25519();const signed=await makeSignedPrekey(identity.privatePkcs8,1);const otps:StoredPreKey[]=[];for(let i=0;i<PREKEY_COUNT;i++){const k=await generateX25519();otps.push({keyId:1000+i,privatePkcs8:k.privatePkcs8,publicKey:k.publicRaw,createdAt:now()})}return{version:1,identityPrivatePkcs8:identity.privatePkcs8,identityPublicKey:identity.publicRaw,devicePrivatePkcs8:device.privatePkcs8,devicePublicKey:device.publicRaw,serverDeviceId:null,signedPrekey:signed.key,signedPrekeySignature:signed.signature,previousSignedPrekeys:[],oneTimePrekeys:otps,nextOneTimePrekeyId:1020,ratchets:{},outboundSessions:{},outboundMessageKeys:{},outboundKeyOrder:[],inboundMessageKeys:{},inboundKeyOrder:[],peerIdentities:{}}}
async function ensurePrekeys(state:WebState){if(now()-state.signedPrekey.createdAt>=14*24*60*60){state.previousSignedPrekeys.push({key:state.signedPrekey,signature:state.signedPrekeySignature});state.previousSignedPrekeys=state.previousSignedPrekeys.slice(-3);const next=await makeSignedPrekey(state.identityPrivatePkcs8,state.signedPrekey.keyId+1);state.signedPrekey=next.key;state.signedPrekeySignature=next.signature}while(state.oneTimePrekeys.length<PREKEY_COUNT){const k=await generateX25519();state.oneTimePrekeys.push({keyId:state.nextOneTimePrekeyId++,privatePkcs8:k.privatePkcs8,publicKey:k.publicRaw,createdAt:now()})}}

export function webCryptoSupported(){return Boolean(window.isSecureContext&&window.crypto?.subtle&&window.indexedDB)}
export async function webCryptoSelfTest(){verifyProtocolVectors();const ed=await generateEd25519();const message=enc.encode("AKFES-WebCrypto-SelfTest-v1");const signature=await sign(ed.privatePkcs8,message);if(!await verify(ed.publicRaw,signature,message))throw new Error("Ed25519 자체 검증 실패");const a=await generateX25519(),b=await generateX25519();const ab=await dh(a.privatePkcs8,b.publicRaw),ba=await dh(b.privatePkcs8,a.publicRaw);if(!ab.every((v,i)=>v===ba[i]))throw new Error("X25519 자체 검증 실패");const key=await hkdf(ab,enc.encode("AKFES-self-test"),"AKFES-self-test-key");const sealed=await aesEncrypt(message,key,enc.encode("AKFES-self-test-aad"));const opened=await aesDecrypt(sealed.ciphertext,sealed.nonce,key,enc.encode("AKFES-self-test-aad"));if(dec.decode(opened)!==dec.decode(message))throw new Error("AES-GCM/HKDF 자체 검증 실패");return true}

export async function webInteroperabilitySelfTest(){
  const hex=(bytes:Uint8Array)=>Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
  // RFC 8410 PKCS#8 prefix for a raw X25519 scalar; fixed test keys only.
  const privateKey=(n:number)=>b64(concat(Uint8Array.from([48,46,2,1,0,48,5,6,3,43,101,110,4,34,4,32]),new Uint8Array(32).fill(n)));
  const publicKey=async(n:number)=>{const k=await crypto.subtle.importKey("pkcs8",raw(unb64(privateKey(n))),{name:"X25519"},true,["deriveBits"]);const jwk=await crypto.subtle.exportKey("jwk",k);return b64(Uint8Array.from(atob(jwk.x!.replace(/-/g,"+").replace(/_/g,"/")+"=".repeat((4-jwk.x!.length%4)%4)),c=>c.charCodeAt(0)))};
  const root=await sessionKey([await dh(privateKey(1),await publicKey(3)),await dh(privateKey(5),await publicKey(2)),await dh(privateKey(5),await publicKey(3)),await dh(privateKey(5),await publicKey(4))],"11111111-1111-4111-8111-111111111111");
  const chains=await directional(root,"11111111-1111-4111-8111-111111111111","22222222-2222-4222-8222-222222222222","33333333-3333-4333-8333-333333333333");
  const key=(await nextChain(b64(chains.send))).message;
  if(hex(root)!==interopVector.root||hex(chains.send)!==interopVector.sendChain||hex(key)!==interopVector.messageKey)throw new Error("Cross-platform key derivation mismatch");
  const plaintext=await aesDecrypt(unb64(interopVector.ciphertext),unb64(interopVector.nonce),key,enc.encode(interopVector.aad));
  if(dec.decode(plaintext)!==interopVector.plaintext)throw new Error("Cross-platform ciphertext mismatch");
  const file=await webDecryptFile({ciphertextB64:interopVector.fileCiphertext,nonceB64:interopVector.fileNonce,
    fileKeyB64:interopVector.fileKey,sha256B64:interopVector.fileHash});
  if(dec.decode(file)!==interopVector.filePlaintext)throw new Error("Cross-platform file mismatch");
  return true;
}
export async function unlockWebProfile(profile:string,password:string){if(!webCryptoSupported())throw new Error("이 브라우저는 안전한 WebCrypto/IndexedDB를 지원하지 않습니다.");const stored=await dbGet(profile);const salt=stored?unb64(stored.salt):randomBytes(16);const key=await deriveWrappingKey(password,salt);let state:WebState;
  if(stored){try{const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:raw(unb64(stored.nonce)),additionalData:raw(enc.encode(profile))},key,raw(unb64(stored.ciphertext)));state=JSON.parse(dec.decode(plain)) as WebState}catch{throw new Error("웹 장치 키를 열 수 없습니다. 계정 비밀번호가 바뀌었거나 입력이 올바르지 않습니다.")}}
  else state=await createState();state.outboundSessions??={};active={profile,key,salt,state,persisted:Boolean(stored)};await ensurePrekeys(state);if(stored)await persist(state);
}
export function lockWebProfile(){active=null}

async function publicIdentity(profile:string):Promise<LocalIdentity>{const s=stateFor(profile);const signature=await sign(s.identityPrivatePkcs8,enc.encode(`AKFES-DEVICE-KEY-v1|${s.devicePublicKey}`));return{identityPublicKey:s.identityPublicKey,devicePublicKey:s.devicePublicKey,deviceKeySignature:signature,serverDeviceId:s.serverDeviceId}}
export async function webEnsureIdentity(profile:string){return publicIdentity(profile)}
export async function webEnsureBundle(profile:string){const s=stateFor(profile);await ensurePrekeys(s);return{...(await publicIdentity(profile)),signedPrekeyId:s.signedPrekey.keyId,signedPrekeyPublicKey:s.signedPrekey.publicKey,signedPrekeySignature:s.signedPrekeySignature,oneTimePrekeys:s.oneTimePrekeys.map(k=>({key_id:k.keyId,public_key:k.publicKey,kind:"one_time" as const}))}}
export async function webBindServerDevice(profile:string,serverDeviceId:string){const s=stateFor(profile);s.serverDeviceId=serverDeviceId;await persist(s)}
export async function webClearServerDeviceBinding(profile:string){const s=stateFor(profile);s.serverDeviceId=null;await persist(s)}

async function verifyDeviceBinding(identity:string,device:string,signature:string){if(!await verify(identity,signature,enc.encode(`AKFES-DEVICE-KEY-v1|${device}`)))throw new Error("상대 장치 공개키가 Identity Key에 결속되지 않았습니다.")}
async function safety(local:string,remote:string){const a=unb64(local),b=unb64(remote);const first=a.every((v,i)=>v===(b[i]??-1))||compareBytes(a,b)<0?a:b;const second=first===a?b:a;const hash=new Uint8Array(await crypto.subtle.digest("SHA-256",concat(first,second)));const groups:string[]=[];for(let i=0;i<30;i+=3){groups.push((((hash[i]<<16)|(hash[i+1]<<8)|hash[i+2])%10000).toString().padStart(4,"0"))}return groups.join(" ")}
function compareBytes(a:Uint8Array,b:Uint8Array){for(let i=0;i<Math.min(a.length,b.length);i++){if(a[i]!==b[i])return a[i]-b[i]}return a.length-b.length}
function peerKey(user:string,device:string){return `${user}:${device}`}
export async function webPeerStatus(profile:string,peerUserId:string,key:{device_id:string;identity_public_key:string;device_public_key:string|null;device_key_signature:string|null}){if(!key.device_public_key||!key.device_key_signature)throw new Error("상대 장치 키 서명이 없습니다.");await verifyDeviceBinding(key.identity_public_key,key.device_public_key,key.device_key_signature);const s=stateFor(profile);const id=peerKey(peerUserId,key.device_id);const number=await safety(s.identityPublicKey,key.identity_public_key);const old=s.peerIdentities[id];if(!old){s.peerIdentities[id]={identityPublicKey:key.identity_public_key,verified:false,safetyNumber:number,verifiedAt:null};await persist(s);return{status:"unverified",safetyNumber:number,pinnedIdentityPublicKey:key.identity_public_key} as PeerIdentityStatus}return{status:old.identityPublicKey===key.identity_public_key?(old.verified?"verified":"unverified"):"changed",safetyNumber:number,pinnedIdentityPublicKey:old.identityPublicKey} as PeerIdentityStatus}
export async function webVerifyPeer(profile:string,peerUserId:string,key:{device_id:string;identity_public_key:string;device_public_key:string|null;device_key_signature:string|null},confirmed:string){const status=await webPeerStatus(profile,peerUserId,key);if(status.safetyNumber.replace(/\D/g,"")!==confirmed.replace(/\D/g,""))throw new Error("Safety Number가 일치하지 않습니다.");const s=stateFor(profile);s.peerIdentities[peerKey(peerUserId,key.device_id)]={identityPublicKey:key.identity_public_key,verified:true,safetyNumber:status.safetyNumber,verifiedAt:now()};await persist(s);return{status:"verified",safetyNumber:status.safetyNumber,pinnedIdentityPublicKey:key.identity_public_key} as PeerIdentityStatus}

function ratchetId(c:string,l:string,r:string){return `${c}:${l}:${r}`}
function sessionRatchetId(pair:string,sessionId:string){return `${pair}|${sessionId}`}
function activeRatchet(s: WebState, pair: string) {
  const id = s.outboundSessions[pair];
  if (id !== undefined) return id ? s.ratchets[sessionRatchetId(pair, id)] : undefined;
  const legacy = s.ratchets[pair];
  return legacy?.sessionId ? legacy : undefined;
}
function storeSession(s:WebState,pair:string,r:StoredRatchet,makeOutbound=false){s.ratchets[sessionRatchetId(pair,r.sessionId)]=r;if(makeOutbound||s.outboundSessions[pair]===undefined)s.outboundSessions[pair]=r.sessionId;const prefix=`${pair}|`;const ids=Object.keys(s.ratchets).filter(k=>k.startsWith(prefix));while(ids.length>8){const old=ids.shift();if(old&&old!==sessionRatchetId(pair,s.outboundSessions[pair]))delete s.ratchets[old]}}
async function directional(session:Uint8Array,c:string,l:string,r:string){const first=l<=r?l:r,second=l<=r?r:l;const salt=enc.encode(`AKFES-DR-v1:${c}:${first}:${second}`);const a=await hkdf(session,salt,"AKFES-DR-First-SendChain"),b=await hkdf(session,salt,"AKFES-DR-Second-SendChain");return l<=r?{send:a,recv:b}:{send:b,recv:a}}
async function newRatchet(session:Uint8Array,c:string,l:string,r:string,sessionId:string):Promise<StoredRatchet>{const d=await directional(session,c,l,r);return{sessionId,rootKey:b64(session),sendChain:b64(d.send),recvChain:b64(d.recv),sendCount:0,recvCount:0,skipped:{},received:[]}}
async function nextChain(chain:string){const raw=unb64(chain);return{message:await hkdf(raw,new Uint8Array(),"AKFES-DR-MessageKey"),next:await hkdf(raw,new Uint8Array(),"AKFES-DR-ChainKey")}}
async function nextSend(r:StoredRatchet){const n=r.sendCount;const k=await nextChain(r.sendChain);r.sendChain=b64(k.next);r.sendCount++;return{key:k.message,number:n}}
async function recvKey(r:StoredRatchet,n:number){if(r.received.includes(n))throw new Error("Ratchet 메시지가 재전송되었습니다.");if(n<r.recvCount){const key=r.skipped[String(n)];if(!key)throw new Error("Ratchet 메시지가 오래되었거나 재전송되었습니다.");delete r.skipped[String(n)];r.received.push(n);prune(r);return unb64(key)}if(n-r.recvCount>MAX_SKIP)throw new Error("Ratchet 메시지 간격이 너무 큽니다.");while(r.recvCount<n){const k=await nextChain(r.recvChain);r.skipped[String(r.recvCount)]=b64(k.message);r.recvChain=b64(k.next);r.recvCount++}const k=await nextChain(r.recvChain);r.recvChain=b64(k.next);r.recvCount++;r.received.push(n);prune(r);return k.message}
function prune(r:StoredRatchet){const floor=Math.max(0,r.recvCount-REPLAY_WINDOW);r.received=r.received.filter(n=>n>=floor)}
function remember(map:Record<string,string>,order:string[],id:string,key:Uint8Array){map[id]=b64(key);const old=order.indexOf(id);if(old>=0)order.splice(old,1);order.push(id);while(order.length>KEY_CACHE_LIMIT){const gone=order.shift();if(gone)delete map[gone]}}
function aad(c:string,s:string,r:string,l:string,sid:string,n:number,k:string){return buildMessageAad({conversationId:c,senderDeviceId:s,recipientDeviceId:r,logicalMessageId:l,ratchetSessionId:sid,messageNumber:n,messageType:k})}
async function aesEncrypt(plaintext:Uint8Array,key:Uint8Array,additionalData?:Uint8Array){const nonce=randomBytes(12);const k=await crypto.subtle.importKey("raw",raw(key),{name:"AES-GCM"},false,["encrypt"]);const algorithm:AesGcmParams={name:"AES-GCM",iv:raw(nonce)};if(additionalData)algorithm.additionalData=raw(additionalData);const ciphertext=await crypto.subtle.encrypt(algorithm,k,raw(plaintext));return{ciphertext:new Uint8Array(ciphertext),nonce}}
async function aesDecrypt(ciphertext:Uint8Array,nonce:Uint8Array,key:Uint8Array,additionalData?:Uint8Array){const k=await crypto.subtle.importKey("raw",raw(key),{name:"AES-GCM"},false,["decrypt"]);const algorithm:AesGcmParams={name:"AES-GCM",iv:raw(nonce)};if(additionalData)algorithm.additionalData=raw(additionalData);return new Uint8Array(await crypto.subtle.decrypt(algorithm,k,raw(ciphertext)))}
async function sessionKey(parts:Uint8Array[],conversation:string){return hkdf(concat(...parts),enc.encode(`AKFES-Session-v2:${conversation}`),"AKFES-E2EE-MessageKey")}
async function initiator(s:WebState,args:{peerIdentityPublicKey:string;peerDevicePublicKey:string;signedPrekeyId:number;signedPrekeyPublicKey:string;signedPrekeySignature:string;oneTimePrekey:PreKeyPublic|null;conversationId:string}){const signedMsg=concat(u32be(args.signedPrekeyId),unb64(args.signedPrekeyPublicKey));if(!await verify(args.peerIdentityPublicKey,args.signedPrekeySignature,signedMsg))throw new Error("상대 Signed PreKey 서명 검증 실패");const eph=await generateX25519();const parts=[await dh(s.devicePrivatePkcs8,args.signedPrekeyPublicKey),await dh(eph.privatePkcs8,args.peerDevicePublicKey),await dh(eph.privatePkcs8,args.signedPrekeyPublicKey)];if(args.oneTimePrekey)parts.push(await dh(eph.privatePkcs8,args.oneTimePrekey.public_key));return{key:await sessionKey(parts,args.conversationId),ephemeral:eph.publicRaw}}
async function responder(s:WebState,senderDevice:string,ephemeral:string,signedId:number,otpId:number|null,conversation:string){const signed=s.signedPrekey.keyId===signedId?s.signedPrekey:s.previousSignedPrekeys.find(v=>v.key.keyId===signedId)?.key;if(!signed)throw new Error("필요한 Signed PreKey가 없습니다.");const parts=[await dh(signed.privatePkcs8,senderDevice),await dh(s.devicePrivatePkcs8,ephemeral),await dh(signed.privatePkcs8,ephemeral)];if(otpId!=null){const otp=s.oneTimePrekeys.find(v=>v.keyId===otpId);if(!otp)throw new Error("필요한 One-Time PreKey가 없습니다.");parts.push(await dh(otp.privatePkcs8,ephemeral))}return sessionKey(parts,conversation)}

export async function webHasRatchet(profile: string, conversationId: string, localDeviceId: string, remoteDeviceId: string) {
  return withRatchetLock(profile, async state => {
    const ratchet = activeRatchet(state, ratchetId(conversationId, localDeviceId, remoteDeviceId));
    return Boolean(ratchet && ratchet.sendCount < SESSION_REKEY_MESSAGES);
  });
}
export async function webRetireOutboundRatchetSession(profile: string, conversationId: string, localDeviceId: string, remoteDeviceId: string, sessionId: string) {
  await withRatchetLock(profile, async state => {
    const pair = ratchetId(conversationId, localDeviceId, remoteDeviceId);
    const ratchet = activeRatchet(state, pair);
    if (!ratchet || ratchet.sessionId !== sessionId) return;
    // An empty pointer suppresses legacy fallback and inbound auto-selection
    // without discarding the old ratchet or any outgoing history keys.
    state.outboundSessions[pair] = "";
    await persist(state);
  });
}
export async function webEncryptText(profile:string,args:{plaintext:string;peerUserId:string;peerIdentityPublicKey:string;peerDevicePublicKey:string;peerDeviceKeySignature:string;signedPrekeyId:number;signedPrekeyPublicKey:string;signedPrekeySignature:string;oneTimePrekey:PreKeyPublic|null;conversationId:string;localDeviceId:string;remoteDeviceId:string;logicalMessageId:string;messageType:"text"|"file"|"secret_text"|"secret_file"}){return withRatchetLock(profile,async s=>{await verifyDeviceBinding(args.peerIdentityPublicKey,args.peerDevicePublicKey,args.peerDeviceKeySignature);const trust=s.peerIdentities[peerKey(args.peerUserId,args.remoteDeviceId)];if(!trust||trust.identityPublicKey!==args.peerIdentityPublicKey)throw new Error("상대 장치 Identity가 변경되었습니다.");if(!trust.verified)throw new Error("메시지를 보내려면 상대 장치의 Safety Number 검증이 필요합니다.");const rid=ratchetId(args.conversationId,args.localDeviceId,args.remoteDeviceId);let r=activeRatchet(s,rid);let ephemeral:string|null=null,otp:number|null=null;if(!r||r.sendCount>=SESSION_REKEY_MESSAGES){const init=await initiator(s,args);ephemeral=init.ephemeral;otp=args.oneTimePrekey?.key_id??null;const sessionId=Array.from(randomBytes(16),v=>v.toString(16).padStart(2,"0")).join("");r=await newRatchet(init.key,args.conversationId,args.localDeviceId,args.remoteDeviceId,sessionId);storeSession(s,rid,r,true)}const next=await nextSend(r);storeSession(s,rid,r,true);const ad=aad(args.conversationId,args.localDeviceId,args.remoteDeviceId,args.logicalMessageId,r.sessionId,next.number,args.messageType);const encrypted=await aesEncrypt(enc.encode(args.plaintext),next.key,ad);remember(s.outboundMessageKeys,s.outboundKeyOrder,`${args.conversationId}:${args.localDeviceId}:${args.remoteDeviceId}:${r.sessionId}:${next.number}`,next.key);await persist(s);return{ciphertext:b64(encrypted.ciphertext),nonce:b64(encrypted.nonce),e2ee_version:4 as const,ratchet_version:2,message_number:next.number,ratchet_session_id:r.sessionId,signed_prekey_id:args.signedPrekeyId,one_time_prekey_id:otp,ephemeral_public_key:ephemeral}})}
export async function webDecryptText(profile:string,args:{ciphertext:string;nonce:string;senderDevicePublicKey:string;signedPrekeyId:number;oneTimePrekeyId:number|null;ephemeralPublicKey:string|null;ratchetSessionId:string;conversationId:string;localDeviceId:string;remoteDeviceId:string;senderMessageNumber:number;logicalMessageId:string;messageType:string}){return withRatchetLock(profile,async s=>{const cacheId=`${args.conversationId}:${args.remoteDeviceId}:${args.localDeviceId}:${args.ratchetSessionId}:${args.senderMessageNumber}`;const ad=aad(args.conversationId,args.remoteDeviceId,args.localDeviceId,args.logicalMessageId,args.ratchetSessionId,args.senderMessageNumber,args.messageType);const cached=s.inboundMessageKeys[cacheId];if(cached)return dec.decode(await aesDecrypt(unb64(args.ciphertext),unb64(args.nonce),unb64(cached),ad));const rid=ratchetId(args.conversationId,args.localDeviceId,args.remoteDeviceId);let r=s.ratchets[sessionRatchetId(rid,args.ratchetSessionId)];if(args.ephemeralPublicKey){const key=await responder(s,args.senderDevicePublicKey,args.ephemeralPublicKey,args.signedPrekeyId,args.oneTimePrekeyId,args.conversationId);r=await newRatchet(key,args.conversationId,args.localDeviceId,args.remoteDeviceId,args.ratchetSessionId);storeSession(s,rid,r)}else if(!r){const legacy=s.ratchets[rid];if(legacy?.sessionId===args.ratchetSessionId){r=legacy;storeSession(s,rid,r)}else throw new Error("Ratchet 세션이 없습니다.")}const key=await recvKey(r,args.senderMessageNumber);const plain=await aesDecrypt(unb64(args.ciphertext),unb64(args.nonce),key,ad);storeSession(s,rid,r);remember(s.inboundMessageKeys,s.inboundKeyOrder,cacheId,key);await persist(s);return dec.decode(plain)})}
export async function webDecryptOwn(profile:string,args:{ciphertext:string;nonce:string;conversationId:string;localDeviceId:string;remoteDeviceId:string;senderMessageNumber:number;ratchetSessionId:string;logicalMessageId:string;messageType:string}){const s=stateFor(profile);const key=s.outboundMessageKeys[`${args.conversationId}:${args.localDeviceId}:${args.remoteDeviceId}:${args.ratchetSessionId}:${args.senderMessageNumber}`];if(!key)throw new Error("보낸 메시지 키가 이 웹 장치에 없습니다.");const ad=aad(args.conversationId,args.localDeviceId,args.remoteDeviceId,args.logicalMessageId,args.ratchetSessionId,args.senderMessageNumber,args.messageType);return dec.decode(await aesDecrypt(unb64(args.ciphertext),unb64(args.nonce),unb64(key),ad))}
export async function webConsumePrekey(profile:string,keyId:number){const s=stateFor(profile);s.oneTimePrekeys=s.oneTimePrekeys.filter(k=>k.keyId!==keyId);await ensurePrekeys(s);await persist(s);return webEnsureBundle(profile)}

export async function webEncryptFile(data:Uint8Array){if(data.length>25*1024*1024)throw new Error("파일은 25 MiB 이하만 보낼 수 있습니다.");const key=randomBytes(32);const encrypted=await aesEncrypt(data,key);const hash=await crypto.subtle.digest("SHA-256",raw(data));return{ciphertext:b64(encrypted.ciphertext),nonce:b64(encrypted.nonce),fileKey:b64(key),sha256:b64(hash),plaintextSize:data.length}}
export async function webDecryptFile(payload:{ciphertextB64:string;nonceB64:string;fileKeyB64:string;sha256B64:string}){const plain=await aesDecrypt(unb64(payload.ciphertextB64),unb64(payload.nonceB64),unb64(payload.fileKeyB64));const actual=new Uint8Array(await crypto.subtle.digest("SHA-256",plain)),expected=unb64(payload.sha256B64);if(actual.length!==expected.length||!actual.every((v,i)=>v===expected[i]))throw new Error("파일 무결성 검증 실패");return plain}
export async function webSignDeviceProof(profile:string,username:string,challengeId:string,nonce:string,deviceId:string){const s=stateFor(profile);return sign(s.identityPrivatePkcs8,enc.encode(`AKFES-DEVICE-POP-v1|${challengeId}|${username.trim().toLowerCase()}|${deviceId}|${nonce}`))}
export async function webSignSecretGate(profile:string,deviceId:string,publicKey:string){const s=stateFor(profile);return sign(s.identityPrivatePkcs8,enc.encode(`AKFES-SECRET-GATE-v1|${deviceId}|${publicKey}`))}
export async function webVerifySecretGate(identityPublicKey:string,deviceId:string,publicKey:string,signature:string){if(!await verify(identityPublicKey,signature,enc.encode(`AKFES-SECRET-GATE-v1|${deviceId}|${publicKey}`)))throw new Error("비밀 게이트 공개키가 장치 Identity Key에 결속되지 않았습니다.");return true}
export async function webSignCallSignal(profile:string,payload:string){if(payload.length>16000)throw new Error("통화 신호가 너무 큽니다.");const s=stateFor(profile);return sign(s.identityPrivatePkcs8,enc.encode(`AKFES-CALL-SIGNAL-v1|${payload}`))}
export async function webVerifyCallSignal(identityPublicKey:string,payload:string,signature:string){if(payload.length>16000||!await verify(identityPublicKey,signature,enc.encode(`AKFES-CALL-SIGNAL-v1|${payload}`)))throw new Error("통화 신호의 장치 서명이 올바르지 않습니다.");return true}
