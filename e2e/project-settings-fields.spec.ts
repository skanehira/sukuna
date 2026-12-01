import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { capture } from "./evidence";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

async function moveToConcurrency(page: Page) {
  await page.keyboard.press("/");
  await page.keyboard.insertText("同時");
  await page.keyboard.press("Enter");
}

test("設定の画面で実装の同時実行の行に移って Ctrl+a で 1 増やし、全角の数字を書いて保存する", async ({
  page,
}, testInfo) => {
  const path = testInfo.outputPath("fields-ui");
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["-C", path, "init", "-b", "main"]);
  const registered = await page.request.post("/api/projects", { data: { path } });
  expect(registered.ok()).toBe(true);
  const { project } = (await registered.json()) as { project: { id: string } };
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const saved = () =>
    page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname === `/api/projects/${project.id}`,
    );

  await page.goto(`/settings?project=${encodeURIComponent(project.id)}`);
  const settings = page.getByRole("region", { name: "設定" });
  const concurrency = settings
    .getByRole("option")
    .filter({ has: page.getByText("実装の同時実行", { exact: true }) });
  await expect(concurrency).toContainText("5 件まで");
  await expect(settings.getByRole("listbox")).toBeFocused();
  await moveToConcurrency(page);
  await expect(concurrency).toHaveAttribute("aria-selected", "true");
  await capture(page, "設定の画面で実装の同時実行の行に移った");

  const increment = saved();
  await page.keyboard.press("Control+a");
  await expect(concurrency).toContainText("6 件まで");
  expect((await increment).ok()).toBe(true);
  await capture(page, "Ctrl+a で実装の同時実行を 1 増やした");
  await page.reload();
  await expect(concurrency).toContainText("6 件まで");

  await moveToConcurrency(page);
  await page.keyboard.press("Enter");
  const input = settings.getByRole("textbox", { name: "実装の同時実行" });
  await expect(input).toBeFocused();
  await input.fill("");
  await page.keyboard.insertText("７");
  await capture(page, "実装の同時実行の欄に全角の数字を書いた");
  const written = saved();
  await page.keyboard.press("Enter");
  expect((await written).ok()).toBe(true);
  await page.reload();
  await expect(concurrency).toContainText("7 件まで");
  await capture(page, "再読み込みしても書いた数で出る");
  expect(errors).toEqual([]);
});
