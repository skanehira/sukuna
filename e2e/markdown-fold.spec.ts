import { expect, test } from "@playwright/test";
import { capture } from "./evidence";
import { startInProjectDirectory } from "./start-conversation";

test("（US-014）AI の発言の表をクリックで開き Enter で閉じても続きの文が読める", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("region", { name: "一覧", exact: true }).getByRole("listbox"),
  ).toBeFocused();
  await startInProjectDirectory(page, "shop-api");
  const conversation = page.getByRole("region", { name: /^会話: / });
  const buffer = conversation.getByRole("textbox", { name: "バッファ" });
  await expect(buffer).toBeFocused();
  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await page.keyboard.type("更新の結果を表にまとめて");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  const heading = buffer.getByRole("button", { name: "更新の結果" });
  const table = buffer.locator(".cm-file-table-cell").first();
  const after = buffer.locator(".cm-line").filter({ hasText: "次の文" });
  await expect(heading).toBeVisible();
  await expect(table).toBeHidden();
  await expect(after).toBeVisible();
  await capture(page, "AI の発言の見出しとその下の文");
  await heading.click();
  await expect(table).toBeVisible();
  await expect(after).toBeVisible();
  await capture(page, "見出しをクリックして表を開いた状態");
  await page.keyboard.press("Enter");
  await expect(heading).toHaveAttribute("aria-expanded", "false");
  await expect(table).toBeHidden();
  await expect(after).toBeVisible();
  await capture(page, "Enter で表を閉じて続きの文を表示");
});
