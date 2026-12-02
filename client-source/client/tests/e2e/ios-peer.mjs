// Test-only coordinator. The native app receives no test hooks or credentials:
// XCTest drives its real UI, and this process drives the real web peer UI.
import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { readFile, mkdir, writeFile, readdir } from "node:fs/promises";
import { execFile, execFileSync } from "node:child_process";
import { join, basename } from "node:path";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { groupActions } from "./ios-group-peer.mjs";
import { communityActions } from "./ios-community-peer.mjs";

const state = process.env.AKFES_LOCAL_STATE_DIR;
assert.match(state ?? "", /^\/tmp\/akfes-ios-ui-[a-zA-Z0-9]+$/);
const device = process.env.AKFES_IOS_TEST_DEVICE;
const physical = process.env.AKFES_IOS_TEST_PHYSICAL === "true";
const groupCheck = process.env.AKFES_IOS_TEST_GROUP_CHECK === "true";
const communityCheck = process.env.AKFES_IOS_TEST_COMMUNITY_CHECK === "true";
const designCheck = process.env.AKFES_IOS_TEST_DESIGN_CHECK === "true";
const socialCheck = groupCheck || communityCheck || designCheck;
assert.ok(!socialCheck || !physical, "Social checks require a simulator");
assert.ok([groupCheck, communityCheck, designCheck].filter(Boolean).length <= 1, "Select one social scenario per run");
let filesRoot;
let folder;
if (!physical && !socialCheck) {
assert.match(device ?? "", /^[A-F0-9-]{36}$/);
const groups = execFileSync("xcrun", ["simctl", "get_app_container", device, "com.apple.DocumentsApp", "groups"], { encoding: "utf8" });
const group = groups.split("\n").find(line => line.startsWith("group.com.apple.FileProvider.LocalStorage\t"))?.split("\t")[1];
assert.ok(group);
filesRoot = join(group, "File Provider Storage");
folder = join(filesRoot, "AKFES-UI");
await mkdir(folder, { recursive: true });
}
const suffix = Date.now().toString(36);
const fixture = {
  username: `ios-ui-${suffix}`, peer: `web-ui-${suffix}`, password: "AKFES-UI-Integration-2026!",
  invite: (await readFile(join(state, "invite-code.txt"), "utf8")).trim(),
  nativeText: "iOS to web encrypted message", webText: "웹에서 iPhone으로 보낸 암호화 메시지 🔐",
  nativeFile: `native-to-web-${suffix}.bin`, webFile: `web-to-native-${suffix}.txt`,
  nickname: `Native ${suffix}`,
  designCheck: String(designCheck),
  ...(designCheck && {
    username: "minseo", peer: "seojin", designPeerName: "서진",
    designFirst: "이번 주말에 전시 보러 갈래?", nativeText: "Saturday at two?",
    webText: "좋아, 두 시에 서점 앞에서 만나자.", designAnswer: "See you there!", designLast: "표는 내가 미리 받아 둘게.",
  }),
  physical: String(physical),
  communityCheck: String(communityCheck),
  ...(communityCheck && { nativeServer: `Native ${suffix}`, webServer: `Web ${suffix}`, nativeChannel: `native-${suffix}`, webChannel: `web-${suffix}` }),
  groupCheck: String(groupCheck),
  ...(groupCheck && { other: `web-b-${suffix}`, groupTitle: `Group ${suffix}`,
    groupNativeText: `Native group message ${suffix}`, groupPeerText: `First browser message ${suffix}`,
    groupOtherText: `Second browser message ${suffix}` }),
  simulatorCalls: String(process.env.AKFES_IOS_TEST_SIMULATOR_CALLS === "true"),
  readCheck: String(process.env.AKFES_IOS_TEST_READ_CHECK === "true" && !physical),
  replyCheck: String(process.env.AKFES_IOS_TEST_REPLY_CHECK === "true" && !physical),
  webReply: "웹의 답장 · 오늘 오후에 확인할게요",
  nativeReply: "Reply from native after reading the source",
};
const nativeBytes = Buffer.concat([Buffer.from("Native encrypted file\n"), Buffer.from(Array.from({ length: 256 }, (_, i) => i))]);
const webBytes = Buffer.from("웹 → iOS 암호화 파일, 원문 바이트 검증 🔐\n", "utf8");
if (!physical && !socialCheck) await writeFile(join(folder, fixture.nativeFile), nativeBytes);
const testingCalls = !socialCheck && fixture.replyCheck !== "true" && fixture.readCheck !== "true" && (physical || fixture.simulatorCalls === "true");
const browser = await chromium.launch({ channel: "chrome", headless: true,
  args: testingCalls ? ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] : [] });
