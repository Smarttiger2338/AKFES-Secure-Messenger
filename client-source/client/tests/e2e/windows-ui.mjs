// In a disposable Windows user/VM, start the local test server (including its peer web UI).
// node tests/e2e/windows-ui.mjs <local-build.exe> <http://127.0.0.1:1420> <invite-code-file> [evidence-dir] [--native-peer]
// Requires the project's npm dependencies, Edge, and the WebView2 Runtime.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { chromium, expect } from "@playwright/test";
import { signup, compareCode, confirmCode, sendText } from "./messenger-flow.mjs";

async function logout(page, expectedUsername) {
  await page.getByRole("button", {name: "메뉴", exact: true}).click();
  await page.getByRole("button", {name: "로그아웃", exact: true}).click();
  await expect(page.getByRole("heading", {name: "로그인", exact: true})).toBeVisible();
  await expect(page.getByLabel("아이디", {exact: true})).toHaveValue(expectedUsername);
  const password = page.getByLabel("비밀번호", {exact: true});
  await expect(password).toHaveValue("");
  await expect(password).toHaveAttribute("type", "password");
  await expect(page.getByLabel("초대 코드")).toBeHidden();
}

async function exchangeFile(sender, recipient, name, bytes, directory) {
  const [chooser] = await Promise.all([
    sender.waitForEvent("filechooser"),
    sender.locator("label.file-button").click(),
  ]);
  await chooser.setFiles({name, mimeType: "application/octet-stream", buffer: bytes});
  await expect(sender.locator(".selected-file")).toContainText(name);
  await sender.getByRole("button", {name: "메시지 전송", exact: true}).click();
  const received = recipient.getByRole("button", {name: "파일 · " + name});
  const [download] = await Promise.all([
    recipient.waitForEvent("download", {timeout: 30_000}),
    received.click({timeout: 20_000}),
  ]);
  assert.equal(download.suggestedFilename(), name);
  const saved = join(directory, name);
  await download.saveAs(saved);
  const downloaded = await readFile(saved);
  assert.ok(downloaded.equals(bytes), "Downloaded bytes differ for " + name);
  return createHash("sha256").update(downloaded).digest("hex");
}

async function checkComposerHeight(page) {
  const input = page.getByRole("textbox", {name:"메시지", exact:true});
  const measure = () => input.evaluate(el => ({
    height:el.offsetHeight,client:el.clientHeight,scroll:el.scrollHeight,
    max:parseFloat(getComputedStyle(el).maxHeight),overflowY:getComputedStyle(el).overflowY,
  }));
  await expect(input).toHaveValue("");
  await expect.poll(async () => {const m = await measure(); return m.client === m.scroll;}).toBe(true);
  const empty = await measure();
  await input.fill("하나\n둘\n셋");
  await expect.poll(async () => {
    const m = await measure();
    return m.height > empty.height && m.scroll === m.client;
  }).toBe(true);
  const threeLines = await measure();
  await input.fill(Array.from({length:20}, (_,index) => String(index + 1)).join("\n"));
  await expect.poll(async () => {
    const m = await measure();
    return Math.abs(m.height - m.max) <= 1 && m.scroll > m.client && ["auto","scroll"].includes(m.overflowY);
  }).toBe(true);
  const twentyLines = await measure();
  const scrolled = await input.evaluate(el => {el.scrollTop = el.scrollHeight; return el.scrollTop;});
  assert.ok(scrolled > 0,"Expected the long draft to scroll");
  await input.fill("");
  await expect.poll(async () => {
    const m = await measure();
    return m.height === empty.height && m.scroll === m.client;
  }).toBe(true);
  return {empty,threeLines,twentyLines};
}

