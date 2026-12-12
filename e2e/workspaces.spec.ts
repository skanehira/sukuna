import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";
import { join } from "node:path";
import { capture } from "./evidence";
import { databasePath } from "./database-path";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

test("別のワークスペースに切り替えると、会話と右の表示が消え、ツリーとボードが入れ替わる", async ({
  page,
}) => {
  const home = process.env.SUKUNA_E2E_HOME!;
  const db = new Database(databasePath(home), { fileMustExist: true });
  const space = "00000000000000000000000042";
  const tree = page.getByRole("region", { name: "sukuna" });
  const conversation = page.getByRole("region", { name: /^会話: / });
  const right = page.getByRole("region", { name: "直近", exact: true });
  try {
    db.prepare("INSERT INTO workspaces VALUES (?, '個人開発', 10)").run(space);
    db.prepare(
      "INSERT INTO projects (id,name,path,default_branch,workspace_id) VALUES ('personal','notes-cli',?,'main',?)",
    ).run(join(home, "notes-cli"), space);
    db.prepare(
      "INSERT INTO conversations(id,project_id,kind,cwd,title,last_activity_at) VALUES ('00000000000000000000000119','personal','chat',?,'目次を整える',?)",
    ).run(join(home, "notes-cli"), Date.now());
    await page.goto("/");
    await page.getByRole("button", { name: "デフォルト" }).click();
    const original = page
      .getByRole("region", { name: "一覧", exact: true })
      .getByRole("option")
      .filter({ hasText: "注文 CSV の準備" });
    await expect(original.first()).toBeVisible();
    await tree.getByRole("option").filter({ hasText: "注文 CSV の準備" }).last().dblclick();
    await conversation.getByRole("textbox", { name: "バッファ" }).click();
    await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
    await page.keyboard.press("Space");
    await page.keyboard.press("i");
    await expect(right).toBeVisible();
    await capture(page, "切り替え前の会話と直近の表示");
    await page.keyboard.press("Space");
    await page.keyboard.press("w");
    await expect(page.getByRole("button", { name: "個人開発" })).toBeVisible();
    await capture(page, "表示先のワークスペースを選ぶ");
    await page.getByRole("button", { name: "個人開発" }).click();
    await expect(tree.getByRole("option").filter({ hasText: "notes-cli" }).first()).toBeVisible();
    await expect(
      page
        .getByRole("region", { name: "一覧" })
        .getByText(/目次を整える/)
        .first(),
    ).toBeVisible();
    await expect(tree.getByText("shop-api", { exact: true })).toHaveCount(0);
    await expect(original).toHaveCount(0);
    await expect(right).toBeHidden();
    await expect(conversation).toBeHidden();
    await capture(page, "個人開発のツリーと一覧");
  } finally {
    await page.close();
    db.prepare("DELETE FROM conversations WHERE id='00000000000000000000000119'").run();
    db.prepare("DELETE FROM projects WHERE id='personal'").run();
    db.prepare("DELETE FROM workspaces WHERE id=?").run(space);
    db.close();
  }
});