const context = await browser.newContext(testingCalls ? { permissions: ["microphone", "camera"] } : {});
if (testingCalls) await context.addInitScript(() => {
  window.__testPeers = [];
  window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
    construct(Target, args) { const pc = new Target(...args); window.__testPeers.push(pc); return pc; },
  });
});
async function registerPeer(profile, username) {
  const page = await profile.newPage();
  await page.goto(`http://127.0.0.1:${process.env.AKFES_LOCAL_WEB_PORT || 1420}/`);
  await page.getByRole("button", { name: "회원가입", exact: true }).click();
  await page.getByLabel("아이디", { exact: true }).fill(username);
  await page.getByLabel("비밀번호", { exact: true }).fill(fixture.password);
  await page.getByLabel("초대 코드").fill(fixture.invite);
  const registration = page.waitForResponse(response => response.url().endsWith("/api/auth/register") && response.request().method() === "POST");
  await page.getByRole("button", { name: "계정 만들기" }).click();
  const auth = await (await registration).json();
  assert.equal(typeof auth.session_token, "string");
  await expect(page.getByText("온라인", { exact: true })).toBeVisible({ timeout: 20_000 });
  return { page, auth, username };
}
const firstPeer = await registerPeer(context, fixture.peer);
const { page: peer, auth: peerAuth } = firstPeer;
async function setPublicNickname(actor, nickname) {
  const response = await actor.page.request.patch(new URL("/api/profile/me", actor.page.url()).href, {
    headers: { Authorization: `Bearer ${actor.auth.session_token}` },
    data: { nickname, profile_visibility: "public" },
  });
  assert.equal(response.status(), 200);
}
if (designCheck) await setPublicNickname(firstPeer, fixture.designPeerName);
const group = groupCheck ? groupActions(fixture, firstPeer, await registerPeer(await browser.newContext(), fixture.other)) : {};

async function sendReadCheck(long) {
  assert.equal(fixture.readCheck, "true");
  const text = long ? Array.from({ length: 65 }, (_, index) => `긴 메시지 줄 ${index + 1}`).join("\n") : `화면 읽음 확인 ${Date.now()}`;
  const saved = peer.waitForResponse(response => response.url().includes("/messages/batch") && response.request().method() === "POST");
  await peer.getByLabel("메시지", { exact: true }).fill(text);
  await peer.getByRole("button", { name: "메시지 전송", exact: true }).click();
  const response = await saved;
  assert.equal(response.ok(), true);
  const { messages } = await response.json();
  return { text, logicalID: messages[0].logical_message_id };
}

