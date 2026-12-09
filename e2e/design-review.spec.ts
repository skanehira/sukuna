import { expect } from "@playwright/test";
import { capture } from "./evidence";
import { original, revised, test } from "./design-review-fixture";

test.use({ viewport: { width: 1440, height: 900 } });

test("設計を差し戻し、設計の会話の続きで直った設計を読む", async ({ page, issue }) => {
  await page.goto(`/issues/${issue}`);
  const design = page.getByRole("region", { name: /\/ 設計$/ });
  await expect(design.getByText(original, { exact: true })).toBeVisible();
  await expect(design.getByRole("listbox")).toBeFocused();
  await capture(page, "差し戻す前の設計レビュー");
  await page.keyboard.press("2");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "差し戻し", exact: true })).toBeFocused();
  await page.keyboard.insertText("E2E-6701 の指摘。期限を変更してください");
  await capture(page, "差し戻しの指摘を書いた入力欄");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  const conversation = page.getByRole("region", { name: /\/ 会話$/ });
  await expect(conversation.getByText(/E2E-6701 の指摘/)).toBeVisible();
  await capture(page, "設計した会話に届いた差し戻し");
  await page.keyboard.press("Control+l");
  await expect(design.getByText(revised, { exact: true })).toBeVisible();
  await expect(design.getByText(/承認して実装へ進める/)).toBeVisible();
  await capture(page, "直し終えた設計レビュー");
});

test("設計書の差分から指示をストックし、確認して設計を承認する", async ({ page, issue }) => {
  await page.goto(`/issues/${issue}`);
  const design = page.getByRole("region", { name: /\/ 設計$/ });
  await expect(design.getByText(original, { exact: true })).toBeVisible();
  await expect(design.getByText("同時に在庫を確保する", { exact: true })).toBeVisible();
  await expect(design.getByRole("listbox")).toBeFocused();
  await capture(page, "方針と設計書の差分");
  await page.keyboard.press("/");
  await page.keyboard.insertText("同時に在庫を確保する");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Shift+V");
  await page.keyboard.press("k");
  await expect(design.locator("[data-visual]")).toHaveCount(2);
  await page.keyboard.press("Space");
  await page.keyboard.press("c");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await page.keyboard.insertText("期限は設定から読んでください");
  await capture(page, "差分の追加行に指示を書く");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeHidden();
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await expect(page.getByText(/送っていない指示が 1 件あります/)).toBeVisible();
  await capture(page, "未送信の指示を添えた承認確認");
  await page.keyboard.press("y");
  await expect(
    page.getByRole("region", { name: /\/ 会話$/ }).getByText("実装待ち", { exact: true }),
  ).toBeVisible();
  await capture(page, "承認して実装待ちになった issue");
});
