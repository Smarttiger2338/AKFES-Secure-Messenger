import type { ConversationMember, DeviceKey, Session } from "./types";

interface StreamAuthor {
  userId: string;
  label: string;
  username: string;
  initial: string;
  tone: number;
}

function author(userId: string, username: string, nickname?: string | null): StreamAuthor {
  const label = nickname?.trim() || username;
  const initial = Array.from(label)[0]?.toLocaleUpperCase() || "?";
  const tone = Array.from(userId).reduce((total, letter) => total + letter.charCodeAt(0), 0) % 5;
  return { userId, username, label, initial, tone };
}

export function communityAuthors(members: ConversationMember[], session: Session, ownKeys: DeviceKey[],
                                peerKeyOwners: Record<string, string>): Map<string, StreamAuthor> {
  const people = new Map(members.map(person => [person.user_id, author(person.user_id, person.username, person.nickname)]));
  const deviceAuthors = new Map<string, StreamAuthor>();
  for (const [deviceId, userId] of Object.entries(peerKeyOwners)) {
    const member = people.get(userId);
    if (member) deviceAuthors.set(deviceId, member);
  }
  const self = people.get(session.userId) ?? author(session.userId, session.username);
  deviceAuthors.set(session.deviceId, self);
  for (const key of ownKeys) deviceAuthors.set(key.device_id, self);
  return deviceAuthors;
}
