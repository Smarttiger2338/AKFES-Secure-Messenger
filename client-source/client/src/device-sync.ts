import type { Conversation, DeviceKey, PeerIdentityStatus, UserPublic } from "./types";

export function verifiedSyncDevices(keys:DeviceKey[],currentDeviceId:string,
  trust:Record<string,PeerIdentityStatus>,messageType:string):DeviceKey[]{
  if(messageType.startsWith("secret_"))return [];
  return keys.filter(key=>key.device_id!==currentDeviceId&&trust[key.device_id]?.status==="verified");
}

export function verifiedReceivingDevice(keys:DeviceKey[],own:DeviceKey[],
  trust:Record<string,PeerIdentityStatus>,senderDeviceId:string):DeviceKey & {device_public_key:string}{
  const key=[...keys,...own].find(key=>key.device_id===senderDeviceId);
  if(!key?.device_public_key)throw new Error("송신 장치 키 없음");
  if(trust[key.device_id]?.status!=="verified")throw new Error("보낸 장치 Safety Number 미검증 — 복호화 전 차단");
  return {...key,device_public_key:key.device_public_key};
}

export function otherParticipants(room: Conversation, ownId: string): UserPublic[] {
  const members=(room.members || []).filter(member=>member.user_id!==ownId);
  if(room.type==="direct" && members.length===0 && room.peer && room.peer.user_id!==ownId)return [room.peer];
  return members;
}

export function coversParticipants(members: UserPublic[], keys: DeviceKey[], owners: Record<string,string>): boolean {
  const expected=new Set(members.map(member=>member.user_id));
  const actual=new Set(keys.map(key=>owners[key.device_id]));
  return expected.size>0 && expected.size===actual.size && [...actual].every(id=>expected.has(id));
}
