import { expect, test } from "@playwright/test";

test("registration checks fields before opening device keys and retains entries for retry", async ({ page }) => {
  await page.setViewportSize({width: 320, height: 610});
  let attempts = 0;
  await page.route("**/api/auth/register", async route => {
    attempts++;
    const body = route.request().postDataJSON();
    expect(body.username).toBe("join.test");
    expect(body.password).toBe("🌱".repeat(10));
    expect(body.invite_code).toBe("test-invite-code-12345");
    await route.fulfill({
      status: attempts === 1 ? 403 : 429,
      json: {detail: attempts === 1 ? "Registration is not available" : "Too many registration attempts; try again later"},
    });
  });
  await page.goto("/");
  await page.getByRole("button", {name: "회원가입", exact: true}).click();
  const username = page.getByLabel("아이디", {exact: true});
  const password = page.getByLabel("비밀번호", {exact: true});
  const invite = page.getByLabel("초대 코드", {exact: true});
  const submit = page.getByRole("button", {name: "계정 만들기", exact: true});
  await expect(invite).toHaveAccessibleDescription(/운영자에게 받은/);
  await submit.click();
  await expect(username).toBeFocused();
  await expect(username).toBeInViewport();
  await expect(username).toHaveAttribute("aria-invalid", "true");
  await username.fill("한글아이디");
  await expect(username).toHaveAccessibleDescription(/하이픈.*만 사용할/);
  await username.fill(" Join.Test ");
  await password.fill("🌱".repeat(9));
  await submit.click();
  await expect(password).toBeFocused();
  await expect(password).toHaveAccessibleDescription(/길이를 10~128자/);
  await password.fill("한".repeat(86));
  await expect(password).toHaveAccessibleDescription(/256바이트/);
  await password.fill("🌱".repeat(10));
  await invite.fill("test");
  await submit.click();
  await expect(invite).toBeFocused();
  await expect(invite).toBeInViewport();
  await expect(invite).toHaveAccessibleDescription(/코드 전체/);
  expect(attempts).toBe(0);
  expect(await page.evaluate(async () => (await indexedDB.databases()).map(db => db.name))).not.toContain("akfes-web-crypto");
  await invite.fill(" test-invite-code-12345 ");
  await submit.click();
  await expect(page.getByRole("alert")).toContainText("이미 가입했다면 로그인");
  await expect(password).toHaveValue("🌱".repeat(10));
  await expect(invite).toHaveValue(" test-invite-code-12345 ");
  await submit.click();
  await expect(page.getByRole("alert")).toContainText("잠시 기다려야");
  expect(attempts).toBe(2);
  await page.getByRole("group", {name: "계정 시작 방법"}).getByRole("button", {name: "로그인", exact: true}).click();
  await expect(invite).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(username).toHaveValue(" Join.Test ");
  await expect(password).toHaveAttribute("autocomplete", "current-password");
});
