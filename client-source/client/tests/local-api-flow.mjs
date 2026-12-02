import assert from "node:assert/strict";
import { randomBytes, randomUUID, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const apiBase = process.env.AKFES_TEST_API ?? "http://127.0.0.1:18001";
const inviteCode = process.env.AKFES_TEST_INVITE?.trim()
  || readFileSync(resolve(process.cwd(), "../../.local-test/invite-code.txt"), "utf8").trim();
const subtle = webcrypto.subtle;
const encoder = new TextEncoder();
const password = "AKFES-Local-Integration-2026!";

function b64(value) {
  return Buffer.from(value).toString("base64");
}

function u32be(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

async function request(path, { method = "GET", token, body, expected = 200 } = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const expectedStatuses = Array.isArray(expected) ? expected : [expected];
  assert.ok(expectedStatuses.includes(response.status), `${method} ${path}: expected ${expectedStatuses.join("/")}, got ${response.status}: ${text}`);
  if (!text) return null;
  return JSON.parse(text);
}

async function uploadEncryptedFile(token, conversationId, bytes) {
  const form = new FormData();
  form.set("upload", new Blob([bytes], { type: "application/octet-stream" }), "integration.akfenc");
  const response = await fetch(`${apiBase}/api/files?conversation_id=${encodeURIComponent(conversationId)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const text = await response.text();
  assert.equal(response.status, 201, `encrypted file upload: expected 201, got ${response.status}: ${text}`);
  return JSON.parse(text);
}

async function downloadEncryptedFile(token, fileId, expected = 200) {
  const response = await fetch(`${apiBase}/api/files/${fileId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = new Uint8Array(await response.arrayBuffer());
  assert.equal(response.status, expected, `encrypted file download: expected ${expected}, got ${response.status}: ${Buffer.from(body).toString("utf8")}`);
  return { body, sha256: response.headers.get("x-akfes-sha256") };
}

async function connectRealtime(token) {
  const url = `${apiBase.replace(/^http:/, "ws:").replace(/^https:/, "wss:")}/ws`;
  const socket = new WebSocket(url);
  const queued = [];
  const waiters = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(message));
    if (waiterIndex >= 0) {
      const [waiter] = waiters.splice(waiterIndex, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      queued.push(message);
    }
  });
  const waitFor = (predicate, label, timeoutMs = 5000) => {
    const queuedIndex = queued.findIndex(predicate);
    if (queuedIndex >= 0) return Promise.resolve(queued.splice(queuedIndex, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`Timed out waiting for WebSocket event: ${label}`));
      }, timeoutMs);
      waiters.push(waiter);
    });
  };
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
  });
  socket.send(JSON.stringify({ type: "auth", token }));
  await waitFor((message) => message.type === "ready", "ready");
  return { socket, waitFor };
}

async function createDeviceMaterial() {
  const identity = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const device = await subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  const signedPrekey = await subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  const oneTimePrekeys = await Promise.all(Array.from({ length: 12 }, () => subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])));
  const identityPublic = new Uint8Array(await subtle.exportKey("raw", identity.publicKey));
  const devicePublic = new Uint8Array(await subtle.exportKey("raw", device.publicKey));
  const signedPublic = new Uint8Array(await subtle.exportKey("raw", signedPrekey.publicKey));
  const oneTimePublicKeys = await Promise.all(oneTimePrekeys.map(async (key) => b64(new Uint8Array(await subtle.exportKey("raw", key.publicKey)))));
  const devicePublicB64 = b64(devicePublic);
  const deviceSignature = await subtle.sign("Ed25519", identity.privateKey, encoder.encode(`AKFES-DEVICE-KEY-v1|${devicePublicB64}`));
  const signedSignature = await subtle.sign("Ed25519", identity.privateKey, Buffer.concat([u32be(1), Buffer.from(signedPublic)]));
  return {
    identityPublicKey: b64(identityPublic),
    devicePublicKey: devicePublicB64,
    deviceKeySignature: b64(deviceSignature),
    signedPrekeyPublicKey: b64(signedPublic),
    signedPrekeySignature: b64(signedSignature),
    oneTimePrekeyPublicKeys: oneTimePublicKeys,
  };
}

