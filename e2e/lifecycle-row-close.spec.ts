import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";
import { capture } from "./evidence";
import { databasePath } from "./database-path";

const id = "lifecycle-row-close-e2e-chat";
const title = "行から片付ける見積もりの相談";

function withDatabase(work: (db: Database.Database) => void) {
  const home = process.env.SUKUNA_E2E_HOME;
  if (!home) throw new Error("E2E のデータの置き場所がありません");
  const db = new Database(databasePath(home), { fileMustExist: true });
  try {
    db.pragma("foreign_keys = ON");
    db.transaction(() => work(db)).immediate();
  } finally {
    db.close();
  }
}

test.beforeAll(() =>
  withDatabase((db) => {
    const at = Date.now();
    const { path: cwd } = db
      .prepare("SELECT path FROM projects WHERE id = 'e2e-shop-api'")
      .get() as { path: string };
    db.prepare(
      "INSERT INTO conversations(id,project_id,kind,cwd,title,run_state,last_seq,recap_seq,last_activity_at) VALUES (?,'e2e-shop-api','chat',?,?,'idle',1,1,?)",
    ).run(id, cwd, title, at);
    db.prepare(
      "INSERT INTO conversation_events(conversation_id,seq,type,payload,created_at) VALUES (?,1,'assistant_text',?,?)",
    ).run(
      id,
      JSON.stringify({ text: "見積もりの前提をまとめました。", parent_tool_use_id: null }),
      at,
    );
  }),
);
test.afterAll(() =>
  withDatabase((db) => {
    db.prepare("DELETE FROM notifications WHERE target_kind='conversation' AND target_id=?").run(
      id,
    );
    db.prepare("DELETE FROM conversations WHERE id=?").run(id);
  }),
);

test.use({ viewport: { width: 1440, height: 900 } });

test("一覧の会話の行の dd から締めくくって閉じると、一覧のまま行が外れる", async ({ page }) => {
  await page.goto("/");
  const inbox = page.getByRole("region", { name: "一覧", exact: true });
  const buffer = inbox.getByRole("textbox", { name: "バッファ", exact: true });
  const row = inbox.getByText("会話: " + title, { exact: true });
  await expect(row).toBeVisible();
  await expect(buffer).toBeFocused();
  await capture(page, "閉じる前の一覧");

  await page.keyboard.press("/");
  await expect(inbox.locator(".cm-vim-panel input")).toBeFocused();
  await page.keyboard.insertText(title);
  await page.keyboard.press("Enter");
  await expect(buffer).toBeFocused();
  await page.keyboard.press("d");
  await page.keyboard.press("d");
  const closing = page.getByRole("region", { name: "会話を締めくくる: " + title, exact: true });
  await expect(closing.getByText("この会話を閉じる", { exact: true })).toBeVisible();
  await expect(closing.getByRole("textbox", { name: "バッファ", exact: true })).toBeFocused();
  await expect(page).toHaveURL("/");
  await capture(page, "一覧の行から開いた締めくくりの確認");

  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await expect(closing).toHaveCount(0);
  await expect(row).toHaveCount(0);
  await expect(page).toHaveURL("/");
  await expect(buffer).toBeFocused();
  await capture(page, "閉じた会話の行が外れた一覧");
});