// Both callers supply actual UI pages. Only runWindows starts and identifies a native host.
export async function checkMessaging(desktop, peer, origin, invite, directory, { nativePeer = false, capture = async () => {}, progress = () => {} } = {}) {
  const suffix = randomBytes(6).toString("hex");
  const localName = "desktop-" + suffix;
  const peerName = "peer-" + suffix;
  const password = "Local-" + randomBytes(16).toString("hex");
  for (const page of [desktop, peer]) {
    page.setDefaultTimeout(20_000);
    // Never submit the disposable invite/password to a build pointed at another API.
    await page.route("**/api/**", route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort("blockedbyclient"));
  }
  if (!nativePeer) await peer.goto(origin);
  progress("Login and signup screens");
  await expect(desktop.getByRole("heading", {name:"로그인", exact:true})).toBeVisible();
  await capture(desktop, "01-login");
  await desktop.getByRole("button", {name:"회원가입", exact:true}).click();
  await capture(desktop, "02-signup");
  progress("Register both users through the UI");
  const [originalDevice] = await Promise.all([
    signup(desktop, localName, password, invite),
    signup(peer, peerName, password, invite),
  ]);
  assert.equal(typeof originalDevice, "string");
  assert.ok(originalDevice.length > 0);
  await expect(desktop.getByText("계정을 만들었습니다.", {exact:true})).toBeVisible();
  const signupNotice = desktop.locator(".toast").filter({hasText:"계정을 만들었습니다."});
  assert.ok(await signupNotice.evaluate(el => el.scrollHeight === el.clientHeight),"Signup notice has a vertical scrollbar");
  await capture(desktop, "03-workspace");
  progress("Logout and reject wrong credentials with the same Korean notice");
  await logout(desktop, "");
  const username = desktop.getByLabel("아이디", {exact: true});
  const pass = desktop.getByLabel("비밀번호", {exact: true});
  const login = desktop.locator("form").getByRole("button", {name: "로그인", exact: true});
  for (const [enteredName,enteredPassword] of [["unknown-" + suffix,password], [localName,"wrong-" + password]]) {
    await username.fill(enteredName);
    await pass.fill(enteredPassword);
    const [denied] = await Promise.all([
      desktop.waitForResponse(r => new URL(r.url()).pathname === "/api/auth/login" && r.request().method() === "POST"),
      login.click(),
    ]);
    assert.equal(denied.status(),401);
    await expect(desktop.locator(".auth-notice")).toHaveText("아이디와 비밀번호를 확인한 뒤 다시 시도해 주세요.");
  }
  await capture(desktop, "04-login-error");
  progress("Log back in and verify the original device");
  await pass.fill(password);
  await desktop.getByLabel("아이디 기억").check();
  const [loggedIn] = await Promise.all([
    desktop.waitForResponse(r => new URL(r.url()).pathname === "/api/auth/login" && r.request().method() === "POST"),
    login.click(),
  ]);
  assert.ok(loggedIn.ok(), "Correct password rejected");
  assert.equal((await loggedIn.json()).device_id, originalDevice);
  await expect(desktop.getByText("온라인", {exact: true})).toBeVisible();
  await expect(desktop.getByText("로그인했습니다.", {exact:true})).toBeVisible();

  progress("Find recipient, accept conversation and verify safety numbers");
  const search = peer.getByLabel("대화 또는 사용자 검색");
  await search.fill(localName);
  await search.press("Enter");
  await peer.locator(".search-results").getByRole("button", {name: new RegExp("@" + localName)}).click();
  await desktop.locator(".conversation-list").getByRole("button", {name: new RegExp("@" + peerName)}).click();
  await desktop.getByRole("button", {name: "수락", exact: true}).click();
  await desktop.bringToFront();
  const left = await compareCode(desktop);
  await peer.bringToFront();
  await expect(peer.locator(".send-blocker")).toContainText("상대 장치 안전번호를 확인해야", {timeout: 20000});
  const right = await compareCode(peer);
  assert.ok(left.code.length >= 30);
  assert.equal(left.code, right.code);
  await confirmCode(right, left.code);
  await desktop.bringToFront();
  await confirmCode(left, right.code);
  progress("Check composer height and scrolling with unsent drafts");
  const composerHeights = await checkComposerHeight(desktop);
  progress("Send and receive messages in both directions");
  await sendText(desktop, peer, "책방에서 두 시에 만나요.");
  await sendText(peer, desktop, "네, 자료를 보내 드릴게요.");

  await capture(desktop, "05-conversation");
  progress("Send and verify file from the first user");
  const outbound = randomBytes(8_209);
  const inbound = Buffer.from("첨부 파일\r\n한글과 이모지 📚\n".repeat(16_000));
  const sentFileSha256 = await exchangeFile(desktop, peer, "자료-" + suffix + ".bin", outbound, directory);
  progress("Send and verify file from the second user");
  const receivedFileSha256 = await exchangeFile(peer, desktop, "모임노트-" + suffix + ".txt", inbound, directory);
  await capture(desktop, "06-files");
  progress("Check logout clears private account fields");
  await logout(desktop, localName);
  await logout(peer, "");
  return {signup: true, returningDevice: true, localizedCredentialErrors: true, logoutPrivacy: true, matchedSafetyNumbers: true, composerHeights,
    bidirectionalText: true, sentFileSha256, receivedFileSha256, sentFileBytes: outbound.length, receivedFileBytes: inbound.length};
}

