import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";
import { databasePath } from "./database-path";
import { capture } from "./evidence";

test("キーだけで会話を始め、指示を送り、2 問に答えると AI が続きを返す", async ({ page }) => {
  await page.goto("/");
  const inbox = page.getByRole("region", { name: "一覧", exact: true });
  await expect(inbox.getByRole("listbox")).toBeFocused();

  await page.keyboard.press("Space");
  await page.keyboard.press("n");
  const switcher = page.getByRole("region", { name: "会話を始める・切り替える" });
  await expect(switcher.getByText("shop-api で会話を始める", { exact: true })).toBeVisible();
  await capture(page, "会話を始めるメニュー");
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/\/conversations\/[^/?]+$/);
  const conversation = page.getByRole("region", { name: /^会話: / });
  await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await capture(page, "新しい会話を開いた状態");
  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await page.keyboard.type("予約 API を作って");
  await capture(page, "指示を入力した状態");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");

  await expect(conversation.locator(".cm-kind-ask")).toHaveCount(2);
  await capture(page, "AI が質問を 2 問出した状態");
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await expect(conversation.locator(".cm-menu-done")).toHaveCount(1);
  await page.keyboard.press("4");
  await page.keyboard.press("Enter");
  await expect(conversation.locator(".cm-menu-done")).toHaveCount(2);
  await capture(page, "2 問に答え、まとめて送る前の状態");
  await page.keyboard.press("6");
  await page.keyboard.press("Enter");

  await expect(
    conversation.getByText("選んだ方針で設計を進めます。", { exact: true }),
  ).toBeVisible();
  await capture(page, "回答を送り、AI の続きが表示された状態");
});

test("（US-046）指示をまだ送っていない会話でも、入力欄の先頭で / を打つとスキルが候補のウィンドウに並び、Ctrl+n で選んで Enter を押すと /<スキルの名前> が入力欄に入る", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("region", { name: "一覧", exact: true }).getByRole("listbox"),
  ).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("n");
  const switcher = page.getByRole("region", { name: "会話を始める・切り替える" });
  await expect(switcher.getByText("shop-api で会話を始める", { exact: true })).toBeVisible();
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/conversations\/[^/?]+$/);
  const conversation = page.getByRole("region", { name: /^会話: / });
  await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await capture(page, "指示を送っていない新しい会話");
  await page.keyboard.press("i");
  const prompt = page.getByRole("textbox", { name: "指示", exact: true });
  await expect(prompt).toBeFocused();
  await page.keyboard.type("/dev");
  const candidates = page.getByLabel("補完の候補", { exact: true }).getByRole("option");
  await expect(candidates.locator("span:first-child")).toHaveText(["/dev-impl", "/dev-spec"]);
  await capture(page, "/dev を打ってスキルの候補のウィンドウが出た状態");
  await page.keyboard.press("Control+n");
  await expect(candidates.nth(1)).toHaveAttribute("aria-selected", "true");
  await capture(page, "Ctrl+n で 2 件目の候補を選んだ状態");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("補完の候補", { exact: true })).toBeHidden();
  await expect.poll(() => prompt.evaluate((element) => element.textContent)).toBe("/dev-spec ");
  await capture(page, "選んだスキルが入力欄に入った状態");
});

