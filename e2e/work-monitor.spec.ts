import { expect, test } from "@playwright/test";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capture } from "./evidence";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

test("キーだけで作業中の会話を見て、タイムラインを開き、AI を止める", async ({ page }) => {
  const home = process.env.SUKUNA_E2E_HOME!;
  writeFileSync(join(home, "shop-api", "monitor-notes.md"), "CSV の検証手順");
  const started = await page.request.post(
    "/api/conversations/00000000000000000000000101/messages",
    {
      data: {
        text: "タイムラインの作業を始める",
        images: [],
        mode: "send",
        clientMessageId: "e2e-timeline-start",
      },
    },
  );
  expect(started.ok()).toBe(true);
  await page.goto("/conversations/00000000000000000000000101");
  const conversation = page.getByRole("region", { name: /^会話: / });
  const working = page.getByRole("status").getByLabel("作業中の状況");
  await expect(working).toBeVisible();
  await expect(conversation.getByRole("textbox")).toBeFocused();
  await capture(page, "作業中の会話");

  await page.keyboard.press("Space");
  await page.keyboard.press("t");
  const timeline = page.getByRole("region", { name: "タイムライン", exact: true });
  await expect(timeline.getByRole("listbox")).toBeFocused();
  await expect(timeline.getByText("報告 (3 分ごと)", { exact: true })).toBeVisible();
  await capture(page, "タイムラインを開いた状態");

  const row = timeline.locator('[role="option"][aria-selected="true"]');
  for (let attempt = 0; attempt < 10; attempt++) {
    if ((await row.textContent())?.includes("CSV の書き出し")) break;
    await page.keyboard.press("j");
  }
  await expect(row).toContainText("CSV の書き出し");
  await page.keyboard.press("Enter");
  const details = page.getByRole("region", { name: "タスクの詳細", exact: true });
  await expect(details.getByRole("listbox")).toBeFocused();
  await capture(page, "タスクの詳細を開いた状態");
  await page.keyboard.press("Control+h");
  await expect(timeline.getByRole("listbox")).toBeFocused();

  await page.keyboard.press("Space");
  await page.keyboard.press("e");
  const files = page.getByRole("region", { name: "ファイル", exact: true });
  await expect(files.getByRole("listbox")).toBeFocused();
  await expect(files.getByText("monitor-notes.md", { exact: false })).toBeVisible();
  const fileRow = files.locator('[role="option"][aria-selected="true"]');
  for (let attempt = 0; attempt < 20; attempt++) {
    if ((await fileRow.textContent())?.includes("monitor-notes.md")) break;
    await page.keyboard.press("j");
  }
  await expect(fileRow).toContainText("monitor-notes.md");
  await page.keyboard.press("Enter");
  const file = page.getByRole("region", { name: /^monitor-notes\.md / });
  await expect(file.getByText("CSV の検証手順")).toBeVisible();
  await page.keyboard.press("Control+w");
  await page.keyboard.press("l");
  await expect(files.getByRole("listbox")).toBeFocused();
  await page.reload();
  await expect(files.getByRole("listbox")).toBeFocused();
  await page.keyboard.press("Control+h");
  await expect(timeline.getByRole("listbox")).toBeFocused();
  const update1 = timeline.getByText(/書き出しの形式を検証/);
  await expect(update1).toHaveCount(0);
  writeFileSync(join(home, "shop-api", ".monitor-plan-1"), "");
  await expect(update1).toBeVisible();
  await page.reload();
  await expect(timeline.getByRole("listbox")).toBeFocused();
  await expect(timeline.getByText(/書き出しの形式を検証/)).toBeVisible();
  const update2 = timeline.getByText(/書き出し結果を再確認/);
  await expect(update2).toHaveCount(0);
  writeFileSync(join(home, "shop-api", ".monitor-plan-2"), "");
  await expect(update2).toBeVisible();
  await capture(page, "ファイルを開いたまま更新した計画");

  await page.keyboard.press("Control+w");
  await page.keyboard.press("h");
  await expect(file.getByRole("textbox")).toBeFocused();
  await page.keyboard.press("-");
  await expect(conversation.getByRole("textbox")).toBeFocused();
  const update3 = timeline.getByText(/会話に戻って検証/);
  await expect(update3).toHaveCount(0);
  writeFileSync(join(home, "shop-api", ".monitor-plan-3"), "");
  await expect(update3).toBeVisible();
  await page.keyboard.press("Control+w");
  await page.keyboard.press("l");
  await expect(timeline.getByRole("listbox")).toBeFocused();

  await page.goForward();
  await expect(file.getByText("CSV の検証手順")).toBeVisible();
  await expect(timeline.getByRole("listbox")).toBeFocused();
  unlinkSync(join(home, "shop-api", "monitor-notes.md"));
  await page.reload();
  await expect(timeline).toHaveCount(0);
  await expect(file.getByRole("textbox")).toBeFocused();
  await capture(page, "削除されたファイルの表示で主に戻った状態");
  await page.keyboard.press("-");
  await expect(conversation.getByRole("textbox")).toBeFocused();
  await page.keyboard.press("Control+w");
  await page.keyboard.press("l");
  await expect(timeline.getByRole("listbox")).toBeFocused();

  const stopped = page.waitForResponse(
    (response) =>
      response.url().endsWith("/conversations/00000000000000000000000101/stop") &&
      response.request().method() === "POST",
  );
  await page.keyboard.press("Space");
  await page.keyboard.press("x");
  await stopped;
  await expect(working).toHaveCount(0);
  await expect(timeline).toBeVisible();
  await capture(page, "AI を止めて指示待ちになった会話");
});
