import { expect, test } from "@playwright/test";
import { capture } from "./evidence";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

test("macOS の入力欄で Ctrl+v を押すと、クリップボードの画像の縮小が番号付きで並び、送ると発言の下に画像が出る", async ({
  page,
  context,
  baseURL,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseURL });
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "platform", { get: () => "MacIntel" });
  });
  await page.goto("/");
  const inbox = page.getByRole("region", { name: "一覧", exact: true });
  await expect(inbox.getByRole("listbox")).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("n");
  const switcher = page.getByRole("region", { name: "会話を始める・切り替える" });
  await expect(switcher.getByText("shop-api で会話を始める", { exact: true })).toBeVisible();
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/conversations\/[^/?]+$/);
  const conversation = page.getByRole("region", { name: /^会話: / });
  await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();

  await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 720;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#2f6fdf";
    context.fillRect(0, 0, 1280, 720);
    context.fillStyle = "#f4b400";
    context.fillRect(320, 180, 640, 360);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((value) => (value ? resolve(value) : reject(new Error("no png"))), "image/png"),
    );
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
  });
  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await page.keyboard.type("この画面を確認して");
  await page.keyboard.press("Control+v");

  const thumbnail = page
    .getByRole("listbox", { name: "貼った画像" })
    .getByRole("option", { name: "画像 1" })
    .getByRole("img", { name: "画像 1" });
  await expect(thumbnail).toBeVisible();
  await expect
    .poll(() => thumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth), {
      timeout: 10_000,
    })
    .toBeGreaterThan(0);
  await capture(page, "Ctrl+v で貼った画像の縮小が番号 1 で並んだ状態");

  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await expect(conversation.locator(".cm-kind-speaker")).toHaveCount(1);
  const sent = conversation.locator(".cm-kind-image").getByRole("img", { name: "画像 1 / 1" });
  await expect(sent).toBeVisible();
  await expect
    .poll(() => sent.evaluate((image: HTMLImageElement) => image.naturalWidth), {
      timeout: 10_000,
    })
    .toBeGreaterThan(0);
  await capture(page, "送った発言の下の画像の並びに画像が出た状態");

  await page.setViewportSize({ width: 520, height: 900 });
  const row = conversation.locator(".cm-line.cm-kind-image");
  const fit = () =>
    row.evaluate((element: HTMLElement) => ({
      overflow: element.scrollWidth - element.clientWidth,
      spare:
        element.clientWidth -
        32 -
        element.querySelector(".cm-image-item")!.getBoundingClientRect().width,
    }));
  await expect.poll(async () => (await fit()).overflow).toBe(0);
  await expect.poll(async () => Math.abs((await fit()).spare)).toBeLessThanOrEqual(1);
  await capture(page, "幅 520px で、送った横長の画像 1 枚が並びに収まった状態");
});
