import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

// Opt in with the HTTPS origin and registration code of a disposable friend stack.
const origin = process.env.AKFES_FRIEND_TEST_URL;
const invite = process.env.AKFES_TEST_INVITE;
const localOwner = process.env.AKFES_OWNER_TEST_URL;
test.skip(!origin || !invite, "Requires an isolated HTTPS friend installation");
test.use({ trace: "off", screenshot: "off", video: "off" });

async function register(page: Page, username: string) {
  await page.getByRole("button", {name: "회원가입", exact: true}).click();
  await page.getByLabel("아이디", {exact: true}).fill(username);
  await page.getByLabel("비밀번호", {exact: true}).fill(randomUUID());
  await page.getByLabel("초대 코드", {exact: true}).fill(invite!);
  await page.getByRole("button", {name: "계정 만들기", exact: true}).click();
  await expect(page.getByText("온라인", {exact: true})).toBeVisible({timeout: 20_000});
}

async function openSafetyNumber(page: Page) {
  await page.getByRole("button", {name: /보안 정보/}).click();
  const identity = page.getByRole("dialog", {name: "상대 장치 신원 확인"});
  await identity.getByRole("button", {name: "번호 비교하고 이 장치 검증"}).click();
  const dialog = page.getByRole("dialog", {name: "안전번호 확인"});
  return (await dialog.locator(".safety-number").innerText()).trim();
}

async function confirmSafetyNumber(page: Page, otherNumber: string) {
  const dialog = page.getByRole("dialog", {name: "안전번호 확인"});
  await dialog.getByLabel("확인한 안전번호").fill(otherNumber);
  await dialog.getByRole("button", {name: "번호 확인 및 검증"}).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("dialog", {name: "상대 장치 신원 확인"}).getByRole("button", {name: "닫기"}).click();
}

async function signOut(page: Page) {
  const back = page.getByRole("button", {name: "대화 목록으로", exact: true});
  if (await back.isVisible()) await back.click();
  await page.getByRole("button", {name: "메뉴", exact: true}).click();
  await page.getByRole("button", {name: "로그아웃", exact: true}).click();
  await expect(page.getByRole("heading", {name: "로그인", exact: true})).toBeVisible();
}

function observe(page: Page) {
  const sockets: string[] = [];
  const realtimeMessages = new Set<string>();
  const accountActions: string[] = [];
  const apiOrigins = new Set<string>();
  page.on("websocket", socket => {
    sockets.push(socket.url());
    socket.on("framereceived", ({payload}) => {
      const data = JSON.parse(payload.toString());
      if (data.type === "new_message") realtimeMessages.add(data.logical_message_id);
    });
  });
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) apiOrigins.add(url.origin);
    if (url.pathname === "/api/users/search" || (request.method() === "POST" && url.pathname === "/api/conversations/direct")) {
      accountActions.push(url.pathname);
    }
  });
  return {sockets, realtimeMessages, accountActions, apiOrigins};
}

async function sendAndReceive(from: Page, to: Page, text: string, realtimeMessages: Set<string>) {
  await from.getByRole("textbox", {name: "메시지", exact: true}).fill(text);
  const response = from.waitForResponse(res => /\/messages\/batch$/.test(new URL(res.url()).pathname)
    && res.request().method() === "POST");
  await from.getByRole("button", {name: "메시지 전송"}).click();
  const delivered = await response;
  expect(delivered.ok()).toBe(true);
  const body = delivered.request().postData()!;
  expect(body.includes(text)).toBe(false);
  const [envelope] = JSON.parse(body).messages;
  expect(envelope.ciphertext.length).toBeGreaterThan(0);
  expect(envelope.e2ee_version).toBe(4);
  await expect(to.locator(".messages").getByText(text, {exact: true})).toBeVisible();
  await expect.poll(() => realtimeMessages.has(envelope.logical_message_id)).toBe(true);
}

