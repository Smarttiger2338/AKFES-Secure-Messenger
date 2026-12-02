import { expect, test, type Locator, type Page, type WebSocketRoute } from "@playwright/test";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";

const testDirectory = fileURLToPath(new URL(".", import.meta.url));
function testInvitation(page: Page): string {
  const explicit = process.env.AKFES_TEST_INVITE?.trim();
  if (explicit) return explicit;
  const localFile = resolve(testDirectory, "../../../../.local-test/invite-code.txt");
  if (["localhost", "127.0.0.1", "[::1]"].includes(new URL(page.url()).hostname) && existsSync(localFile)) {
    return readFileSync(localFile, "utf8").trim();
  }
  throw new Error("Set AKFES_TEST_INVITE to the invitation for this test server.");
}
const password = "AKFES-E2E-Password-2026!";

async function register(page: Page, username: string, entry = "/", contact?: string, setupBoard = false) {
  const fragment = contact ? "#contact=" + encodeURIComponent(contact) : "";
  await page.goto(`${entry}?test-client=${encodeURIComponent(username)}${fragment}`);
  await page.getByRole("button", { name: "회원가입" }).click();
  await page.getByLabel("아이디", { exact: true }).fill(username);
  await page.getByLabel("비밀번호", { exact: true }).fill(password);
  await page.getByLabel("초대 코드").fill(testInvitation(page));
  if (setupBoard) await page.getByLabel("가입 후 등록하기").check();
  await page.getByRole("button", { name: "계정 만들기" }).click();
  if (setupBoard) {
    const dialog = page.getByRole("dialog", {name: "비밀채팅용 Arduino"});
    await expect(dialog).toContainText("Windows 앱에 같은 계정으로 로그인");
    await dialog.getByRole("button", {name: "닫기"}).click();
  }
  await expect(page.getByLabel("대화 또는 사용자 검색")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("온라인", { exact: true })).toBeVisible({ timeout: 10_000 });
}

function backToInbox(page: Page) {
  return page.getByRole("navigation", {name: "주요 메뉴"}).getByRole("button", {name: "대화", exact: true}).click();
}

function socialSection(dialog: Locator, name: "친구" | "그룹방" | "서버") {
  return dialog.getByRole("group", {name: "커뮤니티 메뉴"}).getByRole("button", {name, exact: true}).click();
}

async function openConversation(page: Page, peer: string) {
  await page.getByRole("button", { name: new RegExp(`@${peer}`) }).first().click();
}

async function verifyPeerDevice(page: Page) {
  await page.getByRole("button", { name: /보안 정보/ }).click();
  const identityDialog = page.getByRole("dialog", { name: "상대 장치 신원 확인" });
  await expect(identityDialog).toBeVisible();
  await identityDialog.getByRole("button", { name: "번호 비교하고 이 장치 검증" }).click();
  const verificationDialog = page.getByRole("dialog", { name: "안전번호 확인" });
  const safetyNumber = (await verificationDialog.locator("code.safety-number").innerText()).trim();
  await verificationDialog.getByLabel("확인한 안전번호").fill(safetyNumber);
  await verificationDialog.getByRole("button", { name: "번호 확인 및 검증" }).click();
  await expect(verificationDialog).toBeHidden();
  await identityDialog.getByRole("button", { name: "닫기" }).click();
}

async function establishConversation(alice: Page, bob: Page, aliceName: string, bobName: string) {
  const search = alice.getByLabel("대화 또는 사용자 검색");
  await search.fill(bobName);
  await search.press("Enter");
  await alice.getByRole("button", { name: new RegExp(`@${bobName}`) }).click();
  await expect(alice.getByText("상대방의 수락을 기다리는 중입니다.")).toBeVisible();

  const incomingConversation = bob.getByRole("button", { name: new RegExp(`@${aliceName}`) });
  await expect(incomingConversation).toBeVisible({ timeout: 10_000 });
  await incomingConversation.click();
  await bob.getByRole("button", { name: "수락" }).click();
  await expect(bob.getByText("첫 메시지를 보내 대화를 시작하세요.")).toBeVisible({ timeout: 10_000 });
  await verifyPeerDevice(bob);

  await openConversation(alice, bobName);
  await expect(alice.getByText("첫 메시지를 보내 대화를 시작하세요.")).toBeVisible({ timeout: 10_000 });
  await verifyPeerDevice(alice);
}

