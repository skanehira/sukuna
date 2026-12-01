import { expect, test, type Locator } from "@playwright/test";
import { capture } from "./evidence";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

async function shownImage(dialog: Locator, name: string): Promise<string> {
  await expect(dialog).toHaveAccessibleName(name);
  const image = dialog.getByRole("img", { name });
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth), {
      timeout: 10_000,
    })
    .toBeGreaterThan(0);
  return (await image.getAttribute("src")) ?? "";
}

test("（US-014）画像が 3 枚あるツールの結果で 1 枚目の画像の行の Enter を押すと、モーダルに「画像 1 / 3」が出る。Ctrl+n で 2 枚目、3 枚目に替わり、3 枚目ではそれ以上替わらず、Ctrl+p で 2 枚目に戻る。Esc で閉じると、Enter を押した行にカーソルが残る", async ({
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
  await page.keyboard.type("画面のスクリーンショットを 3 枚撮って");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");

  const lines = conversation.locator(".cm-line");
  await expect(lines.filter({ hasText: "ツールの実行を表示 (1 件)" })).toBeVisible();
  await page.keyboard.press("/");
  await page.keyboard.type("ツールの実行を表示");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(lines.filter({ hasText: "結果を表示 (1 行・画像 3 件)" })).toBeVisible();
  await page.keyboard.press("/");
  await page.keyboard.type("結果を表示");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  const first = lines.filter({ hasText: "画像 1 / 3 (Enter で開く)" });
  await expect(first).toBeVisible();
  await page.keyboard.press("/");
  await page.keyboard.type("Enter で開く");
  await page.keyboard.press("Enter");
  const cursor = conversation.locator(".cm-line.cm-activeLine");
  await expect(cursor).toHaveText(/画像 1 \/ 3 \(Enter で開く\)$/);

  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  const one = await shownImage(dialog, "画像 1 / 3");
  await capture(page, "1 枚目の画像の行の Enter でモーダルに 1 枚目が出た状態");

  await page.keyboard.press("Control+n");
  const two = await shownImage(dialog, "画像 2 / 3");
  await expect(cursor).toHaveText(/画像 1 \/ 3 \(Enter で開く\)$/);
  await page.keyboard.press("Control+n");
  const three = await shownImage(dialog, "画像 3 / 3");
  await capture(page, "Ctrl+n で 3 枚目に替わった状態");
  await page.keyboard.press("Control+n");
  await expect(dialog).toHaveAccessibleName("画像 3 / 3");
  await page.keyboard.press("Control+p");
  const back = await shownImage(dialog, "画像 2 / 3");
  await expect(cursor).toHaveText(/画像 1 \/ 3 \(Enter で開く\)$/);
  expect({ distinct: new Set([one, two, three]).size, back }).toEqual({ distinct: 3, back: two });

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(cursor).toHaveText(/画像 1 \/ 3 \(Enter で開く\)$/);
  await capture(page, "Esc でモーダルを閉じ、Enter を押した行にカーソルが残った状態");
});