for (const local of [false, true]) {
  const route = local ? "the existing Mac and the HTTPS friend gateway" : "two HTTPS friend clients";
  test(`the shared contact link delivers a first encrypted message each way between ${route}`, async ({browser}) => {
    test.skip(local && !localOwner, "Requires the same stack's local owner web address");
    test.setTimeout(120_000);
    const endpoint = new URL(origin!);
    expect(endpoint.protocol).toBe("https:");
    const ownerContext = await browser.newContext({viewport: {width: 1280, height: 850}});
    const friendContext = await browser.newContext({viewport: {width: 390, height: 844}});
    try {
      // Use the app's selectable link field to keep the host's system clipboard intact.
      await ownerContext.addInitScript(() => Object.defineProperty(navigator, "clipboard", {value: undefined}));
      const [owner, friend] = await Promise.all([ownerContext.newPage(), friendContext.newPage()]);
      const observedOwner = observe(owner), observedFriend = observe(friend);
      const ownerOrigin = local ? new URL(localOwner!).origin : endpoint.origin;
      const visit = await owner.goto(ownerOrigin);
      expect(visit?.ok()).toBe(true);
      const suffix = randomUUID().slice(0, 8);
      const ownerHandle = "qa-friend-host-" + suffix, friendHandle = "qa-friend-guest-" + suffix;
      console.log("Registration of test handles:", ownerHandle, friendHandle);
      await register(owner, ownerHandle);
      await owner.getByRole("button", {name: "메뉴", exact: true}).click();
      const menu = owner.locator(".sidebar-menu");
      await menu.getByRole("button", {name: "내 대화 링크 복사", exact: true}).click();
      const link = await menu.getByRole("textbox", {name: "복사할 내 대화 링크"}).inputValue();
      expect(link).toBe(endpoint.origin + "/#contact=" + ownerHandle);
      await owner.getByRole("button", {name: "메뉴", exact: true}).click();
      const arrival = await friend.goto(link);
      expect(arrival?.ok()).toBe(true);
      expect((await arrival!.securityDetails())?.protocol).toMatch(/^TLS 1\.[23]$/);
      await expect(friend.locator(".contact-link-note")).toContainText("@" + ownerHandle);
      await register(friend, friendHandle);
      const search = friend.getByLabel("대화 또는 사용자 검색");
      await expect(search).toHaveValue("@" + ownerHandle);
      expect(observedFriend.accountActions).toEqual([]);
      await search.press("Enter");
      const result = friend.getByRole("group", {name: "사용자 검색 결과"}).getByRole("button", {name: /대화 요청/});
      await expect(result).toContainText("@" + ownerHandle);
      await result.click();
      await expect(friend.getByText("상대방의 수락을 기다리는 중입니다.")).toBeVisible();
      expect(observedFriend.accountActions).toEqual(["/api/users/search", "/api/conversations/direct"]);
      await owner.locator(".conversation-list").getByRole("button", {name: new RegExp("@" + friendHandle)}).click();
      await owner.getByRole("button", {name: "수락", exact: true}).click();
      await expect(friend.getByText("첫 메시지를 보내 대화를 시작하세요.")).toBeVisible();
      const [ownerNumber, friendNumber] = await Promise.all([openSafetyNumber(owner), openSafetyNumber(friend)]);
      expect(ownerNumber === friendNumber && ownerNumber.length > 0).toBe(true);
      await Promise.all([confirmSafetyNumber(owner, friendNumber), confirmSafetyNumber(friend, ownerNumber)]);
      await sendAndReceive(friend, owner, "링크로 들어왔어요 " + suffix, observedOwner.realtimeMessages);
      await sendAndReceive(owner, friend, "반가워요, 답장합니다 " + suffix, observedFriend.realtimeMessages);
      for (const [observed, webOrigin] of [[observedOwner, ownerOrigin], [observedFriend, endpoint.origin]] as const) {
        expect([...observed.apiOrigins]).toEqual([webOrigin]);
        const socketUrl = new URL("/ws", webOrigin);
        socketUrl.protocol = socketUrl.protocol === "https:" ? "wss:" : "ws:";
        expect(new Set(observed.sockets)).toEqual(new Set([socketUrl.href]));
        console.log(`${socketUrl.protocol} ${observed.sockets.length} socket(s); ${observed.realtimeMessages.size} distinct incoming message event(s).`);
      }
      await Promise.all([signOut(owner), signOut(friend)]);
    } finally {
      await Promise.all([ownerContext.close(), friendContext.close()]);
    }
  });
}