async function register(username) {
  const keys = await createDeviceMaterial();
  const auth = await request("/api/auth/register", {
    method: "POST",
    expected: 201,
    body: {
      username,
      password,
      device_name: "Node integration device",
      identity_public_key: keys.identityPublicKey,
      device_public_key: keys.devicePublicKey,
      device_key_signature: keys.deviceKeySignature,
      invite_code: inviteCode,
    },
  });
  await request("/api/keys/prekeys", {
    method: "POST",
    token: auth.session_token,
    expected: 201,
    body: {
      device_id: auth.device_id,
      prekeys: [
        { key_id: 1, public_key: keys.signedPrekeyPublicKey, signature: keys.signedPrekeySignature, kind: "signed" },
        ...keys.oneTimePrekeyPublicKeys.map((publicKey, index) => ({ key_id: 1000 + index, public_key: publicKey, kind: "one_time" })),
      ],
    },
  });
  return { ...auth, keys };
}

const suffix = Date.now().toString(36);
const aliceName = `api-alice-${suffix}`;
const bobName = `api-bob-${suffix}`;
const charlieName = `api-charlie-${suffix}`;

const alice = await register(aliceName);
const bob = await register(bobName);
const charlie = await register(charlieName);

await request("/api/arduino/bootstrap-provisioning", {
  method: "POST",
  token: alice.session_token,
  expected: 403,
  body: {},
});

await request("/api/profile/contact/start", {
  method: "POST",
  token: alice.session_token,
  expected: 503,
  body: { kind: "email", target: `${aliceName}@example.invalid` },
});

await request("/api/auth/login", {
  method: "POST",
  expected: 401,
  body: { username: aliceName, password: `${password}-wrong`, device_id: alice.device_id },
});

const untrustedDeviceKeys = await createDeviceMaterial();
const untrustedDevice = await request("/api/auth/login", {
  method: "POST",
  body: {
    username: aliceName,
    password,
    device_name: "Untrusted integration browser",
    identity_public_key: untrustedDeviceKeys.identityPublicKey,
    device_public_key: untrustedDeviceKeys.devicePublicKey,
    device_key_signature: untrustedDeviceKeys.deviceKeySignature,
  },
});
assert.equal(untrustedDevice.is_new_device, true);
assert.equal(untrustedDevice.requires_approval, true);
assert.ok(untrustedDevice.approval_code);
const pendingStatus = await request("/api/auth/device-status", { token: untrustedDevice.session_token });
assert.equal(pendingStatus.requires_approval, true);
await request("/api/conversations", { token: untrustedDevice.session_token, expected: 403 });

const approvedLogin = await request("/api/auth/login", {
  method: "POST",
  body: { username: aliceName, password, device_id: alice.device_id },
});
assert.equal(approvedLogin.requires_approval, false);

const search = await request(`/api/users/search?q=${encodeURIComponent(bobName)}`, { token: alice.session_token });
assert.equal(search.users.length, 1);
assert.equal(search.users[0].user_id, bob.user_id);

await request("/api/conversations/direct", {
  method: "POST",
  token: alice.session_token,
  expected: 400,
  body: { peer_user_id: alice.user_id },
});

const conversation = await request("/api/conversations/direct", {
  method: "POST",
  token: alice.session_token,
  body: { peer_user_id: bob.user_id },
});
assert.equal(conversation.request_status, "pending");
assert.equal(conversation.incoming_request, false);

await request(`/api/keys/${bob.user_id}`, { token: alice.session_token, expected: 403 });
await request(`/api/conversations/${conversation.conversation_id}/accept`, {
  method: "POST",
  token: alice.session_token,
  expected: 403,
});