async function peerAPI(path) {
  return peer.evaluate(async ({ path, token }) => {
    const response = await fetch(path, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error(`Peer API failed: ${response.status}`);
    return response.json();
  }, { path, token: peerAuth.session_token });
}

async function sendDesignMessage(body) {
  await peer.getByLabel("메시지", { exact: true }).fill(body);
  await peer.getByRole("button", { name: "메시지 전송", exact: true }).click();
  await expect(peer.getByText(body, { exact: true })).toBeVisible();
}

async function createDesignRequest(username, nickname) {
  const { users } = await peerAPI(`/api/users/search?q=${encodeURIComponent(fixture.username)}`);
  const recipient = users.find(user => user.username === fixture.username);
  assert.ok(recipient?.user_id, "The registered simulator account must be discoverable");
  const profile = await browser.newContext();
  try {
    const actor = await registerPeer(profile, username);
    await setPublicNickname(actor, nickname);
    const response = await actor.page.request.post(new URL("/api/conversations/direct", actor.page.url()).href, {
      headers: { Authorization: `Bearer ${actor.auth.session_token}` }, data: { peer_user_id: recipient.user_id },
    });
    assert.ok(response.ok());
  } finally {
    await profile.close();
  }
}

function textBubble(body) {
  return peer.locator("article.bubble > p").and(peer.getByText(body, { exact: true })).locator("..");
}

async function checkQuote(bubble, original) {
  const link = bubble.getByRole("button", { name: "원문으로 이동", exact: true });
  await expect(link).toBeVisible({ timeout: 15_000 });
  await expect(link).toContainText(original);
  return link;
}

async function composeReply(originalBody) {
  const bubble = textBubble(originalBody);
  await expect(bubble).toBeVisible({ timeout: 15_000 });
  await bubble.hover();
  await bubble.getByRole("button", { name: "답장", exact: true }).click();
  const target = peer.getByLabel("답장 대상", { exact: true });
  await expect(target).toContainText(originalBody);
}

async function sendReplyBatch(sourceID) {
  const sending = peer.waitForResponse(r => r.url().endsWith("/messages/batch") && r.request().method() === "POST");
  await peer.getByRole("button", { name: "메시지 전송", exact: true }).click();
  const saved = await sending;
  assert.equal(saved.status(), 201);
  // The server receives neither the original ID nor the clear reply/quote in the envelopes.
  const request = saved.request().postData();
  assert.ok(request && ![sourceID, fixture.nativeText, fixture.nativeReply, fixture.webReply, fixture.webFile].some(t => request.includes(t)));
  const [row] = (await saved.json()).messages;
  assert.ok(row.logical_message_id);
  await expect(peer.getByLabel("답장 대상", { exact: true })).toHaveCount(0);
  return row.logical_message_id;
}

async function replyHistory() {
  const { conversations } = await peerAPI("/api/conversations");
  const room = conversations.find(c => c.peer?.username === fixture.username);
  assert.ok(room);
  return (await peerAPI(`/api/conversations/${room.conversation_id}/messages`)).messages;
}

async function findExport(root) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isFile() && entry.name === fixture.webFile) return path;
    if (entry.isDirectory() && !entry.name.startsWith(".")) {
      const found = await findExport(path);
      if (found) return found;
    }
  }
}

