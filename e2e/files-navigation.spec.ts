import { expect, test as base } from "@playwright/test";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { capture } from "./evidence";
import { databasePath } from "./database-path";

const title = "在庫の引き当ての相談";
const firstLine = "export const reservationTimeout = 30;";
const syntaxLine = "const enabled = true";
const matchLine = "export const reserve = () => reservationTimeout;";

const test = base.extend<{ fileConversation: string }>({
  fileConversation: async ({ browserName }, use) => {
    const home = process.env.SUKUNA_E2E_HOME;
    if (!home) throw new Error("E2E のデータディレクトリがありません。");

    const cwd = mkdtempSync(join(home, `file-navigation-${browserName}-`));
    const id = basename(cwd);
    const db = new Database(databasePath(home), { fileMustExist: true });
    db.pragma("foreign_keys = ON");
    try {
      execFileSync("git", ["init", "-q", "-b", "main", cwd]);
      mkdirSync(join(cwd, "src"));
      writeFileSync(
        join(cwd, "src/confirm.ts"),
        [firstLine, "", syntaxLine, "", matchLine, ""].join("\n"),
      );
      db.transaction(() => {
        db.prepare(
          "INSERT INTO projects(id,name,path,default_branch) VALUES (?, ?, ?, 'main')",
        ).run(id, "inventory-api", cwd);
        db.prepare(
          "INSERT INTO conversations(id,project_id,kind,cwd,title,run_state,last_activity_at) VALUES (?, ?, 'chat', ?, ?, 'idle', ?)",
        ).run(id, id, cwd, title, Date.now());
      })();

      await use(id);
    } finally {
      try {
        db.transaction(() => {
          db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
          db.prepare("DELETE FROM projects WHERE id = ?").run(id);
        })();
      } finally {
        db.close();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  },
});

test.use({ viewport: { width: 1440, height: 900 } });

test("会話からキーだけでツリーと検索を開き、一致したファイルの行を読む", async ({
  page,
  fileConversation,
}) => {
  await page.goto(`/conversations/${fileConversation}`);
  const conversation = page.getByRole("region", { name: `会話: ${title}`, exact: true });
  await expect(conversation.getByRole("textbox", { name: "バッファ", exact: true })).toBeFocused();

  await page.keyboard.press("Space");
  await page.keyboard.press("e");
  const tree = page.getByRole("region", { name: "ファイル", exact: true });
  await expect(tree.getByRole("listbox")).toBeFocused();
  await expect(tree.getByText(/▸ src$/)).toBeInViewport();
  await capture(page, "会話の右にファイルツリーを表示");

  await page.keyboard.press("j");
  await expect(tree.locator('[role="option"][aria-selected="true"]')).toHaveText(/▸ src$/);
  await page.keyboard.press("l");
  await expect(tree.getByText("confirm.ts", { exact: true })).toBeInViewport();
  await page.keyboard.press("j");
  await expect(tree.locator('[role="option"][aria-selected="true"]')).toHaveText("confirm.ts");
  await page.keyboard.press("Enter");

  const file = page.getByRole("region", { name: /^src\/confirm\.ts\b/ });
  const contents = file.getByRole("textbox", { name: "バッファ", exact: true });
  await expect(contents).toBeFocused();
  await expect(file.getByText(firstLine, { exact: true })).toBeInViewport();
  await capture(page, "ツリーから開いたファイルの本文");

  const highlightedLine = contents.locator(".cm-line").filter({ hasText: syntaxLine });
  const boolean = highlightedLine.getByText("true", { exact: true });
  const syntaxColor = await boolean.evaluate((element) => getComputedStyle(element).color);
  await page.keyboard.press("3");
  await page.keyboard.press("Shift+KeyG");
  await page.keyboard.press("Shift+Digit4");
  const normalCursor = file.locator(".cm-vimCursorLayer .cm-cursor-primary");
  await expect(normalCursor).toHaveText("e");
  await page.keyboard.press("v");
  const visualCursor = highlightedLine.locator(".cm-buffer-visual-line-end-cursor");
  const cursorCharacter = visualCursor.getByText("e", { exact: true });
  await expect(visualCursor).toHaveCSS("background-color", "rgb(71, 83, 214)");
  await expect(cursorCharacter).toHaveCSS("color", "rgb(255, 255, 255)");
  await expect(highlightedLine.getByText("tru", { exact: true })).toHaveCSS("color", syntaxColor);
  await capture(page, "TypeScript の構文強調がある行末で最後の文字を選択");

  const treeBuffer = tree.getByRole("listbox");
  await treeBuffer.focus();
  await expect(treeBuffer).toBeFocused();
  await expect(cursorCharacter).toHaveCSS("color", syntaxColor);
  await expect(visualCursor).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(highlightedLine.locator(".cm-buffer-visual-selection")).toHaveCSS(
    "background-color",
    "rgb(221, 225, 255)",
  );
  await contents.focus();
  await page.keyboard.press("Escape");

  await page.keyboard.press("Space");
  await page.keyboard.press("/");
  const command = page.getByRole("textbox", { name: "コマンド", exact: true });
  await expect(command).toBeFocused();
  await page.keyboard.type("reserve");
  await page.keyboard.press("Enter");

  const results = page.getByRole("region", { name: "ファイルの中身を検索", exact: true });
  await expect(results.getByRole("listbox")).toBeFocused();
  await expect(results.getByText(/src\/confirm\.ts:5:/)).toBeInViewport();
  await capture(page, "reserve が一致した検索結果");

  await page.keyboard.press("j");
  await page.keyboard.press("Enter");
  await expect(contents).toBeFocused();
  const cursor = file.locator(".cm-line.cm-activeLine");
  await expect(cursor).toHaveText(matchLine);
  await expect(cursor).toBeInViewport();
  await capture(page, "検索で一致した5行目にカーソルがあるファイル");
});

test("Markdown のファイルの Mermaid の図を描き、図の中の HTML は要素にせず、縦に長い図はウィンドウに収めてモーダルで読む", async ({
  page,
  fileConversation,
}) => {
  const home = process.env.SUKUNA_E2E_HOME;
  if (!home) throw new Error("E2E のデータディレクトリがありません。");
  const steps = Array.from({ length: 26 }, (_, index) => `S${index}[手順 ${index + 1}]`);
  writeFileSync(
    join(home, fileConversation, "DIAGRAM.md"),
    [
      "# 引き当ての流れ",
      "",
      "```mermaid",
      "graph TD",
      '  A["<img src=x onerror=window.mermaidInjected=1>"] --> B[引き当て]',
      "```",
      "",
      "```mermaid",
      "graph TD",
      ...steps.slice(1).map((step, index) => `  ${steps[index]} --> ${step}`),
      "```",
      "",
    ].join("\n"),
  );

  await page.goto(`/conversations/${fileConversation}/file?path=DIAGRAM.md&line=4`);
  const diagram = page.locator(".cm-mermaid svg").first();
  await expect(diagram).toBeVisible();
  await expect(diagram).toContainText("引き当て");
  await capture(page, "Markdown のファイルに描いた Mermaid の図");

  await expect(page.locator(".cm-mermaid img")).toHaveCount(0);
  expect(await page.evaluate(() => "mermaidInjected" in window)).toBe(false);

  const tall = page.locator(".cm-mermaid svg").nth(1);
  await expect(tall).toContainText("手順 26");
  const inline = () =>
    tall.evaluate((svg: SVGSVGElement) => {
      const box = svg.getBoundingClientRect();
      const window = svg.closest(".cm-scroller")!.clientHeight;
      const { width, height } = svg.viewBox.baseVal;
      return {
        fits: box.height <= window / 2 + 0.5,
        reaches: Math.abs(box.height - window / 2) < 1,
        ratio: Math.abs(box.width / box.height - width / height) < 0.01,
        shrunk: box.height < height,
      };
    });
  const fitted = { fits: true, reaches: true, ratio: true, shrunk: true };
  expect(await inline()).toEqual(fitted);
  await tall.scrollIntoViewIfNeeded();
  await capture(page, "縦に長い図をウィンドウの高さの半分に縮めた表示");
  await page.setViewportSize({ width: 1440, height: 600 });
  await expect.poll(inline).toEqual(fitted);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(inline).toEqual(fitted);

  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName("図 1 / 2");
  const small = dialog.getByRole("img", { name: "図 1 / 2" });
  await expect
    .poll(() =>
      small.evaluate((image: HTMLImageElement) => {
        const box = image.getBoundingClientRect();
        return {
          enlarged: image.naturalWidth > 0 && box.width > image.naturalWidth,
          ratio: Math.abs(box.width / box.height - image.naturalWidth / image.naturalHeight) < 0.01,
        };
      }),
    )
    .toEqual({ enlarged: true, ratio: true });
  await capture(page, "画面に収まる図をモーダルで拡大");

  await page.keyboard.press("Control+n");
  await expect(dialog).toHaveAccessibleName("図 2 / 2");
  const scrolled = dialog.getByRole("img", { name: "図 2 / 2" });
  const natural = () =>
    scrolled.evaluate((image: HTMLImageElement) => {
      const box = image.getBoundingClientRect();
      return {
        natural: image.naturalHeight > 0 && box.height === image.naturalHeight,
        moved: image.parentElement!.scrollTop > 0,
      };
    });
  await expect.poll(natural).toEqual({ natural: true, moved: false });
  await capture(page, "画面に収まらない図を元の大きさでモーダルに表示");
  await page.keyboard.press("j");
  await expect.poll(natural).toEqual({ natural: true, moved: true });
});
