import { expect, test } from "@playwright/test";
import { capture } from "./evidence";
import { conversationStarter } from "./start-conversation";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

test.afterEach(async ({ request }, info) => {
  if (info.status !== info.expectedStatus) {
    await request.put("/api/settings/keymap", { data: { leader: "<Space>", entries: [] } });
  }
});

test("（US-027）設定でプレフィックスと会話のキーを変更し、ヘルプと候補から会話を始める", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") errors.push(message.text());
  });
  const command = async (text: string) => {
    await page.keyboard.press("Shift+Semicolon");
    const input = page.getByRole("textbox", { name: "コマンド" });
    await input.fill(text);
    await input.press("Enter");
  };
  await page.goto("/");
  await expect(page.getByRole("region", { name: "一覧" })).toBeVisible();
  await command("set");
  const settings = page.getByRole("region", { name: "設定", exact: true });
  const open = settings.getByRole("option", { name: /キーの割り当てを開く/ });
  await expect(open).toBeVisible();
  await capture(page, "設定のキーの割り当てを開く前");
  await open.click();
  const keys = page.getByRole("region", { name: "設定 / キーの割り当て" });
  await expect(keys.getByRole("tab", { name: "通常操作", selected: true })).toBeVisible();
  await capture(page, "通常操作の割り当てと共通のプレフィックス");
  const prefix = keys.getByRole("button", { name: "変更", exact: true });
  await prefix.click();
  const recorder = keys.getByRole("group", { name: /のキーを記録$/ });
  const end = keys.getByRole("button", { name: "記録を終了" });
  await expect(recorder).toBeFocused();
  await page.keyboard.press(",");
  await end.click();
  await keys.getByRole("button", { name: "保存", exact: true }).click();
  await expect(keys.getByRole("alertdialog")).toBeVisible();
  await capture(page, "カンマの組み込み操作と重なるため保存を確認");
  await page.keyboard.press("y");
  await expect(prefix).toBeFocused();
  await page.keyboard.press("/");
  const search = keys.getByRole("searchbox");
  await search.fill("会話を始める");
  await search.press("Enter");
  const row = keys.getByRole("button", { name: /^会話を始める/ }).first();
  await expect(row).toBeFocused();
  await capture(page, "カンマに追従した会話の操作を検索");
  await page.keyboard.press("i");
  await expect(keys.getByRole("button", { name: "記録し直す" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(recorder).toBeFocused();
  await page.keyboard.press(",");
  await page.keyboard.press("Shift+N");
  await page.keyboard.press("Escape");
  await expect(end).toBeFocused();
  await page.keyboard.press("Enter");
  await keys.getByRole("button", { name: "割り当てを追加" }).click();
  await expect(recorder).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("Shift+T");
  await capture(page, "会話を始める別の割り当てを記録中");
  await end.click();
  await expect(keys.getByRole("checkbox", { name: "プレフィックスに連動" })).toBeChecked();
  await capture(page, "会話を始める二つの割り当ての打鍵順をプレビュー");
  await keys.getByRole("button", { name: "保存", exact: true }).click();
  await expect(row).toBeFocused();
  await capture(page, "会話を始めるキーを保存した後");
  await page.keyboard.press("-");
  await expect(open).toBeVisible();
  await command("h");
  const help = page.getByRole("region", { name: "ヘルプ" });
  await expect(
    help.getByRole("option").filter({ hasText: "conversation.new" }).filter({ hasText: ", N" }),
  ).toBeVisible();
  await capture(page, "ヘルプに変更したプレフィックスと会話を始めるキーが表示される");
  await command("home");
  await expect(page.getByRole("region", { name: "一覧" })).toBeVisible();
  await page.keyboard.press(",");
  await expect(page.getByLabel("続けて押せるキー").getByText("N", { exact: true })).toBeVisible();
  await capture(page, "一覧でカンマを押し、続けて押せるキーを表示");
  await page.keyboard.press("Shift+N");
  const starter = conversationStarter(page);
  await expect(starter.field).toBeFocused();
  await starter.field.fill("shop-api");
  await expect(starter.candidate("shop-api")).toHaveAttribute("aria-selected", "true");
  await capture(page, "変更したキーで会話を始める画面を開き、プロジェクトを選択");
  await page.keyboard.press("Enter");
  await expect(starter.dialog).toBeFocused();
  await page.keyboard.press("l");
  await page.keyboard.press("Enter");
  const conversation = page.getByRole("region", { name: /^会話: / });
  await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await capture(page, "プロジェクトのディレクトリで会話を開始");
  await command("set");
  await open.click();
  const reset = keys.getByRole("button", { name: "すべて既定に戻す" });
  await reset.click();
  await keys.getByRole("button", { name: "はい (y)" }).click();
  await expect(keys.getByRole("alertdialog")).toBeHidden();
  await expect(reset).toBeDisabled();
  await expect(prefix).toBeEnabled();
  expect(errors).toEqual([]);
});