const bobConversations = await request("/api/conversations", { token: bob.session_token });
const incoming = bobConversations.conversations.find((item) => item.conversation_id === conversation.conversation_id);
assert.equal(incoming?.incoming_request, true);

await request(`/api/conversations/${conversation.conversation_id}/accept`, {
  method: "POST",
  token: bob.session_token,
});

const aliceRealtime = await connectRealtime(alice.session_token);
const bobRealtime = await connectRealtime(bob.session_token);
aliceRealtime.socket.send(JSON.stringify({ type: "ping" }));
await aliceRealtime.waitFor((message) => message.type === "pong", "pong");
aliceRealtime.socket.send(JSON.stringify({ type: "typing_start", conversation_id: "invalid" }));
await aliceRealtime.waitFor((message) => message.code === "INVALID_TYPING_EVENT", "invalid typing rejection");
aliceRealtime.socket.send(JSON.stringify({ type: "typing_start", conversation_id: conversation.conversation_id }));
const typingEvent = await bobRealtime.waitFor((message) => message.type === "typing_start", "typing start");
assert.equal(typingEvent.conversation_id, conversation.conversation_id);
aliceRealtime.socket.send(JSON.stringify({ type: "typing_stop", conversation_id: conversation.conversation_id }));
await bobRealtime.waitFor((message) => message.type === "typing_stop", "typing stop");
aliceRealtime.socket.send(JSON.stringify({
  type: "call_offer",
  conversation_id: conversation.conversation_id,
  call_id: randomUUID(),
  description: { type: "offer", sdp: "integration" },
  media: "audio",
  signature: "invalid",
}));
await aliceRealtime.waitFor((message) => message.code === "INVALID_CALL_SIGNATURE", "invalid call signature rejection");
aliceRealtime.socket.send(JSON.stringify({ type: "durable_message_write" }));
await aliceRealtime.waitFor((message) => message.code === "RECEIVE_ONLY_CHANNEL", "receive-only enforcement");

const bobKeys = await request(`/api/keys/${bob.user_id}`, { token: alice.session_token });
assert.equal(bobKeys.devices.length, 1);
assert.equal(bobKeys.devices[0].device_id, bob.device_id);
const claimedBobKey = await request(`/api/keys/${bob.user_id}/${bob.device_id}/claim`, { method: "POST", token: alice.session_token });
assert.ok(claimedBobKey.one_time_prekey);
const repeatedBobClaim = await request(`/api/keys/${bob.user_id}/${bob.device_id}/claim`, { method: "POST", token: alice.session_token });
assert.equal(repeatedBobClaim.one_time_prekey.key_id, claimedBobKey.one_time_prekey.key_id);

const logicalMessageId = randomUUID();
const ratchetSessionId = randomBytes(16).toString("hex");
const envelope = {
  logical_message_id: logicalMessageId,
  recipient_device_id: bob.device_id,
  ciphertext: b64(randomBytes(48)),
  nonce: b64(randomBytes(12)),
  message_type: "text",
  e2ee_version: 4,
  signed_prekey_id: 1,
  one_time_prekey_id: claimedBobKey.one_time_prekey.key_id,
  message_number: 0,
  ratchet_session_id: ratchetSessionId,
  ephemeral_public_key: b64(randomBytes(32)),
  encrypted_file_id: null,
};

const sent = await request(`/api/conversations/${conversation.conversation_id}/messages/batch`, {
  method: "POST",
  token: alice.session_token,
  expected: 201,
  body: { messages: [envelope] },
});
assert.equal(sent.messages.length, 1);
const realtimeMessage = await bobRealtime.waitFor((message) => message.type === "new_message", "new message notification");
assert.equal(realtimeMessage.logical_message_id, logicalMessageId);

const repeated = await request(`/api/conversations/${conversation.conversation_id}/messages/batch`, {
  method: "POST",
  token: alice.session_token,
  expected: 201,
  body: { messages: [envelope] },
});
assert.equal(repeated.messages[0].message_id, sent.messages[0].message_id);

