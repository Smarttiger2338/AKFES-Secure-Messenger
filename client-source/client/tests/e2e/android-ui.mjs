// Exercise the installed local APK and a real Chrome peer on a disposable emulator.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { chromium, expect } from "@playwright/test";
import { signup, compareCode, confirmCode, sendText } from "./messenger-flow.mjs";

const run = promisify(execFile);
const serial = process.env.AKFES_ANDROID_TEST_SERIAL;
const state = process.env.AKFES_ANDROID_TEST_STATE;
const webURL = new URL(process.env.AKFES_TEST_URL);
assert.match(serial ?? "", /^emulator-\d+$/);
assert.match(state ?? "", /^\/(?:private\/)?tmp\/akfes-android-qa-[A-Za-z0-9]+$/);
assert.equal(webURL.hostname, "127.0.0.1");
assert.equal(webURL.protocol, "http:");
assert.ok(webURL.port && !["1420", "1425"].includes(webURL.port));
const screenshots = resolve(process.env.AKFES_ANDROID_SCREENSHOTS || join(state, "screenshots"));
const adb = join(process.env.ANDROID_HOME, "platform-tools/adb");
const appId = "io.github.smarttiger2338.akfes.messenger.local";
const activity = "io.github.smarttiger2338.akfes.messenger.MainActivity";
const invite = (await readFile(join(state, "invite-code.txt"), "utf8")).trim();
const suffix = Date.now().toString(36);
const phoneName = "nari-" + suffix, webName = "seojin-" + suffix;
const password = "Local-" + randomBytes(16).toString("hex");
const fromPhone = "토요일 오후 두 시에 책방 앞에서 만날까요?";
const fromWeb = "좋아요. 읽고 싶은 책 목록도 보내 드릴게요.";
const phoneFile = "reading-list-" + suffix + ".bin";
const webFile = "모임노트-" + suffix + ".txt";
const phoneBytes = Buffer.concat([Buffer.from("Android → Web\n"), randomBytes(8192)]);
const webBytes = Buffer.from("웹 → 안드로이드\r\n두 시, 책방 앞에서 만나요. 📚\n".repeat(12_000));
assert.ok(webBytes.length > 512 * 1024);
const results = {};
const report = step => { results[step] = true; console.log(step); };

