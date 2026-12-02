import { createHmac } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { AdminAudit, AdminDevice, AdminUser } from "../../src/types";

const fixtureUrl = process.env.AKFES_TEST_URL;
const password = "AKFES-Admin-E2E-2026!";
// The named fixture uses the same launcher as the owner's stack. Keep both
// the browser identity and all destructive test actions in its isolated port.
const restartDir = process.env.AKFES_ADMIN_RESTART_FIXTURE;
if (restartDir && fixtureUrl !== "http://127.0.0.1:21425") throw new Error("Expected the disposable restart fixture on port 21425");
const owner = restartDir ? JSON.parse(readFileSync(join(restartDir, "owner.json"), "utf8")) as {
  username: string; password: string; user_id: string;
} : undefined;
const adminName = owner?.username ?? process.env.AKFES_ADMIN_TEST_USERNAME?.trim();
const adminPassword = owner?.password ?? password;
const invite = restartDir ? readFileSync(join(restartDir, "invite-code.txt"), "utf8").trim() : process.env.AKFES_ADMIN_TEST_INVITE?.trim();

test.skip(!adminName || !invite || !fixtureUrl, "Requires an isolated local admin fixture with registration and TOTP enabled.");

interface AuthPayload {
  user_id: string;
  device_id: string;
  session_token: string;
  requires_approval: boolean;
}

function authorization(session: AuthPayload) {
  return { Authorization: `Bearer ${session.session_token}` };
}

async function readAdmin(page: Page, session: AuthPayload, path: string) {
  const response = await page.request.get(`/api/admin/${path}`, { headers: authorization(session) });
  expect(response.status()).toBe(200);
  return response.json();
}

function waitForPost(page: Page, path: string) {
  return page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === "POST");
}

async function register(page: Page, username: string) {
  await page.goto("/admin");
  await page.getByRole("button", { name: "회원가입", exact: true }).click();
  await page.getByLabel("아이디", { exact: true }).fill(username);
  await page.getByLabel("비밀번호", { exact: true }).fill(password);
  await page.getByLabel("초대 코드").fill(invite!);
  const registration = waitForPost(page, "/api/auth/register");
  await page.getByRole("button", { name: "계정 만들기" }).click();
  const response = await registration;
  expect(response.ok()).toBe(true);
  return await response.json() as AuthPayload;
}

async function submitLogin(page: Page, username: string, attemptedPassword = password) {
  await page.getByRole("group", { name: "계정 시작 방법" }).getByRole("button", { name: "로그인", exact: true }).click();
  await page.getByLabel("아이디", { exact: true }).fill(username);
  await page.getByLabel("비밀번호", { exact: true }).fill(attemptedPassword);
  const login = waitForPost(page, "/api/auth/login");
  await page.locator("form").getByRole("button", { name: "로그인", exact: true }).click();
  return login;
}