async function openNative(exe, directory, hosts) {
  const info = {};
  hosts.push(info);
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolveClose => listener.close(resolveClose));
  info.child = spawn(exe, [], {stdio: ["ignore", "ignore", "pipe"], env: {...process.env,
    WEBVIEW2_USER_DATA_FOLDER: directory,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-address=127.0.0.1 --remote-debugging-port=" + port,
  }});
  let startupLog = "";
  function collectStartup(chunk) {
    startupLog = (startupLog + chunk.toString()).slice(-1500);
  }
  info.child.stderr.on("data", collectStartup);
  await once(info.child, "spawn");
  const endpoint = "http://127.0.0.1:" + port;
  const deadline = Date.now() + 90000;
  let reachable = false;
  while (Date.now() < deadline) {
    if (info.child.exitCode !== null || info.child.signalCode !== null) {
      const code = info.child.exitCode;
      const hex = code === null ? "" : " (0x" + (code >>> 0).toString(16) + ")";
      throw new Error("Native app exited before WebView2 connected: " + (code ?? info.child.signalCode) + hex + " " + startupLog);
    }
    try { reachable = (await fetch(endpoint + "/json/version", {signal: AbortSignal.timeout(1200)})).ok; }
    catch { /* WebView2 is still starting. */ }
    if (reachable) break;
    await pause(300);
  }
  if (!reachable) {
    const hasProfile = await access(directory).then(() => true, () => false);
    throw new Error("Native process " + info.child.pid + " did not open WebView2 within 90s; profile created=" + hasProfile + ". " + startupLog);
  }
  info.child.stderr.off("data", collectStartup);
  info.child.stderr.resume();
  info.browser = await chromium.connectOverCDP(endpoint, {timeout: 20000, isLocal: true});
  await expect.poll(() => {
    info.page = info.browser.contexts().flatMap(c => c.pages()).find(page =>
      ["http://tauri.localhost", "https://tauri.localhost"].includes(new URL(page.url()).origin));
    return Boolean(info.page);
  }, {timeout: 20000}).toBe(true);
  assert.ok(await info.page.evaluate(() => typeof window.__TAURI_INTERNALS__?.invoke === "function" && /Windows NT/.test(navigator.userAgent)),
    "Expected a genuine AKFES Windows native WebView2 page");
  return info;
}

async function stopNative({child, browser}) {
  await browser?.close().catch(() => {});
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await Promise.race([exited, pause(5000, undefined, {ref:false})]);
  }
}