await request(`/api/conversations/${conversation.conversation_id}/messages/batch`, {
  method: "POST",
  token: alice.session_token,
  expected: 409,
  body: { messages: [{ ...envelope, ciphertext: b64(randomBytes(48)) }] },
});

const received = await request(`/api/conversations/${conversation.conversation_id}/messages`, { token: bob.session_token });
assert.equal(received.messages.length, 1);
assert.equal(received.messages[0].logical_message_id, logicalMessageId);
const nextBobClaim = await request(`/api/keys/${bob.user_id}/${bob.device_id}/claim`, { method: "POST", token: alice.session_token });
assert.ok(nextBobClaim.one_time_prekey);
assert.notEqual(nextBobClaim.one_time_prekey.key_id, claimedBobKey.one_time_prekey.key_id);

const encryptedFileBytes = randomBytes(4096);
const pendingFile = await uploadEncryptedFile(alice.session_token, conversation.conversation_id, encryptedFileBytes);
assert.equal(pendingFile.size_bytes, encryptedFileBytes.length);
assert.equal(pendingFile.sha256, Buffer.from(await subtle.digest("SHA-256", encryptedFileBytes)).toString("hex"));
await downloadEncryptedFile(bob.session_token, pendingFile.file_id, 404);

const fileEnvelope = {
  ...envelope,
  logical_message_id: randomUUID(),
  ciphertext: b64(randomBytes(96)),
  message_type: "file",
  ratchet_session_id: randomBytes(16).toString("hex"),
  one_time_prekey_id: nextBobClaim.one_time_prekey.key_id,
  encrypted_file_id: pendingFile.file_id,
};
await request(`/api/conversations/${conversation.conversation_id}/messages/batch`, {
  method: "POST",
  token: alice.session_token,
  expected: 201,
  body: { messages: [fileEnvelope] },
});
const downloadedFile = await downloadEncryptedFile(bob.session_token, pendingFile.file_id);
assert.deepEqual(downloadedFile.body, new Uint8Array(encryptedFileBytes));
assert.equal(downloadedFile.sha256, pendingFile.sha256);
await downloadEncryptedFile(charlie.session_token, pendingFile.file_id, 403);
await request(`/api/files/${pendingFile.file_id}/discard`, { method: "POST", token: alice.session_token, expected: 409 });

const abandonedBytes = randomBytes(257);
const abandonedFile = await uploadEncryptedFile(alice.session_token, conversation.conversation_id, abandonedBytes);
await request(`/api/files/${abandonedFile.file_id}/discard`, { method: "POST", token: alice.session_token, expected: 204 });
await downloadEncryptedFile(alice.session_token, abandonedFile.file_id, 404);

await request("/api/social/friends/requests", {
  method: "POST",
  token: alice.session_token,
  expected: 400,
  body: { user_id: alice.user_id },
});
const bobFriendship = await request("/api/social/friends/requests", {
  method: "POST",
  token: alice.session_token,
  expected: 201,
  body: { user_id: bob.user_id },
});
await request(`/api/social/friends/${bobFriendship.friendship_id}/accept`, {
  method: "POST",
  token: alice.session_token,
  expected: 409,
});
const bobIncomingFriends = await request("/api/social/friends", { token: bob.session_token });
assert.equal(bobIncomingFriends.friends.find((item) => item.friendship_id === bobFriendship.friendship_id)?.incoming, true);
await request(`/api/social/friends/${bobFriendship.friendship_id}/accept`, { method: "POST", token: bob.session_token });

const charlieFriendship = await request("/api/social/friends/requests", {
  method: "POST",
  token: alice.session_token,
  expected: 201,
  body: { user_id: charlie.user_id },
});
await request(`/api/social/friends/${charlieFriendship.friendship_id}/accept`, { method: "POST", token: charlie.session_token });
const aliceFriends = await request("/api/social/friends", { token: alice.session_token });
assert.equal(aliceFriends.friends.filter((item) => item.status === "accepted").length, 2);