const actions = {
  ...group,
  ...(communityCheck ? communityActions(fixture, firstPeer) : {}),
  "check-video": async () => {
    await expect(peer.getByText("통화 연결됨", { exact: true })).toBeVisible({ timeout: 25_000 });
    let observed;
    let baseline;
    try { await expect.poll(async () => {
      observed = await peer.evaluate(async () => {
        const pc = window.__testPeers.at(-1), stats = [...(await pc.getStats()).values()];
        return { connected: pc.connectionState === "connected", dtls: stats.some(s => s.type === "transport" && s.dtlsState === "connected"),
          audioReceived: stats.find(s => s.type === "inbound-rtp" && s.kind === "audio")?.packetsReceived || 0,
          videoReceived: stats.find(s => s.type === "inbound-rtp" && s.kind === "video")?.framesDecoded || 0,
          videoSent: stats.find(s => s.type === "outbound-rtp" && s.kind === "video")?.framesEncoded || 0 };
      });
      if (!baseline) { baseline = { ...observed }; return false; }
      return observed.connected && observed.dtls && observed.audioReceived > 0
        && observed.videoReceived > baseline.videoReceived && observed.videoSent > baseline.videoSent;
    }, { timeout: 25_000 }).toBe(true); }
    finally { await writeFile(join(state, `video-transport-${Date.now()}.json`), JSON.stringify({ ...observed, baseline }, null, 2)); }
    return { status: "native-camera-and-browser-video-frames-verified" };
  },
  "accept-call": async () => {
    await expect(peer.getByText("음성 통화가 왔습니다", { exact: true })).toBeVisible({ timeout: 25_000 });
    await peer.getByRole("button", { name: "받기", exact: true }).click();
    return { status: "browser-accepted-native-call" };
  },
  "accept-video": async () => {
    await expect(peer.getByText("영상 통화가 왔습니다", { exact: true })).toBeVisible({ timeout: 25_000 });
    await peer.getByRole("button", { name: "받기", exact: true }).click();
    return { status: "browser-accepted-native-video" };
  },
  "check-call": async () => {
    await expect(peer.getByText("통화 연결됨", { exact: true })).toBeVisible({ timeout: 25_000 });
    let observed;
    try { await expect.poll(async () => {
      observed = await peer.evaluate(async () => {
      const pc = window.__testPeers.at(-1);
      const stats = [...(await pc.getStats()).values()];
      const incoming = stats.find(s => s.type === "inbound-rtp" && s.kind === "audio");
      const outgoing = stats.find(s => s.type === "outbound-rtp" && s.kind === "audio");
      const transport = stats.find(s => s.type === "transport" && s.dtlsState === "connected");
      return { connectionState: pc.connectionState, received: incoming?.packetsReceived || 0, sent: outgoing?.packetsSent || 0,
        dtlsConnected: !!transport, localSDP: pc.localDescription?.sdp, remoteSDP: pc.remoteDescription?.sdp,
        audio: stats.filter(s => ["inbound-rtp", "outbound-rtp", "media-source", "transport"].includes(s.type)) };
      });
      return observed.connectionState === "connected" && observed.received > 0 && observed.sent > 0 && observed.dtlsConnected;
    }, { timeout: 20_000 }).toBe(true); }
    finally { await writeFile(join(state, `call-transport-${Date.now()}.json`), JSON.stringify(observed, null, 2)); }
    await peer.screenshot({ path: join(state, "web-call-connected.png") });
    return { status: "dtls-connected-bidirectional-audio-rtp-verified" };
  },
  "check-call-ended": async () => { await expect(peer.locator(".call-overlay")).toBeHidden({ timeout: 15_000 }); return { status: "call-ended-both-clients" }; },
  "start-call": async () => { await peer.getByRole("button", { name: "음성 통화", exact: true }).click(); return { status: "browser-calling-native" }; },
  "start-video": async () => { await peer.getByRole("button", { name: "영상 통화", exact: true }).click(); return { status: "browser-video-calling-native" }; },
  "end-call": async () => { await peer.getByRole("button", { name: "통화 종료", exact: true }).click(); return { status: "browser-ended-call" }; },
  ...(designCheck && {
    "design-first": async () => {
      await sendDesignMessage(fixture.designFirst);
      return { status: "first-message-sent" };
    },
    "design-finish": async () => {
      await expect(peer.getByText(fixture.designAnswer, { exact: true })).toBeVisible();
      await sendDesignMessage(fixture.designLast);
      await createDesignRequest("jiwon", "지원");
      return { status: "reply-received-and-requested" };
    },
    "design-request": async () => {
      await createDesignRequest("harin", "하린");
      return { status: "pending-request-created" };
    },
  }),
  fixture: async () => fixture,
  accept: async () => {
    const incoming = peer.getByRole("button", { name: new RegExp(`@${fixture.username}`) }).first();
    await expect(incoming).toBeVisible({ timeout: 20_000 });
    await incoming.click();
    await peer.getByRole("button", { name: "수락", exact: true }).click();
    await peer.getByRole("button", { name: /보안 정보/ }).click();
    const dialog = peer.getByRole("dialog", { name: "상대 장치 신원 확인" });
    await dialog.getByRole("button", { name: "번호 비교하고 이 장치 검증" }).click();
    const verification = peer.getByRole("dialog", { name: "안전번호 확인" });
    const number = (await verification.locator("code.safety-number").innerText()).trim();
    await verification.getByLabel("확인한 안전번호").fill(number);
    await verification.getByRole("button", { name: "번호 확인 및 검증" }).click();
    await expect(verification).toBeHidden();
    await dialog.getByRole("button", { name: "닫기" }).click();
    return { number };
  },
  "check-text": async () => {
    await expect(peer.getByText(fixture.nativeText, { exact: true })).toBeVisible({ timeout: 20_000 });
    return { status: "native-text-decrypted" };
  },
  "send-web-reply": async () => {
    assert.equal(fixture.replyCheck, "true");
    const rows = await replyHistory();
    assert.equal(rows.length, 1);
    const sourceID = rows[0].logical_message_id;
    await expect(textBubble(fixture.nativeText).getByRole("button", { name: "원문으로 이동" })).toHaveCount(0);
    await composeReply(fixture.nativeText);
    await peer.getByLabel("메시지", { exact: true }).fill(fixture.webReply);
    const logicalID = await sendReplyBatch(sourceID);
    await checkQuote(textBubble(fixture.webReply), fixture.nativeText);
    return { sourceID, logicalID };
  },
  "check-native-reply-and-answer-file": async () => {
    assert.equal(fixture.replyCheck, "true");
    const link = await checkQuote(textBubble(fixture.nativeReply), fixture.webReply);
    await link.click();
    await expect(textBubble(fixture.webReply)).toBeInViewport();
    const rows = await replyHistory();
    assert.equal(rows.length, 3);
    const sourceID = rows.at(-1).logical_message_id;
    assert.equal(rows.at(-1).message_type, "text");
    await composeReply(fixture.nativeReply);
    await peer.locator('input[type="file"]').setInputFiles({ name: fixture.webFile, mimeType: "text/plain", buffer: webBytes });
    const logicalID = await sendReplyBatch(sourceID);
    const attachment = peer.getByRole("button", { name: new RegExp(`파일 · ${fixture.webFile}`) });
    await checkQuote(peer.locator("article.bubble").filter({ has: attachment }), fixture.nativeReply);
    return { sourceID, logicalID };
  },
  "send-pasted-reply-as-text": async () => {
    assert.equal(fixture.replyCheck, "true");
    const rows = await replyHistory();
    assert.equal(rows.length, 4);
    const [source, response] = rows;
    const ids = [source.sender_device_id, source.logical_message_id, response.logical_message_id];
    const token = Buffer.concat(ids.map(id => Buffer.from(id.replaceAll("-", ""), "hex"))).toString("base64url");
    const text = `Pasted reply text stays literal\n\n↪ akfes:reply:v1:${token}`;
    const saving = peer.waitForResponse(r => r.url().endsWith("/messages/batch") && r.request().method() === "POST");
    await peer.getByLabel("메시지", { exact: true }).fill(text);
    await peer.getByRole("button", { name: "메시지 전송", exact: true }).click();
    const saved = await saving;
    assert.equal(saved.status(), 201);
    const row = (await saved.json()).messages[0];
    assert.notEqual(row.logical_message_id, response.logical_message_id);
    const body = peer.locator("article.bubble > p").filter({ hasText: token });
    await expect(body).toHaveText(text, { useInnerText: true });
    await expect(body.locator("..").getByRole("button", { name: "원문으로 이동" })).toHaveCount(0);
    return { text, logicalID: row.logical_message_id };
  },
  "reopen-web-replies": async () => {
    assert.equal(fixture.replyCheck, "true");
    await peer.reload();
    await peer.getByLabel("아이디", { exact: true }).fill(fixture.peer);
    await peer.getByLabel("비밀번호", { exact: true }).fill(fixture.password);
    await peer.getByRole("button", { name: "로그인", exact: true }).last().click();
    await expect(peer.getByText("온라인", { exact: true })).toBeVisible({ timeout: 15_000 });
    await peer.getByRole("button", { name: new RegExp(`@${fixture.username}`) }).first().click();
    await checkQuote(textBubble(fixture.webReply), fixture.nativeText);
    await checkQuote(textBubble(fixture.nativeReply), fixture.webReply);
    const attachment = peer.getByRole("button", { name: new RegExp(`파일 · ${fixture.webFile}`) });
    await checkQuote(peer.locator("article.bubble").filter({ has: attachment }), fixture.nativeReply);
    await expect(textBubble(fixture.nativeText).getByRole("button", { name: "원문으로 이동" })).toHaveCount(0);
    return { status: "authenticated-browser-reopened-text-and-file-replies" };
  },
  "send-read-check": async () => sendReadCheck(false),
  "send-long-read-check": async () => sendReadCheck(true),
  "native-read-marker": async () => {
    assert.equal(fixture.readCheck, "true");
    const { conversations } = await peerAPI("/api/conversations");
    const chat = conversations.find(item => item.peer?.username === fixture.username);
    assert.ok(chat?.supports_read_marker);
    return { logicalID: chat.peer_last_read_logical_message_id ?? "" };
  },
  send: async () => {
    await peer.getByLabel("메시지", { exact: true }).fill(fixture.webText);
    await peer.getByRole("button", { name: "메시지 전송", exact: true }).click();
    await expect(peer.getByText(fixture.webText, { exact: true })).toBeVisible();
    if (physical || designCheck) return { status: "web-text-sent" };
    await expect(peer.locator('input[type="file"]')).toBeEnabled();
    await peer.locator('input[type="file"]').setInputFiles({ name: fixture.webFile, mimeType: "text/plain", buffer: webBytes });
    await peer.getByRole("button", { name: "메시지 전송", exact: true }).click();
    await expect(peer.getByRole("button", { name: new RegExp(`파일 · ${fixture.webFile}`) })).toBeVisible();
    return { status: "web-text-and-file-sent" };
  },
  "check-file": async () => {
    const file = peer.getByRole("button", { name: new RegExp(`파일 · ${fixture.nativeFile}`) });
    await expect(file).toBeVisible({ timeout: 25_000 });
    const downloading = peer.waitForEvent("download");
    await file.click();
    const download = await downloading;
    const stream = await download.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(chunks), nativeBytes);
    await peer.getByRole("button", { name: "대화에서 검색", exact: true }).click();
    const search = peer.getByRole("textbox", { name: "이 대화에서 검색", exact: true });
    await search.fill(fixture.nativeFile);
    await expect(file).toBeVisible();
    await expect(peer.getByText(fixture.nativeText, { exact: true })).toBeHidden();
    await expect(peer.locator(".message-search")).toContainText("불러온 메시지");
    await search.fill("no-such-message-92831");
    await expect(file).toBeHidden();
    await expect(peer.getByText("검색 결과가 없습니다", { exact: true })).toBeVisible();
    await peer.locator(".message-search").getByRole("button", { name: "닫기", exact: true }).click();
    return { status: "native-file-downloaded-byte-exact-and-web-search-passed" };
  },
  "check-export": async () => {
    await expect.poll(async () => Boolean(await findExport(filesRoot)), { timeout: 15_000 }).toBe(true);
    assert.deepEqual(await readFile(await findExport(filesRoot)), webBytes);
    return { status: "web-file-exported-byte-exact" };
  },
  "check-native-profile-private": async () => {
    const search = await peerAPI(`/api/users/search?q=${encodeURIComponent(fixture.username)}`);
    assert.equal(search.users.some(user => user.username === fixture.username), false);
    const list = await peerAPI("/api/conversations");
    const conversation = list.conversations.find(item => item.peer?.username === fixture.username);
    assert.equal(conversation?.peer?.nickname, fixture.nickname);
    // Membership preferences and profile privacy belong to the current user.
    assert.equal(conversation.pinned, false);
    assert.equal(conversation.muted, false);
    assert.equal(conversation.archived, false);
    const own = await peerAPI("/api/profile/me");
    assert.equal(own.share_typing_indicators, true);
    assert.equal(own.share_read_receipts, true);
    return { status: "native-profile-visible-to-web-privacy-isolated" };
  },
  "check-native-profile-discoverable": async () => {
    const search = await peerAPI(`/api/users/search?q=${encodeURIComponent(fixture.username)}`);
    assert.equal(search.users.find(user => user.username === fixture.username)?.nickname, fixture.nickname);
    return { status: "native-discovery-setting-restored-on-web" };
  },
};

