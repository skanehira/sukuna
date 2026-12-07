import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";
import { capture } from "./evidence";
import { databasePath } from "./database-path";

test.use({ viewport: { width: 1440, height: 900 } });
const projectId = "tree-truncation-e2e-project";
const longId = "tree-truncation-e2e-long";
const longTitle = "Webhook の二重受信で注文が 2 回確定する不具合の調査";
const conversations = [
  [longId, longTitle],
  ["tree-truncation-e2e-short", "短い題名"],
] as const;
test.beforeAll(() => {
  const home = process.env.SUKUNA_E2E_HOME;
  if (!home) throw new Error("E2E のデータの置き場所がありません");
  const db = new Database(databasePath(home));
  db.pragma("foreign_keys = ON");
  db.prepare("INSERT INTO projects (id, name, path, default_branch) VALUES (?, ?, ?, ?)").run(
    projectId,
    "tt",
    home,
    "main",
  );
  for (const [id, title] of conversations)
    db.prepare(
      "INSERT INTO conversations (id, project_id, kind, cwd, title, run_state, last_seq, recap_seq, last_activity_at) VALUES (?, ?, 'chat', ?, ?, 'idle', 0, 0, ?)",
    ).run(id, projectId, home, title, Date.now());
  db.close();
});
test.afterAll(() => {
  const db = new Database(databasePath(process.env.SUKUNA_E2E_HOME!));
  db.pragma("foreign_keys = ON");
  db.prepare("DELETE FROM conversations WHERE project_id = ?").run(projectId);
  db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
  db.close();
});

test("ツリーで題名が幅に収まらない会話の行は 1 行のまま「…」で切れ、操作中のカーソルの行だけ全文が主のウィンドウの上に重なって出る", async ({
  page,
}) => {
  await page.goto("/");
  const tree = page.getByRole("region", { name: "sukuna", exact: true });
  const row = tree
    .locator('[role="option"]')
    .filter({ hasText: longTitle })
    .filter({ hasText: /tt$/ });
  await expect(row).toHaveCount(1);
  const rowText = row.locator(".item-text");
  expect(await row.evaluate((element) => element.getBoundingClientRect().height)).toBe(26);
  expect(
    await rowText.locator("[data-clip]").evaluate((element) => ({
      truncated: element.scrollWidth > element.clientWidth,
      overflow: getComputedStyle(element).textOverflow,
    })),
  ).toEqual({ truncated: true, overflow: "ellipsis" });
  await capture(page, "ツリーで長い題名の会話の行が 1 行のまま切れている");

  await page.keyboard.press("Control+w");
  await page.keyboard.press("h");
  for (let moves = 0; moves < 100; moves += 1) {
    if ((await row.getAttribute("aria-selected")) === "true") break;
    await page.keyboard.press("j");
  }
  await expect(row).toHaveAttribute("aria-selected", "true");
  const full = page.getByRole("tooltip");
  await expect(full).toBeVisible();
  expect(await full.locator(".item-text").textContent()).toBe(await rowText.textContent());
  const textRight = await full.evaluate((element) => {
    const text = document.createRange();
    text.selectNodeContents(element.querySelector(".item-text")!);
    const style = getComputedStyle(element);
    const right = element.getBoundingClientRect().right;
    return {
      text: text.getBoundingClientRect().right,
      content: right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
    };
  });
  expect(textRight.text).toBeLessThanOrEqual(textRight.content);
  const treeBox = (await tree.boundingBox())!;
  const fullBox = (await full.boundingBox())!;
  expect(fullBox.x + fullBox.width).toBeGreaterThan(treeBox.x + treeBox.width);
  const onTop = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest('[role="tooltip"]') !== null,
    { x: treeBox.x + treeBox.width + 4, y: fullBox.y + fullBox.height / 2 },
  );
  expect(onTop).toBe(true);
  await capture(page, "カーソルを当てた行の全文が主のウィンドウの上に重なって出ている");

  await page.keyboard.press("k");
  await expect(full).toHaveCount(0);
  await page.keyboard.press("j");
  await expect(full).toBeVisible();

  await page.keyboard.press("Control+w");
  await page.keyboard.press("l");
  await expect(full).toHaveCount(0);
  await capture(page, "主のウィンドウへ移ると全文の表示が消える");
});
