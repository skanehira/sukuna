import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { databasePath } from "./database-path";
import { capture } from "./evidence";
import { openConversationStarter, startInProjectDirectory } from "./start-conversation";

test("（US-065）一覧で Space n を押し、プロジェクトの欄に名前の一部を打って候補から選ぶと「worktree を作って始める」が選ばれ、Enter を押すと新しい worktree が作られ、その中で動く会話が開く", async ({
  page,
}) => {
  const home = process.env.SUKUNA_E2E_HOME;
  if (!home) throw new Error("E2E のデータディレクトリがありません。");
  const cwd = realpathSync(mkdtempSync(join(home, "start-worktree-")));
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
      "warehouse-api",
      cwd,
    );
    await page.goto("/");
    await expect(
      page.getByRole("region", { name: "一覧", exact: true }).getByRole("listbox"),
    ).toBeFocused();

    const starter = await openConversationStarter(page);
    await expect(starter.field).toBeFocused();
    await page.keyboard.type("house");
    await expect(starter.candidate("warehouse-api")).toHaveAttribute("aria-selected", "true");
    await capture(page, "プロジェクトの名前の一部を打って候補が並んだ状態");
    await page.keyboard.press("Enter");
    await expect(starter.field).toHaveValue("warehouse-api");
    await expect(
      starter.dialog.getByRole("button", { name: "worktree を作って始める" }),
    ).toHaveAttribute("aria-describedby");
    await capture(page, "「worktree を作って始める」を選んだ状態");
    const created = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/conversations" &&
        response.request().method() === "POST",
    );
    await page.keyboard.press("Enter");

    const { conversation } = (await (await created).json()) as {
      conversation: { id: string; worktree: { name: string } };
    };
    await expect(page).toHaveURL(`/conversations/${conversation.id}`);
    await expect(starter.dialog).toHaveCount(0);
    await page.keyboard.press("Space");
    await page.keyboard.press("k");
    await expect(
      page
        .getByRole("region", { name: "worktree", exact: true })
        .getByRole("option")
        .filter({ hasText: conversation.worktree.name }),
    ).toBeVisible();
    await capture(page, "作った worktree が worktree の一覧に並んだ状態");
  } finally {
    try {
      db.transaction(() => {
        db.prepare("DELETE FROM conversations WHERE project_id = ?").run(id);
        db.prepare("DELETE FROM worktrees WHERE project_id = ?").run(id);
        db.prepare("DELETE FROM projects WHERE id = ?").run(id);
      })();
    } finally {
      db.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});

test("キーだけで会話を始め、指示を送り、2 問に答えると AI が続きを返す", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") errors.push(message.text());
  });
  await page.goto("/");
  const inbox = page.getByRole("region", { name: "一覧", exact: true });
  await expect(inbox.getByRole("listbox")).toBeFocused();

  await startInProjectDirectory(page, "shop-api");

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
  expect(errors).toEqual([]);
});

test("（US-046）指示をまだ送っていない会話でも、入力欄の先頭で / を打つとスキルが候補のウィンドウに並び、Ctrl+n で選んで Enter を押すと /<スキルの名前> が入力欄に入る", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("region", { name: "一覧", exact: true }).getByRole("listbox"),
  ).toBeFocused();
  await startInProjectDirectory(page, "shop-api");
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

test("会話の入力欄に 3 行書き、3 行目で @ に続けてファイルの名前の一部を打つと、補完のウィンドウが 3 行目のすぐ上に出て、ウィンドウの下端が 3 行目の上端にそろい、1 行目と 2 行目に重なる", async ({
  page,
}) => {
  const home = process.env.SUKUNA_E2E_HOME;
  if (!home) throw new Error("E2E のデータディレクトリがありません。");
  const file = join(home, "shop-api", "placement-notes.md");
  writeFileSync(file, "置き場所の確認");
  try {
    await page.goto("/");
    await expect(
      page.getByRole("region", { name: "一覧", exact: true }).getByRole("listbox"),
    ).toBeFocused();
    await startInProjectDirectory(page, "shop-api");
    await expect(page).toHaveURL(/\/conversations\/[^/?]+$/);
    const conversation = page.getByRole("region", { name: /^会話: / });
    await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
    await page.keyboard.press("i");
    const prompt = page.getByRole("textbox", { name: "指示", exact: true });
    await expect(prompt).toBeFocused();
    await page.keyboard.type("一行目");
    await page.keyboard.press("Enter");
    await page.keyboard.type("二行目");
    await page.keyboard.press("Enter");
    await page.keyboard.type("@placement");
    const completion = page.getByLabel("補完の候補", { exact: true });
    await expect(completion.getByRole("option")).toHaveCount(1);
    await expect
      .poll(() =>
        completion.evaluate((element) => {
          const third = document.querySelectorAll('[aria-label="指示"] .cm-line')[2]!;
          const range = document.createRange();
          range.selectNodeContents(third);
          const bottom = element.getBoundingClientRect().bottom;
          return {
            gap: Math.abs(bottom - range.getBoundingClientRect().top) <= 1,
            belowFrameTop: bottom > element.parentElement!.getBoundingClientRect().top,
          };
        }),
      )
      .toEqual({ gap: true, belowFrameTop: true });
    await capture(page, "3 行目で @ を打ち、補完のウィンドウが 3 行目のすぐ上に出た状態");
  } finally {
    unlinkSync(file);
  }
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
    await startInProjectDirectory(page, "shop-api");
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
