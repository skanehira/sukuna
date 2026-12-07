import { expect, test } from "@playwright/test";
import { capture } from "./evidence";
import { startInProjectDirectory } from "./start-conversation";

test.use({ viewport: { width: 1000, height: 900 } });

test("（US-014）AI の発言に、ローカルの画像のファイルを絶対パスで指す画像の記法があると、その行の下に画像が表示される", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("region", { name: "一覧", exact: true }).getByRole("listbox"),
  ).toBeFocused();
  await startInProjectDirectory(page, "shop-api");
  await expect(page).toHaveURL(/\/conversations\/[^/?]+$/);
  const conversation = page.getByRole("region", { name: /^会話: / });
  await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await page.keyboard.type("撮った画面を Markdown で報告して");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");

  const image = conversation.locator(".cm-md-images").getByRole("img", { name: "変更後の画面" });
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth), {
      timeout: 10_000,
    })
    .toBeGreaterThan(0);
  await capture(page, "AI の発言の画像の記法の行の下に、ローカルの画像が出た状態");
});
