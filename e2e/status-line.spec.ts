import { expect, test } from "@playwright/test";
import { capture } from "./evidence";

test.use({ timezoneId: "Asia/Tokyo" });

test("（US-083）AI の番が終わると、ステータス行の経過時間・料金・コンテキストの使用率が、その番の終わりの値に変わる", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("region", { name: "一覧", exact: true }).getByRole("listbox"),
  ).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("n");
  await expect(page.getByText("shop-api で会話を始める", { exact: true })).toBeVisible();
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/conversations\/[^/?]+$/);
  const conversation = page.getByRole("region", { name: /^会話: / });
  await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await capture(page, "新しい会話を開いた直後のステータス行");

  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await page.keyboard.type("ステータス行を確かめる");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await expect(
    conversation.getByText("ステータス行の値を返します。", { exact: true }),
  ).toBeVisible();

  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  const response = await page.request.get(`/api/conversations/${id}`);
  const { statusLine } = (await response.json()) as { statusLine: { sessionId: string } };
  await expect(page.getByRole("status").filter({ hasText: "sid:" })).toHaveText(
    `NORMAL6m37s | $3.57 | ctx:15% | 7d:78% →12/6 16:00 | Opus 5.5, high, think | sid:${statusLine.sessionId.slice(0, 8)}`,
  );
  await capture(page, "番が終わり、ステータス行が番の終わりの値に変わった状態");
});