const server = createServer(async (request, response) => {
  const action = request.url?.slice(1);
  response.setHeader("Content-Type", "application/json");
  if (!Object.hasOwn(actions, action ?? "") || request.method !== (action === "fixture" ? "GET" : "POST")) {
    response.writeHead(404).end("{}"); return;
  }
  try {
    const result = await actions[action]();
    if (action !== "fixture") {
      await peer.screenshot({ path: join(state, `web-${action}.png`) });
      console.log(`PASS web peer: ${action}`);
    }
    response.end(JSON.stringify(result));
  } catch (error) {
    console.error(`FAIL web peer: ${action}: ${error.message}`);
    await peer.screenshot({ path: join(state, `web-failure-${action}.png`) }).catch(() => {});
    response.writeHead(500).end(JSON.stringify({ error: error.message }));
  }
});
server.listen(Number(process.env.AKFES_IOS_TEST_CONTROL_PORT || 18161), "127.0.0.1", () => console.log("iOS web peer ready on loopback"));
if (physical) {
  // The physical XCTest runner runs in the background. Exchange test commands
  // through its own sandbox over the already-paired USB developer connection;
  // the real application still uses the normal HTTPS/WSS transport.
  assert.match(device ?? "", /^[A-Fa-f0-9-]{20,50}$/);
  const run = promisify(execFile);
  const ipc = join(state, "usb-control");
  await mkdir(ipc, { recursive: true });
  const requestFile = join(ipc, "request.json"), responseFile = join(ipc, "response.json");
  const common = ["--device", device, "--domain-type", "appDataContainer", "--domain-identifier", "io.github.smarttiger2338.akfes.messenger.uitests.xctrunner", "--timeout", "10"];
  let previousID;
  async function exchange() {
    while (true) {
      try {
        await run("xcrun", ["devicectl", "device", "copy", "from", ...common,
          "--source", "Documents/akfes-ui-request.json", "--destination", requestFile], { timeout: 12_000 });
        const request = JSON.parse(await readFile(requestFile, "utf8"));
        if (request.runID === basename(state) && request.id !== previousID && /^[A-Fa-f0-9-]{36}$/.test(request.id)
            && Object.hasOwn(actions, request.path)) {
          previousID = request.id;
          let response;
          try {
            response = { id: request.id, status: 200, result: await actions[request.path]() };
            if (request.path !== "fixture") {
              await peer.screenshot({ path: join(state, `web-${request.path}.png`) });
              console.log(`PASS web peer (USB control): ${request.path}`);
            }
          } catch (error) {
            response = { id: request.id, status: 500, result: { error: error.message } };
            console.error(`FAIL web peer (USB control): ${request.path}: ${error.message}`);
            await peer.screenshot({ path: join(state, `web-failure-${request.path}.png`) }).catch(() => {});
          }
          await writeFile(responseFile, JSON.stringify(response));
          await run("xcrun", ["devicectl", "device", "copy", "to", ...common,
            "--source", responseFile, "--destination", "Documents/akfes-ui-response.json"], { timeout: 12_000 });
        }
      } catch { /* Runner may not be installed/launched yet. */ }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }
  void exchange();
}
process.on("SIGTERM", async () => { server.close(); await browser.close(); process.exit(0); });
