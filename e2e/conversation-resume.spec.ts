import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { databasePath } from "./database-path";
import { capture } from "./evidence";

const projectId = "e2e-resume-project";
const ids = {
  initial: "00000000000000000000000112",
  local: "00000000000000000000000113",
  closed: "00000000000000000000000114",
  stillClosed: "00000000000000000000000115",
  other: "00000000000000000000000116",
};
const titles = {
  initial: "いまの作業",
  local: "在庫 API の履歴",
  closed: "支払いの記録",
  stillClosed: "配送の調査",
};

function withDatabase(use: (db: Database.Database, home: string) => void) {
  const home = realpathSync(process.env.SUKUNA_E2E_HOME!);
  const db = new Database(databasePath(home), { fileMustExist: true });
  try {
    db.pragma("foreign_keys = ON");
    db.transaction(() => use(db, home)).immediate();
  } finally {
    db.close();
  }
}

test.beforeAll(() =>
  withDatabase((db, home) => {
    const cwd = join(home, "resume-project");
    mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
    execFileSync(
      "git",
      [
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
      ],
      { cwd },
    );
    db.prepare(
      "INSERT INTO projects (id, name, path, default_branch) VALUES (?, ?, ?, 'main')",
    ).run(projectId, "resume-project", cwd);
    db.prepare(
      "INSERT INTO worktrees (id, project_id, path, branch, origin, removed_at) VALUES (?, ?, ?, ?, 'user', ?)",
    ).run("resume-deleted", projectId, join(home, "resume-deleted-worktree"), "deleted", 1);
    const at = Date.now();
    const chat = db.prepare(
      "INSERT INTO conversations (id, project_id, kind, title, cwd, run_state, last_seq, last_activity_at, closed_at) VALUES (?, ?, 'chat', ?, ?, 'idle', 1, ?, ?)",
    );
    const record = db.prepare(
      "INSERT INTO conversation_events (conversation_id, seq, type, payload, created_at) VALUES (?, 1, 'assistant_text', ?, ?)",
    );
    for (const [id, title, text] of [
      [ids.initial, titles.initial, "いまの方針です。"],
      [ids.local, titles.local, "在庫データの読み方をまとめました。"],
      [ids.closed, titles.closed, "支払いの調査を終えました。"],
    ] as const) {
      chat.run(id, projectId, title, cwd, at, id === ids.closed ? at : null);
      record.run(id, JSON.stringify({ text, parent_tool_use_id: null }), at);
    }
    chat.run(ids.stillClosed, projectId, titles.stillClosed, cwd, at - 60_000, at - 60_000);
    record.run(
      ids.stillClosed,
      JSON.stringify({ text: "配送の調査を終えました。", parent_tool_use_id: null }),
      at - 60_000,
    );
    db.prepare("UPDATE conversations SET last_seq=3 WHERE id=?").run(ids.local);
    const addTool = db.prepare(
      "INSERT INTO conversation_events (conversation_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    addTool.run(
      ids.local,
      2,
      "tool_use",
      JSON.stringify({
        tool_use_id: "inventory",
        name: "Bash",
        input: { command: "inventory-summary" },
        parent_tool_use_id: null,
      }),
      at,
    );
    addTool.run(
      ids.local,
      3,
      "tool_result",
      JSON.stringify({
        tool_use_id: "inventory",
        is_error: false,
        content: "在庫集計の出力",
        truncated: false,
        bytes: Buffer.byteLength("在庫集計の出力"),
      }),
      at,
    );
    chat.run(ids.other, "e2e-shop-api", titles.local, join(home, "shop-api"), at, null);
    record.run(
      ids.other,
      JSON.stringify({ text: "別プロジェクトの履歴です。", parent_tool_use_id: null }),
      at,
    );
  }),
);

test.afterAll(() =>
  withDatabase((db) => {
    db.prepare("DELETE FROM conversations WHERE project_id=? OR id=?").run(projectId, ids.other);
    db.prepare("DELETE FROM cli_session_imports WHERE project_id=?").run(projectId);
    db.prepare("DELETE FROM cli_session_workspaces WHERE project_id=?").run(projectId);
    db.prepare("DELETE FROM worktrees WHERE project_id=?").run(projectId);
    db.prepare("DELETE FROM projects WHERE id=?").run(projectId);
  }),
);

async function resume(page: Page, fromProject: boolean) {
  await page.keyboard.press(":");
  await page.keyboard.insertText("resume");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", {
    name: fromProject ? "会話を探す" : "プロジェクトを選ぶ",
  });
  await expect(dialog.getByRole("combobox")).toBeFocused();
  return dialog;
}

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