const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
await request("/api/profile/me", {
  method: "PATCH",
  token: alice.session_token,
  expected: 400,
  body: { nickname: "Alice", bio: "Integration profile", status_text: "Testing", accent_color: "#123456", profile_visibility: "public", avatar_data_url: "data:image/png;base64,ZmFrZQ==" },
});
const privateProfile = await request("/api/profile/me", {
  method: "PATCH",
  token: alice.session_token,
  body: { nickname: "Alice Integration", bio: "Integration profile", status_text: "Testing", accent_color: "#123456", profile_visibility: "private", discoverable_by_username: false, share_read_receipts: false, share_typing_indicators: false, avatar_data_url: tinyPng },
});
assert.equal(privateProfile.profile_visibility, "private");
assert.equal(privateProfile.discoverable_by_username, false);
await request(`/api/profile/${alice.user_id}/avatar`, { token: bob.session_token, expected: 404 });
const hiddenSearch = await request(`/api/users/search?q=${encodeURIComponent(aliceName)}`, { token: bob.session_token });
assert.equal(hiddenSearch.users.length, 0);
const ownAvatar = await request(`/api/profile/${alice.user_id}/avatar`, { token: alice.session_token });
assert.equal(ownAvatar.avatar_data_url, tinyPng);
await request("/api/profile/me", {
  method: "PATCH",
  token: alice.session_token,
  body: { nickname: "Alice Integration", bio: "Integration profile", status_text: "Testing", accent_color: "#123456", profile_visibility: "public", discoverable_by_username: true, share_read_receipts: true, share_typing_indicators: true, avatar_data_url: tinyPng },
});
const publicAvatar = await request(`/api/profile/${alice.user_id}/avatar`, { token: bob.session_token });
assert.equal(publicAvatar.avatar_data_url, tinyPng);
const visibleSearch = await request(`/api/users/search?q=${encodeURIComponent(aliceName)}`, { token: bob.session_token });
assert.equal(visibleSearch.users[0]?.user_id, alice.user_id);

const group = await request("/api/social/groups", {
  method: "POST",
  token: alice.session_token,
  expected: 201,
  body: { name: "Integration group", member_user_ids: [bob.user_id, charlie.user_id] },
});
const groupLogicalId = randomUUID();
const groupMessages = [bob, charlie].map((recipient, index) => ({
  ...envelope,
  logical_message_id: groupLogicalId,
  recipient_device_id: recipient.device_id,
  ciphertext: b64(randomBytes(64)),
  ratchet_session_id: randomBytes(16).toString("hex"),
  message_number: index,
  one_time_prekey_id: null,
}));
await request(`/api/conversations/${group.conversation_id}/messages/batch`, {
  method: "POST",
  token: alice.session_token,
  expected: 201,
  body: { messages: groupMessages },
});
const bobGroupMessages = await request(`/api/conversations/${group.conversation_id}/messages`, { token: bob.session_token });
const charlieGroupMessages = await request(`/api/conversations/${group.conversation_id}/messages`, { token: charlie.session_token });
assert.equal(bobGroupMessages.messages[0]?.logical_message_id, groupLogicalId);
assert.equal(charlieGroupMessages.messages[0]?.logical_message_id, groupLogicalId);

