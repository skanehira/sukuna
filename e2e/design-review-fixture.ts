import { expect, test as base } from "@playwright/test";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { databasePath } from "./database-path";

export const number = 6701;
export const title = "設計レビューの操作";
export const spec = "設計.md";
export const original = "最初の修正方針";
export const revised = "指摘を反映した新しい修正方針";

const git = (path: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      path,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { encoding: "utf8" },
  ).trim();

export const test = base.extend<{ issue: string }>({
  issue: async ({ browserName }, use) => {
    const home = process.env.SUKUNA_E2E_HOME;
    if (!home) throw new Error("E2E のデータディレクトリがありません。");
    const repository = realpathSync(mkdtempSync(join(home, `design-review-${browserName}-`)));
    const project = basename(repository);
    const issue = `${project}-issue`;
    const conversation = `${project}-conversation`;
    const worktree = `${project}-worktree`;
    const path = join(repository, ".claude/worktrees", `design-${number}`);
    const branch = `sukuna/design-${number}`;
    const db = new Database(databasePath(home), { fileMustExist: true });
    db.pragma("foreign_keys = ON");
    try {
      git(repository, "init", "-q", "-b", "main");
      writeFileSync(join(repository, spec), "以前の予約\n");
      git(repository, "add", ".");
      git(repository, "commit", "-qm", "base");
      const baseCommit = git(repository, "rev-parse", "HEAD");
      mkdirSync(join(repository, ".claude/worktrees"), { recursive: true });
      git(repository, "worktree", "add", "-qb", branch, path);
      writeFileSync(join(path, spec), "同時に在庫を確保する\n");
      git(path, "add", ".");
      git(path, "commit", "-qm", "design");
      const headCommit = git(path, "rev-parse", "HEAD");
      const now = Date.now();
      db.transaction(() => {
        db.prepare(
          "INSERT INTO projects (id,name,path,default_branch,auto_stages) VALUES (?, '在庫', ?, 'main', '[]')",
        ).run(project, repository);
        db.prepare(
          "INSERT INTO issues (id,project_id,number,title,state,created_at,updated_at) VALUES (?, ?, ?, ?, 'design_review', ?, ?)",
        ).run(issue, project, number, title, now, now);
        db.prepare(
          "INSERT INTO worktrees (id,project_id,issue_id,path,branch,origin,branch_created) VALUES (?, ?, ?, ?, ?, 'flow', 1)",
        ).run(worktree, project, issue, path, branch);
        db.prepare(
          "INSERT INTO conversations (id,project_id,issue_id,kind,cwd,worktree_id,session_id,title) VALUES (?, ?, ?, 'design', ?, ?, ?, '在庫の設計')",
        ).run(conversation, project, issue, path, worktree, conversation);
        db.prepare(
          "INSERT INTO issue_events (issue_id,seq,type,payload,created_at) VALUES (?, 1, 'design_submitted', ?, ?)",
        ).run(
          issue,
          JSON.stringify({
            policy: original,
            checks: ["期限は 30 分?"],
            branch,
            baseCommit,
            headCommit,
          }),
          now,
        );
      })();
      await use(issue);
    } finally {
      try {
        const approval = db.prepare(
          "SELECT 1 FROM issue_events WHERE issue_id=? AND type='design_approved'",
        );
        if (approval.get(issue)) {
          const settled = db.prepare(
            "SELECT 1 FROM issue_events WHERE issue_id=? AND type IN ('design_reflected','design_reflect_failed')",
          );
          await expect
            .poll(() => Boolean(settled.get(issue)), {
              message: "設計の反映を待つ",
              timeout: 10_000,
            })
            .toBe(true);
        }
        db.transaction(() => {
          db.prepare("DELETE FROM conversations WHERE project_id=?").run(project);
          db.prepare("DELETE FROM worktrees WHERE project_id=?").run(project);
          db.prepare("DELETE FROM issues WHERE project_id=?").run(project);
          db.prepare("DELETE FROM projects WHERE id=?").run(project);
        })();
      } finally {
        db.close();
        rmSync(repository, { recursive: true, force: true });
      }
    }
  },
});
