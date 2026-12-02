import assert from "node:assert/strict";
import { expect } from "@playwright/test";

export async function signup(page, username, password, invite) {
  await page.getByRole("button", { name: "회원가입", exact: true }).click();
  await page.getByLabel("아이디", { exact: true }).fill(username);
  await page.getByLabel("비밀번호", { exact: true }).fill(password);
  await page.getByLabel("초대 코드").fill(invite);
  await page.getByLabel("아이디 기억").uncheck();
  const creating = page.waitForResponse(r => r.url().endsWith("/api/auth/register") && r.request().method() === "POST");
  await page.getByRole("button", { name: "계정 만들기", exact: true }).click();
  const response = await creating;
  assert.ok(response.ok(), "Registration returned HTTP " + response.status());
  await expect(page.getByText("온라인", { exact: true })).toBeVisible({ timeout: 25_000 });
  return (await response.json()).device_id;
}
export async function compareCode(page) {
  await page.getByRole("button", { name: /보안 정보/ }).click();
  const information = page.getByRole("dialog", { name:"상대 장치 신원 확인" });
  await information.getByRole("button", { name: "번호 비교하고 이 장치 검증" }).click();
  const comparison = page.getByRole("dialog", { name: "안전번호 확인" });
  return { comparison, information, code:(await comparison.locator("code.safety-number").innerText()).trim() };
}
export async function confirmCode(dialog, counterpart) {
  await dialog.comparison.getByLabel("확인한 안전번호").fill(counterpart);
  await dialog.comparison.getByRole("button", { name:"번호 확인 및 검증" }).click();
  await expect(dialog.comparison).toBeHidden();
  await dialog.information.getByRole("button", { name:"닫기" }).click();
}
export async function sendText(sender, receiver, text) {
  await sender.getByLabel("메시지", { exact:true }).fill(text);
  await sender.getByRole("button", { name:"메시지 전송", exact:true }).click();
  await expect(receiver.locator(".messages").getByText(text, {exact:true})).toBeVisible({timeout:20_000});
}