async function device(...args) {
  const { stdout } = await run(adb, ["-s", serial, ...args], { encoding: "utf8", timeout: 20_000, maxBuffer: 6 * 1024 * 1024 });
  return stdout.trim();
}
async function hideKeyboard() {
  const ime = await device("shell", "dumpsys", "input_method");
  if (/mInputShown=true\b/.test(ime)) {
    await device("shell", "input", "keyevent", "KEYCODE_BACK");
    await expect.poll(async () => /mInputShown=true\b/.test(await device("shell", "dumpsys", "input_method"))).toBe(false);
  }
}
async function nativeNodes() {
  // Android exposes both WebView controls and native picker rows through accessibility.
  const xml = await device("exec-out", "uiautomator", "dump", "/dev/tty");
  return [...xml.matchAll(/<node\s+([^>]+)/g)].map(match =>
    Object.fromEntries([...match[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(([,key,value]) => [key,value])));
}
function pickerButton(nodes, names) {
  return nodes.find(node => [node.text, node["content-desc"], node["resource-id"]?.split("/").pop()]
    .some(label => label && names.some(candidate => candidate.test(label))));
}
async function tapNode(node) {
  const coordinates = node?.bounds?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
  assert.ok(coordinates, "Native control must expose its bounds");
  const [left, top, right, bottom] = coordinates.slice(1).map(Number);
  await device("shell", "input", "tap", String(Math.floor((left + right)/2)), String(Math.floor((top + bottom)/2)));
}
async function chatGeometry(page, label, imeExpected) {
  const display = await device("shell", "dumpsys", "window", "displays");
  const screen = display.match(/mDisplayFrame=Rect\(0, 0 - (\d+), (\d+)\)/);
  assert.ok(screen, "Android should report the current display frame");
  const safe = [0,0,Number(screen[1]),Number(screen[2])];
  let imeVisible = false;
  for (const line of display.split("\n").filter(line => /^\s+InsetsSource /.test(line) && line.includes("visible=true"))) {
    const source = line.match(/type=(statusBars|navigationBars|displayCutout|ime) frame=\[(\d+),(\d+)\]\[(\d+),(\d+)\].*sideHint=(TOP|BOTTOM|LEFT|RIGHT)/);
    if (!source) continue;
    const [,type,left,top,right,bottom,side] = source;
    if (side === "TOP") safe[1] = Math.max(safe[1], Number(bottom));
    if (side === "BOTTOM") safe[3] = Math.min(safe[3], Number(top));
    if (side === "LEFT") safe[0] = Math.max(safe[0], Number(right));
    if (side === "RIGHT") safe[2] = Math.min(safe[2], Number(left));
    if (type === "ime") imeVisible = true;
  }
  assert.equal(imeVisible, imeExpected);
  let viewport;
  await expect.poll(async () => {
    const nodes = (await nativeNodes()).filter(node => node.package === appId);
    viewport = nodes.find(node => node.class === "android.webkit.WebView");
    const controls = [
      viewport, pickerButton(nodes, [/^대화에서 검색$/]),
      nodes.find(node => node.class === "android.widget.EditText"), pickerButton(nodes, [/^메시지 전송$/]),
    ];
    return controls.every(node => {
      const box = node?.bounds?.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/)?.slice(1).map(Number);
      return box && box[0] >= safe[0] && box[1] >= safe[1] && box[2] <= safe[2] && box[3] <= safe[3];
    });
  }, {timeout:16_000, message:label + " system safe area and physical targets"}).toBe(true);
  results[label] = {safe,webView:viewport.bounds};
  await expect(page.getByLabel("메시지",{exact:true})).toBeInViewport({ratio:0.95});
}
async function usePicker(mode) {
  let navigated = false;
  const goal = mode === "open" ? [new RegExp("^" + phoneFile.replaceAll(".", "\\.") + "$")] : [/^저장$/, /^save$/i, /^button1$/];
  for (let attempt = 0; attempt < 14; attempt++) {
    const nodes = await nativeNodes();
    const docs = nodes.filter(node => /documentsui/i.test(node.package));
    if (docs.length) {
      const target = pickerButton(docs, goal);
      if (target) { await tapNode(target); return; }
      if (mode === "open") {
        const downloads = pickerButton(docs, [/^downloads?$/i, /^다운로드$/]);
        if (downloads && !navigated) { await tapNode(downloads); navigated = true; continue; }
        const drawer = pickerButton(docs, [/show roots|open navigation|show locations|위치 표시|탐색 창|루트 표시/i]);
        if (drawer && !navigated) { await tapNode(drawer); continue; }
      }
    } else if (mode === "open") {
      const chooser = pickerButton(nodes.filter(node => /intentresolver|android$/.test(node.package)), [/^files$/i, /^파일$/]);
      if (chooser) { await tapNode(chooser); continue; }
    }
    await pause(200);
  }
  throw new Error("Could not reach the Android " + mode + " document action");
}
async function capture(name, page) {
  // This is the debug WebView's rendered test content, without the system bars.
  // Android FLAG_SECURE remains enabled on the production activity.
  const layout = await page.evaluate(() => ({
    width: innerWidth, height: innerHeight, documentWidth: document.documentElement.scrollWidth,
    visualHeight: visualViewport?.height, ratio: devicePixelRatio,
  }));
  assert.ok(layout.documentWidth <= layout.width + 1, "Horizontal overflow at " + name);
  results[name + "Layout"] = layout;
  try {
    await page.screenshot({ path: join(screenshots, name + "-webview.png"), animations: "disabled", timeout: 8000 });
    results[name + "Screenshot"] = true;
  } catch {
    results[name + "Screenshot"] = false;
  }
}

let chrome, android, forwardedPort;

async function checkCommunity(mobile, peer) {
  const navigation = page => page.getByRole("navigation", {name:"주요 메뉴"});
  const manager = page => page.getByRole("dialog", {name:"친구, 그룹 및 서버"});
  const button = (container, name) => container.getByRole("button", {name, exact:true});
  const systemBack = async () => {
    await hideKeyboard();
    await device("shell", "input", "keyevent", "KEYCODE_BACK");
  };
  for (const page of [mobile, peer]) await button(navigation(page), "커뮤니티").click();
  await manager(peer).getByLabel("정확한 사용자 이름").fill(phoneName);
  await button(manager(peer), "찾기").click();
  await button(manager(peer), "친구 요청").click();
  await button(manager(mobile), "수락").click();
  await expect(button(manager(peer), "@" + phoneName + " 프로필 보기")).toBeVisible();
  for (const page of [mobile, peer]) await button(manager(page), "닫기").click();

  const server = "책방 모임", channel = "책 이야기", group = "주말 북클럽";
  await button(navigation(peer), "서버 만들기").click();
  await manager(peer).getByLabel("새 서버 이름").fill(server);
  await button(manager(peer), "서버 만들기").click();
  await button(peer, "채널 만들기").click();
  await manager(peer).getByLabel("새 채널 이름").fill(channel);
  await button(manager(peer), "채널 추가").click();
  const choices = manager(peer).getByLabel("초대할 친구");
  await choices.selectOption({index:1});
  await button(manager(peer), "추가").click();
  await expect(manager(peer).locator(".server-members")).toContainText(phoneName);
  await button(manager(peer), "닫기").click();
  const channels = page => page.getByRole("navigation", {name:"텍스트 채널"});
  await button(navigation(mobile), server + " 서버 열기").click();
  await expect(button(channels(mobile), "# " + channel)).toBeInViewport();
  await expect(button(mobile, "채널 만들기")).toHaveCount(0);
  await capture("06-server-channels", mobile);
  for (const page of [mobile, peer]) await button(channels(page), "# " + channel).click();
  await sendText(peer, mobile, "이번 달에는 어떤 책을 읽을까요?");
  await sendText(peer, mobile, "함께 후보를 모아 봐요.");
  await sendText(mobile, peer, "도서관에서 찾아볼게요.");
  const posts = mobile.locator(".messages article.community-message");
  await expect(posts).toHaveCount(3);
  await expect(posts.nth(0).locator(".stream-author")).toContainText(webName);
  await expect(posts.nth(1)).toHaveAttribute("data-group-start","false");
  await expect(posts.nth(2).locator(".stream-author")).toContainText(phoneName);
  await hideKeyboard();
  await capture("07-channel-chat", mobile);
  const composer = mobile.getByLabel("메시지", {exact:true});
  await composer.fill("책 이야기 채널의 초안");
  await systemBack();
  await expect(button(channels(mobile), "# " + channel)).toBeInViewport();
  await button(channels(mobile), "# 일반").click();
  await expect(composer).toHaveValue("");
  await systemBack();
  await button(channels(mobile), "# " + channel).click();
  await expect(composer).toHaveValue("책 이야기 채널의 초안");
  await systemBack();
  await systemBack();
  await expect(mobile.getByRole("tab", {name:"그룹", exact:true})).toBeInViewport();
  report("channelSendersDraftsAndSystemBack");

  await mobile.getByRole("tab", {name:"그룹", exact:true}).click();
  await button(mobile, "그룹 만들기").click();
  await manager(mobile).getByLabel("그룹방 이름").fill(group);
  await manager(mobile).getByRole("checkbox", {name:new RegExp(webName)}).check();
  await button(manager(mobile), "선택한 친구로 만들기").click();
  await expect(mobile.locator(".chat-title")).toContainText(group);
  await button(navigation(peer), "대화").click();
  await peer.getByRole("tab", {name:"그룹", exact:true}).click();
  await peer.locator(".conversation-list").getByRole("button", {name:new RegExp(group)}).click();
  const question = "토요일에 모일까요?";
  await sendText(mobile, peer, question);
  await button(peer.locator(".messages article").filter({hasText:question}), "답장").click();
  const answer = "좋아요. 책방 앞에서 봐요.";
  await sendText(peer, mobile, answer);
  await expect(button(mobile.locator(".messages article").filter({hasText:answer}), "원문으로 이동")).toContainText(question);
  await hideKeyboard();
  await capture("08-group-reply", mobile);
  await systemBack();
  await expect(mobile.getByRole("tab", {name:"그룹",exact:true})).toHaveAttribute("aria-selected","true");
  await expect(mobile.locator(".conversation-list").getByRole("button", {name:new RegExp(group)})).toBeInViewport();
  report("groupCreateReplyAndSystemBack");
}

async function testAndroidUi() {
  await mkdir(screenshots, {recursive:true, mode:0o700});
  assert.equal(await device("shell", "getprop", "ro.kernel.qemu"), "1");
  await device("shell", "am", "force-stop", appId);
  await device("shell", "am", "start", "-W", "-n", appId + "/" + activity);
  let socket;
  await expect.poll(async () => {
    const pid = await device("shell", "pidof", appId);
    if (!/^\d+$/.test(pid)) return false;
    socket = "webview_devtools_remote_" + pid;
    return (await device("shell", "cat", "/proc/net/unix")).includes("@" + socket);
  }, {timeout:25_000}).toBe(true);
  forwardedPort = await device("forward", "tcp:0", "localabstract:" + socket);
  assert.match(forwardedPort, /^\d+$/);
  android = await chromium.connectOverCDP("ws://127.0.0.1:" + forwardedPort + "/devtools/browser",
    { noDefaults:true, isWebView:true, timeout:15_000 });
  const mobile = android.contexts()[0].pages().find(p => p.url().startsWith("https://tauri.localhost"));
  assert.ok(mobile, "Expected the installed APK's own WebView");
  results.device = {
    android: await device("shell", "getprop", "ro.build.version.release"),
    api: await device("shell", "getprop", "ro.build.version.sdk"),
    webView: await mobile.evaluate(() => navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1]),
  };
  mobile.setDefaultTimeout(15_000);
  await expect(mobile.getByText("Mac 서버에 연결됨")).toBeVisible({timeout:20_000});
  await hideKeyboard();
  await capture("01-login", mobile);
  chrome = await chromium.launch({channel:"chrome", headless:true});
  const peer = await chrome.newPage({locale:"ko-KR", acceptDownloads:true});
  peer.setDefaultTimeout(20_000);
  await peer.goto(webURL.href);
  const [firstDevice] = await Promise.all([signup(mobile, phoneName, password, invite), signup(peer, webName, password, invite)]);
  assert.ok(firstDevice);
  report("signupBoth");

  await mobile.getByRole("button", {name:"메뉴", exact:true}).click();
  await mobile.getByRole("button", {name:"로그아웃", exact:true}).click();
  const loginTab = mobile.getByRole("group",{name:"계정 시작 방법"}).getByRole("button",{name:"로그인",exact:true});
  await expect(loginTab).toHaveAttribute("aria-pressed", "true");
  const username = mobile.getByLabel("아이디", {exact:true}), pass = mobile.getByLabel("비밀번호", {exact:true});
  const login = mobile.getByRole("button", {name:"로그인", exact:true}).last();
  await expect(mobile.getByRole("heading",{name:"로그인",exact:true})).toBeVisible();
  await expect(username).toHaveValue("");
  await expect(pass).toHaveValue("");
  await expect(pass).toHaveAttribute("type","password");
  await expect(mobile.getByLabel("초대 코드")).toBeHidden();
  await username.fill(phoneName);
  await pass.fill("wrong-" + password);
  await login.click();
  await expect(mobile.locator(".auth-notice")).toHaveText("아이디와 비밀번호를 확인한 뒤 다시 시도해 주세요.");
  await expect(pass).toBeVisible();
  await pass.fill(password);
  await mobile.getByLabel("아이디 기억").check();
  const loggingIn = mobile.waitForResponse(r => r.url().endsWith("/api/auth/login") && r.request().method() === "POST");
  await login.click();
  const loggedIn = await loggingIn;
  assert.ok(loggedIn.ok());
  assert.equal((await loggedIn.json()).device_id, firstDevice);
  await expect(mobile.getByText("온라인", {exact:true})).toBeVisible({timeout:20_000});
  report("wrongPasswordAndReturningDeviceLogin");
  const nav=mobile.getByRole("navigation",{name:"주요 메뉴"});
  await nav.getByRole("button",{name:"프로필",exact:true}).click();
  await expect(mobile.getByRole("button",{name:"프로필 닫기"})).toBeInViewport();
  await device("shell","input","keyevent","KEYCODE_BACK");
  await expect(mobile.getByRole("button",{name:"프로필 닫기"})).toBeHidden();
  await nav.getByRole("button",{name:"커뮤니티",exact:true}).click();
  const community=mobile.getByRole("dialog",{name:"친구, 그룹 및 서버"});
  await expect(community).toBeInViewport();
  await device("shell","input","keyevent","KEYCODE_BACK");
  await expect(community).toBeHidden();
  await expect(nav).toBeInViewport();
  report("inboxProfileCommunityAndSystemBack");

  const search = peer.getByLabel("대화 또는 사용자 검색");
  await search.fill(phoneName);
  await search.press("Enter");
  await peer.locator(".search-results").getByRole("button", {name:new RegExp("@" + phoneName)}).click();
  const row = mobile.locator(".conversation-list").getByRole("button", {name:new RegExp("@" + webName)});
  await expect(row).toBeVisible();
  await hideKeyboard();
  await capture("02-inbox", mobile);
  await row.click();
  await mobile.getByRole("button", {name:"수락", exact:true}).click();
  const [a,b] = await Promise.all([compareCode(mobile), compareCode(peer)]);
  assert.ok(a.code.length >= 30);
  assert.equal(a.code, b.code);
  await Promise.all([confirmCode(a, b.code), confirmCode(b, a.code)]);
  await sendText(mobile,peer,fromPhone);
  await sendText(peer,mobile,fromWeb);
  report("comparedSafetyNumbersAndTextBothDirections");
  await hideKeyboard();
  if (process.env.AKFES_ANDROID_TEST_FOCUS === "community") {
    await device("shell", "input", "keyevent", "KEYCODE_BACK");
    await checkCommunity(mobile, peer);
    return;
  }
  await capture("03-chat", mobile);
  await chatGeometry(mobile, "portraitBounds", false);
  const composer = mobile.getByLabel("메시지", {exact:true});
  let editor;
  await expect.poll(async () => {
    editor = (await nativeNodes()).find(node => node.package === appId && node.class === "android.widget.EditText");
    return Boolean(editor);
  }, {timeout:15_000}).toBe(true);
  await tapNode(editor);
  await expect.poll(async () => /mInputShown=true\b/.test(await device("shell", "dumpsys", "input_method"))).toBe(true);
  await device("shell","input","text","KeyboardCheck");
  await expect(composer).toHaveValue("KeyboardCheck");
  await expect(composer).toBeInViewport({ratio:0.95});
  await expect(mobile.getByRole("button",{name:"메시지 전송",exact:true})).toBeInViewport({ratio:0.95});
  await chatGeometry(mobile, "keyboardBounds", true);
  await hideKeyboard();
  await expect(composer).toHaveValue("KeyboardCheck");
  await composer.fill("");
  report("systemKeyboardAndComposer");
  const previousRotation = await device("shell","wm","user-rotation");
  try {
    await device("shell","wm","user-rotation","lock","1");
    await expect.poll(() => mobile.evaluate(() => innerWidth > innerHeight)).toBe(true);
    await chatGeometry(mobile, "landscapeBounds", false);
    await capture("05-landscape", mobile);
  } finally {
    const locked = previousRotation.match(/lock\s+([0-3])/);
    await device("shell","wm","user-rotation",...(locked ? ["lock",locked[1]] : ["free"]));
  }
  await expect.poll(() => mobile.evaluate(() => innerHeight > innerWidth)).toBe(true);
  await mobile.getByRole("button",{name:"대화에서 검색",exact:true}).click();
  await expect(mobile.getByLabel("이 대화에서 검색")).toBeVisible();
  await hideKeyboard();
  await device("shell", "input", "keyevent", "KEYCODE_BACK");
  await expect(mobile.getByLabel("이 대화에서 검색")).toBeHidden();
  await expect(mobile.getByLabel("메시지",{exact:true})).toBeVisible();
  report("hardwareBackRestoredChat");
  await writeFile(join(state,phoneFile), phoneBytes, {mode:0o600});
  const guestFile = "/sdcard/Download/" + phoneFile;
  await device("push",join(state,phoneFile),guestFile);
  await device("shell","am","broadcast","-a","android.intent.action.MEDIA_SCANNER_SCAN_FILE","-d","file://" + guestFile);
  await mobile.locator("label.file-button").click();
  await usePicker("open");
  await expect(mobile.locator(".selected-file")).toContainText(phoneFile);
  await mobile.getByRole("button",{name:"메시지 전송",exact:true}).click();
  const file = peer.getByRole("button",{name:new RegExp("파일 · " + phoneFile)});
  await expect(file).toBeVisible({timeout:20_000});
  const downloading = peer.waitForEvent("download");
  await file.click();
  const download = await downloading;
  assert.equal(download.suggestedFilename(),phoneFile);
  assert.deepEqual(await readFile(await download.path()),phoneBytes);
  report("androidPickedFileAndWebReceivedExactBytes");

  await peer.locator('input[type=file]').setInputFiles({name:webFile,mimeType:"text/plain",buffer:webBytes});
  await peer.getByRole("button",{name:"메시지 전송",exact:true}).click();
  const incoming = mobile.getByRole("button",{name:new RegExp("파일 · " + webFile)});
  await expect(incoming).toBeVisible({timeout:20_000});
  await incoming.click();
  await usePicker("save");
  let saved;
  await expect.poll(async () => {
    saved = await device("shell","find","/sdcard/Download","/sdcard/Documents","-name",webFile);
    if (!saved || saved.includes("\n")) return false;
    return (await device("shell","wc","-c",saved)).split(/\s+/)[0] === String(webBytes.length);
  }, {timeout:15_000}).toBe(true);
  const restored = join(state,"received-" + webFile);
  await device("pull",saved,restored);
  assert.deepEqual(await readFile(restored),webBytes);
  results.fileByteCounts = { androidToWeb: phoneBytes.length, webToAndroid: webBytes.length };
  report("androidSavedWebDocumentExactBytes");
  await device("shell","input","keyevent","KEYCODE_BACK");
  await expect(row).toBeVisible();
  report("hardwareBackRestoredInbox");
  await capture("04-inbox", mobile);
  await checkCommunity(mobile, peer);
  await mobile.getByRole("button", {name:"메뉴", exact:true}).click();
  await mobile.getByRole("button", {name:"로그아웃", exact:true}).click();
  await expect(loginTab).toHaveAttribute("aria-pressed","true");
  await expect(username).toHaveValue(phoneName);
  await expect(pass).toHaveValue("");
  report("logoutRestoresOnlyRememberedUsername");
}

try {
  await testAndroidUi();
} finally {
  await writeFile(join(state,"android-ui-result.json"), JSON.stringify(results,null,2), {mode:0o600});
  await Promise.allSettled([chrome?.close(), android?.close()]);
  if (forwardedPort) await device("forward","--remove","tcp:" + forwardedPort);
}
