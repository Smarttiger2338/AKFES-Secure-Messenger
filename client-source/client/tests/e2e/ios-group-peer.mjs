import { expect } from "@playwright/test";
import assert from "node:assert/strict";

export function groupActions(fixture, first, second) {
  const users = [first, second];
  const timeout = { timeout: 15_000 };
  const safetyDialog = page => page.getByRole("dialog", { name: "상대 장치 신원 확인" });
  const confirmDialog = page => page.getByRole("dialog", { name: "안전번호 확인" });
  let roomID, firstNativeNumber, secondNativeNumber, nativeDevice;

  async function social(page) {
    await page.locator(".app-navigation").getByRole("button", { name: "커뮤니티" }).click();
    return page.getByRole("dialog", { name: "친구, 그룹 및 서버" });
  }

  async function openRoom(page) {
    const row = page.locator(".conversation-list").getByRole("button").filter({ hasText: fixture.groupTitle });
    await expect(row).toHaveCount(1, timeout);
    await row.click();
  }

  async function safetyNumber(page, username, confirmation) {
    const device = safetyDialog(page).getByRole("group", { name: new RegExp("^@" + username + " 장치 ") });
    await device.getByRole("button", { name: "번호 비교하고 이 장치 검증" }).click();
    const dialog = confirmDialog(page);
    const number = (await dialog.locator("code.safety-number").innerText()).trim();
    assert.match(number, /^[0-9]+(?: [0-9]+)+$/);
    if (confirmation === undefined) {
      await dialog.getByRole("button", { name: "취소" }).click();
    } else {
      assert.equal(number, confirmation, "Independently displayed device numbers must match");
      await dialog.getByLabel("확인한 안전번호").fill(confirmation);
      await dialog.getByRole("button", { name: "번호 확인 및 검증" }).click();
    }
    await expect(dialog).toBeHidden();
    return number;
  }

  async function api(user, path) {
    const response = await user.page.request.get(new URL(path, user.page.url()).href, {
      headers: { Authorization: "Bearer " + user.auth.session_token },
    });
    assert.equal(response.status(), 200);
    return response.json();
  }

  async function checkBubble(page, text, sender) {
    const bubble = page.locator("article.bubble").filter({ has: page.getByText(text, { exact: true }) });
    await expect(bubble).toHaveCount(1, timeout);
    if (sender) await expect(bubble.locator(".message-sender")).toHaveText(sender, timeout);
    else await expect(bubble.locator(".message-sender")).toHaveCount(0);
  }

  function checkEnvelopes(rows, senderDevice, recipients, plaintext) {
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(row => row.recipient_device_id).sort(), [...recipients].sort());
    assert.equal(new Set(rows.map(row => row.ciphertext)).size, 2);
    assert.ok(rows[0].logical_message_id);
    for (const row of rows) {
      assert.ok(row.nonce && row.ciphertext);
      assert.equal(row.conversation_id, roomID);
      assert.equal(row.logical_message_id, rows[0].logical_message_id);
      assert.equal(row.sender_device_id, senderDevice);
      assert.ok(!JSON.stringify(row).includes(plaintext));
    }
    return rows[0].logical_message_id;
  }

  async function send(sender, receiver, text) {
    const page = sender.page;
    const batch = page.waitForResponse(r => r.url().endsWith("/messages/batch") && r.request().method() === "POST");
    await page.getByLabel("메시지", { exact: true }).fill(text);
    await page.getByRole("button", { name: "메시지 전송", exact: true }).click();
    const saved = await batch;
    assert.equal(saved.status(), 201);
    assert.ok(!saved.request().postData().includes(text));
    await Promise.all([checkBubble(receiver.page, text, sender.username), checkBubble(page, text)]);
    return checkEnvelopes((await saved.json()).messages, sender.auth.device_id, [nativeDevice, receiver.auth.device_id], text);
  }

  return {
    "group-request": async () => {
      const [from, waiting] = await Promise.all(users.map(user => social(user.page)));
      await from.getByPlaceholder("정확한 사용자 이름").fill(fixture.username);
      await from.getByRole("button", { name: "찾기" }).click();
      await from.locator(".social-row").filter({ hasText: "@" + fixture.username }).getByRole("button", { name: "친구 요청" }).click();
      await expect(from.getByText("친구 요청을 보냈습니다.", { exact: true })).toBeVisible(timeout);
      await from.getByRole("button", { name: "닫기" }).click();
      await expect(waiting).toBeVisible();
      return { status: "sent" };
    },
    "group-accept": async () => {
      const dialog = second.page.getByRole("dialog", { name: "친구, 그룹 및 서버" });
      const request = dialog.locator(".social-row").filter({ hasText: fixture.username });
      await request.getByRole("button", { name: "수락", exact: true }).click({ timeout: 15_000 });
      await expect(request.getByText("친구", { exact: true })).toBeVisible(timeout);
      await dialog.getByRole("button", { name: "닫기" }).click();
      return { status: "accepted" };
    },
    "group-numbers": async () => {
      await Promise.all(users.map(async user => {
        await openRoom(user.page);
        await user.page.getByRole("button", { name: /보안 정보/ }).click();
      }));
      const rooms = await Promise.all(users.map(async user => {
        const { conversations } = await api(user, "/api/conversations");
        const room = conversations.find(r => r.type === "group" && r.title === fixture.groupTitle);
        assert.deepEqual(room?.members.map(m => m.username).sort(), [fixture.username, fixture.peer, fixture.other].sort());
        return room.conversation_id;
      }));
      assert.equal(rooms[0], rooms[1]);
      roomID = rooms[0];
      [firstNativeNumber, secondNativeNumber] = await Promise.all(users.map(user => safetyNumber(user.page, fixture.username)));
      const [firstPair, secondPair] = await Promise.all([safetyNumber(first.page, second.username), safetyNumber(second.page, first.username)]);
      assert.equal(firstPair, secondPair);
      assert.equal(new Set([firstPair, firstNativeNumber, secondNativeNumber]).size, 3);
      await Promise.all([safetyNumber(first.page, second.username, secondPair), safetyNumber(second.page, first.username, firstPair)]);
      return { firstNumber: firstNativeNumber, secondNumber: secondNativeNumber, roomID };
    },
    "group-verified": async () => {
      await Promise.all([safetyNumber(first.page, fixture.username, firstNativeNumber), safetyNumber(second.page, fixture.username, secondNativeNumber)]);
      await Promise.all(users.map(user => safetyDialog(user.page).getByRole("button", { name: "닫기" }).click()));
      return { status: "verified" };
    },
    "group-send": async () => {
      await Promise.all(users.map(user => checkBubble(user.page, fixture.groupNativeText, fixture.username)));
      const rows = await Promise.all(users.map(async user => {
        const { messages } = await api(user, "/api/conversations/" + roomID + "/messages");
        assert.equal(messages.length, 1);
        assert.equal(messages[0].recipient_device_id, user.auth.device_id);
        return messages[0];
      }));
      nativeDevice = rows[0].sender_device_id;
      assert.ok(nativeDevice && !users.some(user => user.auth.device_id === nativeDevice));
      const nativeID = checkEnvelopes(rows, nativeDevice, users.map(user => user.auth.device_id), fixture.groupNativeText);
      const firstID = await send(first, second, fixture.groupPeerText);
      const secondID = await send(second, first, fixture.groupOtherText);
      assert.equal(new Set([nativeID, firstID, secondID]).size, 3);
      return { nativeID, firstID, secondID };
    },
    "group-history": async () => {
      await Promise.all(users.map(async (user, i) => {
        await user.page.reload();
        await user.page.getByLabel("아이디", { exact: true }).fill(user.username);
        await user.page.getByLabel("비밀번호", { exact: true }).fill(fixture.password);
        await user.page.getByRole("button", { name: "로그인", exact: true }).last().click();
        await openRoom(user.page);
        await checkBubble(user.page, fixture.groupNativeText, fixture.username);
        await checkBubble(user.page, fixture.groupPeerText, i === 1 ? first.username : undefined);
        await checkBubble(user.page, fixture.groupOtherText, i === 0 ? second.username : undefined);
      }));
      return { status: "restored" };
    },
  };
}
