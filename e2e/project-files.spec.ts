import { expect, test as base } from "@playwright/test";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { capture } from "./evidence";
import { databasePath } from "./database-path";

const projectName = "shop-api";
const designLine = "注文の確定は在庫の引き当ての後に行う。";

const test = base.extend<{ fileProject: string }>({
  fileProject: async ({ browserName }, use) => {
    const home = process.env.SUKUNA_E2E_HOME;
    if (!home) throw new Error("E2E のデータディレクトリがありません。");
    const cwd = realpathSync(mkdtempSync(join(home, `project-files-${browserName}-`)));
    const id = basename(cwd);
    const db = new Database(databasePath(home), { fileMustExist: true });
    db.pragma("foreign_keys = ON");
    try {
      execFileSync("git", ["init", "-q", "-b", "main", cwd]);
      mkdirSync(join(cwd, "docs"));
      writeFileSync(join(cwd, "docs/DESIGN.md"), `# 設計\n\n${designLine}\n`);
      db.prepare("INSERT INTO projects(id,name,path,default_branch) VALUES (?, ?, ?, 'main')").run(
        id,
        projectName,
        cwd,
      );
      await use(id);
    } finally {
      try {
        db.prepare("DELETE FROM projects WHERE id = ?").run(id);
      } finally {
        db.close();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  },
});

test.use({ viewport: { width: 1440, height: 900 } });

test("（US-066）プロジェクトの画面でファイルツリーを開いてファイルを選ぶと、そのプロジェクトのディレクトリにあるファイルの内容が読み取り専用で表示される", async ({
  page,
  fileProject,
}) => {
  await page.goto(`/projects/${fileProject}`);
  const board = page.getByRole("region", { name: projectName, exact: true }).getByRole("listbox");
  await board.focus();
  await expect(board).toBeFocused();
  await capture(page, "プロジェクトの画面");

  await page.keyboard.press("Space");
  await page.keyboard.press("e");
  const tree = page.getByRole("region", { name: "ファイル", exact: true });
  await expect(tree.getByRole("listbox")).toBeFocused();
  await expect(tree.getByText(/▸ docs$/)).toBeInViewport();
  await capture(page, "プロジェクトの画面の右にファイルツリーを表示");

  await page.keyboard.press("l");
  await expect(tree.getByText("DESIGN.md", { exact: true })).toBeInViewport();
  await page.keyboard.press("j");
  await expect(tree.locator('[role="option"][aria-selected="true"]')).toHaveText("DESIGN.md");
  await page.keyboard.press("Enter");

  const file = page.getByRole("region", { name: /^docs\/DESIGN\.md\b/ });
  await expect(file.getByRole("textbox", { name: "バッファ", exact: true })).toBeFocused();
  await expect(file.getByText(designLine, { exact: true })).toBeInViewport();
  await expect(tree.getByText("DESIGN.md", { exact: true })).toBeVisible();
  await capture(page, "ツリーから開いたプロジェクトのファイルと右に残ったツリー");
});
