import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { capture } from "./evidence";
import { databasePath } from "./database-path";

const conversationId = "recap-navigation-conversation";
const projectId = "recap-navigation-project";
const title = "予約 API の設計相談";
const plan = "次に在庫の引き当てを検討します。";
const detail = "既存の予約 API に引き当てを追加します。";
const unread = "期限を過ぎた引き当ては解除します。";
const question = "引き当ての期限は何分にしますか?";
const answer = "引き当ての期限は 30 分にしてください。";

let projectPath: string | undefined;

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeAll(() => {
  const home = process.env.SUKUNA_E2E_HOME;
  if (!home) throw new Error("E2E のデータの置き場所がありません");
  const repository = mkdtempSync(join(home, "recap-navigation-"));
  projectPath = repository;

  const db = new Database(databasePath(home), { fileMustExist: true });
  try {
    const now = Date.now();
    db.transaction(() => {
      db.prepare(
        "INSERT INTO projects (id, name, path, default_branch) VALUES (?, ?, ?, 'main')",
      ).run(projectId, "予約管理", repository);
      db.prepare(
        "INSERT INTO conversations (id, project_id, kind, cwd, title, last_seq, last_read_seq, last_activity_at) VALUES (?, ?, 'chat', ?, ?, 6, 3, ?)",
      ).run(conversationId, projectId, repository, title, now);

      const addEvent = db.prepare(
        "INSERT INTO conversation_events (conversation_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)",
      );
      addEvent.run(
        conversationId,
        1,
        "user_message",
        JSON.stringify({ text: "予約 API の方針を相談したい。", images: [], origin: "developer" }),
        now,
      );
      for (const [index, text] of [plan, detail, unread].entries()) {
        addEvent.run(
          conversationId,
          index + 2,
          "assistant_text",
          JSON.stringify({ text, parent_tool_use_id: null }),
          now,
        );
      }

      addEvent.run(
        conversationId,
        5,
        "tool_use",
        JSON.stringify({
          tool_use_id: "ask-developer",
          name: "mcp__sukuna__ask_developer",
          input: { questions: [{ text: question }] },
          parent_tool_use_id: null,
        }),
        now,
      );
      const accepted = "開発者に渡しました。答えは、この会話への発言で届きます";
      addEvent.run(
        conversationId,
        6,
        "tool_result",
        JSON.stringify({
          tool_use_id: "ask-developer",
          is_error: false,
          content: accepted,
          truncated: false,
          bytes: Buffer.byteLength(accepted),
        }),
        now,
      );
      db.prepare(
        "INSERT INTO questions (id, conversation_id, seq, kind, text) VALUES (?, ?, 5, 'text', ?)",
      ).run(`${conversationId}:5:0`, conversationId, question);
    })();
  } finally {
    db.close();
  }
});

test.afterAll(() => {
  const home = process.env.SUKUNA_E2E_HOME;
  if (!home || !projectPath) return;

  const db = new Database(databasePath(home), { fileMustExist: true });
  try {
    db.pragma("foreign_keys = ON");
    db.transaction(() => {
      db.prepare("DELETE FROM conversations WHERE id = ?").run(conversationId);
      db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
    })();
  } finally {
    db.close();
    rmSync(projectPath, { recursive: true, force: true });
  }
});

test("一覧から会話を開き、未読の先頭から直近の質問を選んで本文へ移り、キーだけで回答を送る", async ({
  page,
}) => {
  const keys = page.keyboard;
  const inbox = page.getByRole("region", { name: "一覧", exact: true });
  const conversation = page.getByRole("region", { name: `会話: ${title}`, exact: true });
  const body = conversation.getByRole("textbox", { name: "バッファ", exact: true });
  const cursor = conversation.locator(".cm-line.cm-activeLine");

  await page.goto("/");
  await expect(inbox.getByRole("listbox")).toBeFocused();
  await expect(inbox.getByText(`会話: ${title}`, { exact: true })).toBeVisible();
  await keys.press("/");
  await expect(inbox.page().getByRole("textbox", { name: "検索" })).toBeFocused();
  await keys.insertText(title);
  await keys.press("Enter");
  await expect(
    inbox
      .locator('[role="option"][aria-selected="true"]')
      .getByText(`会話: ${title}`, { exact: true }),
  ).toBeVisible();
  await capture(page, "一覧で未読の会話を選択");
  await keys.press("Enter");

  const recent = page.getByRole("region", { name: "直近", exact: true });
  await expect(body).toBeFocused();
  await expect(cursor).toHaveText(unread);
  await expect(cursor).toBeInViewport();
  await expect(conversation.getByText("ここから未読", { exact: true })).toBeInViewport();
  await expect(recent.getByText(question, { exact: true })).toBeVisible();
  await capture(page, "未読の先頭と右ウィンドウの質問");
  await keys.press("Control+w");
  await keys.press("l");
  await expect(recent.getByRole("listbox")).toBeFocused();
  await keys.press("Enter");
  await expect(body).toBeFocused();
  await expect(cursor).toHaveText(question);
  await expect(cursor).toBeInViewport();
  await capture(page, "本文の質問の行にジャンプ");

  await keys.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await keys.type(answer);
  await keys.press("Escape");
  await keys.press("Enter");
  await expect(conversation.getByText(answer, { exact: true })).toBeInViewport();
  await capture(page, "送った回答が会話に表示された状態");
});