const community = await request("/api/social/servers", {
  method: "POST",
  token: alice.session_token,
  expected: 201,
  body: { name: "Integration server" },
});
await request(`/api/social/servers/${community.server_id}/members`, {
  method: "POST",
  token: alice.session_token,
  body: { user_id: bob.user_id },
});
const bobServers = await request("/api/social/servers", { token: bob.session_token });
assert.ok(bobServers.servers.some((item) => item.server_id === community.server_id && item.role === "member"));
await request(`/api/social/servers/${community.server_id}/members/${bob.user_id}/role`, {
  method: "PATCH",
  token: bob.session_token,
  expected: 403,
  body: { role: "admin" },
});
await request(`/api/social/servers/${community.server_id}/members/${bob.user_id}/role`, {
  method: "PATCH",
  token: alice.session_token,
  body: { role: "admin" },
});
const extraChannel = await request(`/api/social/servers/${community.server_id}/channels`, {
  method: "POST",
  token: bob.session_token,
  expected: 201,
  body: { name: "Integration channel" },
});
assert.equal(extraChannel.server_id, community.server_id);
await request(`/api/social/servers/${community.server_id}/members/${alice.user_id}`, {
  method: "DELETE",
  token: bob.session_token,
  expected: 409,
});
await request(`/api/social/servers/${community.server_id}/members/${bob.user_id}`, {
  method: "DELETE",
  token: alice.session_token,
  expected: 204,
});
const bobServersAfterRemoval = await request("/api/social/servers", { token: bob.session_token });
assert.ok(!bobServersAfterRemoval.servers.some((item) => item.server_id === community.server_id));

await request(`/api/social/friends/${bobFriendship.friendship_id}`, { method: "DELETE", token: alice.session_token, expected: 204 });
await request(`/api/social/friends/${charlieFriendship.friendship_id}`, { method: "DELETE", token: alice.session_token, expected: 204 });

const rejectedConversation = await request("/api/conversations/direct", {
  method: "POST",
  token: charlie.session_token,
  body: { peer_user_id: alice.user_id },
});
assert.equal(rejectedConversation.request_status, "pending");
await request(`/api/conversations/${rejectedConversation.conversation_id}/reject`, {
  method: "POST",
  token: charlie.session_token,
  expected: 403,
});
await request(`/api/conversations/${rejectedConversation.conversation_id}/reject`, {
  method: "POST",
  token: alice.session_token,
  expected: 204,
});
await request(`/api/conversations/${rejectedConversation.conversation_id}/messages`, {
  token: charlie.session_token,
  expected: 409,
});

await request("/api/admin/status", { token: alice.session_token, expected: 403 });
const aliceAudit = await request("/api/security/audit", { token: alice.session_token });
assert.ok(aliceAudit.some((event) => event.action === "account.register" && event.result === "allowed"));
const bobAudit = await request("/api/security/audit", { token: bob.session_token });
assert.ok(!bobAudit.some((event) => event.event_id === aliceAudit[0]?.event_id));

await request(`/api/conversations/${conversation.conversation_id}/messages`, { token: charlie.session_token, expected: 403 });
await request(`/api/conversations/${conversation.conversation_id}/messages/batch`, {
  method: "POST",
  token: charlie.session_token,
  expected: 403,
  body: { messages: [{ ...envelope, logical_message_id: randomUUID(), message_number: 1 }] },
});

const settings = await request(`/api/conversations/${conversation.conversation_id}/settings`, {
  method: "PATCH",
  token: alice.session_token,
  body: { pinned: true, muted: true, archived: true },
});
assert.deepEqual({ pinned: settings.pinned, muted: settings.muted, archived: settings.archived }, { pinned: true, muted: true, archived: true });

const read = await request(`/api/conversations/${conversation.conversation_id}/read`, {
  method: "POST",
  token: bob.session_token,
});
assert.equal(read.unread_count, 0);
assert.ok(read.last_read_at);
const readReceipt = await aliceRealtime.waitFor((message) => message.type === "read_receipt", "read receipt");
assert.equal(readReceipt.conversation_id, conversation.conversation_id);

aliceRealtime.socket.close();
bobRealtime.socket.close();

await request("/api/auth/logout", { method: "POST", token: charlie.session_token, expected: 204 });
await request("/api/conversations", { token: charlie.session_token, expected: 401 });

console.log(JSON.stringify({
  status: "passed",
  accounts: [aliceName, bobName, charlieName],
  conversation_id: conversation.conversation_id,
  message_id: sent.messages[0].message_id,
}, null, 2));