function totp(secret: string, offset = 0, now = Date.now()) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret.replace(/=+$/, "").toUpperCase()]
    .map(value => alphabet.indexOf(value).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map(byte => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000) + offset));
  const digest = createHmac("sha1", key).update(counter).digest();
  return String((digest.readUInt32BE(digest[digest.length - 1] & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

async function freshTotp(secret: string, used: Set<string>) {
  const findCode = () => {
    // The controller accepts a one-step clock skew. Near a step boundary, use
    // the current or next code so the oldest step cannot expire mid-request.
    const now = Date.now();
    const offsets = now % 30_000 < 29_000 ? [-1, 0, 1] : [0, 1];
    return offsets.map(offset => totp(secret, offset, now)).find(code => !used.has(code));
  };
  let code = findCode();
  await expect.poll(() => {
    code = findCode();
    return Boolean(code);
  }, { timeout: 35_000, intervals: [250, 500] }).toBe(true);
  used.add(code!);
  return code!;
}

test("admin login, account and device actions, and audit records on an isolated server", async ({ browser }) => {
  test.skip(Boolean(restartDir) && process.env.AKFES_ADMIN_VERIFY_RESTART === "1", "Fixture is already populated");
  test.setTimeout(130_000);
  const baseUrl = new URL(fixtureUrl!);
  expect(baseUrl.hostname).toBe("127.0.0.1");
  expect(baseUrl.port).not.toBe("1420");
  if (!owner) expect(adminName).toMatch(/^e2e-admin-/);
  const userName = `e2e-user-${Date.now().toString(36)}`;
  const memberContext = await browser.newContext({ baseURL: baseUrl.href });
  const adminContext = await browser.newContext({ baseURL: baseUrl.href });
  const waitingDeviceContext = await browser.newContext({ baseURL: baseUrl.href });
  const deniedLoginContext = await browser.newContext({ baseURL: baseUrl.href });
  try {
    for (const context of [memberContext, adminContext, waitingDeviceContext, deniedLoginContext]) {
      await context.route(/^https?:\/\//, route => new URL(route.request().url()).hostname === "127.0.0.1"
        ? route.continue() : route.abort());
    }
    const memberPage = await memberContext.newPage();
    const deniedStatus = memberPage.waitForResponse(response => response.url().endsWith("/api/admin/status"));
    const member = await register(memberPage, userName);
    const deniedResponse = await deniedStatus;
    expect(deniedResponse.status()).toBe(403);
    await expect(memberPage.getByRole("heading", { name: "관리자 권한 없음" })).toBeVisible();
    const deniedUsers = await memberPage.request.get(new URL("/api/admin/users", deniedResponse.url()).href, {
      headers: authorization(member),
    });
    expect(deniedUsers.status()).toBe(403);
    await memberPage.getByRole("button", { name: "메신저로 돌아가기" }).click();
    await expect(memberPage.getByText("온라인", { exact: true })).toBeVisible();

    const waitingDevicePage = await waitingDeviceContext.newPage();
    await waitingDevicePage.goto("/");
    const waitingLogin = await submitLogin(waitingDevicePage, userName);
    expect(waitingLogin.ok()).toBe(true);
    const waitingDevice = await waitingLogin.json() as AuthPayload;
    expect(waitingDevice.requires_approval).toBe(true);
    expect(waitingDevice.device_id).not.toBe(member.device_id);
    await expect(waitingDevicePage.getByRole("heading", { name: "웹 장치 승인 대기" })).toBeVisible();

    const adminPage = await adminContext.newPage();
    let registeredAdmin: AuthPayload;
    if (owner) {
      await adminPage.goto("/admin");
      const firstLogin = await submitLogin(adminPage, owner.username, adminPassword);
      expect(firstLogin.status()).toBe(200);
      registeredAdmin = await firstLogin.json() as AuthPayload;
      expect(registeredAdmin).toMatchObject({ user_id: owner.user_id, requires_approval: false });
    } else {
      registeredAdmin = await register(adminPage, adminName!);
    }
    const endpoint = (path: string) => new URL(`/api/admin/${path}`, deniedResponse.url()).href;
    const profileEndpoint = new URL("/api/profile/me", deniedResponse.url()).href;
    const deviceStatusEndpoint = new URL("/api/auth/device-status", waitingLogin.url()).href;
    await adminPage.getByRole("button", { name: "메신저로", exact: true }).click();
    await adminPage.getByRole("button", { name: "메뉴", exact: true }).click();
    const logout = waitForPost(adminPage, "/api/auth/logout");
    await adminPage.getByRole("button", { name: "로그아웃", exact: true }).click();
    expect((await logout).status()).toBe(204);
    expect((await adminPage.request.get(endpoint("status"), { headers: authorization(registeredAdmin) })).status()).toBe(401);
    const deniedLoginPage = await deniedLoginContext.newPage();
    await deniedLoginPage.goto("/admin");
    const deniedLogin = await submitLogin(deniedLoginPage, adminName!, `${adminPassword}-Incorrect`);
    expect(deniedLogin.status()).toBe(401);
    await expect(deniedLoginPage.getByRole("status")).toHaveText("아이디와 비밀번호를 확인한 뒤 다시 시도해 주세요.");
    await adminPage.goto("/admin");
    const adminLogin = await submitLogin(adminPage, adminName!, adminPassword);
    expect(adminLogin.ok()).toBe(true);
    const admin = await adminLogin.json() as AuthPayload;
    expect(admin).toMatchObject({ user_id: registeredAdmin.user_id, device_id: registeredAdmin.device_id, requires_approval: false });
    const headers = authorization(admin);

    const adminStatus = await adminPage.request.get(endpoint("status"), { headers });
    expect(adminStatus.ok()).toBe(true);
    expect(await adminStatus.json()).toMatchObject({ is_admin: true, step_up_available: true, totp_setup_available: true });
    const firstPage = await adminPage.request.get(endpoint("users?limit=1&page=1"), { headers });
    expect(firstPage.ok()).toBe(true);
    const first = await firstPage.json();
    expect(first).toMatchObject({ total: 2, has_more: true });
    expect(first.users).toHaveLength(1);
    const secondPage = await adminPage.request.get(endpoint("users?limit=1&page=2"), { headers });
    const second = await secondPage.json();
    expect(second).toMatchObject({ total: 2, has_more: false });
    expect(second.users).toHaveLength(1);
    expect(new Set([first.users[0].user_id, second.users[0].user_id])).toEqual(new Set([admin.user_id, member.user_id]));
    const devicesResponse = await adminPage.request.get(endpoint(`users/${member.user_id}/devices`), { headers });
    expect(devicesResponse.ok()).toBe(true);
    const { devices } = await devicesResponse.json();
    expect(devices).toHaveLength(2);
    expect(Object.keys(devices[0]).sort()).toEqual([
      "approved_at", "created_at", "device_id", "device_name", "last_seen", "revoked_at", "status",
    ]);
    expect(devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ device_id: member.device_id, status: "approved" }),
      expect.objectContaining({ device_id: waitingDevice.device_id, status: "pending" }),
    ]));
    const missingGrant = await adminPage.request.post(endpoint(`users/${member.user_id}/suspension`), {
      headers, data: { suspended: true, reason: "추가 인증 없는 작업은 허용하지 않습니다" },
    });
    expect(missingGrant.status()).toBe(403);

    await expect(adminPage.getByRole("button", { name: "운영 현황", exact: true })).toBeVisible();
    await adminPage.getByRole("button", { name: "관리자 보안", exact: true }).click();
    await adminPage.getByRole("button", { name: "TOTP 설정 시작", exact: true }).click();
    await adminPage.getByLabel("계정 비밀번호", { exact: true }).fill(adminPassword);
    const setupReceived = waitForPost(adminPage, "/api/admin/totp/setup");
    await adminPage.getByRole("button", { name: "QR 코드 만들기", exact: true }).click();
    const setup = await setupReceived;
    expect(setup.ok()).toBe(true);
    const { secret } = await setup.json() as { secret: string };
    // Treat a second open enrollment form as stale once the first succeeds.
    const otherSetup = await adminPage.request.post(endpoint("totp/setup"), { headers, data: { password: adminPassword } });
    expect(otherSetup.ok()).toBe(true);
    const stale = await otherSetup.json() as { setup_id: string; secret: string };
    await adminPage.getByLabel("등록 코드", { exact: true }).fill(totp(secret));
    const totpConfirmed = waitForPost(adminPage, "/api/admin/totp/confirm");
    await adminPage.getByRole("button", { name: "TOTP 설정 완료", exact: true }).click();
    expect((await totpConfirmed).ok()).toBe(true);
    const staleConfirmation = await adminPage.request.post(endpoint("totp/confirm"), {
      headers, data: { setup_id: stale.setup_id, code: totp(stale.secret) },
    });
    expect(staleConfirmation.status()).toBe(409);

    await adminPage.getByRole("button", { name: "사용자", exact: true }).click();
    await adminPage.getByLabel("사용자 검색", { exact: true }).fill(userName);
    await adminPage.getByRole("button", { name: "검색", exact: true }).click();
    await adminPage.getByRole("button", { name: userName }).first().click();
    const detail = adminPage.getByRole("dialog", { name: "사용자 상세" });
    await expect(detail).toBeVisible();
    await detail.getByRole("button", { name: "계정 정지", exact: true }).click();
    const suspensionReason = "관리 화면 종단 테스트에서 정지 처리";
    const reactivationReason = "관리 화면 종단 테스트에서 재활성화 처리";
    const revokeReason = "관리 화면 종단 테스트에서 대기 장치 폐기";
    const bulkRevokeReason = "관리 화면 종단 테스트에서 나머지 장치 폐기";
    await adminPage.getByLabel("작업 사유", { exact: true }).fill(suspensionReason);
    const code = adminPage.getByLabel("인증 코드", { exact: true });
    const codes = new Set([-2, -1, 0, 1, 2].map(offset => totp(secret, offset)));
    let invalidCode = "000000";
    while (codes.has(invalidCode)) invalidCode = (Number(invalidCode) + 1).toString().padStart(6, "0");
    await code.fill(invalidCode);
    const incorrectCode = waitForPost(adminPage, "/api/admin/step-up/totp");
    await adminPage.getByRole("button", { name: "계정 정지 확정", exact: true }).click();
    expect((await incorrectCode).status()).toBe(403);
    await expect(code).toBeVisible();
    await expect(adminPage.getByLabel("작업 사유", { exact: true })).toHaveValue(suspensionReason);

    const usedCodes = new Set<string>();
    async function approveAction(label: string, reason: string, path: string) {
      await adminPage.getByLabel("작업 사유", { exact: true }).fill(reason);
      await code.fill(await freshTotp(secret, usedCodes));
      const action = waitForPost(adminPage, `/api/admin/users/${member.user_id}/${path}`);
      await adminPage.getByRole("button", { name: `${label} 확정`, exact: true }).click();
      const response = await action;
      expect(response.ok()).toBe(true);
      return response.json();
    }

    expect(await approveAction("계정 정지", suspensionReason, "suspension")).toMatchObject({ user_id: member.user_id, suspended: true });
    await expect(memberPage.getByLabel("아이디", { exact: true })).toBeVisible();
    expect((await memberPage.request.get(profileEndpoint, { headers: authorization(member) })).status()).toBe(403);
    const blockedLogin = await submitLogin(memberPage, userName);
    expect(blockedLogin.status()).toBe(403);
    expect(await blockedLogin.json()).toMatchObject({ detail: "Account suspended" });
    const overview = await adminPage.request.get(endpoint("overview"), { headers });
    expect(await overview.json()).toMatchObject({ total_users: 2, active_users: 1, suspended_users: 1 });

    await detail.getByRole("button", { name: "상세 닫기", exact: true }).click();
    await adminPage.getByRole("combobox", { name: /사용자 상태/ }).selectOption("suspended", { timeout: 5_000 });
    const suspendedRow = adminPage.getByRole("row", { name: new RegExp(`${userName}.*정지됨`) });
    await expect(suspendedRow).toBeVisible();
    await suspendedRow.getByRole("button", { name: userName }).click();
    await detail.getByRole("button", { name: "계정 재활성화", exact: true }).click();
    expect(await approveAction("계정 재활성화", reactivationReason, "suspension")).toMatchObject({ user_id: member.user_id, suspended: false });

    // Reactivation permits a new login on the original device, yet the token
    // issued before suspension is still revoked.
    expect((await memberPage.request.get(profileEndpoint, { headers: authorization(member) })).status()).toBe(401);
    const renewedLogin = await submitLogin(memberPage, userName);
    expect(renewedLogin.ok()).toBe(true);
    const renewed = await renewedLogin.json() as AuthPayload;
    expect(renewed).toMatchObject({ user_id: member.user_id, device_id: member.device_id, requires_approval: false });
    await expect(memberPage.getByText("온라인", { exact: true })).toBeVisible();

    await waitingDevicePage.getByRole("button", { name: "승인 후 다시 로그인", exact: true }).click();
    const renewedWaitingLogin = await submitLogin(waitingDevicePage, userName);
    expect(renewedWaitingLogin.status()).toBe(200);
    const renewedWaitingDevice = await renewedWaitingLogin.json() as AuthPayload;
    expect(renewedWaitingDevice).toMatchObject({ user_id: member.user_id, device_id: waitingDevice.device_id, requires_approval: true });

    await detail.getByRole("listitem").filter({ hasText: "승인 대기" }).getByRole("button", { name: /폐기/ }).click();
    await expect(adminPage.getByRole("dialog", { name: "장치 폐기" }).getByText(waitingDevice.device_id, { exact: true })).toBeVisible();
    expect(await approveAction("장치 폐기", revokeReason, `devices/${waitingDevice.device_id}/revoke`)).toEqual({ revoked_count: 1 });
    expect((await waitingDevicePage.request.get(deviceStatusEndpoint, { headers: authorization(renewedWaitingDevice) })).status()).toBe(403);
    expect((await memberPage.request.get(profileEndpoint, { headers: authorization(renewed) })).status()).toBe(200);

    const separateDevices = await adminPage.request.get(endpoint(`users/${member.user_id}/devices`), { headers });
    expect(await separateDevices.json()).toMatchObject({ devices: expect.arrayContaining([
      expect.objectContaining({ device_id: member.device_id, status: "approved" }),
      expect.objectContaining({ device_id: waitingDevice.device_id, status: "revoked" }),
    ]) });

    await detail.getByRole("button", { name: "모든 장치 폐기", exact: true }).click();
    expect(await approveAction("모든 장치 폐기", bulkRevokeReason, "revoke-devices")).toEqual({ revoked_count: 1 });
    await expect(memberPage.getByRole("heading", { name: "로그인", exact: true })).toBeVisible();
    expect((await memberPage.request.get(profileEndpoint, { headers: authorization(renewed) })).status()).toBe(403);
    expect((await adminPage.request.get(endpoint("status"), { headers })).status()).toBe(200);
    await detail.getByRole("button", { name: "상세 닫기", exact: true }).click();

    await adminPage.getByRole("button", { name: "감사 기록", exact: true }).click();
    await adminPage.getByLabel("감사 기록 검색", { exact: true }).fill(revokeReason);
    await adminPage.getByRole("combobox", { name: /감사 결과/ }).selectOption("allowed", { timeout: 5_000 });
    const auditRow = adminPage.getByRole("listitem").filter({ hasText: revokeReason });
    await expect(auditRow.getByText("장치 폐기", { exact: true })).toBeVisible();
    await expect(auditRow.getByText(new RegExp(`@${adminName}`))).toBeVisible();
    await expect(auditRow.getByText("허용됨", { exact: true })).toBeVisible();

    for (const entry of [
      { reason: suspensionReason, action: "admin.user_suspend", targetDevice: null },
      { reason: reactivationReason, action: "admin.user_reactivate", targetDevice: null },
      { reason: revokeReason, action: "admin.user_revoke_device", targetDevice: waitingDevice.device_id },
      { reason: bulkRevokeReason, action: "admin.user_revoke_devices", targetDevice: null },
    ]) {
      const query = new URLSearchParams({ q: entry.reason, result: "allowed" });
      const audit = await adminPage.request.get(endpoint(`audit?${query}`), { headers });
      expect(audit.ok()).toBe(true);
      const { events } = await audit.json();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ action: entry.action, result: "allowed", username: adminName,
        user_id: admin.user_id, device_id: admin.device_id, target_device_id: entry.targetDevice,
        details: expect.stringContaining(`target_user=${member.user_id}`), created_at: expect.any(String) });
    }
    const deniedAudit = await adminPage.request.get(endpoint(`audit?${new URLSearchParams({ q: adminName!, result: "denied" })}`), { headers });
    expect(deniedAudit.ok()).toBe(true);
    expect((await deniedAudit.json()).events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "auth.login", result: "denied", user_id: admin.user_id, details: "invalid_credentials" }),
      expect.objectContaining({ action: "admin.step_up_totp", result: "denied", user_id: admin.user_id, device_id: admin.device_id }),
    ]));
    if (restartDir) {
      const read = (path: string) => readAdmin(adminPage, admin, path);
      const snapshot = {
        users: (await read("users")).users,
        memberDevices: (await read(`users/${member.user_id}/devices`)).devices,
        audit: (await read("audit")).events,
        adminDeviceId: admin.device_id,
        memberName: userName,
        memberId: member.user_id,
        totpSecret: secret,
        usedCodes: [...usedCodes],
        browserState: await adminContext.storageState({ indexedDB: true }),
      };
      writeFileSync(join(restartDir, "admin-before-restart.json"), JSON.stringify(snapshot), { mode: 0o600, flag: "wx" });
    }
  } finally {
    await Promise.all([memberContext.close(), adminContext.close(), waitingDeviceContext.close(), deniedLoginContext.close()]);
  }
});