async function captureEvidence(page, label, dir) {
  if (!dir || !page || page.isClosed()) return;
  await page.bringToFront();
  await page.evaluate(() => Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve,3000))]));
  const mask = [];
  for (const name of ["비밀번호", "초대 코드"]) {
    const field = page.getByLabel(name, {exact:true});
    if (await field.count() && await field.inputValue()) mask.push(field);
  }
  await page.screenshot({path:join(dir, label + ".png"), mask, timeout:15000});
  const details = await page.evaluate(() => {
    const sections = [".auth-shell",".workspace-welcome",".auth-card",".auth-mode-tabs",".auth-card form",
      ".messenger-shell",".sidebar",".search-box",".conversation-list",".chat-panel",".chat-header",
      ".messages",".composer-area",".composer"];
    const controls = [
      ["username",'.auth-card input[autocomplete="username"]'],
      ["password",'.auth-card input[autocomplete$="password"]'],
      ["invite",'.auth-card input[autocomplete="off"]'],
      ["authSubmit",".auth-card form button:not([type=button])"],
      ["accountMenu","button.account-menu"],["search",".search-box input"],["attach",".composer .file-button"],
      ["compose",'.composer textarea[aria-label="메시지"]'],["send",'.composer button[aria-label="메시지 전송"]'],
    ];
    function geometry(name,element) {
      const box = element.getBoundingClientRect();
      const documentWidth = document.documentElement.clientWidth;
      return {name,box:box.toJSON(),overflowX:Math.max(0,element.scrollWidth-element.clientWidth),
        clippedByViewportX:box.left < -1 || box.right > documentWidth + 1,
        focused:element === document.activeElement};
    }
    function measure(elements) {
      return elements.flatMap(([name,selector]) => {
        const node = document.querySelector(selector);
        return node && node.getClientRects().length ? [geometry(name,node)] : [];
      });
    }
    const html = document.documentElement;
    return {viewport:[innerWidth,innerHeight],devicePixelRatio,pageWidth:html.scrollWidth,pageHeight:html.scrollHeight,
      documentOverflowX:Math.max(0,html.scrollWidth-html.clientWidth),
      headings:[...document.querySelectorAll("h1,h2")].filter(n => n.getClientRects().length).map(n => n.textContent),
      sections:measure(sections.map(selector => [selector,selector])),controls:measure(controls)};
  });
  await writeFile(join(dir, label + ".json"), JSON.stringify(details,null,2));
}

export async function runWindows([exeArg, urlArg, invitePath, evidencePath, peerMode]) {
  assert.ok(exeArg && urlArg && invitePath, "Supply the local EXE, test server URL and invite-code file.");
  assert.equal(process.platform, "win32", "This entry point requires Windows and a genuine WebView2 host.");
  const fixture = new URL(urlArg);
  assert.ok(fixture.href === fixture.origin + "/" && fixture.hostname === "127.0.0.1" && fixture.protocol === "http:",
    "Use the local fixture's loopback origin.");
  const exe = resolve(exeArg);
  assert.ok(basename(exe).toLowerCase().endsWith(".exe"));
  await access(exe);
  const invite = (await readFile(invitePath,"utf8")).trim();
  assert.ok(invite);
  const ready = await fetch(new URL("/health/ready",fixture), {redirect:"error",signal:AbortSignal.timeout(6000)});
  assert.ok(ready.ok, "Local fixture is not ready: HTTP " + ready.status);
  const directory = await mkdtemp(join(tmpdir(),"akfes-windows-ui-"));
  const evidence = evidencePath && resolve(evidencePath);
  const hosts = [];
  const nativePeer = peerMode === "--native-peer";
  assert.ok(peerMode === undefined || nativePeer, "Unknown peer type");
  let peerBrowser, peer;
  const progress = step => console.log("STEP " + step);
  const captureFailures = [];
  async function capture(page,label) {
    try { await captureEvidence(page,label,evidence); }
    catch (error) {
      captureFailures.push(label);
      console.warn("Evidence capture failed at " + label + " (" + error.name + ")");
    }
  }
  try {
    if (evidence) await mkdir(evidence,{recursive:true});
    progress("Launch AKFES Windows application");
    const desktop = await openNative(exe, join(directory,"first"),hosts);
    progress(nativePeer ? "Launch second isolated AKFES Windows instance" : "Launch Edge peer");
    if (nativePeer) {
      peer = (await openNative(exe, join(directory,"second"),hosts)).page;
    } else {
      peerBrowser = await chromium.launch({channel:"msedge"});
      peer = await peerBrowser.newPage();
    }
    const downloads = join(directory,"verified-downloads");
    await mkdir(downloads);
    const checks = await checkMessaging(desktop.page, peer, fixture.origin, invite, downloads, {nativePeer, capture, progress});
    const result = {runtime:"Windows WebView2",peerRuntime:nativePeer ? "Windows WebView2" : "Edge",
      webViewVersion:desktop.browser.version(), ...checks, captureFailures};
    if (evidence) await writeFile(join(evidence,"result.json"),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result,null,2));
    return result;
  } catch (error) {
    await Promise.allSettled([capture(hosts[0]?.page,"error-first"),capture(peer,"error-second")]);
    throw error;
  } finally {
    await Promise.allSettled([peerBrowser?.close(), ...hosts.map(stopNative)]);
    await rm(directory,{recursive:true,force:true,maxRetries:8,retryDelay:250});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runWindows(process.argv.slice(2));
}
