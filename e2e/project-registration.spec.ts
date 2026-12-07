import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { capture } from "./evidence";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

test("設定から補完のウィンドウで Git リポジトリのパスを入れて登録し、その節とツリーに表示する", async ({
  page,
}, testInfo) => {
  const path = testInfo.outputPath("tools-ui");
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["-C", path, "init", "-b", "main"]);

  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const command = async (value: string) => {
    await page.keyboard.press("Shift+Semicolon");
    const input = page.getByRole("textbox", { name: "コマンド" });
    await input.fill(value);
    await input.press("Enter");
  };

  await page.goto("/");
  await expect(page.getByRole("region", { name: "一覧" })).toBeVisible();
  await command("set");
  const settings = page.getByRole("region", { name: "設定" });
  const register = settings.getByText("プロジェクトを登録する", { exact: true });
  await expect(register).toBeVisible();
  await capture(page, "設定にあるプロジェクトの登録メニュー");

  const lines = settings.locator('[role="option"]');
  const row = (await lines.allTextContents()).findIndex((text) =>
    text.includes("プロジェクトを登録する"),
  );
  await command(String(row + 1));
  await page.keyboard.press("Enter");
  const input = page.getByRole("textbox", { name: "プロジェクトのパス" });
  await expect(input).toBeFocused();
  await page.keyboard.insertText(path.slice(0, -"ui".length));
  const completion = page.getByRole("listbox", { name: "補完の候補の一覧" });
  await expect(completion.getByRole("option", { name: `${path}/` })).toBeVisible();
  await capture(page, "パスを途中まで打つと、補完のウィンドウにリポジトリが並ぶ");
  await page.keyboard.press("Enter");
  await expect(input).toHaveText(`${path}/`);
  await expect(page.getByLabel("補完の候補", { exact: true })).toBeHidden();
  await capture(page, "Enter でリポジトリのパスを入れ、ウィンドウが閉じた");
  await page.keyboard.press("Enter");

  const tree = page.getByRole("region", { name: "sukuna" });
  await expect(tree.getByText("tools-ui", { exact: true })).toBeVisible();
  await expect(settings.getByText("プロジェクト tools-ui", { exact: true })).toBeVisible();
  await expect(settings.getByRole("listbox")).toBeFocused();
  await capture(page, "新しいプロジェクトをツリーと設定に表示");
  expect(errors).toEqual([]);
});
