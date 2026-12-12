import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import Database from "better-sqlite3";
import { databasePath } from "./database-path";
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

  const db = new Database(databasePath(process.env.SUKUNA_E2E_HOME!), { fileMustExist: true });
  const workspace = "00000000000000000000000120";
  try {
    db.prepare("INSERT INTO workspaces VALUES (?, '開発ツール', 20)").run(workspace);
    await page.goto("/");
    const initial = page.getByRole("button", { name: "デフォルト" });
    await expect(initial).toBeFocused();
    await initial.press("Enter");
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
    const target = page.getByRole("button", { name: "登録先のワークスペース" });
    await expect(target).toBeFocused();
    await capture(page, "先に登録先のワークスペースを選ぶ");
    await target.press("ArrowDown");
    await expect(initial).toBeFocused();
    await initial.press("j");
    const destination = page.getByRole("button", { name: "開発ツール" });
    await expect(destination).toBeFocused();
    await destination.press("Enter");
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
    await expect(
      page
        .getByRole("button", { name: "ワークスペース", exact: true })
        .filter({ hasText: "開発ツール" }),
    ).toBeVisible();
    await capture(page, "新しいプロジェクトをツリーと設定に表示");
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    db.prepare("DELETE FROM projects WHERE workspace_id=?").run(workspace);
    db.prepare("DELETE FROM workspaces WHERE id=?").run(workspace);
    db.close();
  }
});
