export interface ReplyReference {
  senderDeviceId: string;
  logicalMessageId: string;
}

// Keep the text body readable by older clients. A pasted trailer from another
// message stays literal because the token includes the enclosing logical ID.
const trailer = "\n\n↪ akfes:reply:v1:";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function isReplyId(value: string): boolean {
  return value.length === 36 && uuid.test(value);
}

function uuidBytes(value: string): number[] {
  if (!isReplyId(value)) throw new Error("답장할 메시지의 식별자가 올바르지 않습니다.");
  const hex = value.replaceAll("-", "");
  return Array.from({ length: 16 }, (_, index) => parseInt(hex.slice(index * 2, index * 2 + 2), 16));
}

function readUuid(binary: string): string {
  const hex = Array.from(binary, char => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function encodeReplyToken(ref: ReplyReference, ownLogicalId: string): string {
  if (ref.logicalMessageId.toLowerCase() === ownLogicalId.toLowerCase()) throw new Error("자기 자신에게 답장할 수 없습니다.");
  const bytes = [...uuidBytes(ref.senderDeviceId), ...uuidBytes(ref.logicalMessageId), ...uuidBytes(ownLogicalId)];
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_");
}

export function decodeReplyToken(value: unknown, ownLogicalId: string): ReplyReference | undefined {
  if (typeof value !== "string" || value.length !== 64 || /[^a-zA-Z0-9_-]/.test(value)) return;
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  const owner = readUuid(binary.slice(32));
  const logicalMessageId = readUuid(binary.slice(16, 32));
  if (owner !== ownLogicalId.toLowerCase() || owner === logicalMessageId) return;
  return { senderDeviceId: readUuid(binary.slice(0, 16)), logicalMessageId };
}

export function encodeTextReply(body: string, ref: ReplyReference | null, ownLogicalId: string): string {
  return ref ? body + trailer + encodeReplyToken(ref, ownLogicalId) : body;
}

export function decodeTextReply(content: string, ownLogicalId: string): { body: string; replyTo?: ReplyReference } {
  const split = content.lastIndexOf(trailer);
  if (split > 0) {
    const replyTo = decodeReplyToken(content.slice(split + trailer.length), ownLogicalId);
    if (replyTo) return { body: content.slice(0, split), replyTo };
  }
  return { body: content };
}
