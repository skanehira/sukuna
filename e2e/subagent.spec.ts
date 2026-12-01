import { expect, test } from "@playwright/test";
import { capture } from "./evidence";

test("（US-082）AI がサブエージェントに作業を任せた会話で Space a を押すと右に一覧が開き、行で Enter を押すと依頼・作業・報告が並ぶ", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("region", { name: "一覧", exact: true }).getByRole("listbox"),
  ).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("n");
  const switcher = page.getByRole("region", { name: "会話を始める・切り替える" });
  await expect(switcher.getByText("shop-api で会話を始める", { exact: true })).toBeVisible();
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/conversations\/[^/?]+$/);
  const conversation = page.getByRole("region", { name: /^会話: / });
  await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await page.keyboard.type("決済の期限の扱いをサブエージェントに調べさせて");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  const lines = conversation.locator(".cm-line");
  await expect(lines.filter({ hasText: "期限は 30 日でした。" })).toBeVisible();
  await expect(lines.filter({ hasText: "期限の定数を探します。" })).toHaveCount(0);
  await capture(page, "サブエージェントに任せた会話");

  await page.keyboard.press("Space");
  await page.keyboard.press("a");
  const list = page.getByRole("region", { name: /^サブエージェント: / });
  await expect(list.getByRole("listbox")).toBeFocused();
  await expect(list.getByRole("option")).toHaveCount(1);
  await capture(page, "サブエージェントの一覧");

  await page.keyboard.press("Enter");
  const shown = page.getByRole("region", { name: "サブエージェント: 決済の期限の扱いを調べる" });
  const shownLines = shown.locator(".cm-line");
  await expect(shown.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await expect(shownLines.filter({ hasText: "依頼" }).first()).toBeVisible();
  await expect(shownLines.filter({ hasText: "期限の定数を探します。" })).toBeVisible();
  await expect(shownLines.filter({ hasText: "ツールの実行を表示" })).toBeVisible();
  await expect(shownLines.filter({ hasText: "完了しました" })).toBeVisible();
  await capture(page, "サブエージェントの依頼と作業と報告");

  await page.keyboard.press("Control+h");
  await expect(list.getByRole("listbox")).toBeFocused();
});