test("administrator can read the same records after Docker recreation", async ({ browser }) => {
  test.skip(!restartDir || process.env.AKFES_ADMIN_VERIFY_RESTART !== "1", "Requires completed pre-restart fixture and recreated containers");
  const before = JSON.parse(readFileSync(join(restartDir!, "admin-before-restart.json"), "utf8")) as {
    users: AdminUser[]; memberDevices: AdminDevice[]; audit: AdminAudit[]; adminDeviceId: string;
    memberName: string; memberId: string; totpSecret: string; usedCodes: string[];
    browserState: Awaited<ReturnType<BrowserContext["storageState"]>>;
  };
  test.setTimeout(70_000);
  const context = await browser.newContext({ baseURL: fixtureUrl, storageState: before.browserState });
  try {
    const page = await context.newPage();
    await page.goto("/admin");
    const response = await submitLogin(page, owner!.username, adminPassword);
    expect(response.status()).toBe(200);
    const session = await response.json() as AuthPayload;
    expect(session).toMatchObject({ user_id: owner!.user_id, device_id: before.adminDeviceId, requires_approval: false });
    const read = (path: string) => readAdmin(page, session, path);
    expect(await read("status")).toMatchObject({ is_admin: true, totp_enabled: true, step_up_available: true });
    expect((await read("users")).users).toEqual(before.users);
    expect((await read(`users/${before.memberId}/devices`)).devices).toEqual(before.memberDevices);
    expect((await read("audit")).events).toEqual(expect.arrayContaining(before.audit));
    const stepUp = await page.request.post("/api/admin/step-up/totp", {
      headers: authorization(session),
      data: { code: await freshTotp(before.totpSecret, new Set(before.usedCodes)), action: "admin.user_suspend", target_id: before.memberId },
    });
    expect(stepUp.status()).toBe(200);

    await page.getByRole("button", { name: "사용자", exact: true }).click();
    await page.getByRole("button", { name: before.memberName }).first().click();
    const detail = page.getByRole("dialog", { name: "사용자 상세" });
    await expect(detail.getByText("정상", { exact: true })).toBeVisible();
    await expect(detail.getByText("폐기됨", { exact: true })).toHaveCount(2);
    await detail.getByRole("button", { name: "상세 닫기", exact: true }).click();
    await page.getByRole("button", { name: "감사 기록", exact: true }).click();
    await page.getByLabel("감사 기록 검색", { exact: true }).fill("관리 화면 종단 테스트");
    for (const action of ["계정 정지", "계정 재활성화", "장치 폐기", "모든 장치 폐기"]) {
      await expect(page.getByRole("listitem").getByText(action, { exact: true })).toBeVisible();
    }
    console.log(`Verified ${before.users.length} accounts, the original operator device, ${before.memberDevices.length} member devices and all ${before.audit.length} previous audit events.`);
  } finally {
    await context.close();
  }
});
