import { expect, test as base } from "@playwright/test";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { capture } from "./evidence";
import { databasePath } from "./database-path";

const title = "残した worktree を片付ける見積もり";

function git(cwd: string, ...args: string[]) {
  execFileSync("git", [
    "-C",
    cwd,
    "-c",
    "user.name=E2E",
    "-c",
    "user.email=e2e@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    ...args,
  ]);
}

const test = base.extend<{ keptProject: string }>({
  keptProject: async ({ browserName }, use) => {
    const home = process.env.SUKUNA_E2E_HOME;
    if (!home) throw new Error("E2E のデータディレクトリがありません。");
    const cwd = realpathSync(mkdtempSync(join(home, `kept-project-${browserName}-`)));
    const id = basename(cwd);
    const issueId = `${id}-issue`;
    const worktree = join(cwd, ".claude/worktrees/issue-8");
    const db = new Database(databasePath(home), { fileMustExist: true });
    db.pragma("foreign_keys = ON");
    try {
      execFileSync("git", ["init", "-q", "-b", "main", cwd]);
      git(cwd, "commit", "-qm", "initial", "--allow-empty");
      git(cwd, "worktree", "add", "-q", "-b", "issue-8", worktree, "main");
      const at = Date.now();
      db.transaction(() => {
        db.prepare(
          "INSERT INTO projects(id,name,path,default_branch) VALUES (?, 'kept-worktree', ?, 'main')",
        ).run(id, cwd);
        db.prepare(
          "INSERT INTO issues(id,project_id,number,title,state,created_at,updated_at,closed_at) VALUES (?, ?, 8, ?, 'done', ?, ?, ?)",
        ).run(issueId, id, title, at, at, at);
        db.prepare(
          "INSERT INTO worktrees(id,project_id,path,branch,origin,issue_id,branch_created) VALUES (?, ?, ?, 'issue-8', 'flow', ?, 1)",
        ).run(`${id}-worktree`, id, worktree, issueId);
        db.prepare(
          "INSERT INTO issue_events(issue_id,seq,type,payload,created_at) VALUES (?, 1, 'worktree_kept', ?, ?)",
        ).run(issueId, JSON.stringify({ worktreeId: `${id}-worktree` }), at);
      })();
      await use(id);
    } finally {
      try {
        db.prepare("DELETE FROM worktrees WHERE project_id = ?").run(id);
        db.prepare("DELETE FROM issues WHERE project_id = ?").run(id);
        db.prepare("DELETE FROM projects WHERE id = ?").run(id);
      } finally {
        db.close();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  },
});

test.use({ viewport: { width: 1440, height: 900 } });

test("完了の issue の行の dd から残した worktree を消すと、行の状況が「—」になる", async ({
  page,
  keptProject,
}) => {
  await page.goto(`/projects/${keptProject}`);
  const project = page.getByRole("region", { name: "kept-worktree", exact: true });
  const buffer = project.getByRole("textbox", { name: "バッファ", exact: true });
  const row = project.locator(".cm-line").filter({ hasText: `#8 ${title}` });
  await expect(buffer).toBeFocused();
  await expect(row.getByText("worktree を残しました", { exact: false })).toBeVisible();
  await capture(page, "worktree を残した完了の行があるプロジェクトの画面");

  await page.keyboard.press("/");
  await expect(project.locator(".cm-vim-panel input")).toBeFocused();
  await page.keyboard.insertText(title);
  await page.keyboard.press("Enter");
  await expect(buffer).toBeFocused();
  await page.keyboard.press("d");
  await page.keyboard.press("d");
  await expect(page.getByLabel("操作の確認")).toBeVisible();
  await capture(page, "残した worktree を消すかの確認");

  await page.keyboard.press("y");
  await expect(row.getByText("worktree を残しました", { exact: false })).toHaveCount(0);
  await expect(row).toContainText("—");
  await capture(page, "worktree を消したあとの完了の行");
});
