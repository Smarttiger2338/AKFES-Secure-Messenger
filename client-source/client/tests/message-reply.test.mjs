import assert from "node:assert/strict";
import test from "node:test";
import { decodeReplyToken, decodeTextReply, encodeReplyToken, encodeTextReply } from "../src/message-reply.ts";

const original = { senderDeviceId: "31b92612-dcef-421c-811a-6c06396246a4",
  logicalMessageId: "fedcba98-7654-4321-8abc-0123456789ab" };
const enclosing = "00112233-4455-4677-8899-aabbccddeeff";
const token = "MbkmEtzvQhyBGmwGOWJGpP7cuph2VEMhirwBI0VniasAESIzRFVGd4iZqrvM3e7_";

test("text and file replies use the same bound UUID reference", () => {
  assert.equal(encodeReplyToken(original, enclosing.toUpperCase()), token);
  assert.deepEqual(decodeReplyToken(token, enclosing), original);
  const body = "첫 번째 줄\n\n↪ 다음 이야기 🔐";
  const text = encodeTextReply(body, original, enclosing);
  assert.ok(text.startsWith(body + "\n\n"));
  assert.deepEqual(decodeTextReply(text, enclosing), { body, replyTo: original });
  assert.equal(encodeTextReply(text, null, original.senderDeviceId), text);
  assert.deepEqual(decodeTextReply(text, original.senderDeviceId), { body: text });
});

test("malformed, unrelated or self-referential markers stay literal", () => {
  const trailer = "\n\n↪ akfes:reply:v1:";
  for (const value of [null, "", false, token + "\n", token + "=", token.slice(1), token.replace("_", "/")]) {
    assert.equal(decodeReplyToken(value, enclosing), undefined);
  }
  for (const text of ["", trailer + token, "메모" + trailer + token + "\n", "메모" + trailer + token + "끝"]) {
    assert.deepEqual(decodeTextReply(text, enclosing), { body: text });
  }
  assert.throws(() => encodeReplyToken(original, original.logicalMessageId));
  assert.throws(() => encodeReplyToken({ ...original, senderDeviceId: "unknown" }, enclosing));
  const self = Buffer.from(token, "base64url");
  self.copy(self, 16, 32, 48);
  assert.equal(decodeReplyToken(self.toString("base64url"), enclosing), undefined);
});
