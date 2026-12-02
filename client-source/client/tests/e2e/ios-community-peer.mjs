import { expect } from "@playwright/test";
import assert from "node:assert/strict";

export function communityActions(fixture, account) {
  const { page } = account;
  const timeout = { timeout: 15_000 };
  const social = page.getByRole("dialog", { name: "친구, 그룹 및 서버" });
  const card = name => social.getByRole("group", { name: "서버 " + name, exact: true });
  const ownerServer = card(fixture.nativeServer);
  const localServer = card(fixture.webServer);
  const nativeNumberDialog = page.getByRole("dialog", { name: "안전번호 확인" });
  const identityDialog = page.getByRole("dialog", { name: "상대 장치 신원 확인" });
  const activeRoom = page.locator(".conversation-list").getByRole("button").filter({ hasText: fixture.nativeChannel });
  const bubble = text => page.locator("article.bubble").filter({ has: page.getByText(text, { exact: true }) });
  let session = account.auth;
  let roomID, number;

  async function openSocial() {
    await page.getByRole("navigation", { name: "주요 메뉴" }).getByRole("button", { name: "커뮤니티" }).click();
    await expect(social).toBeVisible();
  }

  async function api(path) {
    const response = await page.request.get(new URL(path, page.url()).href, {
      headers: { Authorization: "Bearer " + session.session_token },
    });
    assert.equal(response.status(), 200);
    return response.json();
  }

  async function server(name) {
    const { servers } = await api("/api/social/servers");
    const matching = servers.filter(s => s.name === name);
    assert.equal(matching.length, 1);
    return matching[0];
  }

  async function checkMemberRole(role) {
    await social.getByRole("group", {name: "커뮤니티 메뉴"}).getByRole("button", {name: "서버", exact: true}).click();
    const member = ownerServer.locator(".social-row").filter({ hasText: "@" + fixture.peer });
    await expect(member).toBeVisible(timeout);
    const createChannel = ownerServer.getByPlaceholder("새 채널 이름");
    if (role === "admin") await expect(createChannel).toBeVisible(timeout);
    else await expect(createChannel).toHaveCount(0, timeout);
    const info = await server(fixture.nativeServer);
    assert.equal(info.role, role);
    assert.deepEqual(info.members.map(m => [m.username, m.role]).sort(),
      [[fixture.username, "owner"], [fixture.peer, role]].sort());
    assert.equal(info.member_count, 2);
    assert.ok(info.channels.some(c => c.title === "일반"));
    return { status: role };
  }

  async function inviteNative() {
    const invite = localServer.getByRole("combobox", { name: "초대할 친구" });
    const friendID = await invite.locator("option").filter({ hasText: "@" + fixture.username }).getAttribute("value");
    assert.ok(friendID);
    await invite.selectOption(friendID);
    await localServer.getByRole("button", { name: "추가", exact: true }).click();
    await expect(localServer.locator(".social-row").filter({ hasText: "@" + fixture.username })).toBeVisible(timeout);
    const info = await server(fixture.webServer);
    assert.deepEqual(info.members.map(m => [m.username,m.role]).sort(), [[fixture.username,"member"],[fixture.peer,"owner"]].sort());
    return { roomID: info.channels.find(c => c.title === "일반").conversation_id };
  }

  return {
    "community-request": async () => {
      await openSocial();
      await social.getByPlaceholder("정확한 사용자 이름").fill(fixture.username);
      await social.getByRole("button", { name: "찾기", exact: true }).click();
      await social.getByRole("button", { name: "친구 요청", exact: true }).click();
      await expect(social.getByText("친구 요청을 보냈습니다.", { exact: true })).toBeVisible(timeout);
      return { status: "sent" };
    },
    "community-member": () => checkMemberRole("member"),
    "community-admin-channel": async () => {
      await checkMemberRole("admin");
      await ownerServer.getByPlaceholder("새 채널 이름").fill(fixture.webChannel);
      await ownerServer.getByRole("button", { name: "채널 추가" }).click();
      await expect(ownerServer.getByRole("button", { name: "# " + fixture.webChannel, exact: true })).toBeVisible(timeout);
      return { status: "created" };
    },
    "community-number": async () => {
      const info = await server(fixture.nativeServer);
      const channel = info.channels.find(c => c.title === fixture.nativeChannel);
      assert.ok(channel);
      roomID = channel.conversation_id;
      await ownerServer.getByRole("button", { name: "# " + fixture.nativeChannel, exact: true }).click();
      await expect(social).toBeHidden();
      await expect(page.locator(".chat-title")).toContainText("2명", timeout);
      await page.getByRole("button", { name: /보안 정보/ }).click();
      const device = identityDialog.getByRole("group", { name: new RegExp("^@" + fixture.username + " 장치 ") });
      await device.getByRole("button", { name: "번호 비교하고 이 장치 검증" }).click();
      number = (await nativeNumberDialog.locator("code.safety-number").innerText()).trim();
      assert.match(number, /^[\d ]+$/);
      assert.equal(number.replaceAll(" ", "").length, 40);
      return { number, roomID };
    },
    "community-exchange": async () => {
      await nativeNumberDialog.getByLabel("확인한 안전번호").fill(number);
      await nativeNumberDialog.getByRole("button", { name: "번호 확인 및 검증" }).click();
      await expect(nativeNumberDialog).toBeHidden();
      await identityDialog.getByRole("button", { name: "닫기" }).click();
      await expect(bubble(fixture.nativeText).locator(".message-sender")).toHaveText(fixture.username, timeout);
      const { messages } = await api("/api/conversations/" + roomID + "/messages");
      assert.equal(messages.length, 1);
      const received = messages[0];
      assert.equal(received.recipient_device_id, session.device_id);
      assert.equal(received.conversation_id, roomID);
      assert.ok(received.ciphertext && received.nonce && !received.ciphertext.includes(fixture.nativeText));
      const saved = page.waitForResponse(r => r.url().endsWith("/messages/batch") && r.request().method() === "POST");
      await page.getByLabel("메시지", { exact: true }).fill(fixture.webText);
      await page.getByRole("button", { name: "메시지 전송", exact: true }).click();
      const response = await saved;
      assert.equal(response.status(), 201);
      const { messages: sent } = await response.json();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].sender_device_id, session.device_id);
      assert.equal(sent[0].recipient_device_id, received.sender_device_id);
      assert.notEqual(sent[0].logical_message_id, received.logical_message_id);
      assert.ok(sent[0].ciphertext && sent[0].nonce && !(response.request().postData() ?? "").includes(fixture.webText));
      return { nativeID: received.logical_message_id, webID: sent[0].logical_message_id };
    },
    "community-history": async () => {
      await page.reload();
      await page.getByLabel("아이디", { exact: true }).fill(fixture.peer);
      await page.getByLabel("비밀번호", { exact: true }).fill(fixture.password);
      const loggedIn = page.waitForResponse(r => r.url().endsWith("/api/auth/login") && r.request().method() === "POST");
      await page.getByRole("button", { name: "로그인", exact: true }).last().click();
      session = await (await loggedIn).json();
      assert.equal(session.device_id, account.auth.device_id);
      await activeRoom.click();
      await expect(bubble(fixture.nativeText).locator(".message-sender")).toHaveText(fixture.username, timeout);
      await expect(bubble(fixture.webText)).toBeVisible(timeout);
      assert.equal((await server(fixture.nativeServer)).role, "member");
      await page.getByLabel("메시지", { exact: true }).fill("전송 전 멤버십 변경");
      return { status: "restored" };
    },
    "community-owner-removed": async () => {
      await expect(activeRoom).toHaveCount(0, timeout);
      await expect(page.getByLabel("메시지", { exact: true })).toHaveCount(0, timeout);
      const list = await api("/api/conversations");
      assert.ok(!list.conversations.some(c => c.conversation_id === roomID));
      assert.ok(!(await api("/api/social/servers")).servers.some(s => s.name === fixture.nativeServer));
      await openSocial();
      await social.getByRole("group", {name: "커뮤니티 메뉴"}).getByRole("button", {name: "서버", exact: true}).click();
      await social.getByPlaceholder("새 서버 이름").fill(fixture.webServer);
      await social.getByRole("button", { name: "서버 만들기", exact: true }).click();
      await expect(localServer).toBeVisible(timeout);
      return inviteNative();
    },
    "community-remove-native": async () => {
      await localServer.locator(".social-row").filter({ hasText: "@" + fixture.username }).getByRole("button", { name: "내보내기" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "내보내기", exact: true }).click();
      await expect(localServer.locator(".social-row").filter({ hasText: "@" + fixture.username })).toHaveCount(0, timeout);
      return { status: "removed" };
    },
    "community-invite-again": inviteNative,
    "community-left": async () => {
      await expect(localServer.locator(".social-row").filter({ hasText: "@" + fixture.username })).toHaveCount(0, timeout);
      const info = await server(fixture.webServer);
      assert.deepEqual(info.members.map(m => [m.username,m.role]), [[fixture.peer,"owner"]]);
      assert.equal(info.member_count, 1);
      return { status: "left" };
    },
  };
}