test("（US-014）開発者の発言の直後に AI がツールを続けて実行すると、「AI」の札の下に「▸ ツールの実行を表示 (n 件)」の 1 行だけが並び、その行の Enter でツールの実行が並び、結果の行の Enter で開閉できる", async ({
  page,
}) => {
  const home = process.env.SUKUNA_E2E_HOME;
  if (!home) throw new Error("E2E のデータディレクトリがありません。");
  const issueId = "e2e-tool-results-4201";
  const db = new Database(databasePath(home), { fileMustExist: true });
  try {
    const now = Date.now();
    db.prepare(
      "INSERT INTO issues (id, project_id, number, title, state, created_at, updated_at) VALUES (?, 'e2e-shop-api', 4201, '結果の開閉を確かめる', 'draft', ?, ?)",
    ).run(issueId, now, now);
  } finally {
    db.close();
  }
  try {
    await page.goto("/");
    await expect(
      page.getByRole("region", { name: "一覧", exact: true }).getByRole("listbox"),
    ).toBeFocused();
    await page.keyboard.press("Space");
    await page.keyboard.press("n");
    const switcher = page.getByRole("region", { name: "会話を始める・切り替える" });
    await expect(switcher.getByText("shop-api で会話を始める", { exact: true })).toBeVisible();
    await page.keyboard.press("1");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/conversations\/[^/?]+$/);
    const conversation = page.getByRole("region", { name: /^会話: / });
    await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
    await page.keyboard.press("i");
    await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
    await page.keyboard.type("テストを実行して、Issue #4201 の内容も確認して");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Enter");

    const lines = conversation.locator(".cm-line");
    const group = lines.filter({ hasText: "ツールの実行を表示 (2 件)" });
    const bash = lines.filter({ hasText: "● Bash(vp test --run)" });
    const bashSummary = bash.locator("xpath=following-sibling::div[1]");
    const issue = lines.filter({ hasText: "● issue_get()" });
    const issueSummary = issue.locator("xpath=following-sibling::div[1]");
    await expect(group).toBeVisible();
    await expect(
      group.locator("xpath=preceding-sibling::div[1]").locator(".cm-speaker-ai"),
    ).toHaveCount(1);
    await expect(
      group.locator("xpath=following-sibling::div[1]").locator(".cm-speaker-ai"),
    ).toHaveCount(1);
    await expect(bash).toHaveCount(0);
    await expect(issue).toHaveCount(0);
    await expect(lines.filter({ hasText: "会話を開く" })).toHaveCount(0);
    await capture(page, "ツールの実行が 1 行に畳まれた会話");

    await page.keyboard.press("/");
    await page.keyboard.type("ツールの実行を表示");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    const openedGroup = lines.filter({ hasText: "ツールの実行を隠す (2 件)" });
    await expect(openedGroup).toBeVisible();
    await expect(openedGroup.locator("xpath=following-sibling::div[1]")).toHaveText(
      /● Bash\(vp test --run\)/,
    );
    await expect(bashSummary).toContainText("▸ 結果を表示");
    await expect(issueSummary).toContainText("▸ 結果を表示");
    await expect(bash.locator("xpath=following-sibling::div[2]")).toHaveText(/● issue_get\(\)/);
    await expect(lines.filter({ hasText: "会話を開く" })).toHaveCount(0);
    await capture(page, "ツールの実行のまとまりを開いた会話");

    await page.keyboard.press("/");
    await page.keyboard.type("結果を表示");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect(bashSummary).toContainText("▾ 結果を隠す");
    const run = lines.filter({ hasText: "RUN  会話のテスト" });
    await expect(run).toBeVisible();
    await expect(run.locator("xpath=following-sibling::div[1]")).toContainText("✓ 会話を開く");
    await expect(run.locator("xpath=following-sibling::div[2]")).toContainText("1 passed");
    await expect(issueSummary).toContainText("▸ 結果を表示");
    await capture(page, "Bash の結果を開いた会話");

    await page.keyboard.press("Enter");
    await expect(bashSummary).toContainText("▸ 結果を表示");
    await expect(lines.filter({ hasText: "会話を開く" })).toHaveCount(0);
    await capture(page, "Bash の結果を畳み直した会話");

    await page.keyboard.press("/");
    await page.keyboard.type("ツールの実行を隠す");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect(group).toBeVisible();
    await expect(bash).toHaveCount(0);
    await capture(page, "ツールの実行のまとまりを畳み直した会話");
  } finally {
    const cleanup = new Database(databasePath(home), { fileMustExist: true });
    try {
      cleanup.prepare("DELETE FROM issues WHERE id = ?").run(issueId);
    } finally {
      cleanup.close();
    }
  }
});