test("inbox events reload only the affected open history and keep encrypted messages current", async ({ browser }) => {
  test.setTimeout(75_000);
  const alice = await browser.newPage();
  const bob = await browser.newPage();
  const suffix = Date.now().toString(36);
  const aliceName = `sync-a-${suffix}`;
  const bobName = `sync-b-${suffix}`;
  let socket: WebSocketRoute;
  let roomId = "";
  let history = 0, keys = 0;
  await alice.routeWebSocket("**/ws", route => {
    socket = route;
    route.connectToServer();
  });
  alice.on("request", request => {
    const path = new URL(request.url()).pathname;
    const room = path.match(/^\/api\/conversations\/([^/]+)\/messages$/);
    if (request.method() !== "GET") return;
    if (room) { roomId = room[1]; history++; }
    if (path.startsWith("/api/keys/")) keys++;
  });
  await register(alice, aliceName);
  await register(bob, bobName);
  await establishConversation(alice, bob, aliceName, bobName);
  await expect(alice.getByRole("button", { name: /안전번호 확인 완료/ })).toBeVisible();
  await alice.waitForLoadState("networkidle");
  expect(roomId).toBeTruthy();

  async function requestsFor(events: object[]) {
    history = keys = 0;
    const refreshed = alice.waitForResponse(response => new URL(response.url()).pathname === "/api/conversations");
    for (const event of events) socket.send(JSON.stringify(event));
    await refreshed;
    await alice.waitForLoadState("networkidle");
    await expect(alice.locator(".messages")).toHaveAttribute("aria-busy", "false");
    return { history, keys };
  }
  const other = { type: "new_message", conversation_id: "another-room" };
  const current = { type: "new_message", conversation_id: roomId };
  expect.soft(await requestsFor([other]), "message for another room").toEqual({ history: 0, keys: 0 });
  expect.soft(await requestsFor([{ type: "read_receipt", conversation_id: roomId }]), "read receipt").toEqual({ history: 0, keys: 0 });
  expect.soft(await requestsFor([other, current, current]), "mixed burst").toEqual({ history: 1, keys: 2 });
  expect.soft(await requestsFor([{ type: "new_message" }]), "older server without room id").toEqual({ history: 1, keys: 2 });
  const beforeReconnect = socket!;
  const reconnectedHistory = alice.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/${roomId}/messages`));
  beforeReconnect.close({ code: 1001, reason: "test reconnect" });
  await reconnectedHistory;
  await expect(alice.getByText("온라인", { exact: true })).toBeVisible();
  expect(socket!).not.toBe(beforeReconnect);

  // Hold a snapshot of the old page while a genuine encrypted message arrives.
  // The subsequent refresh must win even if the first response arrives last.
  let releaseOld!: () => void;
  const released = new Promise<void>(resolve => { releaseOld = resolve; });
  let snapshotReady!: () => void;
  const snapshot = new Promise<void>(resolve => { snapshotReady = resolve; });
  await alice.route(`**/api/conversations/${roomId}/messages?*`, async route => {
    const response = await route.fetch();
    snapshotReady();
    await released;
    await route.fulfill({ response });
  }, { times: 1 });
  socket!.send(JSON.stringify(current));
  try {
    await snapshot;
    await bob.getByLabel("메시지", { exact: true }).fill("동기화 중 도착한 메시지");
    await bob.getByRole("button", { name: "메시지 전송" }).click();
    await expect(alice.getByText("동기화 중 도착한 메시지", { exact: true })).toBeVisible();
  } finally {
    releaseOld();
  }
  await alice.waitForLoadState("networkidle");
  await expect(alice.getByText("동기화 중 도착한 메시지", { exact: true })).toHaveCount(1);

  await alice.getByRole("navigation", { name: "주요 메뉴" }).getByRole("button", { name: "대화", exact: true }).click();
  await expect(alice.locator(".messages")).toHaveCount(0);
  await openConversation(alice, bobName);
  await expect(alice.getByText("동기화 중 도착한 메시지", { exact: true })).toBeVisible();
  await alice.waitForLoadState("networkidle");

  // A list update can also change the security-relevant part of the selected room.
  let revoke = false;
  await alice.route("**/api/conversations", async route => {
    const response = await route.fetch();
    const list = await response.json();
    const room = list.conversations.find((entry: { conversation_id: string }) => entry.conversation_id === roomId);
    if (revoke) room.request_status = "blocked";
    else room.members.push({ user_id: "extra-participant", username: "new-member", nickname: null, role: "member" });
    await route.fulfill({ response, json: list });
  });
  const receipt = { type: "read_receipt", conversation_id: roomId };
  expect(await requestsFor([receipt]), "participant added").toEqual({ history: 1, keys: 3 });
  revoke = true;
  expect(await requestsFor([receipt]), "access withdrawn").toEqual({ history: 0, keys: 0 });
  await expect(alice.getByText("동기화 중 도착한 메시지", { exact: true })).toHaveCount(0);
  await alice.context().close();
  await bob.context().close();
});

test("two isolated web devices can establish an E2EE conversation and exchange messages", async ({ browser }) => {
  test.setTimeout(90_000);
  const suffix = Date.now().toString(36);
  const aliceName = `e2e-alice-${suffix}`;
  const bobName = `e2e-bob-${suffix}`;
  const aliceContext = await browser.newContext();
  const bobContext = await browser.newContext();
  const alice = await aliceContext.newPage();
  const bob = await bobContext.newPage();

  await register(alice, aliceName);
  await register(bob, bobName);

  await establishConversation(alice, bob, aliceName, bobName);
  await alice.getByLabel("메시지", { exact: true }).fill("Alice에서 보낸 E2EE 테스트 메시지");
  // Ending recovery after a dropped first envelope must not reuse the
  // undisclosed session for the next message.
  await alice.route("**/api/conversations/*/messages/batch", route => route.fulfill({ status: 502 }), { times: 1 });
  await alice.getByRole("button", { name: "메시지 전송" }).click();
  const deliveryRecovery = alice.getByRole("region", { name: "전송 상태 확인" });
  await deliveryRecovery.getByRole("button", { name: "추적 종료", exact: true }).click();
  await deliveryRecovery.getByRole("button", { name: "확인", exact: true }).click();
  await alice.getByRole("button", { name: "메시지 전송" }).click();
  await expect(alice.getByText("Alice에서 보낸 E2EE 테스트 메시지", { exact: true })).toBeVisible();
  await expect(bob.getByText("Alice에서 보낸 E2EE 테스트 메시지", { exact: true })).toBeVisible({ timeout: 10_000 });

  await bob.getByLabel("메시지", { exact: true }).fill("Bob의 E2EE 응답");
  const bobSend = bob.waitForRequest(request => request.url().endsWith("/messages/batch") && request.method() === "POST");
  await bob.getByRole("button", { name: "메시지 전송" }).click();
  const bobAuthorization = await (await bobSend).headerValue("authorization");
  expect(bobAuthorization).toBeTruthy();
  await expect(alice.getByText("Bob의 E2EE 응답", { exact: true })).toBeVisible({ timeout: 10_000 });

  const aliceComposer = alice.getByLabel("메시지", { exact: true });
  await aliceComposer.fill("대화를 닫기 직전에 작성한 초안");
  await alice.getByRole("navigation", { name: "주요 메뉴" }).getByRole("button", { name: "대화", exact: true }).click();
  await openConversation(alice, bobName);
  await expect(aliceComposer).toHaveValue("대화를 닫기 직전에 작성한 초안");
  await aliceComposer.fill("");

  // The proxy can lose a response after a message is already committed.
  await alice.route("**/api/conversations/*/messages/batch", async route => {
    const committed = await route.fetch();
    if (!committed.ok()) { await route.fulfill({ response: committed }); return; }
    await route.fulfill({ status: 502, json: { detail: "upstream response lost" } });
  }, { times: 1 });
  const uncertainDelivery = "응답이 유실되어도 중복 전송하지 않는 메시지";
  await aliceComposer.fill(uncertainDelivery);
  await alice.getByRole("button", { name: "메시지 전송" }).click();
  await expect(alice.getByText(/전송 결과를 확인하지 못했습니다/)).toBeVisible();
  await expect(bob.getByText(uncertainDelivery, { exact: true })).toHaveCount(1);
  await expect(aliceComposer).toHaveValue(uncertainDelivery);
  await expect(alice.getByRole("button", { name: "메시지 전송" })).toBeDisabled();
  const checkedDelivery = alice.waitForResponse(response => response.url().includes("/messages/status/"));
  await alice.getByRole("button", { name: "전송 상태 확인", exact: true }).click();
  const receipt = await checkedDelivery;
  expect(await receipt.json()).toEqual({ status: "committed" });
  // A gateway can repeat the API's directive when forwarding a response.
  const cacheDirectives = receipt.headers()["cache-control"]?.split(",").map(part => part.trim().toLowerCase());
  expect(new Set(cacheDirectives)).toEqual(new Set(["no-store"]));
  const peerReceipt = await bob.request.get(receipt.url(), { headers: { authorization: bobAuthorization! } });
  expect(peerReceipt.ok()).toBe(true);
  expect(await peerReceipt.json()).toEqual({ status: "not_found" });
  await expect(aliceComposer).toHaveValue("");

  // If the request did not reach the backend, an explicit retry must replay
  // the exact same encrypted envelopes and logical identifier.
  let firstBatch: unknown;
  await alice.route("**/api/conversations/*/messages/batch", async route => {
    firstBatch = route.request().postDataJSON();
    await route.fulfill({ status: 502, json: { detail: "upstream not reached" } });
  }, { times: 1 });
  const fileName = "local-compatibility.txt";
  const fileContents = Buffer.from("AKFES 로컬 암호화 파일 검증 🔐\n", "utf8");
  const draftDuringUpload = "파일 전송 중에는 남겨 둘 텍스트 초안";
  await aliceComposer.fill(draftDuringUpload);
  const attachment = alice.getByRole("group", { name: "선택한 첨부 파일" });
  const sendButton = alice.getByRole("button", { name: "메시지 전송", exact: true });
  const picker = alice.getByLabel("파일 첨부", { exact: true });
  const pickedFile = { name: fileName, mimeType: "text/plain", buffer: fileContents };
  // Dispatch a browser paste without changing the user's system clipboard.
  await aliceComposer.evaluate(element => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([new Uint8Array(25 * 1024 * 1024 + 1)], "large.bin"));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(attachment.getByRole("alert")).toContainText("25 MiB");
  await expect(sendButton).toBeDisabled();
  await aliceComposer.press("Enter");
  await expect(aliceComposer).toHaveValue(draftDuringUpload);

  await picker.setInputFiles(pickedFile);
  await expect(attachment).toContainText(fileName);
  await expect(sendButton).toHaveAccessibleDescription(/작성한 글은 입력창에 남깁니다/);
  await expect(picker).toHaveValue("");
  await attachment.getByRole("button", { name: "첨부 취소" }).press("Enter");
  await expect(aliceComposer).toBeFocused();
  await picker.setInputFiles(pickedFile);
  await expect(attachment).toContainText(fileName);
  await attachment.getByRole("button", { name: "첨부 취소" }).click();
  await expect(attachment).toHaveCount(0);

  await aliceComposer.evaluate((element, { name, text }) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([text], name, { type: "text/plain" }));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, { name: fileName, text: fileContents.toString("utf8") });
  await expect(attachment).toContainText(fileName);
  await expect(aliceComposer).toHaveValue(draftDuringUpload);
  await sendButton.click();
  const replayRequest = alice.waitForRequest(request => request.url().endsWith("/messages/batch") && request.method() === "POST");
  await alice.getByRole("button", { name: "같은 전송 재시도", exact: true }).click();
  expect((await replayRequest).postDataJSON()).toEqual(firstBatch);

  const receivedFile = bob.getByRole("button", { name: new RegExp(`파일 · ${fileName}`) });
  await expect(receivedFile).toBeVisible({ timeout: 15_000 });
  await expect(receivedFile).toHaveCount(1);
  await expect(aliceComposer).toHaveValue(draftDuringUpload);
  const downloaded = bob.waitForEvent("download");
  await receivedFile.click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe(fileName);
  const stream = await download.createReadStream();
  expect(stream).not.toBeNull();
  const chunks: Buffer[] = [];
  for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks)).toEqual(fileContents);

  const restartState = process.env.AKFES_TEST_RESTART_STATE;
  if (restartState) {
    // Restart only the explicitly selected disposable local fixture, preserving
    // the browser's keys and the server's database/files across the restart.
    expect(restartState).toMatch(/^\/tmp\/akfes-local-use-[a-zA-Z0-9]+$/);
    execFileSync("/bin/zsh", [resolve(testDirectory, "../../../../START_LOCAL_TEST_MACOS.sh"), "--no-browser"], {
      env: { ...process.env, AKFES_LOCAL_STATE_DIR: restartState }, timeout: 60_000,
    });
    // Restarting Vite reloads the page. Access tokens deliberately stay in
    // memory, so a full local restart requires signing in again.
    for (const [page, username] of [[alice, aliceName], [bob, bobName]] as const) {
      await page.reload();
      await page.getByLabel("아이디", { exact: true }).fill(username);
      await page.getByLabel("비밀번호", { exact: true }).fill(password);
      await page.getByRole("button", { name: "로그인", exact: true }).last().click();
      await expect(page.getByText("온라인", { exact: true })).toBeVisible({ timeout: 15_000 });
      await openConversation(page, username === aliceName ? bobName : aliceName);
      await expect(page.getByText("Alice에서 보낸 E2EE 테스트 메시지", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: new RegExp(`파일 · ${fileName}`) })).toBeVisible();
    }
    await bob.getByLabel("메시지", { exact: true }).fill("로컬 재시작 후에도 대화 유지");
    await bob.getByRole("button", { name: "메시지 전송" }).click();
    await expect(alice.getByText("로컬 재시작 후에도 대화 유지", { exact: true })).toBeVisible({ timeout: 15_000 });
    const afterRestart = bob.waitForEvent("download");
    await receivedFile.click();
    const restoredStream = await (await afterRestart).createReadStream();
    const restoredChunks: Buffer[] = [];
    for await (const chunk of restoredStream!) restoredChunks.push(Buffer.from(chunk));
    expect(Buffer.concat(restoredChunks)).toEqual(fileContents);
  }

  // Logout must revoke the server credential, while the encrypted local device
  // profile must survive both logout and a page reload for a returning login.
  const logoutResponse = alice.waitForResponse(response => response.url().endsWith("/api/auth/logout"));
  await alice.getByRole("button", { name: "메뉴", exact: true }).click();
  await alice.getByRole("button", { name: "로그아웃", exact: true }).click();
  const logoutResult = await logoutResponse;
  expect(logoutResult.ok()).toBe(true);
  const revoked = logoutResult.request();
  await expect(alice.getByRole("heading", { name: "로그인", exact: true })).toBeVisible();
  await expect(alice.getByLabel("초대 코드")).toHaveCount(0);
  await expect(alice.getByLabel("아이디", { exact: true })).toBeVisible();
  const denied = await alice.request.get(revoked.url().replace(/logout$/, "device-status"), {
    headers: { Authorization: revoked.headers()["authorization"] ?? "" },
  });
  expect(denied.status()).toBe(401);
  await alice.reload();
  await alice.getByLabel("아이디", { exact: true }).fill(aliceName);
  await alice.getByLabel("비밀번호", { exact: true }).fill("wrong-password-2026!");
  await alice.getByRole("button", { name: "로그인", exact: true }).last().click();
  await expect(alice.getByLabel("아이디", { exact: true })).toBeVisible();
  await expect(alice.getByRole("status")).toBeVisible();
  await alice.getByLabel("비밀번호", { exact: true }).fill(password);
  await alice.getByRole("button", { name: "로그인", exact: true }).last().click();
  await expect(alice.getByText("온라인", { exact: true })).toBeVisible({ timeout: 15_000 });
  await openConversation(alice, bobName);
  await expect(alice.getByText("Alice에서 보낸 E2EE 테스트 메시지", { exact: true })).toBeVisible();
  await expect(alice.getByText("Bob의 E2EE 응답", { exact: true })).toBeVisible();
  await expect(alice.getByRole("button", { name: new RegExp(`파일 · ${fileName}`) })).toBeVisible();

  await aliceContext.close();
  await bobContext.close();
});

test("verified own devices synchronize outgoing text without trusting an unverified device", async ({ browser }) => {
  test.skip(!process.env.AKFES_TEST_INVITE, "Requires an explicit test server invitation");
  test.setTimeout(90_000);
  const suffix = Date.now().toString(36);
  const username = `sync-owner-${suffix}`, peer = `sync-peer-${suffix}`;
  const contexts = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  try {
    const [first, second, bob] = await Promise.all(contexts.map(context => context.newPage()));
    const hardwareRequests: string[] = [];
    for (const page of [first, second]) {
      page.on("request", req => {
        const path = new URL(req.url()).pathname;
        if (path.startsWith("/api/arduino/") || req.headers()["x-arduino-grant"]) hardwareRequests.push(path);
      });
    }
    await register(first, username, process.env.AKFES_TEST_TRUSTED_WEB_URL || "/");
    const inbox = bob.waitForRequest(req => new URL(req.url()).pathname === "/api/conversations" && req.method() === "GET");
    await register(bob, peer, "/", undefined, true);
    // Split-service installations serve conversation and authentication APIs on different origins.
    const api = new URL((await inbox).url()).origin;
    await first.getByLabel("대화 또는 사용자 검색").fill(peer);
    await first.getByLabel("대화 또는 사용자 검색").press("Enter");
    await first.getByRole("button", { name: new RegExp(`@${peer}`) }).click();
    await openConversation(bob, username);
    await bob.getByRole("button", { name: "수락" }).click();
    await openConversation(first, peer);
    await verifyPeerDevice(first);

    await second.goto("/");
    await second.getByLabel("아이디", { exact: true }).fill(username);
    await second.getByLabel("비밀번호", { exact: true }).fill(password);
    const admitted = second.waitForResponse(response => response.url().endsWith("/api/auth/login") && response.ok());
    await second.getByRole("button", { name: "로그인", exact: true }).last().click();
    const auth = await (await admitted).json();
    expect(auth).toMatchObject({requires_approval: false, arduino_device_approval: false, arduino_setup_required: true});
    await expect(second.getByText("온라인", { exact: true })).toBeVisible({timeout: 15_000});
    const headers = {Authorization: "Bearer " + auth.session_token};
    const keys = await second.request.get(api + "/api/keys/" + auth.user_id, {headers});
    expect(keys.ok()).toBe(true);
    const ownKeys = (await keys.json()).devices.find((device: {device_id: string}) => device.device_id === auth.device_id);
    expect(ownKeys.secret_gate_public_key).toBeNull();
    const secretGate = await second.request.post(api + "/api/keys/secret-gate", {
      headers, data: {public_key: ownKeys.device_public_key, signature: ownKeys.device_key_signature},
    });
    expect(secretGate.status()).toBe(428);
    expect(hardwareRequests).toEqual([]);
    await openConversation(second, peer);

    const confirmOwn = async (page: Page) => {
      await page.getByRole("button", { name: /보안 정보/ }).click();
      const dialog = page.getByRole("dialog", { name: "상대 장치 신원 확인" });
      await dialog.getByRole("button", { name: "장치 목록 새로고침" }).click();
      await dialog.getByRole("button", { name: "내 장치 안전번호 확인" }).click();
      const comparison = page.getByRole("dialog", { name: "안전번호 확인" });
      await comparison.getByLabel("확인한 안전번호").fill((await comparison.locator("code.safety-number").innerText()).trim());
      await comparison.getByRole("button", { name: "번호 확인 및 검증" }).click();
      await expect(comparison).toBeHidden();
      await dialog.getByRole("button", { name: "닫기" }).click();
    };
    await second.getByRole("button", {name: "보안 옵션"}).click();
    await second.getByRole("button", {name: "비밀채팅용 Arduino 등록"}).click();
    const enrollment = second.getByRole("dialog", {name: "비밀채팅용 Arduino"});
    await expect(enrollment).toContainText("Windows 앱에 같은 계정으로 로그인");
    await enrollment.getByRole("button", {name: "닫기"}).click();
    await second.getByRole("button", {name: "보안 옵션"}).click();
    await confirmOwn(first); await confirmOwn(second);
    const text = "다른 내 장치에도 안전하게 동기화 🔐";
    await first.getByLabel("메시지", { exact: true }).fill(text);
    await first.getByRole("button", { name: "메시지 전송", exact: true }).click();
    await expect(second.getByText(text, { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(second.locator("article.bubble.mine").filter({ hasText: text })).toHaveCount(1);

    await first.getByRole("button", {name: "메뉴", exact: true}).click();
    await first.getByRole("button", {name: "기기 관리", exact: true}).click();
    const devices = first.getByRole("dialog", {name: "기기 관리"});
    const policy = devices.getByRole("region", {name: "새 기기 로그인 설정"});
    await expect(policy.getByText("꺼짐")).toBeVisible();
    await expect(policy.getByRole("button", {name: "Arduino 먼저 등록"})).toBeVisible();
    const target = devices.locator(".device-card").filter({hasText: auth.device_id});
    await target.getByRole("button", {name: /연결 해제$/}).click();
    const currentPassword = devices.getByLabel("계정 비밀번호");
    const revokePath = "/api/auth/devices/" + auth.device_id + "/revoke";
    const revoked = () => first.waitForResponse(res => new URL(res.url()).pathname === revokePath);
    await currentPassword.fill("wrong-test-password");
    let response = revoked();
    await devices.getByRole("button", {name: "연결 해제 확인"}).click();
    expect((await response).status()).toBe(403);
    await expect(devices.getByRole("alert")).toBeVisible();
    await currentPassword.fill(password);
    response = revoked();
    await devices.getByRole("button", {name: "연결 해제 확인"}).click();
    expect((await response).ok()).toBe(true);
    await expect(target).toContainText("연결 해제됨");
    expect(hardwareRequests.filter(path => path !== "/api/arduino/enrollment-status")).toEqual([]);
  } finally { await Promise.all(contexts.map(context => context.close())); }
});

test("optional Arduino login checks keep the policy unchanged on cancellation and isolate pending sessions", async ({ browser }) => {
  test.skip(!process.env.AKFES_TEST_INVITE, "Requires an explicit test server invitation");
  const owner = await browser.newPage();
  const newcomer = await browser.newPage();
  const username = "board-policy-" + Date.now().toString(36);
  try {
    // Supply the USB picker cancellation and the account's registered-board flag. No physical board is required.
    await owner.addInitScript(() => Object.defineProperty(navigator, "serial", {value: {
      requestPort: async () => { throw new DOMException("No port selected", "NotFoundError"); },
    }}));
    await register(owner, username);
    await owner.route("**/api/auth/device-status", async route => {
      const response = await route.fetch();
      await route.fulfill({response, json: {...await response.json(), arduino_setup_required: false}});
    });
    const protectedRequests: string[] = [];
    owner.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path === "/api/auth/device-approval-policy" || path.startsWith("/api/arduino/")) protectedRequests.push(path);
    });
    await owner.getByRole("button", {name: "메뉴", exact: true}).click();
    await owner.getByRole("button", {name: "기기 관리", exact: true}).click();
    const devices = owner.getByRole("dialog", {name: "기기 관리"});
    const policy = devices.getByRole("region", {name: "새 기기 로그인 설정"});
    await expect(policy.getByText("꺼짐")).toBeVisible();
    await policy.getByRole("button", {name: "Arduino 확인 켜기"}).click();
    await expect(devices.getByText(/보드를 분실하면/)).toBeVisible();
    const confirm = devices.getByRole("button", {name: "Arduino로 확인"});
    await expect(confirm).toBeDisabled();
    await devices.getByLabel("계정 비밀번호").fill(password);
    await confirm.click();
    await expect(devices.getByRole("alert")).toBeVisible();
    await devices.getByRole("button", {name: "취소"}).click();
    await expect(policy.getByText("꺼짐")).toBeVisible();
    expect(protectedRequests).toEqual([]);

    // Feed a pending response to the second browser and ensure it cannot enter the workspace.
    await newcomer.route("**/api/auth/login", async route => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.fulfill({response, json: {...await response.json(), requires_approval: true,
        arduino_device_approval: true, approval_code: "A1B2C3D4"}});
    }, {times: 1});
    const workspaceRequests: string[] = [];
    newcomer.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path === "/api/conversations" || path.startsWith("/api/keys/")) workspaceRequests.push(path);
    });
    newcomer.on("websocket", socket => {
      if (new URL(socket.url()).pathname === "/ws") workspaceRequests.push("/ws");
    });
    await newcomer.goto("/");
    await newcomer.getByLabel("아이디", {exact: true}).fill(username);
    const newPassword = newcomer.getByLabel("비밀번호", {exact: true});
    await newPassword.fill(password);
    await newcomer.getByRole("button", {name: "로그인", exact: true}).last().click();
    await expect(newcomer.getByLabel("새 기기 확인 코드")).toHaveText("A1B2C3D4");
    await expect(newcomer.getByLabel("대화 또는 사용자 검색")).toHaveCount(0);
    await newcomer.getByRole("button", {name: "로그인으로 돌아가기"}).click();
    expect(workspaceRequests).toEqual([]);
    await expect(newPassword).toBeEmpty();
    await newPassword.fill(password);
    await newcomer.getByRole("button", {name: "로그인", exact: true}).last().click();
    await expect(newcomer.getByText("온라인", {exact: true})).toBeVisible({timeout: 15000});
  } finally {
    await Promise.all([owner.close(), newcomer.close()]);
  }
});

test("a registered test board enables login approval, confirms another device and restores password-only login", async ({ browser }) => {
  test.skip(process.env.AKFES_TEST_SERIAL_BOARD !== "1", "Requires the isolated Vite and Redis browser smoke fixture");
  test.setTimeout(60000);
  const [owner, newcomer, third] = await Promise.all([browser.newPage(), browser.newPage(), browser.newPage()]);
  const username = "board-check-" + Date.now().toString(36);
  try {
    const created = owner.waitForResponse(res => res.url().endsWith("/api/auth/register") && res.ok());
    await register(owner, username);
    const {user_id: userId, device_id: deviceId, session_token: token} = await (await created).json();
    // Use the signed-in browser's own device key. Only firmware flashing, keypad and USB are simulated.
    const committed = await owner.evaluate(async ({session, password}) => {
      const apiPath = "/src/api.ts", cryptoPath = "/src/crypto.ts";
      const api = await import(apiPath) as typeof import("../../src/api");
      const {signDeviceProof} = await import(cryptoPath) as typeof import("../../src/crypto");
      const challenge = await api.firstEnrollmentChallenge(session);
      const signed = await signDeviceProof(session.username, challenge.challenge_id, challenge.nonce, session.deviceId);
      const setup = await api.startFirstEnrollment(session, password, challenge.challenge_id, signed);
      const rawKey = crypto.getRandomValues(new Uint8Array(32));
      const boardKey = await crypto.subtle.importKey("raw", rawKey, {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
      const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
      const result = await api.commitArduinoPinProvisioning(session, setup.setup_id, hex(rawKey));
      rawKey.fill(0);
      Object.defineProperty(navigator, "serial", {value: {
        requestPort: async () => {
          let readable: ReadableStream<Uint8Array>;
          let writable: WritableStream<Uint8Array>;
          return {
            async open() {
              let reader: ReadableStreamDefaultController<Uint8Array>;
              readable = new ReadableStream({start(controller) {reader = controller;}});
              writable = new WritableStream({async write(command) {
                const match = /^AUTH ([a-f0-9]{64})\n$/.exec(new TextDecoder().decode(command));
                if (!match) throw new Error("Unexpected test board command");
                const proof = await crypto.subtle.sign("HMAC", boardKey, new TextEncoder().encode(match[1]));
                reader.enqueue(new TextEncoder().encode("RESPONSE " + hex(new Uint8Array(proof)) + "\n"));
              }});
            },
            async close() {},
            get readable() {return readable;}, get writable() {return writable;},
          };
        },
      }});
      return result.status;
    }, {session: {userId, deviceId, username, token}, password});
    expect(committed).toBe("configured");

    await owner.getByRole("button", {name: "메뉴", exact: true}).click();
    await owner.getByRole("button", {name: "기기 관리", exact: true}).click();
    const devices = owner.getByRole("dialog", {name: "기기 관리"});
    const policy = devices.getByRole("region", {name: "새 기기 로그인 설정"});
    const changePolicy = async (enabled: boolean) => {
      await policy.getByRole("button", {name: enabled ? "Arduino 확인 켜기" : "Arduino 확인 끄기"}).click();
      await devices.getByLabel("계정 비밀번호").fill(password);
      const updated = owner.waitForResponse(res => res.url().endsWith("/api/auth/device-approval-policy"));
      await devices.getByRole("button", {name: "Arduino로 확인"}).click();
      expect(await (await updated).json()).toEqual({enabled});
      await expect(policy.getByText(enabled ? "켜짐" : "꺼짐", {exact: true})).toBeVisible();
    };
    const signIn = async (page: Page) => {
      await page.getByLabel("아이디", {exact: true}).fill(username);
      await page.getByLabel("비밀번호", {exact: true}).fill(password);
      const result = page.waitForResponse(res => res.url().endsWith("/api/auth/login"));
      await page.getByRole("button", {name: "로그인", exact: true}).last().click();
      return result;
    };

    await expect(policy.getByText("꺼짐")).toBeVisible();
    await changePolicy(true);
    await newcomer.goto("/");
    const firstLogin = await signIn(newcomer);
    const pending = await firstLogin.json();
    expect(pending.requires_approval).toBe(true);
    const code = newcomer.getByLabel("새 기기 확인 코드");
    await expect(code).toHaveText(/^[0-9A-F]{8}$/);
    await expect(newcomer.getByLabel("대화 또는 사용자 검색")).toHaveCount(0);

    await devices.getByRole("button", {name: "새로고침"}).click();
    const target = devices.locator(".device-card").filter({hasText: pending.device_id});
    await target.getByRole("button", {name: "새 기기 로그인 확인"}).click();
    await devices.getByLabel("새 기기 확인 코드").fill((await code.innerText()).trim());
    await devices.getByLabel("계정 비밀번호").fill(password);
    const confirmation = owner.waitForResponse(res => res.url().endsWith("/" + pending.device_id + "/confirm"));
    await devices.getByRole("button", {name: "Arduino로 확인"}).click();
    expect((await confirmation).ok()).toBe(true);
    await expect(target).toContainText("연결됨");
    await newcomer.getByRole("button", {name: "확인 상태 새로고침"}).click();
    const sameDeviceLogin = await signIn(newcomer);
    const approved = await sameDeviceLogin.json();
    expect(approved).toMatchObject({requires_approval: false, arduino_device_approval: true, device_id: pending.device_id});
    expect(sameDeviceLogin.request().postDataJSON().identity_public_key).toBe(firstLogin.request().postDataJSON().identity_public_key);
    await expect(newcomer.getByText("온라인", {exact: true})).toBeVisible();
    await changePolicy(false);
    await third.goto("/");
    const afterDisable = await (await signIn(third)).json();
    expect(afterDisable).toMatchObject({requires_approval: false, arduino_device_approval: false, arduino_setup_required: false});
    await expect(third.getByText("온라인", {exact: true})).toBeVisible();
  } finally {
    await Promise.all([owner.close(), newcomer.close(), third.close()]);
  }
});

test("an older web client reads reply bodies and files and can reopen them after upgrading", async ({ browser }) => {
  const legacyEntry = process.env.AKFES_TEST_LEGACY_WEB_ENTRY;
  const base = process.env.AKFES_TEST_URL;
  test.skip(!legacyEntry?.startsWith("/pre-reply/") || !base || !/^http:\/\/127\.0\.0\.1:\d+$/.test(base), "Requires a previous web build and an isolated local server");
  test.setTimeout(90_000);
  const [modernContext, legacyContext] = await Promise.all([browser.newContext(), browser.newContext()]);
  const stamp = Date.now().toString(36);
  const modernName = `reply-new-${stamp}`, legacyName = `reply-old-${stamp}`;
  try {
    // Both versions are served over HTTP on the fixture's loopback origin.
    // The old static bundle uses the same real API and WebSocket.
    const [modern, legacy] = await Promise.all([modernContext.newPage(), legacyContext.newPage()]);
    await register(modern, modernName);
    await register(legacy, legacyName, legacyEntry);
    await establishConversation(modern, legacy, modernName, legacyName);
    const source = "회의는 목요일 오후입니다.";
    const answer = "네, 일정을 확인했어요.";
    const sendText = async (page: Page, body: string) => {
      await page.getByLabel("메시지", { exact: true }).fill(body);
      await page.getByRole("button", { name: "메시지 전송", exact: true }).click();
    };
    await sendText(legacy, source);
    const original = modern.locator("article.bubble").filter({ has: modern.getByText(source, { exact: true }) });
    await original.getByRole("button", { name: "답장", exact: true }).click();
    await sendText(modern, answer);
    await legacy.bringToFront();
    const oldBubble = legacy.locator("article.bubble.theirs p").filter({ hasText: answer });
    await expect(oldBubble).toBeVisible();
    await expect(oldBubble).toHaveText(/\n\n↪ akfes:reply:v1:[\w-]{64}$/);
    const oldText = (await oldBubble.textContent())!;
    expect(oldText.startsWith(answer)).toBe(true);
    expect(oldText).not.toContain(source);
    await expect(legacy.locator("article.bubble").getByRole("button", { name: "답장", exact: true })).toHaveCount(0);
    // Quoting a previously received string verbatim is still ordinary text.
    await sendText(legacy, oldText);
    const literal = modern.locator("article.bubble.theirs").filter({ hasText: "↪ akfes:reply:v1:" });
    await expect(literal.locator("p")).toHaveText(oldText);
    await expect(literal.getByRole("button", { name: "원문으로 이동" })).toHaveCount(0);

    await original.getByRole("button", { name: "답장", exact: true }).first().click();
    const bytes = Buffer.from("구버전에서 여는 파일 답장 🔐\n", "utf8");
    const filename = "reply-compatibility.txt";
    await modern.locator('input[type="file"]').setInputFiles({ name: filename, mimeType: "text/plain", buffer: bytes });
    await modern.getByRole("button", { name: "메시지 전송", exact: true }).click();
    const received = legacy.getByRole("button", { name: new RegExp("파일 · " + filename) });
    const downloaded = legacy.waitForEvent("download");
    await received.click();
    const download = await downloaded;
    expect(download.suggestedFilename()).toBe(filename);
    const stream = await download.createReadStream();
    const chunks = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(bytes);

    await legacy.goto("/");
    await legacy.getByLabel("아이디", { exact: true }).fill(legacyName);
    await legacy.getByLabel("비밀번호", { exact: true }).fill(password);
    await legacy.getByRole("button", { name: "로그인", exact: true }).last().click();
    await openConversation(legacy, modernName);
    for (const content of [answer, filename]) {
      const restored = legacy.locator("article.bubble.theirs").filter({ hasText: content });
      await expect(restored.getByRole("button", { name: /원문으로 이동/ })).toContainText(source);
      await expect(restored).not.toContainText("akfes:reply:v1:");
    }
  } finally {
    await Promise.all([legacyContext.close(), modernContext.close()]);
  }
});

test("read receipts follow what the recipient actually views", async ({ browser }) => {
  test.setTimeout(100_000);
  const suffix = Date.now().toString(36);
  const aliceName = `reader-peer-${suffix}`, bobName = `reader-${suffix}`;
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const [alice, bob] = await Promise.all(contexts.map(context => context.newPage()));
    await register(alice, aliceName);
    const registration = bob.waitForResponse(r => new URL(r.url()).pathname === "/api/auth/register");
    await register(bob, bobName);
    const { session_token } = await (await registration).json();
    await establishConversation(alice, bob, aliceName, bobName);

    const send = async (body: string) => {
      const batch = alice.waitForResponse(r => r.url().endsWith("/messages/batch") && r.request().method() === "POST");
      await alice.getByLabel("메시지", { exact: true }).fill(body);
      await alice.getByRole("button", { name: "메시지 전송", exact: true }).click();
      const response = await batch;
      expect(response.status()).toBe(201);
      return (await response.json()).messages[0] as { message_id: string; conversation_id: string };
    };
    const badge = bob.locator(".conversation-list button").filter({ hasText: aliceName }).locator(".unread-badge");
    const senderStatus = alice.locator(".bubble.mine .message-meta span").last();
    const first = await send("읽음 확인 시작");
    const readPath = `/api/conversations/${first.conversation_id}/read`;
    async function unreadCount() {
      const response = await bob.request.get("/api/conversations", { headers: { Authorization: `Bearer ${session_token}` } });
      expect(response.status()).toBe(200);
      const { conversations } = await response.json();
      return conversations.find((c: { conversation_id: string }) => c.conversation_id === first.conversation_id)?.unread_count;
    }
    async function expectUnread() {
      await expect(badge).toHaveText("1");
      await expect.poll(unreadCount).toBe(1);
      await expect(senderStatus).toHaveText("전송됨");
    }
    async function expectRead() {
      await expect(senderStatus).toHaveText("읽음", { timeout: 10_000 });
      await expect.poll(unreadCount).toBe(0);
      await expect(badge).toHaveCount(0);
    }
    const lastReceivedFooter = bob.locator(".messages .bubble.theirs").last().locator("footer");
    await expectRead();

    // Delay delivery of a genuine read until another message has already reached
    // the server. The original request may only advance through the row viewed.
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    await bob.route(url => url.pathname === readPath, async route => { await wait; await route.continue(); }, { times: 1 });
    const delayed = bob.waitForRequest(req => new URL(req.url()).pathname === readPath);
    const visible = await send("지연된 읽음 영수증");
    const originalRequest = await delayed;
    await bob.getByRole("button", { name: "대화에서 검색", exact: true }).click();
    await bob.getByLabel("이 대화에서 검색").fill("읽음 확인 시작");
    await send("검색 결과 밖의 새 메시지");
    await expect(bob.locator(".message-search small")).toContainText("불러온 메시지 3개");
    const completed = bob.waitForResponse(r => r.request() === originalRequest);
    resume();
    const readResponse = await completed;
    expect(readResponse.status()).toBe(200);
    expect(await unreadCount()).toBe(1);
    await expectUnread();
    expect(originalRequest.postDataJSON()).toMatchObject({ message_id: visible.message_id });
    await bob.locator(".message-search").getByRole("button", { name: "닫기" }).click();
    await expectRead();

    await bob.getByRole("button", { name: /보안 정보/ }).click();
    const security = bob.getByRole("dialog", { name: "상대 장치 신원 확인" });
    await expect(security).toBeVisible();
    await send("보안 정보를 보는 동안 도착");
    await expect(bob.locator(".bubble.theirs").filter({ hasText: "보안 정보를 보는 동안 도착" })).toHaveCount(1);
    await expectUnread();
    await security.getByRole("button", { name: "닫기" }).click();
    await expectRead();

    // Headless Chrome keeps multiple test targets foregrounded. Simulate only
    // the visibility notification, leaving delivery, scrolling, and HTTP real.
    await bob.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await send("다른 탭을 보는 동안 도착");
    await expect(bob.locator(".bubble.theirs").filter({ hasText: "다른 탭을 보는 동안 도착" })).toHaveCount(1);
    await expectUnread();
    await bob.evaluate(() => {
      Reflect.deleteProperty(document, "visibilityState");
      Reflect.deleteProperty(document, "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expectRead();

    await bob.getByRole("navigation", { name: "주요 메뉴" }).getByRole("button", { name: "대화", exact: true }).click();
    await send("목록을 보는 동안 도착");
    await expectUnread();
    await openConversation(bob, aliceName);
    await expect(bob.getByText("목록을 보는 동안 도착", { exact: true })).toHaveCount(1);
    await expect(lastReceivedFooter).toBeInViewport({ ratio: 0.95 });
    await expectRead();

    await bob.getByRole("navigation", { name: "주요 메뉴" }).getByRole("button", { name: "커뮤니티" }).click();
    const community = bob.getByRole("dialog", { name: "친구, 그룹 및 서버" });
    await socialSection(community, "서버");
    await community.getByPlaceholder("새 서버 이름").fill("읽음 확인 채널");
    await community.getByRole("button", { name: "서버 만들기", exact: true }).click();
    await expect(community.getByText("서버와 일반 채널을 만들었습니다.")).toBeVisible();
    await community.getByRole("button", { name: "닫기", exact: true }).click();
    await bob.locator(".conversation-list").getByRole("button", { name: /# 일반/ }).click();
    await send("다른 대화를 보는 동안 도착");
    await expect(bob.locator(".chat-title strong")).toHaveText("# 일반");
    await expect(bob.locator(".messages")).not.toContainText("다른 대화를 보는 동안 도착");
    await expectUnread();
    await openConversation(bob, aliceName);
    await expect(bob.getByText("다른 대화를 보는 동안 도착", { exact: true })).toHaveCount(1);
    await expect(lastReceivedFooter).toBeInViewport({ ratio: 0.95 });
    await expectRead();

    // Make real scrollable history and verify that the newest row is genuinely
    // below the message viewport, even though it has already been decrypted.
    for (let index = 0; index < 3; index++) {
      await send(Array.from({ length: 12 }, (_, line) => `대화 기록 ${index + 1} · ${line + 1}번째 줄`).join("\n"));
      await expect(bob.locator(".messages .bubble.theirs").last()).toContainText(`대화 기록 ${index + 1} · 12번째 줄`);
      await lastReceivedFooter.scrollIntoViewIfNeeded();
      await expectRead();
    }
    const history = bob.locator(".messages");
    await history.evaluate(element => element.scrollTo({ top: 0, behavior: "instant" }));
    const jump = bob.getByRole("button", { name: "새 메시지로 이동", exact: true });
    await expect(jump).toBeVisible();
    await send("이전 메시지를 읽는 동안 도착");
    const latest = bob.getByText("이전 메시지를 읽는 동안 도착", { exact: true });
    await expect(latest).toHaveCount(1);
    await expect(latest).not.toBeInViewport();
    await expectUnread();
    await jump.click();
    await expect(latest).toBeInViewport();
    await expect(lastReceivedFooter).toBeInViewport({ ratio: 0.99 });
    await expectRead();
  } finally {
    await Promise.all(contexts.map(context => context.close()));
  }
});

test("chat search pages on demand and opens the matching message in context", async ({ browser }) => {
  test.setTimeout(75_000);
  const suffix = Date.now().toString(36);
  const names = [`find-a-${suffix}`, `find-b-${suffix}`];
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const [reader, writer] = await Promise.all(contexts.map(context => context.newPage()));
    await register(reader, names[0]);
    await register(writer, names[1]);
    await establishConversation(reader, writer, names[0], names[1]);
    const filename = "Team-Agenda.txt";
    const later = "이번 주 일정을 확인했습니다";
    await writer.locator('input[type="file"]').setInputFiles({name: filename, mimeType: "text/plain", buffer: Buffer.from("QA")});
    await writer.getByRole("button", {name: "메시지 전송", exact: true}).click();
    const file = reader.getByRole("button", {name: new RegExp(filename)});
    await expect(file).toBeVisible();
    await writer.getByLabel("메시지", {exact: true}).fill(later);
    await writer.getByRole("button", {name: "메시지 전송", exact: true}).click();
    await expect(reader.locator(".messages").getByText(later, {exact: true})).toBeVisible();

    let olderPages = 0;
    await reader.route(/\/api\/conversations\/[^/]+\/messages(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("before")) olderPages++;
      url.searchParams.set("limit", "1");
      await route.continue({url: url.href});
    });
    await reader.getByRole("navigation", {name: "주요 메뉴"}).getByRole("button", {name: "대화", exact: true}).click();
    await openConversation(reader, names[1]);
    await expect(reader.locator(".messages article.bubble")).toHaveCount(1);
    await reader.setViewportSize({width: 320, height: 720});
    const trigger = reader.getByRole("button", {name: "대화에서 검색", exact: true});
    const field = reader.getByRole("textbox", {name: "이 대화에서 검색"});
    await reader.keyboard.press("Control+f");
    await expect(field).toBeFocused();
    await field.fill("AGENDA");
    const search = reader.getByRole("search", {name: "대화 내용 검색"});
    await expect(search.getByRole("status")).toHaveText("결과 0개 · 불러온 메시지 1개");
    const more = search.getByRole("button", {name: "이전 메시지 더 찾기"});
    await expect(more).toBeInViewport();
    expect(olderPages).toBe(0);
    await more.click();
    await expect(search.getByRole("status")).toHaveText("결과 1개 · 불러온 메시지 2개");
    expect(olderPages).toBe(1);
    await expect(more).toHaveCount(0);
    const result = reader.locator("article.bubble").filter({has: file});
    await result.getByRole("button", {name: "대화에서 보기"}).click();
    await expect(search).toHaveCount(0);
    await expect(result).toBeFocused();
    await expect(reader.locator(".messages").getByText(later, {exact: true})).toBeVisible();

    await trigger.click();
    await field.fill("없는 검색어");
    await expect(reader.locator(".messages article.bubble")).toHaveCount(0);
    await field.dispatchEvent("keydown", {key: "Escape", isComposing: true, bubbles: true});
    await expect(field).toHaveValue("없는 검색어");
    await trigger.click();
    await expect(reader.locator(".messages article.bubble")).toHaveCount(2);
    await trigger.click();
    await expect(field).toHaveValue("");
    await field.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(search).toHaveCount(0);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
  }
});

test("attachment drafts stay in their chat, clear on confirmation and expire with the session", async ({ browser }) => {
  test.setTimeout(90_000);
  const suffix = Date.now().toString(36);
  const aliceName = `file-a-${suffix}`, bobName = `file-b-${suffix}`;
  const alice = await browser.newPage(), bob = await browser.newPage();
  let releaseSend = () => {};
  try {
    await register(alice, aliceName);
    await register(bob, bobName);
    await establishConversation(alice, bob, aliceName, bobName);
    const nav = alice.getByRole("navigation", { name: "주요 메뉴" });
    await nav.getByRole("button", { name: "커뮤니티" }).click();
    const community = alice.getByRole("dialog", { name: "친구, 그룹 및 서버" });
    await socialSection(community, "서버");
    await community.getByPlaceholder("새 서버 이름").fill("첨부 초안 검사");
    await community.getByRole("button", { name: "서버 만들기", exact: true }).click();
    await expect(community.getByText("서버와 일반 채널을 만들었습니다.")).toBeVisible();
    await community.getByRole("button", { name: "닫기", exact: true }).click();

    const inbox = alice.locator(".conversation-list");
    const direct = inbox.getByRole("button", { name: new RegExp(`@${bobName}`) });
    const channel = inbox.getByRole("button", { name: /# 일반/ });
    const picker = alice.getByLabel("파일 첨부", { exact: true });
    const attachment = alice.getByRole("group", { name: "선택한 첨부 파일" });
    const preview = alice.getByRole("group", { name: "답장 대상" });
    const composer = alice.getByLabel("메시지", { exact: true });
    const draftFile = (name: string) => ({ name, mimeType: "text/plain", buffer: Buffer.from(name) });
    const directFile = "direct-only.txt", channelFile = "channel-only.txt";
    await direct.click();
    const original = "이 메시지에 파일로 답장해 주세요.";
    await bob.getByLabel("메시지", { exact: true }).fill(original);
    await bob.getByRole("button", { name: "메시지 전송" }).click();
    await alice.locator("article.bubble").filter({ hasText: original }).getByRole("button", { name: "답장", exact: true }).click();
    await picker.setInputFiles(draftFile(directFile));
    await composer.fill("파일 다음에 보낼 글");
    await alice.evaluate(() => { location.hash = "contact=another-friend"; });
    await alice.getByRole("region", { name: "대화 링크 안내" }).getByRole("button", { name: "@another-friend 찾기" }).click();
    const directory = alice.getByLabel("대화 또는 사용자 검색");
    await expect(directory).toHaveValue("@another-friend");
    await expect(attachment).toHaveCount(0);
    await directory.press("Enter");
    await alice.getByRole("button", { name: "이전 대화로 돌아가기" }).click();
    await expect(attachment).toContainText(directFile);
    await expect(preview).toContainText(original);
    await expect(composer).toHaveValue("파일 다음에 보낼 글");
    await channel.click();
    await expect(attachment).toHaveCount(0);
    await expect(preview).toHaveCount(0);
    await expect(composer).toHaveValue("");
    await picker.setInputFiles(draftFile(channelFile));
    await direct.click();
    await expect(channel).toContainText("초안 · 첨부 파일");
    await expect(attachment).toContainText(directFile);
    await expect(preview).toContainText(original);
    await expect(composer).toHaveValue("파일 다음에 보낼 글");

    const hold = new Promise<void>(resolve => { releaseSend = resolve; });
    await alice.route("**/api/conversations/*/messages/batch", async route => {
      await hold;
      await route.continue();
    }, { times: 1 });
    const submitting = alice.waitForRequest(r => r.url().endsWith("/messages/batch") && r.method() === "POST");
    await alice.getByRole("button", { name: "메시지 전송" }).click();
    await submitting;
    await channel.click();
    releaseSend();
    await expect(bob.getByRole("button", { name: new RegExp(`파일 · ${directFile}`) })).toBeVisible();
    await expect(attachment).toContainText(channelFile);
    await direct.click();
    await expect(attachment).toHaveCount(0);
    await expect(preview).toHaveCount(0);
    await expect(composer).toHaveValue("파일 다음에 보낼 글");

    await picker.setInputFiles(draftFile("secret-only.txt"));
    await alice.getByRole("button", { name: "보안 옵션" }).click();
    await alice.getByLabel("비밀 메시지로 보내기").check();
    await expect(attachment).toContainText("secret-only.txt");
    await channel.click();
    await expect(attachment).toContainText(channelFile);
    await direct.click();
    await expect(attachment).toHaveCount(0);
    await expect(composer).toHaveValue("");
    await channel.click();
    await alice.getByRole("button", { name: "메뉴", exact: true }).click();
    await alice.getByRole("button", { name: "로그아웃", exact: true }).click();
    await alice.getByLabel("아이디", { exact: true }).fill(aliceName);
    await alice.getByLabel("비밀번호", { exact: true }).fill(password);
    await alice.getByRole("button", { name: "로그인", exact: true }).last().click();
    await channel.click();
    await expect(attachment).toHaveCount(0);
    await expect(channel).not.toContainText("초안 · 첨부 파일");
  } finally {
    releaseSend();
    await Promise.all([alice.close(), bob.close()]);
  }
});

test("reply drafts stay in their chat and retry the same encrypted reference", async ({ browser }) => {
  test.setTimeout(90_000);
  const suffix = Date.now().toString(36);
  const aliceName = `quote-a-${suffix}`, bobName = `quote-b-${suffix}`;
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  try {
    const [alice, bob] = await Promise.all(contexts.map(context => context.newPage()));
    await register(alice, aliceName);
    await register(bob, bobName);
    await establishConversation(alice, bob, aliceName, bobName);
    const original = "오후 회의는 어느 방에서 하나요?";
    const answer = "창가 회의실에서 만나요.";
    const sourceBatch = alice.waitForResponse(r => r.url().endsWith("/messages/batch"));
    await alice.getByLabel("메시지", { exact: true }).fill(original);
    await alice.getByRole("button", { name: "메시지 전송" }).click();
    const { logical_message_id: sourceId, sender_device_id: sourceDevice } = (await (await sourceBatch).json()).messages[0];
    const source = bob.locator("article.bubble").filter({ has: bob.getByText(original, { exact: true }).and(bob.locator("p")) });
    const preview = bob.getByRole("group", { name: "답장 대상" });
    const composer = bob.getByLabel("메시지", { exact: true });
    await expect(source.getByRole("button", { name: "답장", exact: true })).toHaveAccessibleDescription(original);
    await source.getByRole("button", { name: "답장", exact: true }).click();
    await composer.fill(answer);

    await bob.getByRole("navigation", { name: "주요 메뉴" }).getByRole("button", { name: "커뮤니티" }).click();
    const community = bob.getByRole("dialog", { name: "친구, 그룹 및 서버" });
    await socialSection(community, "서버");
    await community.getByPlaceholder("새 서버 이름").fill("답장 격리 검사");
    await community.getByRole("button", { name: "서버 만들기", exact: true }).click();
    await expect(community.getByText("서버와 일반 채널을 만들었습니다.")).toBeVisible();
    await community.getByRole("button", { name: "닫기", exact: true }).click();
    await bob.locator(".conversation-list").getByRole("button", { name: /# 일반/ }).click();
    await expect(preview).toHaveCount(0);
    await expect(composer).toHaveValue("");
    await openConversation(bob, aliceName);
    await expect(preview).toContainText(original);
    await expect(composer).toHaveValue(answer);
    await preview.getByRole("button", { name: "답장 취소", exact: true }).click();
    await expect(preview).toHaveCount(0);
    await expect(composer).toHaveValue(answer);
    await source.getByRole("button", { name: "답장", exact: true }).click();
    await bob.getByRole("button", { name: "보안 옵션" }).click();
    const secretMode = bob.getByLabel("비밀 메시지로 보내기");
    await secretMode.check();
    await expect(preview).toHaveCount(0);
    await expect(source.getByRole("button", { name: "답장", exact: true })).toHaveCount(0);
    await secretMode.uncheck();
    await source.getByRole("button", { name: "답장", exact: true }).click();

    const batches: string[] = [];
    await bob.route("**/api/conversations/*/messages/batch", async route => {
      batches.push(route.request().postData()!);
      if (batches.length === 1) await route.fulfill({ status: 502 });
      else await route.continue();
    });
    await bob.getByRole("button", { name: "메시지 전송", exact: true }).click();
    const recovery = bob.getByRole("region", { name: "전송 상태 확인" });
    await expect(recovery).toBeVisible();
    await expect(preview).toContainText(original);
    await recovery.getByRole("button", { name: "같은 전송 재시도" }).click();
    await expect(preview).toHaveCount(0);
    await expect(composer).toHaveValue("");
    expect(batches).toHaveLength(2);
    expect(batches[0]).toBe(batches[1]);
    expect(batches[0]).not.toContain(sourceId);
    expect(batches[0]).not.toContain(original);
    expect(batches[0]).not.toContain(answer);
    const reply = alice.locator("article.bubble").filter({ has: alice.getByText(answer, { exact: true }).and(alice.locator("p")) });
    const quote = reply.getByRole("button", { name: "원문으로 이동", exact: true });
    await expect(quote).toContainText(original);
    await expect(quote).toHaveAccessibleDescription(`나에게 답장 ${original}`);

    // Use the normal history endpoint with one message per initial page.
    // The original must be recovered through page-back and local decryption.
    await alice.route(/\/api\/conversations\/[^/]+\/messages(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (!url.searchParams.has("before")) url.searchParams.set("limit", "1");
      await route.continue({ url: url.href });
    });
    await alice.getByRole("navigation", { name: "주요 메뉴" }).getByRole("button", { name: "대화", exact: true }).click();
    await openConversation(alice, bobName);
    await reply.getByRole("button", { name: "답장 원문 · 이전 메시지 불러오기", exact: true }).click();
    await expect(quote).toContainText(original);
    await alice.getByRole("button", { name: "대화에서 검색", exact: true }).click();
    await alice.getByLabel("이 대화에서 검색").fill(answer);
    await expect(alice.locator(".messages article.bubble")).toHaveCount(1);
    await quote.click();
    const originalBubble = alice.locator("article.bubble").filter({ has: alice.getByText(original, { exact: true }).and(alice.locator("p")) });
    await expect(originalBubble).toBeFocused();
    await expect(originalBubble).toBeInViewport();

    await bob.unroute("**/api/conversations/*/messages/batch");
    await source.getByRole("button", { name: "답장", exact: true }).click();
    await composer.fill("이 답장은 이미 도착했어요.");
    await bob.route("**/api/conversations/*/messages/batch", async route => {
      const committed = await route.fetch();
      expect(committed.status()).toBe(201);
      await route.fulfill({ status: 502 });
    }, { times: 1 });
    await bob.getByRole("button", { name: "메시지 전송", exact: true }).click();
    await expect(recovery).toBeVisible();
    await composer.fill("같은 원문에 이어서 쓴 다음 초안");
    await recovery.getByRole("button", { name: "전송 상태 확인", exact: true }).click();
    await expect(recovery).toHaveCount(0);
    await expect(preview).toContainText(original);
    await expect(composer).toHaveValue("같은 원문에 이어서 쓴 다음 초안");

    // An older decrypted bubble remains cached when a one-row history refresh
    // only returns a newer message. Simulate its sender leaving the key list.
    await bob.route(/\/api\/keys\/[^/?]+$/, async route => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const record = await response.json();
      record.devices = record.devices.filter((key: { device_id: string }) => key.device_id !== sourceDevice);
      await route.fulfill({ response, json: record });
    });
    await bob.route(/\/api\/conversations\/[^/]+\/messages(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      url.searchParams.set("limit", "1");
      await route.continue({ url: url.href });
    });
    await bob.getByRole("button", { name: /보안 정보/ }).click();
    const security = bob.getByRole("dialog", { name: "상대 장치 신원 확인" });
    await security.getByRole("button", { name: "장치 목록 새로고침" }).click();
    await security.getByRole("button", { name: "닫기", exact: true }).click();
    await expect(source).toBeVisible();
    await expect(source.getByRole("button", { name: "답장", exact: true })).toHaveCount(0);
    await expect(bob.getByRole("button", { name: "원문으로 이동", exact: true })).toHaveCount(0);
    await expect(preview).not.toContainText(original);
    await expect(bob.getByRole("button", { name: "메시지 전송", exact: true })).toBeDisabled();
  } finally {
    await Promise.all(contexts.map(context => context.close()));
  }
});

test("three friends open one group after a lost creation response and exchange verified messages", async ({browser}) => {
  test.setTimeout(150_000);
  const suffix=Date.now().toString(36);
  const names=["owner","reader","writer"].map(role=>`grp-${role}-${suffix}`);
  const contexts=await Promise.all(names.map(()=>browser.newContext()));
  try {
    const pages=await Promise.all(contexts.map(context=>context.newPage()));
    const identities=await Promise.all(pages.map(async(page,index)=>{
      const registration=page.waitForResponse(r=>r.url().endsWith("/api/auth/register")&&r.request().method()==="POST");
      await register(page,names[index]);
      return await (await registration).json() as {user_id:string;device_id:string};
    }));
    const rooms=await Promise.all(pages.map(async page=>{
      await page.getByRole("navigation",{name:"주요 메뉴"}).getByRole("button",{name:"커뮤니티"}).click();
      return page.getByRole("dialog",{name:"친구, 그룹 및 서버"});
    }));
    for(const panel of rooms.slice(1)){
      await panel.getByPlaceholder("정확한 사용자 이름").fill(names[0]);
      await panel.getByRole("button",{name:"찾기",exact:true}).click();
      await panel.getByRole("button",{name:"친구 요청",exact:true}).click();
      await expect(panel.getByText("친구 요청을 보냈습니다.")).toBeVisible();
      await panel.getByRole("button",{name:"닫기",exact:true}).click();
    }
    const owner=pages[0], panel=rooms[0], title=`함께 쓰는 대화 ${suffix}`;
    for(const username of names.slice(1)){
      const friend=panel.locator(".social-row").filter({hasText:`@${username}`});
      await friend.getByRole("button",{name:"수락",exact:true}).click();
    }
    await socialSection(panel, "그룹방");
    for(const username of names.slice(1)){
      await panel.getByRole("checkbox",{name:new RegExp(username)}).check();
    }
    await panel.getByPlaceholder("그룹방 이름").fill(title);
    const requestIds:string[]=[];
    let firstRoom="", delayRoster=false;
    await owner.route("**/api/conversations",route=>delayRoster
      ? route.fulfill({status:503,json:{detail:"Temporary list refresh"}}) : route.continue());
    await owner.route("**/api/social/groups?*",async route=>{
      requestIds.push(new URL(route.request().url()).searchParams.get("request_id")!);
      // An overlapping duplicate can arrive while the first transaction is committing.
      const [response,duplicate]=await Promise.all([route.fetch(),firstRoom?undefined:route.fetch()]);
      if(duplicate){
        expect(duplicate.status()).toBe(201);
        expect((await duplicate.json()).conversation_id).toEqual((await response.json()).conversation_id);
      }
      expect(response.status()).toBe(201);
      const room=await response.json();
      expect(room.members.map((member:{username:string})=>member.username).sort()).toEqual([...names].sort());
      if(!firstRoom){
        firstRoom=room.conversation_id;
        await route.fulfill({status:502,contentType:"application/json",body:JSON.stringify({detail:"생성 응답을 다시 확인하세요."})});
      } else {
        expect(room.conversation_id).toBe(firstRoom);
        // Older servers acknowledge creation before returning a hydrated roster.
        delayRoster=true;
        await route.fulfill({response,json:{...room,members:[]}});
      }
    });
    const create=panel.getByRole("button",{name:"선택한 친구로 만들기"});
    await create.click();
    await expect(panel.getByRole("status")).toContainText("생성 응답을 다시 확인하세요.");
    await panel.getByRole("button",{name:"닫기",exact:true}).click();
    const reopen=()=>owner.getByRole("navigation",{name:"주요 메뉴"}).getByRole("button",{name:"커뮤니티"}).click();
    await reopen();
    await expect(panel.getByPlaceholder("그룹방 이름")).toHaveValue(title);
    await create.click();
    await expect(panel.getByRole("status")).toContainText("그룹 열기를 눌러");
    delayRoster=false;
    await panel.getByRole("button",{name:"닫기",exact:true}).click();
    await reopen();
    await panel.getByRole("button",{name:"그룹 열기",exact:true}).click();
    await expect(panel).toBeHidden();
    expect(requestIds).toHaveLength(2);
    expect(requestIds[0]).toBeTruthy();
    expect(requestIds[1]).toBe(requestIds[0]);
    for(const page of pages){
      const room=page.locator(".conversation-list").getByRole("button",{name:new RegExp(title)});
      await expect(room).toHaveCount(1);
      if(page!==owner)await room.click();
      await expect(page.locator(".chat-title")).toContainText("3명");
      await page.getByRole("button",{name:/보안 정보/}).click();
    }
    const security=pages.map(page=>page.getByRole("dialog",{name:"상대 장치 신원 확인"}));
    const card=(from:number,to:number)=>security[from].getByRole("group",{name:`@${names[to]} 장치 ${identities[to].device_id}`,exact:true});
    for(const [a,b] of [[0,1],[0,2],[1,2]]){
      const displayed=async(from:number,to:number)=>(await card(from,to).getByText(/Safety Number:/).innerText()).split(":")[1].trim();
      const left=await displayed(a,b),right=await displayed(b,a);
      expect(left).toBeTruthy();expect(right).toBe(left);
      for(const [from,to,number] of [[a,b,right],[b,a,left]] as const){
        await card(from,to).getByRole("button",{name:"번호 비교하고 이 장치 검증"}).click();
        const check=pages[from].getByRole("dialog",{name:"안전번호 확인"});
        await check.getByLabel("확인한 안전번호").fill(number);
        await check.getByRole("button",{name:"번호 확인 및 검증"}).click();
        await expect(check).toBeHidden();
      }
    }
    for(const dialog of security)await dialog.getByRole("button",{name:"닫기"}).click();
    // A friend may temporarily have no available devices. Keep the draft until everyone can receive it.
    const missingKeys=`**/api/keys/${identities[2].user_id}`;
    await owner.route(missingKeys,route=>route.fulfill({json:{user_id:identities[2].user_id,devices:[]}}));
    await owner.getByRole("button",{name:/보안 정보/}).click();
    await security[0].getByRole("button",{name:"장치 목록 새로고침"}).click();
    await expect(security[0].getByText(new RegExp(`@${names[2]} 장치 키`))).toBeVisible();
    await security[0].getByRole("button",{name:"닫기"}).click();
    await owner.getByLabel("메시지",{exact:true}).fill("참여자 전체에게 전달");
    await expect(owner.getByRole("button",{name:"메시지 전송",exact:true})).toBeDisabled();
    await owner.unroute(missingKeys);
    await owner.getByRole("button",{name:/보안 정보/}).click();
    await security[0].getByRole("button",{name:"장치 목록 새로고침"}).click();
    await expect(security[0].getByText("상대 장치 신원 확인 완료")).toBeVisible();
    await security[0].getByRole("button",{name:"닫기"}).click();
    for(const [index,page] of pages.entries()){
      const message=index===0?"참여자 전체에게 전달":`그룹에서 보낸 답장 ${index}`;
      await page.getByLabel("메시지",{exact:true}).fill(message);
      await page.getByRole("button",{name:"메시지 전송",exact:true}).click();
      for(const participant of pages)await expect(participant.locator(".messages").getByText(message,{exact:true})).toBeVisible({timeout:12_000});
    }
    const fileName="그룹-공유.txt";
    const bytes=Buffer.from("세 참여자가 같은 파일을 복호화합니다.\n","utf8");
    await owner.locator('input[type="file"]').setInputFiles({name:fileName,mimeType:"text/plain",buffer:bytes});
    await owner.getByRole("button",{name:"메시지 전송",exact:true}).click();
    for(const peer of pages.slice(1)){
      const downloaded=peer.waitForEvent("download");
      await peer.getByRole("button",{name:`파일 · ${fileName}`,exact:false}).click();
      const file=await downloaded;
      expect(file.suggestedFilename()).toBe(fileName);
      const stream=await file.createReadStream();
      expect(stream).not.toBeNull();
      const chunks:Buffer[]=[];
      for await(const chunk of stream!)chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks)).toEqual(bytes);
    }
  } finally { await Promise.all(contexts.map(context=>context.close())) }
});

test("community creation retries and concurrent invites keep every channel in sync", async ({browser}) => {
  test.setTimeout(100_000);
  const suffix=Date.now().toString(36);
  const contexts=await Promise.all([browser.newContext(),browser.newContext()]);
  try {
    const [owner,guest]=await Promise.all(contexts.map(context=>context.newPage()));
    const [creator,member]=await Promise.all([owner,guest].map(async(page,index)=>{
      const username=`c-${index}-${suffix}`;
      const result=page.waitForResponse(r=>r.url().endsWith("/api/auth/register")&&r.request().method()==="POST");
      await register(page,username);
      const auth=await (await result).json();
      return {username,id:auth.user_id as string,headers:{Authorization:`Bearer ${auth.session_token}`}};
    }));
    const invite=await owner.request.post("/api/social/friends/requests",{headers:creator.headers,data:{user_id:member.id}});
    expect(invite.status()).toBe(201);
    const accepted=await guest.request.post(`/api/social/friends/${(await invite.json()).friendship_id}/accept`,{headers:member.headers});
    expect(accepted.ok()).toBe(true);
    const open=async(page:Page)=>{
      await page.getByRole("navigation",{name:"주요 메뉴"}).getByRole("button",{name:"커뮤니티"}).click();
      return page.getByRole("dialog",{name:"친구, 그룹 및 서버"});
    };
    const ownerPanel=await open(owner),guestPanel=await open(guest);
    await Promise.all([socialSection(ownerPanel, "서버"), socialSection(guestPanel, "서버")]);
    const name=`편집팀 ${suffix}`, channelName="공지", ids:string[]=[];
    let serverId="";
    await owner.route("**/api/social/servers?*",async route=>{
      ids.push(new URL(route.request().url()).searchParams.get("request_id")!);
      const [response,overlap]=await Promise.all([route.fetch(),serverId?undefined:route.fetch()]);
      expect(response.status()).toBe(201);
      const result=await response.json();
      if(!serverId){
        expect(overlap!.status()).toBe(201);
        expect((await overlap!.json()).server_id).toBe(result.server_id);
        serverId=result.server_id;
        await route.fulfill({status:502,json:{detail:"생성 응답을 다시 확인하세요."}});
      }else{
        expect(result.server_id).toBe(serverId);
        await route.fulfill({response});
      }
    });
    await ownerPanel.getByRole("textbox",{name:"새 서버 이름"}).fill(name);
    const create=ownerPanel.getByRole("button",{name:"서버 만들기",exact:true});
    await create.click();
    await expect(ownerPanel.getByRole("status")).toContainText("생성 응답을 다시 확인");
    await ownerPanel.getByRole("button",{name:"닫기",exact:true}).click();
    await open(owner);
    await create.click();
    await expect(ownerPanel.getByRole("status")).toContainText("서버와 일반 채널을 만들었습니다.");
    expect(ids).toHaveLength(2);expect(ids[0]).toBeTruthy();expect(ids[1]).toBe(ids[0]);
    const ownerCard=ownerPanel.getByRole("group",{name:`서버 ${name}`,exact:true});
    await expect(ownerCard).toHaveCount(1);
    const path=`/api/social/servers/${serverId}`;
    const channelId=crypto.randomUUID();
    const channel=()=>owner.request.post(`${path}/channels?request_id=${channelId}`,
      {headers:creator.headers,data:{name:channelName}});
    const [one,added,two]=await Promise.all([channel(),
      owner.request.post(`${path}/members`,{headers:creator.headers,data:{user_id:member.id}}),channel()]);
    expect([one.status(),added.status(),two.status()]).toEqual([201,200,201]);
    expect((await one.json()).conversation_id).toBe((await two.json()).conversation_id);
    const guestCard=guestPanel.getByRole("group",{name:`서버 ${name}`,exact:true});
    await expect(guestCard.getByRole("button",{name:"# 일반",exact:true})).toBeVisible();
    await expect(guestCard.getByRole("button",{name:"# 공지",exact:true})).toHaveCount(1);
    await ownerCard.locator(".social-row").filter({hasText:`@${member.username}`}).getByRole("button",{name:"관리자 지정"}).click();
    await expect(guestCard.getByRole("textbox",{name:"새 채널 이름"})).toBeVisible();
    await guestCard.getByRole("button",{name:"# 공지",exact:true}).click();
    await expect(guest.locator(".chat-title")).toContainText("2명");
    await expect(guest.locator(".chat-title")).toContainText(name);
    const guestComposer = guest.getByLabel("메시지", { exact: true });
    const guestAttachment = guest.getByRole("group", { name: "선택한 첨부 파일" });
    await guestComposer.fill("서버에 다시 가입해도 복원되지 않는 초안");
    await guest.getByLabel("파일 첨부", { exact: true }).setInputFiles({
      name: "removed-membership.txt", mimeType: "text/plain", buffer: Buffer.from("removed membership"),
    });
    await expect(guestAttachment).toContainText("removed-membership.txt");
    await open(guest);
    await guestCard.getByRole("button",{name:"나가기",exact:true}).click();
    const confirm=guest.getByRole("alertdialog",{name:"서버 나가기"});
    await confirm.getByRole("button",{name:"취소",exact:true}).click();
    await expect(guestCard).toBeVisible();
    await guestCard.getByRole("button",{name:"나가기",exact:true}).click();
    await confirm.getByRole("button",{name:"나가기",exact:true}).click();
    await expect(guestCard).toHaveCount(0);
    await expect(ownerCard.locator(".social-row").filter({hasText:`@${member.username}`})).toHaveCount(0);
    await guestPanel.getByRole("button",{name:"닫기",exact:true}).click();
    await expect(guest.locator(".conversation-list").getByRole("button",{name:/# 공지/})).toHaveCount(0);
    await expect(guest.locator(".chat-title")).toHaveCount(0);

    // A channel-open response obtained before removal must not reopen its room afterwards.
    await open(guest);
    const again=await owner.request.post(`${path}/members`,{headers:creator.headers,data:{user_id:member.id}});
    expect(again.ok()).toBe(true);
    await expect(guestCard.getByRole("button",{name:"# 공지",exact:true})).toBeVisible();
    await guestCard.getByRole("button",{name:"# 공지",exact:true}).click();
    await expect(guestComposer).toHaveValue("");
    await expect(guestAttachment).toHaveCount(0);
    await guest.getByRole("navigation", { name: "주요 메뉴" }).getByRole("button", { name: "대화", exact: true }).click();
    await open(guest);
    await guest.waitForLoadState("networkidle");
    let captured!:()=>void, release!:()=>void;
    const gotRoom=new Promise<void>(resolve=>{captured=resolve});
    const allowResponse=new Promise<void>(resolve=>{release=resolve});
    await guest.route("**/api/conversations",async route=>{
      const original=await route.fetch();
      captured();
      await allowResponse;
      await route.fulfill({response:original});
    },{times:1});
    try{
      await guestCard.getByRole("button",{name:"# 공지",exact:true}).click();
      await gotRoom;
      const removed=await owner.request.delete(`${path}/members/${member.id}`,{headers:creator.headers});
      expect(removed.status()).toBe(204);
      await expect(guestCard).toHaveCount(0);
    }finally{release()}
    await expect(guestPanel.getByRole("status")).toContainText("멤버 목록이 바뀌었습니다.");
    await expect(guest.locator(".chat-title")).toHaveCount(0);
  }finally{await Promise.all(contexts.map(context=>context.close()))}
});

test("account menu shares a searchable handle and selects it when copying is unavailable", async ({ browser }) => {
  const sender = await browser.newPage({ viewport: { width: 320, height: 667 } });
  const recipient = await browser.newPage();
  try {
    const suffix = Date.now().toString(36);
    const username = "share-handle-" + suffix;
    await register(sender, username);
    await register(recipient, "share-reader-" + suffix);
    // A page-scoped clipboard avoids reading or replacing the tester's clipboard.
    await sender.evaluate(() => {
      let copied = "";
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async (value: string) => { copied = value; },
        readText: async () => copied,
      } });
    });
    if (new URL(sender.url()).protocol === "http:") {
      await sender.route("**/api/profile/me/contact-sharing", route =>
        route.fulfill({json: {discoverable: true, origin: null}}));
    }
    await sender.getByRole("button", { name: "메뉴", exact: true }).click();
    const menu = sender.locator(".sidebar-menu");
    const copy = menu.getByRole("button", { name: "내 아이디 복사" });
    if (new URL(sender.url()).protocol === "http:") {
      await expect(menu.getByRole("button", { name: "내 대화 링크 복사" })).toHaveCount(0);
    }
    expect(await sender.evaluate(() => navigator.clipboard.readText())).toBe("");
    await copy.click();
    await expect(menu.getByRole("status")).toHaveText("아이디를 복사했어요.");
    const handle = await sender.evaluate(() => navigator.clipboard.readText());
    expect(handle).toBe("@" + username);
    const search = recipient.getByRole("textbox", { name: "대화 또는 사용자 검색" });
    await search.fill(handle);
    await search.press("Enter");
    await expect(recipient.getByRole("group", { name: "사용자 검색 결과" })).toContainText(handle);

    for (const denied of [true, false]) {
      await sender.evaluate(deny => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: deny ? {
          writeText: async () => { throw new DOMException("Denied", "NotAllowedError"); },
        } : undefined });
      }, denied);
      await copy.click();
      const manual = menu.getByRole("textbox", { name: "복사할 내 아이디" });
      await expect(menu.getByRole("status")).toContainText("직접 복사");
      await expect(manual).toBeFocused();
      await expect(manual).toHaveValue(handle);
      expect(await manual.evaluate((element: HTMLInputElement) =>
        element.readOnly && element.selectionStart === 0 && element.selectionEnd === element.value.length
      )).toBe(true);
    }
  } finally {
    await Promise.all([sender.context().close(), recipient.context().close()]);
  }
});

test("a mobile user can save search privacy and see the change in the sharing menu", async ({ page }) => {
  await page.setViewportSize({width: 390, height: 844});
  const username = "mobile-privacy-" + Date.now().toString(36);
  await register(page, username);
  const menuToggle = page.getByRole("button", {name: "메뉴", exact: true});
  const menu = page.locator(".sidebar-menu");
  await menuToggle.click();
  await menu.getByRole("button", {name: "프로필", exact: true}).click();
  await expect(page.getByLabel("공개 닉네임")).toHaveValue(username);
  await page.getByRole("checkbox", {name: /아이디 검색 허용/}).uncheck();
  const save = page.getByRole("button", {name: "저장", exact: true});
  await expect(save).toBeInViewport();
  await save.click();
  await expect(page.getByText("프로필과 개인정보 설정을 저장했습니다.")).toBeVisible();
  await page.getByRole("button", {name: "프로필 닫기"}).click();
  await menuToggle.click();
  await expect(menu).toContainText("아이디 검색 허용");
  await expect(menu.getByRole("button", {name: "내 대화 링크 복사"})).toHaveCount(0);
});

test("a local account menu checks the current address and privacy before copying its friend link", async ({ page }) => {
  const name = "link-menu-" + Date.now().toString(36);
  await register(page, name);
  const origin = "https://messenger.example-tail.ts.net";
  let settings: {discoverable: boolean; origin: string | null} = {discoverable: true, origin};
  const authenticated: boolean[] = [];
  await page.route("**/api/profile/me/contact-sharing", route => {
    authenticated.push(route.request().headers().authorization?.startsWith("Bearer ") ?? false);
    return route.fulfill({json: settings});
  });
  await page.evaluate(() => {
    let stored = "";
    Object.defineProperty(navigator, "clipboard", {configurable: true, value: {
      write: async ([item]: ClipboardItem[]) => { stored = await (await item.getType("text/plain")).text(); },
      readText: async () => stored,
    }});
  });
  const toggle = page.getByRole("button", {name: "메뉴", exact: true});
  const menu = page.locator(".sidebar-menu");
  const copy = menu.getByRole("button", {name: "내 대화 링크 복사", exact: true});
  await toggle.click();
  await expect(copy).toBeVisible();
  await copy.click();
  await expect(menu.getByRole("status")).toContainText("대화 링크를 복사했어요.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(origin + "/#contact=" + name);

  settings = {discoverable: false, origin};
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {configurable: true, value: {
      writeText: async () => { throw new DOMException("Denied", "NotAllowedError"); },
    }});
  });
  await copy.click();
  await expect(copy).toHaveCount(0);
  await expect(menu.getByText(/프로필에서 ‘아이디 검색 허용’을 켜세요/)).toBeVisible();
  await expect(menu.getByRole("textbox")).toHaveCount(0);

  settings = {discoverable: true, origin: "https://new-machine.example-tail.ts.net"};
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await copy.click();
  const manual = menu.getByRole("textbox", {name: "복사할 내 대화 링크"});
  await expect(manual).toHaveValue(settings.origin + "/#contact=" + name);
  await expect(manual).toBeFocused();
  // A disabled friend address must not leave a previously selectable link behind.
  settings = {discoverable: true, origin: null};
  await copy.click();
  await expect(manual).toHaveCount(0);
  await expect(copy).toHaveCount(0);
  await expect(menu.getByRole("button", {name: "내 아이디 복사"})).toBeVisible();
  expect(authenticated.length).toBeGreaterThanOrEqual(6);
  expect(authenticated.every(Boolean)).toBe(true);
});

test("dismissing a contact link keeps the registration form, keyboard focus and other URL parameters", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await page.goto("/?source=friend#contact=sharer");
  await page.getByRole("button", {name: "회원가입", exact: true}).click();
  const notice = page.getByRole("region", {name: "대화 링크 안내"});
  await expect(notice).toContainText("초대 코드");
  const account = page.getByLabel("아이디", {exact: true});
  const pass = page.getByLabel("비밀번호", {exact: true});
  const code = page.getByLabel("초대 코드", {exact: true});
  await account.fill("new-user");
  await pass.fill(password);
  await code.fill("code-in-progress");
  const close = notice.getByRole("button", {name: "대화 링크 닫기"});
  await close.focus();
  await close.press("Enter");
  await expect(code).toBeFocused();
  await expect(account).toHaveValue("new-user");
  await expect(pass).toHaveValue(password);
  await expect(code).toHaveValue("code-in-progress");
  expect(new URL(page.url()).search).toBe("?source=friend");
  expect(new URL(page.url()).hash).toBe("");
  await page.evaluate(() => { location.hash = "contact=ab&extra=private-example"; });
  await expect(notice).toContainText("아이디를 읽을 수 없습니다");
  await expect(notice).not.toContainText("private-example");
  await close.click();
  await expect(notice).toHaveCount(0);
  await page.evaluate(() => { location.hash = "contact-preferences"; });
  await expect(notice).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe("#contact-preferences");
});

test("self links and incoming links respect an existing directory search", async ({page}) => {
  const name = "own-contact-" + Date.now().toString(36);
  const actions: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/users/search" || path === "/api/conversations/direct") actions.push(path);
  });
  await register(page, name, "/", name);
  const notice = page.getByRole("region", {name: "대화 링크 안내"});
  const input = page.getByRole("textbox", {name: "대화 또는 사용자 검색"});
  await expect(notice).toContainText("내 대화 링크입니다");
  await expect(input).toHaveValue("");
  await notice.getByRole("button", {name: "대화 링크 닫기"}).click();
  await input.fill("@already-typing");
  await page.evaluate(() => { location.hash = "contact=first-person"; });
  await expect(notice.getByRole("button", {name:"@first-person 찾기"})).toBeVisible();
  await expect(input).toHaveValue("@already-typing");
  await notice.getByRole("button", {name: "대화 링크 닫기"}).click();
  await expect(input).toHaveValue("@already-typing");
  await page.evaluate(() => { location.hash = "contact=second-person"; });
  await notice.getByRole("button", {name:"@second-person 찾기"}).click();
  await expect(input).toHaveValue("@second-person");
  await expect(input).toBeFocused();
  expect(actions).toEqual([]);
});

test("a delayed conversation request preserves a newly opened contact link and a retyped search", async ({browser, page}) => {
  const peers = await Promise.all([browser.newPage(), browser.newPage()]);
  try {
    const suffix = Date.now().toString(36);
    const first = "delayed-link-" + suffix;
    const second = "delayed-search-" + suffix;
    await register(page, "delayed-owner-" + suffix);
    await Promise.all([register(peers[0], first), register(peers[1], second)]);
    const search = page.getByRole("textbox", {name: "대화 또는 사용자 검색"});
    const result = page.getByRole("group", {name: "사용자 검색 결과"});
    const actions: string[] = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path === "/api/users/search" || (request.method() === "POST" && path === "/api/conversations/direct")) actions.push(path);
    });

    async function requestWhileEditing(peer: string, edit: () => Promise<void>, expectedSearch: string) {
      actions.length = 0;
      await search.fill("@" + peer);
      await search.press("Enter");
      const send = result.getByRole("button", {name: /대화 요청/});
      await expect(send).toContainText("@" + peer);
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      await page.route("**/api/conversations/direct", async route => {
        const response = await route.fetch();
        await released;
        await route.fulfill({response});
      }, {times: 1});
      try {
        await Promise.all([page.waitForRequest("**/api/conversations/direct"), send.click()]);
        await edit();
        await expect(search).toHaveValue(expectedSearch);
      } finally {
        release();
      }
      const sent = page.getByRole("status").filter({hasText: "대화 요청을 보냈습니다."});
      await expect(sent).toBeVisible();
      await expect(search).toHaveValue(expectedSearch);
      await expect(search).toBeFocused();
      await expect(page.locator(".chat-title")).toHaveCount(0);
      expect(actions).toEqual(["/api/users/search", "/api/conversations/direct"]);
      await sent.getByRole("button", {name: "알림 닫기"}).click();
    }

    await requestWhileEditing(first, async () => {
      await page.evaluate(handle => { location.hash = "contact=" + handle; }, second);
      const notice = page.getByRole("region", {name: "대화 링크 안내"});
      await notice.getByRole("button", {name: `@${second} 찾기`}).click();
    }, "@" + second);
    await requestWhileEditing(second, async () => {
      await search.fill("");
      await search.fill("@" + second);
    }, "@" + second);
  } finally {
    await Promise.all(peers.map(peer => peer.context().close()));
  }
});

test("a contact link carries its handle through signup and waits for a search and a conversation request", async ({ browser }) => {
  const [owner, recipient] = await Promise.all([browser.newPage(), browser.newPage({viewport: {width: 320, height: 640}})]);
  try {
    const suffix = Date.now().toString(36);
    const handle = "contact-owner-" + suffix;
    await register(owner, handle);
    const actions: string[] = [];
    recipient.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path === "/api/users/search" || (request.method() === "POST" && path === "/api/conversations/direct")) actions.push(path);
    });
    await register(recipient, "contact-reader-" + suffix, "/", handle.toUpperCase());
    const search = recipient.getByRole("textbox", {name: "대화 또는 사용자 검색"});
    await expect(search).toHaveValue("@" + handle);
    expect(new URL(recipient.url()).hash).toBe("");
    expect(actions).toEqual([]);
    await recipient.getByRole("button", {name: "이 아이디 검색", exact: true}).click();
    const result = recipient.getByRole("group", {name: "사용자 검색 결과"});
    await expect(result).toContainText("@" + handle);
    expect(actions).toEqual(["/api/users/search"]);
    await result.getByRole("button", {name: /대화 요청/}).click();
    await expect(recipient.getByText("상대방의 수락을 기다리는 중입니다.")).toBeVisible();
    expect(actions).toEqual(["/api/users/search", "/api/conversations/direct"]);
    await recipient.evaluate(handle => { location.hash = "contact=" + handle; }, handle);
    const inChat = recipient.getByRole("region", {name:"대화 링크 안내"});
    await expect(inChat).toContainText("이미 이 대화가 열려 있습니다");
    await expect(inChat.getByRole("button", {name:/찾기/})).toHaveCount(0);
    await inChat.getByRole("button", {name: "대화 링크 닫기"}).click();
    // A second link in the same tab must not silently navigate away from an open chat.
    await recipient.evaluate(() => { window.location.hash = "contact=another-person"; });
    const lookup = recipient.locator(".contact-switch").getByRole("button", {name: "@another-person 찾기"});
    await expect(lookup).toBeVisible();
    await expect(recipient.getByText("상대방의 수락을 기다리는 중입니다.")).toBeVisible();
    await lookup.click();
    await expect(search).toHaveValue("@another-person");
    expect(actions).toEqual(["/api/users/search", "/api/conversations/direct"]);
    await recipient.getByRole("button", {name:"이전 대화로 돌아가기"}).click();
    await expect(recipient.locator(".chat-title")).toContainText("@" + handle);
    await expect(recipient.getByText("상대방의 수락을 기다리는 중입니다.")).toBeVisible();
    expect(actions).toEqual(["/api/users/search", "/api/conversations/direct"]);
  } finally {
    await Promise.all([owner.context().close(), recipient.context().close()]);
  }
});

test("inbox directory accepts a displayed handle and retries without retyping", async ({ browser }) => {
  const pages = await Promise.all([browser.newPage(), browser.newPage()]);
  try {
    const [owner, peer] = pages;
    const suffix = Date.now().toString(36);
    const handle = "lookup-peer-" + suffix;
    await register(owner, "lookup-owner-" + suffix);
    await register(peer, handle);
    const input = owner.getByRole("textbox", { name: "대화 또는 사용자 검색" });
    const query = `@${handle}`;
    const requests: (string | null)[] = [];
    const searchEndpoint = (url: URL) => url.pathname === "/api/users/search";
    owner.on("request", request => {
      const url = new URL(request.url());
      if (searchEndpoint(url)) requests.push(url.searchParams.get("q"));
    });
    await input.fill("@가");
    await input.press("Enter");
    await expect(owner.getByText(/사용자 아이디는 영문/)).toBeVisible();
    expect(requests).toEqual([]);

    let respond!: () => void;
    const delayed = new Promise<void>(resolve => { respond = resolve; });
    await owner.route(searchEndpoint, async route => {
      await delayed;
      await route.fulfill({ status: 503, json: {} });
    }, { times: 1 });
    await input.fill(query);
    await input.press("Enter");
    try {
      await expect(owner.getByText("사용자를 찾는 중…")).toBeVisible();
      await expect(owner.getByRole("button", { name: "아이디로 사용자 찾기" })).toBeDisabled();
    } finally { respond(); }
    const retry = owner.getByRole("button", { name: "다시 검색" });
    await expect(retry).toBeVisible();
    await expect(input).toHaveValue(query);
    await retry.click();
    const result = owner.locator(".search-results").getByRole("button", { name: new RegExp(handle) });
    await expect(result).toBeVisible();
    expect(requests).toEqual([handle, handle]);
    await result.click();
    const room = owner.locator(".conversation-list").getByRole("button", { name: new RegExp(handle) });
    await expect(room).toBeVisible();
    await input.fill(query);
    await expect(room).toBeVisible();
    await input.press("Escape");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    expect(requests).toHaveLength(2);
  } finally {
    await Promise.all(pages.map(page => page.context().close()));
  }
});

test("older inbox rows with incomplete room metadata stay readable and recover after refresh", async ({ browser }) => {
  test.setTimeout(90_000);
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  const names = ["legacy-sender", "legacy-peer"].map(name => name + "-" + Date.now().toString(36));
  try {
    const [alice, bob] = await Promise.all(contexts.map(context => context.newPage()));
    const [owner, peer] = await Promise.all([alice, bob].map(async (page, index) => {
      const registered = page.waitForResponse(r => new URL(r.url()).pathname === "/api/auth/register");
      await register(page, names[index]);
      const { user_id, session_token } = await (await registered).json();
      return { userId: user_id, headers: { Authorization: "Bearer " + session_token } };
    }));
    const friend = await alice.request.post("/api/social/friends/requests", {
      headers: owner.headers, data: { user_id: peer.userId },
    });
    expect(friend.status()).toBe(201);
    const { friendship_id } = await friend.json();
    expect((await bob.request.post(`/api/social/friends/${friendship_id}/accept`, { headers: peer.headers })).ok()).toBe(true);
    expect((await alice.request.post("/api/social/groups", {
      headers: owner.headers, data: { name: "독서 모임", member_user_ids: [peer.userId] },
    })).status()).toBe(201);
    expect((await alice.request.post("/api/social/servers", {
      headers: owner.headers, data: { name: "지역 책방" },
    })).status()).toBe(201);
    await establishConversation(alice, bob, names[0], names[1]);

    const refresh = async () => {
      await alice.reload();
      await alice.getByLabel("아이디", { exact: true }).fill(names[0]);
      await alice.getByLabel("비밀번호", { exact: true }).fill(password);
      await alice.getByRole("button", { name: "로그인", exact: true }).last().click();
      await expect(alice.getByText("온라인", { exact: true })).toBeVisible();
    };
    const legacyPath = "**/api/conversations";
    await alice.route(legacyPath, async route => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      const payload = await response.json();
      for (const room of payload.conversations) {
        if (room.type === "direct") room.peer = null;
        else delete room.members;
        if (room.type === "channel") delete room.server_name;
      }
      await route.fulfill({ response, json: payload });
    });
    await refresh();
    const list = alice.locator(".conversation-list");
    const direct = list.getByRole("button", { name: /개인 대화/ });
    const group = list.getByRole("button", { name: /독서 모임 그룹방/ });
    const channel = list.getByRole("button", { name: /# 일반 서버 채널/ });
    const nav = alice.getByRole("navigation", { name: "주요 메뉴" });
    const icon = (element: Locator) => element.locator("svg").evaluate(svg => svg.innerHTML);
    await expect(direct).toBeVisible();
    await expect(group).toBeVisible();
    await expect(channel).toBeVisible();
    expect(await icon(direct.locator(".room-avatar"))).toBe(await icon(nav.getByRole("button", { name: "프로필" })));
    expect(await icon(group.locator(".room-avatar"))).toBe(await icon(nav.getByRole("button", { name: "커뮤니티" })));
    await expect(channel.locator(".room-avatar")).toHaveText("#");
    const subtitle = alice.locator(".chat-title > span");
    await direct.click();
    await expect(subtitle).toHaveText("개인 대화");
    await group.click();
    await expect(subtitle).toHaveText("그룹방 · 장치별 E2EE");
    await channel.click();
    await expect(subtitle).toHaveText("서버 채널 · 장치별 E2EE");

    await alice.unroute(legacyPath);
    await refresh();
    await expect(list.getByRole("button", { name: /독서 모임 2명 그룹방/ })).toBeVisible();
    await expect(list.getByRole("button", { name: /# 일반 지역 책방/ })).toBeVisible();
    await openConversation(alice, names[1]);
    await expect(subtitle).toHaveText("@" + names[1]);
    const message = "대화 정보를 다시 불러왔어요.";
    await alice.getByLabel("메시지", { exact: true }).fill(message);
    await alice.getByRole("button", { name: "메시지 전송", exact: true }).click();
    await expect(bob.locator(".messages").getByText(message, { exact: true })).toBeVisible();
  } finally {
    await Promise.all(contexts.map(context => context.close()));
  }
});

test("messenger design preserves inbox navigation, keyboard sending and responsive reading", async ({browser})=>{
  const directory=process.env.AKFES_DESIGN_SCREENSHOTS;
  const state=process.env.AKFES_DESIGN_BROWSER_STATE;
  test.skip(!directory||!state, "Opt-in screenshots with two private disposable browser profiles");
  expect(process.env.AKFES_TEST_URL).toBe("http://127.0.0.1:21430");
  test.setTimeout(130_000);
  mkdirSync(directory!,{recursive:true});mkdirSync(state!,{recursive:true,mode:0o700});
  const names=["jiwon.h","minseo.k"];
  const displayNames=["한지원","김민서"];
  const statePath=(index:number)=>resolve(state!,`browser-${index}.json`);
  const restoring=names.every((_,i)=>existsSync(statePath(i)));
  const contexts=await Promise.all(names.map((_,i)=>browser.newContext({
    viewport:{width:1440,height:900},deviceScaleFactor:1,locale:"ko-KR",reducedMotion:"reduce",
    ...(restoring?{storageState:statePath(i)}:{})
  })));
  try{
    const [alice,bob]=await Promise.all(contexts.map(c=>c.newPage()));
    const accounts=await Promise.all([alice,bob].map(async(page,index)=>{
      const result=page.waitForResponse(r=>r.url().endsWith(restoring?"/api/auth/login":"/api/auth/register")&&r.request().method()==="POST");
      if(restoring){
        await page.goto("/");
        await page.getByLabel("아이디",{exact:true}).fill(names[index]);
        await page.getByLabel("비밀번호",{exact:true}).fill(password);
        await page.getByRole("button",{name:"로그인",exact:true}).last().click();
        await expect(page.getByText("온라인",{exact:true})).toBeVisible();
      }else await register(page,names[index]);
      const response=await result;
      expect(response.ok()).toBe(true);
      const account=await response.json();
      const headers={Authorization:`Bearer ${account.session_token}`};
      if(!restoring){
        const profile=await page.request.patch("/api/profile/me",{headers,data:{nickname:displayNames[index],profile_visibility:"public",accent_color:index?"#478578":"#7189ac"}});
        expect(profile.ok()).toBe(true);
      }
      return {id:account.user_id,headers};
    }));
    const say=async(sender:Page,other:Page,line:string)=>{
      const field=sender.getByRole("textbox",{name:"메시지",exact:true});
      await field.fill(line);
      await expect(sender.getByRole("button",{name:"메시지 전송",exact:true})).toBeEnabled();
      await field.press("Enter");
      await expect(other.locator(".messages").getByText(line,{exact:true}).last()).toBeVisible({timeout:15_000});
    };
    if(!restoring){
      const friendship=await alice.request.post("/api/social/friends/requests",{headers:accounts[0].headers,data:{user_id:accounts[1].id}});
      expect(friendship.status()).toBe(201);
      expect((await bob.request.post(`/api/social/friends/${(await friendship.json()).friendship_id}/accept`,{headers:accounts[1].headers})).ok()).toBe(true);
      const studio=await alice.request.post("/api/social/servers",{headers:accounts[0].headers,data:{name:"스튜디오 모임"}});
      expect(studio.status()).toBe(201);
      expect((await alice.request.post(`/api/social/servers/${(await studio.json()).server_id}/channels`,{headers:accounts[0].headers,data:{name:"이번 주 일정"}})).status()).toBe(201);
      expect((await alice.request.post("/api/social/groups",{headers:accounts[0].headers,data:{name:"북클럽",member_user_ids:[accounts[1].id]}})).status()).toBe(201);
      await establishConversation(alice,bob,names[0],names[1]);
      await say(bob,alice,"지원아, 토요일 북클럽 장소 정했어?");
      await say(alice,bob,"응, 지난번에 이야기한 연남동 책방이야.");
      await say(bob,alice,"좋다! 오후 두 시에 책방 앞에서 만날까?");
      await say(alice,bob,"두 시 좋아. 읽고 싶은 책 한 권씩 가져가자.");
      await say(bob,alice,"좋아. 토요일에 봐!");
      for(const [index,context] of contexts.entries()){
        await context.storageState({path:statePath(index),indexedDB:true});chmodSync(statePath(index),0o600);
      }
    }else{
      await openConversation(alice,names[1]);
      await openConversation(bob,names[0]);
      await expect(alice.locator(".messages").getByText("좋아. 토요일에 봐!",{exact:true})).toBeVisible();
    }
    const snap=async(name:string)=>{
      await alice.mouse.move(0,0);
      await alice.evaluate(()=>document.fonts.ready);
      if(name.endsWith("chat")){
        await expect(alice.getByRole("button",{name:/보안 정보/})).toContainText("안전번호 확인 완료");
        await expect(alice.locator(".messages").getByText("좋아. 토요일에 봐!",{exact:true})).toBeInViewport();
        await expect(alice.locator(".messages .bubble.error")).toHaveCount(0);
      }
      await alice.screenshot({path:resolve(directory!,name+".png"),animations:"disabled",caret:"hide"});
    };
    if(await alice.getByRole("button",{name:"알림 닫기"}).isVisible())await alice.getByRole("button",{name:"알림 닫기"}).click();
    // A conversation search also filters the list after opening its result.
    const search=alice.getByRole("textbox",{name:"대화 또는 사용자 검색"});
    await search.fill("");
    await alice.locator(".chat-title").click();
    await expect(alice.locator(".conversation-list").getByRole("button",{name:/북클럽/})).toBeVisible();
    await snap("desktop-chat");
    await alice.setViewportSize({width:390,height:844});
    await snap("mobile-chat");
    await alice.getByRole("button",{name:"대화 목록으로",exact:true}).click();
    await snap("mobile-inbox");
    await openConversation(alice,names[1]);
    for(const width of [320,390,768,1440]){
      const height=width===320?667:width===390?844:width===768?1024:900;
      await alice.setViewportSize({width,height});
      const input=alice.getByRole("textbox",{name:"메시지",exact:true});
      const send=alice.getByRole("button",{name:"메시지 전송",exact:true});
      await expect(input).toBeInViewport({ratio:0.97});
      await expect(send).toBeInViewport({ratio:0.97});
      const pageWidth=await alice.evaluate(()=>document.documentElement.scrollWidth);
      expect(pageWidth,`Document at ${width}px`).toBeLessThanOrEqual(width+1);
      if(width===320){
        await snap("small-chat");
        if(process.env.AKFES_DESIGN_FINAL==="1"){
          for(const name of ["음성 통화","영상 통화","대화에서 검색","대화 설정"]){
            const action=alice.getByRole("button",{name,exact:true});
            await expect(action).toBeInViewport({ratio:0.99});
            expect(await action.evaluate(button=>{
              const {left,top,width,height}=button.getBoundingClientRect();
              return button.contains(document.elementFromPoint(left+width/2,top+height/2));
            }),name).toBe(true);
          }
          const date=alice.locator(".messages").getByRole("separator",{name:/\d{4}년/}).first();
          await date.scrollIntoViewIfNeeded();
          await expect(date).toBeInViewport();
        }
      }
    }
    const input=alice.getByRole("textbox",{name:"메시지",exact:true});
    await input.fill("토요일 모임");await input.press("Shift+Enter");await input.press("End");
    await expect(input).toHaveValue("토요일 모임\n");
    await input.press("Backspace");await input.fill("책방에서 만나요.");
    await input.press("Tab");
    const send=alice.getByRole("button",{name:"메시지 전송",exact:true});
    await expect(send).toBeFocused();
    if(process.env.AKFES_DESIGN_FINAL==="1"){
      await expect.poll(()=>send.evaluate(el=>el.matches(":focus-visible"))).toBe(true);
      const options=alice.getByRole("button",{name:"보안 옵션",exact:true});
      await options.click();
      await expect(options).toHaveAttribute("aria-expanded","true");
      await expect(alice.getByRole("checkbox",{name:"비밀 메시지로 보내기"})).toBeVisible();
      await options.press("Escape");
      await expect(options).toHaveAttribute("aria-expanded","false");
      await expect(input).toHaveValue("책방에서 만나요.");
      await alice.getByRole("button",{name:/보안 정보/}).click();
      const protection=alice.getByRole("dialog",{name:"상대 장치 신원 확인"});
      const identity=protection.getByText(/^Safety Number:/);
      await protection.getByRole("button",{name:"보안 보기",exact:true}).click();
      await expect(identity).toBeVisible();
      await protection.getByRole("button",{name:"일반 보기",exact:true}).click();
      await expect(identity).toBeHidden();
      await expect(protection.getByText(/확인된 상대 장치 1\/1대/)).toBeVisible();
      await protection.getByRole("button",{name:"닫기",exact:true}).click();

      const avatar=await bob.evaluate(()=>{
        const canvas=document.createElement("canvas");canvas.width=canvas.height=12;
        const drawing=canvas.getContext("2d")!;
        drawing.fillStyle="#478578";drawing.fillRect(0,0,12,12);
        return canvas.toDataURL("image/png");
      });
      const setAvatar=async(visibility:"public"|"private",image:string|null)=>{
        const profile=await bob.request.patch("/api/profile/me",{headers:accounts[1].headers,data:{
          nickname:displayNames[1],accent_color:"#478578",profile_visibility:visibility,avatar_data_url:image
        }});
        expect(profile.ok()).toBe(true);
      };
      const avatarPath=`/api/profile/${accounts[1].id}/avatar`;
      try{
        for(const visibility of ["public","private"] as const){
          await setAvatar(visibility,avatar);
          const avatarRead=alice.waitForResponse(r=>new URL(r.url()).pathname===avatarPath);
          await alice.reload();
          await alice.getByLabel("아이디",{exact:true}).fill(names[0]);
          await alice.getByLabel("비밀번호",{exact:true}).fill(password);
          await alice.getByRole("button",{name:"로그인",exact:true}).last().click();
          const response=await avatarRead;
          expect(response.status()).toBe(visibility==="public"?200:404);
          await openConversation(alice,names[1]);
          const row=alice.locator(".conversation-list").getByRole("button",{name:new RegExp("@"+names[1])});
          for(const target of [row,alice.locator(".chat-header")]){
            const portrait=target.locator(".profile-avatar");
            if(visibility==="public"){
              await expect(portrait.locator("img")).toHaveAttribute("src",avatar);
              await expect.poll(()=>portrait.locator("img").evaluate((node:HTMLImageElement)=>node.naturalWidth)).toBe(12);
            }else{
              await expect(portrait.locator("img")).toHaveCount(0);
              await expect(portrait).toHaveText("김");
            }
          }
        }
      }finally{await setAvatar("public",null)}
      await input.fill("책방에서 만나요.");
      await input.press("Tab");
      await expect(send).toBeFocused();
      const received=bob.locator(".messages").getByText("책방에서 만나요.",{exact:true});
      const previousCount=await received.count();
      await send.press("Enter");
      await expect(received).toHaveCount(previousCount+1);
      await expect(received.last()).toBeVisible();
      for(const [index,context] of contexts.entries()){
        await context.storageState({path:statePath(index),indexedDB:true});
        chmodSync(statePath(index),0o600);
      }
    }
  }finally{await Promise.all(contexts.map(c=>c.close()))}
});

test("accepted friends open a peer profile from community and chat, respecting privacy", async ({ browser }) => {
  test.setTimeout(90_000);
  const reader = await browser.newPage({viewport: {width: 820, height: 1180}});
  const owner = await browser.newPage();
  const suffix = Date.now().toString(36);
  const readerName = "profile-reader-" + suffix, ownerName = "profile-owner-" + suffix;
  const community = (page: Page) => page.getByRole("dialog", { name: "친구, 그룹 및 서버" });
  const openCommunity = (page: Page) => page.getByRole("navigation", { name: "주요 메뉴" })
    .getByRole("button", { name: "커뮤니티" }).click();
  const card = reader.getByRole("dialog", { name: "상대 프로필" });
  const openOwnProfile = async () => {
    await owner.getByRole("button", {name: "메뉴", exact: true}).click();
    await owner.locator(".sidebar-menu").getByRole("button", {name: "프로필", exact: true}).click();
    await expect(owner.getByLabel("공개 닉네임")).not.toHaveValue("");
  };
  const saveOwnProfile = async () => {
    await owner.getByRole("button", {name: "저장", exact: true}).click();
    await expect(owner.getByText("프로필과 개인정보 설정을 저장했습니다.")).toBeVisible();
    await owner.getByRole("button", {name: "프로필 닫기"}).click();
  };
  try {
    await Promise.all([register(reader, readerName), register(owner, ownerName)]);
    await establishConversation(reader, owner, readerName, ownerName);
    await openOwnProfile();
    await owner.getByLabel("공개 닉네임").fill("하린");
    await owner.getByPlaceholder("오늘의 상태를 알려주세요").fill("산책 중");
    await owner.getByPlaceholder("좋아하는 것과 나를 소개해 보세요.").fill("필름 사진을 찍어요.");
    await saveOwnProfile();
    const heading = reader.getByRole("button", {name: "상대 프로필 보기"});
    await heading.click();
    await expect(card.getByRole("status")).toHaveText("볼 수 있는 프로필이 없습니다.");
    await card.getByRole("button", {name: "프로필 닫기"}).click();
    await Promise.all([openCommunity(owner), openCommunity(reader)]);
    await community(reader).getByPlaceholder("정확한 사용자 이름").fill(ownerName);
    await community(reader).getByRole("button", {name: "찾기", exact: true}).click();
    await community(reader).getByRole("button", {name: "친구 요청", exact: true}).click();
    await community(owner).getByRole("button", {name: "수락", exact: true}).click();
    const friendButton = community(reader).getByRole("button", {name: "@" + ownerName + " 프로필 보기"});
    await friendButton.click();
    await expect(card.getByRole("heading", {name: "하린"})).toBeVisible();
    await expect(card.getByText("산책 중")).toBeVisible();
    await expect(card.getByText("필름 사진을 찍어요.")).toBeVisible();
    await expect(card.getByText("@" + ownerName)).toBeVisible();
    await reader.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await expect(friendButton).toBeFocused();
    await Promise.all([community(owner).getByRole("button", {name: "닫기"}).click(),
      community(reader).getByRole("button", {name: "닫기"}).click()]);
    await heading.click();
    await expect(card.getByRole("heading", {name: "하린"})).toBeVisible();
    await card.getByRole("button", {name: "프로필 닫기"}).click();
    await openOwnProfile();
    await owner.getByLabel("프로필 공개").selectOption("private");
    await saveOwnProfile();
    await heading.click();
    await expect(card.getByRole("status")).toHaveText("볼 수 있는 프로필이 없습니다.");
    await expect(card.getByText("필름 사진을 찍어요.")).toHaveCount(0);
  } finally {
    await Promise.all([reader.context().close(), owner.context().close()]);
  }
});

test("server rail keeps channels, group drafts and mobile navigation in their own workspaces", async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const contextOptions = {viewport: {width: 1366, height: 820}, locale: "ko-KR", reducedMotion: "reduce" as const};
  const owner = await browser.newPage(contextOptions);
  const member = await browser.newPage(contextOptions);
  const rail = (page: Page) => page.getByRole("navigation", {name: "주요 메뉴"});
  const channels = (page: Page) => page.getByRole("navigation", {name: "텍스트 채널"});
  const serverButton = (page: Page, name: string) => rail(page).getByRole("button", {name: name + " 서버 열기", exact: true});
  const channel = (page: Page, name: string) => channels(page).getByRole("button", {name: "# " + name, exact: true});
  const composer = (page: Page) => page.getByRole("textbox", {name: "메시지", exact: true});
  const suite = Date.now().toString(36);
  const names = ["haneul", "minseo"].map(name => name + "-" + suite);
  const studio = "디자인 스튜디오", reading = "주말 북클럽", group = "전시회 갈 사람";
  const checkWidth = async (page: Page) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
  };
  try {
    const [creator, guest] = await Promise.all([owner, member].map(async (page, index) => {
      const registered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/register");
      await register(page, names[index]);
      const auth = await (await registered).json();
      const headers = {Authorization: "Bearer " + auth.session_token};
      const profile = await page.request.patch("/api/profile/me", {headers, data: {
        nickname: index === 0 ? "한하늘" : "김민서", profile_visibility: "friends",
      }});
      expect(profile.ok()).toBe(true);
      return {id: auth.user_id as string, headers};
    }));
    await establishConversation(owner, member, names[0], names[1]);
    const friend = await owner.request.post("/api/social/friends/requests", {headers: creator.headers, data: {user_id: guest.id}});
    expect(friend.status()).toBe(201);
    expect((await member.request.post("/api/social/friends/" + (await friend.json()).friendship_id + "/accept", {headers: guest.headers})).ok()).toBe(true);
    const create = async (path: string, data: object) => {
      const response = await owner.request.post("/api/social/" + path, {headers: creator.headers, data});
      expect(response.status()).toBe(201);
      return response.json();
    };
    const first = await create("servers", {name: studio});

    for (const title of ["아이디어", "작업 공유"]) await create("servers/" + first.server_id + "/channels", {name: title});
    const manager = owner.getByRole("dialog", {name: "친구, 그룹 및 서버"});
    await rail(owner).getByRole("button", {name: "서버 만들기", exact: true}).click();
    await manager.getByRole("textbox", {name: "새 서버 이름"}).fill(reading);
    await manager.getByRole("button", {name: "서버 만들기", exact: true}).click();
    await expect(manager).toHaveCount(0);
    await expect(serverButton(owner, reading)).toHaveAttribute("aria-current", "page");
    await owner.getByRole("button", {name: "채널 만들기", exact: true}).click();
    const newChannel = manager.getByRole("textbox", {name: "새 채널 이름"});
    await expect(newChannel).toBeFocused();
    await newChannel.fill("이달의 책");
    await manager.getByRole("button", {name: "채널 추가", exact: true}).click();
    await expect(manager.getByRole("button", {name: "# 이달의 책", exact: true})).toBeVisible();
    await manager.getByRole("button", {name: "닫기", exact: true}).click();
    await expect(channel(owner, "이달의 책")).toBeVisible();
    const invitation = await owner.request.post("/api/social/servers/" + first.server_id + "/members",
      {headers: creator.headers, data: {user_id: guest.id}});
    expect(invitation.ok()).toBe(true);

    await Promise.all([owner, member].map(async page => {
      await serverButton(page, studio).click();
      await expect(channel(page, "작업 공유")).toBeVisible();
      await channel(page, "아이디어").click();
      await expect(page.locator(".chat-title")).toContainText("# 아이디어");
    }));
    const send = async (from: Page, to: Page, message: string) => {
      await composer(from).fill(message);
      await from.getByRole("button", {name: "메시지 전송", exact: true}).click();
      await expect(to.locator(".messages").getByText(message, {exact: true})).toBeVisible();
    };
    await expect(member.getByRole("button", {name: "채널 만들기"})).toHaveCount(0);
    for (const page of [owner, member]) {
      const notice = page.getByRole("button", {name: "알림 닫기", exact: true});
      if (await notice.isVisible()) await notice.click();
    }
    await send(owner, member, "이번 주 전시 포스터는 어떤 색이 좋을까요?");
    await send(owner, member, "인쇄에 쓸 종이는 미색으로 골랐어요.");
    await send(member, owner, "저는 짙은 청록색이 좋아요. 시안을 만들어 볼게요.");
    await send(member, owner, "내일 오전에 작업 공유 채널에 올릴게요.");
    await send(owner, member, "좋아요. 저도 그때 같이 볼게요!");
    const posts = owner.locator(".messages.community-stream article.community-message");
    await expect(posts).toHaveCount(5);
    await expect(posts.filter({has: owner.locator(".stream-author")})).toHaveCount(3);
    for (const [index, groupStart] of ["true", "false", "true", "false", "true"].entries()) {
      await expect(posts.nth(index)).toHaveAttribute("data-group-start", groupStart);
    }
    await expect(posts.nth(2).locator(".stream-author")).toContainText("김민서");
    await expect(channel(owner, "아이디어")).toHaveAttribute("aria-current", "page");
    await checkWidth(owner);
    await owner.screenshot({path: testInfo.outputPath("desktop-server.png"), caret: "hide"});

    await composer(owner).fill("아이디어 채널에만 보관할 초안");
    await channel(owner, "작업 공유").click();
    await expect(composer(owner)).toHaveValue("");
    await composer(owner).fill("아직 공유하지 않은 작업");
    await serverButton(owner, reading).click();
    await expect(channel(owner, "이달의 책")).toBeVisible();
    await expect(channel(owner, "작업 공유")).toHaveCount(0);
    await expect(composer(owner)).toHaveValue("");
    await serverButton(owner, studio).click();
    await expect(owner.locator(".chat-title")).toContainText("# 작업 공유");
    await expect(composer(owner)).toHaveValue("아직 공유하지 않은 작업");
    await channel(owner, "아이디어").click();
    await expect(composer(owner)).toHaveValue("아이디어 채널에만 보관할 초안");

    await backToInbox(owner);
    const allTab = owner.getByRole("tab", {name: "전체", exact: true});
    const groupTab = owner.getByRole("tab", {name: "그룹", exact: true});
    await allTab.press("End");
    const archive = owner.getByRole("tab", {name: "보관함", exact: true});
    await expect(archive).toBeFocused();
    await archive.press("Home");
    await expect(allTab).toBeFocused();
    await allTab.press("ArrowRight");
    await expect(groupTab).toBeFocused();
    await expect(groupTab).toHaveAttribute("aria-selected", "true");
    const list = owner.locator(".conversation-list");
    await expect(list.getByRole("button", {name: /# 일반/})).toHaveCount(0);
    await expect(list.getByRole("button", {name: new RegExp(names[1])})).toHaveCount(0);
    await owner.getByRole("button", {name: "그룹 만들기", exact: true}).click();
    await manager.getByRole("textbox", {name: "그룹방 이름"}).fill(group);
    await manager.getByRole("checkbox", {name: new RegExp(names[1])}).check();
    await manager.getByRole("button", {name: "선택한 친구로 만들기"}).click();
    await expect(manager).toHaveCount(0);
    await expect(owner.getByRole("tab", {name: "그룹", exact: true})).toHaveAttribute("aria-selected", "true");
    await expect(list.getByRole("button", {name: new RegExp(group)})).toHaveAttribute("aria-current", "true");
    await expect(owner.locator(".chat-title")).toContainText(group);
    await expect(composer(owner)).toHaveValue("");
    await backToInbox(member);
    await member.getByRole("tab", {name: "그룹", exact: true}).click();
    await member.locator(".conversation-list").getByRole("button", {name: new RegExp(group)}).click();
    await send(owner, member, "토요일에 전시 보러 갈까요?");
    const question = member.locator(".messages article").filter({has: member.getByText("토요일에 전시 보러 갈까요?", {exact: true})});
    await question.getByRole("button", {name: "답장", exact: true}).click();
    await expect(member.getByRole("group", {name: "답장 대상"})).toContainText("토요일에 전시 보러 갈까요?");
    await send(member, owner, "좋아요. 입구에서 만나요!");
    const answer = owner.locator(".messages article").filter({has: owner.getByText("좋아요. 입구에서 만나요!", {exact: true})});
    await expect(answer.getByRole("button", {name: "원문으로 이동", exact: true})).toContainText("토요일에 전시 보러 갈까요?");
    await composer(owner).fill("몇 시에 만날까요?");
    await owner.screenshot({path: testInfo.outputPath("desktop-group.png"), caret: "hide"});

    await member.setViewportSize({width: 820, height: 1180});
    await serverButton(member, studio).click();
    await expect(member.locator(".chat-title")).toContainText("# 아이디어");
    await expect(channel(member, "아이디어")).toBeInViewport();
    await expect(composer(member)).toBeInViewport({ratio: .95});
    await checkWidth(member);
    await member.screenshot({path: testInfo.outputPath("tablet-server.png"), caret: "hide"});

    await member.setViewportSize({width: 390, height: 844});
    await expect(composer(member)).toBeInViewport({ratio: .95});
    await member.screenshot({path: testInfo.outputPath("mobile-chat.png"), caret: "hide"});
    await member.getByRole("button", {name: /목록으로/}).click();
    await expect(channel(member, "아이디어")).toBeInViewport();
    await expect(composer(member)).not.toBeVisible();
    await checkWidth(member);
    await member.screenshot({path: testInfo.outputPath("mobile-channels.png"), caret: "hide"});
    await backToInbox(member);
    await serverButton(member, studio).click();
    await expect(channel(member, "작업 공유")).toBeInViewport();
    await expect(composer(member)).not.toBeVisible();
    await member.setViewportSize({width: 320, height: 667});
    await checkWidth(member);
    await channel(member, "아이디어").click();
    await expect(member.locator(".messages").getByText("이번 주 전시 포스터는 어떤 색이 좋을까요?", {exact: true})).toBeVisible();
    await expect(composer(member)).toBeInViewport({ratio: .95});
    await checkWidth(member);

    // A lost membership must also close the focused channel on a narrow screen.
    await composer(member).fill("서버에서 나가면 삭제할 초안");
    const removal = await owner.request.delete("/api/social/servers/" + first.server_id + "/members/" + guest.id,
      {headers: creator.headers});
    expect(removal.status()).toBe(204);
    await expect(member.locator(".chat-title")).toHaveCount(0);
    await expect(serverButton(member, studio)).toHaveCount(0);
    await expect(member.getByRole("tab", {name: "그룹", exact: true})).toBeInViewport();
  } finally {
    await Promise.all([owner.context().close(), member.context().close()]);
  }
});