test("（US-048）プロジェクトの CLI と Sukuna の履歴を見て会話へ移り、一覧から閉じた会話を再開する", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "warning" || message.type() === "error") errors.push(message.text());
  });
  await page.goto("/conversations/" + ids.initial);
  await expect(
    page
      .getByRole("region", { name: "会話: " + titles.initial })
      .getByRole("textbox", { name: "バッファ" }),
  ).toBeFocused();
  const dialog = await resume(page, true);
  const search = dialog.getByRole("combobox");
  const preview = dialog.getByRole("region", { name: "プレビュー" });
  await expect(dialog.getByRole("option", { name: /Claude Code/ })).toBeVisible();
  await expect(dialog.getByRole("option", { name: /Codex CLI/ })).toBeVisible();
  await expect(dialog.getByRole("option", { name: /Sukuna/ }).first()).toBeVisible();
  await expect(preview.getByRole("textbox", { name: "バッファ" })).toBeVisible();
  await capture(page, "プロジェクトの Sukuna と CLI の会話候補");

  await search.fill("予壁");
  await expect(dialog.getByRole("option", { name: /Claude Code/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(preview.getByText("予約 API の概要を見てください。", { exact: true })).toBeVisible();
  await capture(page, "Claude Code の会話を絞り込み履歴を表示");

  await search.fill("決再試");
  await expect(dialog.getByRole("option", { name: /Codex CLI/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(preview.getByText("再試行のテストを見てください。", { exact: true })).toBeVisible();
  await capture(page, "Codex CLI の会話を絞り込み履歴を表示");
  await dialog.getByRole("button", { name: "Sukuna で開く" }).click();
  const imported = page.getByRole("region", { name: "会話: 決済の再試行テストを整理する" });
  const importedBuffer = imported.getByRole("textbox", { name: "バッファ" });
  await expect(importedBuffer).toBeFocused();
  await expect(importedBuffer.getByText("再試行のテストを見てください。")).toBeVisible();
  await page.keyboard.press("Space");
  await page.keyboard.press("k");
  const worktrees = page.getByRole("region", { name: "worktree", exact: true });
  await expect(worktrees.getByRole("option").filter({ hasText: /chat-\d{8}-\d{4}/ })).toContainText(
    "●",
  );
  await capture(page, "引き継いだ Codex の履歴と新しい worktree を表示");
  await page.keyboard.press("q");
  await expect(importedBuffer).toBeFocused();
  await page.keyboard.press("i");
  await page.keyboard.insertText("新しい作業場所で続きを確認します。");
  await page.keyboard.press("Control+Enter");
  await expect(importedBuffer.getByText("新しい作業場所で続きを確認します。")).toBeVisible();
  await expect(
    importedBuffer.getByText("新しい worktree で続きの指示を受け取りました。"),
  ).toBeVisible();
  await capture(page, "新しい worktree の会話で続きの指示に AI が応答");

  await resume(page, true);
  await search.fill("在履");
  await expect(dialog.getByRole("option", { name: /在庫 API の履歴/ })).toHaveCount(1);
  await expect(
    preview.getByText("在庫データの読み方をまとめました。", { exact: true }),
  ).toBeVisible();
  await preview.getByRole("button", { name: /ツールの実行を表示/ }).click();
  await page.keyboard.press("Tab");
  await expect(preview.getByRole("button", { name: /結果を表示/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(preview.getByText(/在庫集計の出力/)).toBeVisible();
  await capture(page, "題名の離れた文字で探した Sukuna の会話とツール結果");
  await search.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/conversations/${ids.local}$`));

  await page.goto("/");
  const board = page.getByRole("region", { name: "一覧", exact: true });
  const reopeningCard = board.getByText("会話: " + titles.closed, { exact: true });
  const stillClosedCard = board.getByText("会話: " + titles.stillClosed, { exact: true });
  await expect(board.getByRole("listbox")).toBeFocused();
  await expect(reopeningCard).toHaveCount(0);
  await expect(stillClosedCard).toHaveCount(0);
  const projects = await resume(page, false);
  await expect(projects.getByRole("option", { name: "resume-project", exact: true })).toBeVisible();
  await capture(page, "一覧から会話検索を開いた時のプロジェクト候補");
  await projects.getByRole("option", { name: "resume-project", exact: true }).click();
  await search.fill("支記");
  await expect(preview.getByText("支払いの調査を終えました。", { exact: true })).toBeVisible();
  await search.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/conversations/${ids.closed}$`));
  const chat = page.getByRole("region", { name: "会話: " + titles.closed });
  await expect(chat.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  const notice = page.getByRole("status", { name: "メッセージ" });
  await expect(notice).toHaveText(/閉じた会話です/);
  await capture(page, "閉じた会話を開いた状態");

  await page.keyboard.press("i");
  await page.keyboard.insertText("続きの指示を送ります。");
  await page.keyboard.press("Control+Enter");
  await expect(chat.getByText("続きの指示を送ります。", { exact: true })).toBeVisible();
  await expect(notice).toBeVisible();
  await capture(page, "続きの送信を受け付け、会話の再開を知らせる");
  await page.keyboard.press("Space");
  await page.keyboard.press("h");
  await expect(reopeningCard).toBeVisible();
  await expect(stillClosedCard).toHaveCount(0);
  await capture(page, "続きを送って開き直した会話を一覧に表示");
  expect(errors).toEqual([]);
});
