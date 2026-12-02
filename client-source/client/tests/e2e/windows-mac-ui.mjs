import assert from "node:assert/strict";
import {createHash,randomBytes} from "node:crypto";
import {mkdir,readFile,rename,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {setTimeout as pause} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {chromium,expect} from "@playwright/test";
import {signup,compareCode,confirmCode} from "./messenger-flow.mjs";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const messageText = (role,marker) => (role === "mac" ? "맥에서 보낸 메시지 " : "윈도우에서 보낸 답장 ") + marker;

async function openLogin(page,role,origin) {
  const target = new URL(origin);
  assert.equal(target.origin,origin);
  assert.ok(["localhost","127.0.0.1"].includes(target.hostname));
  page.setDefaultTimeout(30_000);
  await page.route("**/api/**",route => new URL(route.request().url()).origin === target.origin ? route.continue() : route.abort("blockedbyclient"));
  if (role === "mac") await page.goto(origin);
  await expect(page.getByRole("heading",{name:"로그인",exact:true})).toBeVisible({timeout:30000});
  const runtime = await page.evaluate(() => ({
    native:typeof window.__TAURI_INTERNALS__?.invoke === "function",
    platform:navigator.platform,userAgent:navigator.userAgent,origin:location.origin,
  }));
  if (role === "mac") {
    assert.equal(runtime.native,false);
    assert.match(runtime.platform,/Mac/);
    assert.equal(runtime.origin,origin);
  } else {
    assert.equal(runtime.native,true);
    assert.match(runtime.userAgent,/Windows NT/);
    assert.ok(["http://tauri.localhost","https://tauri.localhost"].includes(runtime.origin));
  }
  return runtime;
}

function fixture(role,marker) {
  if (role === "mac") {
    const bytes = Buffer.alloc(8_209);
    const seed = Buffer.from(sha256("mac-file-" + marker),"hex");
    for (let i=0;i<bytes.length;i++) bytes[i] = (seed[i % seed.length] + i) & 255;
    return {name:"맥에서-보낸-자료-" + marker + ".bin",mime:"application/octet-stream",bytes};
  }
  const line = Buffer.from("Windows에서 보낸 한글 메모 📚 " + marker + "\r\n");
  return {name:"윈도우에서-보낸-메모-" + marker + ".txt",mime:"text/plain",bytes:Buffer.from(line.toString("utf8").repeat(12_000))};
}

async function writeSignal(dir,name,value) {
  const temp = join(dir,name + "-" + randomBytes(5).toString("hex") + ".tmp");
  const final = join(dir,name + ".json");
  await writeFile(temp,JSON.stringify(value),{flag:"wx"});
  await rename(temp,final);
}

async function readSignal(dir,name) {
  try { return JSON.parse(await readFile(join(dir,name + ".json"),"utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function downloadFixture(page,source,marker,directory) {
  const f = fixture(source,marker);
  const [download,response] = await Promise.all([
    page.waitForEvent("download",{timeout:45000}),
    page.waitForResponse(r => /^\/api\/files\/[^/]+$/.test(new URL(r.url()).pathname) && r.request().method() === "GET"),
    page.locator(".messages").getByRole("button",{name:"파일 · "+f.name}).click(),
  ]);
  assert.ok(response.ok(),"Encrypted attachment returned HTTP " + response.status());
  assert.equal(download.suggestedFilename(),f.name);
  const path = join(directory,f.name);
  await download.saveAs(path);
  const bytes = await readFile(path);
  assert.ok(bytes.equals(f.bytes),"Downloaded file differs from the source fixture");
  return {sha256:sha256(bytes),bytes:bytes.length};
}

export async function runPeer(page,{role,origin,invite,syncDir,directory,runId="r1",onRegistered}) {
  assert.ok(["mac","windows"].includes(role));
  assert.match(runId,/^[a-zA-Z0-9_-]{1,36}$/);
  const other = role === "mac" ? "windows" : "mac";
  const dir = join(syncDir,runId);
  await mkdir(dir,{recursive:true});
  await mkdir(directory,{recursive:true});
  const signal = (name,value=true) => writeSignal(dir,role + "-" + name,value);
  let stage = "startup";
  let password = "";
  function progress(step) { stage = step; console.log("STEP " + role + ": " + step); }
  async function wait(name) {
    const peerStartup = ["started","registered","marker"].includes(name);
    const deadline = Date.now() + (peerStartup ? 720_000 : 240_000);
    while (Date.now()<deadline) {
      const failure = await readSignal(dir,other + "-failed");
      if (failure) throw new Error(other + " failed at " + failure.stage);
      const response = await readSignal(dir,other + "-" + name);
      if (response !== null) return response;
      await pause(240);
    }
    throw new Error("Peer did not reach " + name);
  }
  try {
    // Each attempt has a fresh signal directory. Only public safety numbers and synthetic test markers cross hosts.
    assert.equal(await readSignal(dir,role+"-started"),null,"Choose a fresh runId for a rerun");
    await signal("started");
    progress("verify native or browser environment");
    const runtime = await openLogin(page,role,origin);
    const marker = role === "mac" ? randomBytes(6).toString("hex") : await wait("marker");
    assert.match(marker,/^[a-f0-9]{12}$/);
    if (role === "mac") {
      await signal("marker",marker);
      await wait("started");
    }
    const username = "qa-" + role + "-" + marker;
    const counterpart = "qa-" + other + "-" + marker;
    password = "Local-" + randomBytes(18).toString("hex");
    progress("register through the app");
    const deviceId = await signup(page,username,password,invite);
    assert.ok(typeof deviceId === "string" && deviceId.length);
    if (onRegistered) await onRegistered({username,password,marker,deviceId,runId});
    await signal("registered");
    await wait("registered");
    progress("open and accept a direct conversation");
    if (role === "mac") {
      const lookup = page.getByLabel("대화 또는 사용자 검색");
      await lookup.fill(counterpart);
      await lookup.press("Enter");
      await page.locator(".search-results").getByRole("button",{name:new RegExp("@"+counterpart)}).click();
      await signal("requested");
      await wait("accepted");
    } else {
      await wait("requested");
      await page.locator(".conversation-list").getByRole("button",{name:new RegExp("@"+counterpart)}).click();
      await page.getByRole("button",{name:"수락",exact:true}).click();
      await signal("accepted");
    }
    progress("compare both device safety numbers");
    const info = await compareCode(page);
    assert.ok(info.code.length>=30);
    await signal("safety",info.code);
    const peerCode = await wait("safety");
    assert.equal(info.code,peerCode);
    await confirmCode(info,peerCode);
    await signal("trusted");
    await wait("trusted");
    async function sendTextAndFile() {
      const f = fixture(role,marker);
      await page.getByRole("textbox",{name:"메시지",exact:true}).fill(messageText(role,marker));
      await page.getByRole("button",{name:"메시지 전송",exact:true}).click();
      await expect(page.locator(".messages").getByText(messageText(role,marker),{exact:true})).toBeVisible();
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"),page.locator("label.file-button").click()]);
      await chooser.setFiles({name:f.name,mimeType:f.mime,buffer:f.bytes});
      await expect(page.locator(".selected-file")).toContainText(f.name);
      await page.getByRole("button",{name:"메시지 전송",exact:true}).click();
      await expect(page.locator(".messages").getByRole("button",{name:"파일 · "+f.name})).toBeVisible();
      await signal("sent");
      const digest = await wait("received");
      assert.equal(digest.sha256,sha256(f.bytes));
      assert.equal(digest.bytes,f.bytes.length);
      return digest;
    }
    async function receiveTextAndFile() {
      await wait("sent");
      await expect(page.locator(".messages").getByText(messageText(other,marker),{exact:true})).toBeVisible();
      const digest = await downloadFixture(page,other,marker,directory);
      await signal("received",digest);
      return digest;
    }
    let sent,received;
    if (role === "mac") {
      progress("send Mac message and file"); sent = await sendTextAndFile();
      progress("receive Windows reply and verify its download"); received = await receiveTextAndFile();
    } else {
      progress("receive Mac message and verify its download"); received = await receiveTextAndFile();
      progress("send Windows reply and file"); sent = await sendTextAndFile();
    }
    await page.bringToFront();
    await page.screenshot({path:join(directory,role+"-conversation.png"),timeout:15000});
    const result = {role,runId,runtime,signup:true,matchedSafetyNumbers:true,bidirectionalText:true,sent,received};
    await writeFile(join(directory,role+"-result.json"),JSON.stringify(result,null,2));
    await signal("complete");
    await wait("complete");
    progress("complete");
    return result;
  } catch (error) {
    await signal("failed",{stage}).catch(()=>{});
    let message = String(error.message);
    for (const sensitive of [invite,password]) if (sensitive) message=message.replaceAll(sensitive,"[redacted]");
    throw new Error(stage + ": " + message);
  }
}

export async function resumePeer(page,{role,origin,credentials,directory}) {
  assert.ok(["mac","windows"].includes(role));
  const {username,password,marker,deviceId,runId} = credentials;
  assert.match(marker,/^[a-f0-9]{12}$/);
  assert.ok(username === "qa-" + role + "-" + marker && password && deviceId);
  await mkdir(directory,{recursive:true});
  const runtime = await openLogin(page,role,origin);
  const other = role === "mac" ? "windows" : "mac";
  try {
    await page.getByLabel("아이디",{exact:true}).fill(username);
    await page.getByLabel("비밀번호",{exact:true}).fill(password);
    const [login] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === "/api/auth/login" && r.request().method() === "POST"),
      page.locator("form").getByRole("button",{name:"로그인",exact:true}).click(),
    ]);
    assert.ok(login.ok(),"Returning login returned HTTP " + login.status());
    const account = await login.json();
    assert.equal(account.device_id,deviceId,"Expected the original registered device");
    assert.equal(account.username,username);
    await expect(page.getByText("온라인",{exact:true})).toBeVisible({timeout:30000});
    console.log("STEP " + role + ": logged back into the original device");
    const peerName = "qa-" + other + "-" + marker;
    await page.locator(".conversation-list").getByRole("button",{name:new RegExp("@"+peerName)}).click();
    await expect(page.locator("button.security-summary.verified")).toBeVisible({timeout:30000});
    const downloads = {};
    for (const source of ["mac","windows"]) {
      await expect(page.locator(".messages").getByText(messageText(source,marker),{exact:true})).toBeVisible();
      downloads[source] = await downloadFixture(page,source,marker,directory);
    }
    await page.screenshot({path:join(directory,role+"-reopened.png"),timeout:15000});
    const result = {role,runId,runtime,normalLogin:true,sameDevice:true,trustPreserved:true,readExistingMessages:2,downloads};
    await writeFile(join(directory,role+"-reopened.json"),JSON.stringify(result,null,2));
    return result;
  } catch (error) {
    throw new Error(String(error.message).replaceAll(password,"[redacted]"));
  }
}

async function runMac([origin,invitePath,syncDir,directory,runId]) {
  assert.equal(process.platform,"darwin");
  assert.ok(origin && invitePath && syncDir && directory);
  const invite = (await readFile(invitePath,"utf8")).trim();
  assert.ok(invite);
  const browser = await chromium.launch({channel:"chrome",headless:false,args:["--mute-audio"]});
  try {
    const page = await browser.newPage({locale:"ko-KR",acceptDownloads:true,viewport:{width:1130,height:760}});
    const result = await runPeer(page,{role:"mac",origin,invite,syncDir,directory,runId});
    console.log(JSON.stringify(result,null,2));
  } finally { await browser.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runMac(process.argv.slice(2));
