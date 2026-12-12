import { ulid } from "ulid";
import { expect, test as base } from "@playwright/test";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { capture } from "./evidence";
import { databasePath } from "./database-path";

const test = base.extend<{ worktreeProject: string; terminalConversation: string }>({
  terminalConversation: async ({ browserName }, use) => {
    const home = process.env.SUKUNA_E2E_HOME;
    if (!home) throw new Error("E2E のデータディレクトリがありません。");
    const cwd = realpathSync(mkdtempSync(join(home, `terminal-normal-${browserName}-`)));
    const id = ulid();
    const db = new Database(databasePath(home), { fileMustExist: true });
    db.pragma("foreign_keys = ON");
    try {
      execFileSync("git", ["init", "-q", "-b", "main", cwd]);
      db.transaction(() => {
        db.prepare(
          "INSERT INTO projects(id,name,path,default_branch) VALUES (?, ?, ?, 'main')",
        ).run(id, "inventory-normal", cwd);
        db.prepare(
          "INSERT INTO conversations(id,project_id,kind,cwd,title,run_state,last_activity_at) VALUES (?, ?, 'chat', ?, ?, 'idle', ?)",
        ).run(id, id, cwd, "テストの失敗を直す", Date.now());
      })();
      await use(id);
    } finally {
      try {
        db.transaction(() => {
          db.prepare("DELETE FROM stock_items WHERE conversation_id = ?").run(id);
          db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
          db.prepare("DELETE FROM worktrees WHERE project_id = ?").run(id);
          db.prepare("DELETE FROM projects WHERE id = ?").run(id);
        })();
      } finally {
        db.close();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  },
  worktreeProject: async ({ browserName }, use) => {
    const home = process.env.SUKUNA_E2E_HOME;
    if (!home) throw new Error("E2E のデータディレクトリがありません。");
    const cwd = realpathSync(mkdtempSync(join(home, `terminal-project-${browserName}-`)));
    const id = basename(cwd);
    const db = new Database(databasePath(home), { fileMustExist: true });
    db.pragma("foreign_keys = ON");
    try {
      execFileSync("git", ["init", "-q", "-b", "main", cwd]);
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
        "commit",
        "-qm",
        "initial",
        "--allow-empty",
      ]);
      db.prepare("INSERT INTO projects(id,name,path,default_branch) VALUES (?, ?, ?, 'main')").run(
        id,
        "inventory-terminal",
        cwd,
      );
      await use(id);
    } finally {
      try {
        db.prepare("DELETE FROM worktrees WHERE project_id = ?").run(id);
        db.prepare("DELETE FROM projects WHERE id = ?").run(id);
      } finally {
        db.close();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  },
});

test("worktree をキーで作って選び、そのターミナルから出力を読む", async ({
  page,
  worktreeProject,
}) => {
  await page.goto(`/projects/${worktreeProject}`);
  const project = page.getByRole("region", { name: "inventory-terminal", exact: true });
  await expect(project.getByRole("listbox")).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("k");
  const worktrees = page.getByRole("region", { name: "worktree", exact: true });
  const list = worktrees.getByRole("listbox");
  await expect(list).toBeFocused();
  await expect(worktrees.getByText("worktree を作る", { exact: false })).toBeVisible();
  await capture(page, "プロジェクトの worktree の一覧");

  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  const name = page.getByRole("textbox", { name: "worktree の名前", exact: true });
  await expect(name).toBeFocused();
  await page.keyboard.type("try-2");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");

  await expect(
    worktrees.locator('[role="option"][aria-selected="true"]').filter({ hasText: "try-2" }),
  ).toBeVisible();
  await expect(list).toBeFocused();
  await page.keyboard.press("Enter");
  await capture(page, "作成した worktree を選んだ一覧");
  await page.keyboard.press("Space");
  await page.keyboard.press("g");

  const terminal = page.getByRole("region", { name: /^ターミナル/ });
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(terminal.locator(".xterm-rows > div").first()).not.toHaveText("");
  await page.keyboard.type("pwd");
  await page.keyboard.press("Enter");
  await expect(
    terminal.locator(".xterm-rows").getByText(/\.claude\/worktrees\/try-2/),
  ).toBeVisible();
  await capture(page, "worktree のターミナルの出力");
});

test("ターミナルの出力を色のついたまま Normal モードで読み、選んだ語に指示をストックする", async ({
  page,
  terminalConversation,
}) => {
  await page.goto(`/conversations/${terminalConversation}`);
  const conversation = page.getByRole("region", { name: "会話: テストの失敗を直す", exact: true });
  await expect(conversation.getByRole("textbox", { name: "バッファ", exact: true })).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("g");

  const terminal = page.getByRole("region", { name: /^ターミナル/ });
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(terminal.locator(".xterm-rows > div").first()).not.toHaveText("");
  await page.keyboard.type("printf '\\033[31mAssertionError: boom\\033[0m\\nsecond line\\n'");
  await page.keyboard.press("Enter");
  const failure = terminal.locator(".xterm-rows span.xterm-fg-1", { hasText: "AssertionError" });
  await expect(failure).toBeVisible();
  await expect(
    terminal.locator(".xterm-rows").getByText("second line", { exact: true }),
  ).toBeVisible();

  await page.keyboard.press("Control+]");
  const status = page.getByRole("status").first();
  await expect(status).toContainText("NORMAL");
  await expect(failure).toBeVisible();
  await expect(terminal.locator("[data-terminal-cursor]")).toBeVisible();
  await capture(page, "Normal モードに移った色のついた出力");

  for (const key of ["k", "k", "^", "v", "e"]) await page.keyboard.press(key);
  await expect(status).toContainText("VISUAL");
  await capture(page, "v と e で選んだ失敗の語");
  await page.keyboard.press("Space");
  await expect(page.getByLabel("続けて押せるキー", { exact: true })).toBeVisible();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(status).toContainText("VISUAL");
  await page.keyboard.press("c");
  const prompt = page.getByRole("textbox", { name: "指示", exact: true });
  await expect(prompt).toBeFocused();
  await page.keyboard.insertText("この失敗を直して");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await expect(prompt).toBeHidden();

  await page.goBack();
  await expect(conversation.getByRole("textbox", { name: "バッファ", exact: true })).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("l");
  const stock = page.getByRole("region", { name: /^ストック/ });
  await expect(stock.getByText(/ターミナル/)).toBeVisible();
  await expect(stock.getByText("> AssertionError", { exact: true })).toBeVisible();
  await capture(page, "ストックに入ったターミナルの引用");
});

test("ターミナルを開いたまま一覧へ移り、左のツリーのターミナルの行から戻って続きの出力を読む", async ({
  page,
  terminalConversation,
}) => {
  await page.goto(`/conversations/${terminalConversation}`);
  const conversation = page.getByRole("region", { name: "会話: テストの失敗を直す", exact: true });
  await expect(conversation.getByRole("textbox", { name: "バッファ", exact: true })).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("g");

  const terminal = page.getByRole("region", { name: /^ターミナル/ });
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(terminal.locator(".xterm-rows > div").first()).not.toHaveText("");
  await page.keyboard.type("sleep 1; printf '%s%s\\n' tree- back");
  await page.keyboard.press("Enter");
  await expect(terminal.locator(".xterm-rows")).toContainText("sleep 1");
  await capture(page, "ターミナルで少し待ってから印を出すコマンドを実行した");

  await page.keyboard.press("Control+]");
  await page.keyboard.press("Space");
  await page.keyboard.press("h");
  await expect(terminal).toBeHidden();
  const tree = page.getByRole("region", { name: "sukuna", exact: true });
  const row = tree.locator('[role="option"]').filter({ hasText: "ターミナル: main" });
  await expect(row).toHaveCount(1);
  await capture(page, "一覧へ移っても左のツリーにターミナルの行が並ぶ");

  await page.keyboard.press("Control+w");
  await page.keyboard.press("h");
  for (let moves = 0; moves < 100; moves += 1) {
    if ((await row.getAttribute("aria-selected")) === "true") break;
    await page.keyboard.press("j");
  }
  await expect(row).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");

  await expect(
    terminal.locator(".xterm-rows").getByText("tree-back", { exact: true }),
  ).toBeVisible();
  await capture(page, "ツリーの行から戻ったターミナルに続きの出力が出る");
});
