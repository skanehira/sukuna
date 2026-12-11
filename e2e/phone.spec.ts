import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { devices, expect, test } from "@playwright/test";
import Database from "better-sqlite3";
import { databasePath } from "./database-path";
import { test as designTest, title as designTitle } from "./design-review-fixture";
import { capture } from "./evidence";

test("（US-029）スマホで AI の質問に答えるか指示を送ると、AI が続きを行う", async ({
  page,
  request,
}) => {
  const started = await request.post("/api/conversations", {
    data: { projectId: "e2e-shop-api", workspace: { kind: "project" } },
  });
  await expect(started).toBeOK();
  const { conversation } = (await started.json()) as { conversation: { id: string } };
  await expect(
    await request.post(`/api/conversations/${conversation.id}/messages`, {
      data: {
        text: "スマホで期限を決める",
        images: [],
        mode: "send",
        clientMessageId: randomUUID(),
      },
    }),
  ).toBeOK();

  await page.goto("/");
  const decisions = page.getByRole("region", { name: "判断待ち" });
  const row = decisions.getByRole("link").filter({ hasText: "予約の期限はどうしますか?" });
  await expect(row).toBeVisible();
  await capture(page, "一覧の判断待ちに質問を待つ会話が出る");

  await row.click();
  const options = page.getByRole("group", { name: "Q1" });
  await expect(options).toBeVisible();
  await capture(page, "会話を開くと AI の質問が出る");
  // 質問文は枠線の上に重ねず、枠の内側に置く。重なると、折り返した質問文を枠線が横切る。
  const frame = await options.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const text = element.querySelector("legend")!.getBoundingClientRect();
    return {
      textTop: text.top,
      borderBottom: box.top + parseFloat(getComputedStyle(element).borderTopWidth),
    };
  });
  expect(frame.textTop).toBeGreaterThanOrEqual(frame.borderBottom);

  await options.getByRole("button", { name: "30 分" }).click();
  await expect(options.getByRole("button", { name: "✓ 30 分" })).toBeVisible();
  await page.getByRole("button", { name: /^回答をまとめて送る/ }).click();
  await expect(page.getByText("期限を 30 分にして進めます。")).toBeVisible();
  await capture(page, "回答を送ると AI が続きを書く");

  await page.getByRole("textbox", { name: "返事" }).fill("スマホから続きを頼む");
  await page.getByRole("button", { name: "送る", exact: true }).click();
  await expect(page.getByText("続きを進めました。")).toBeVisible();
  await capture(page, "指示を送ると AI が続きを書く");
});

test("（US-081）スマホで会話を始めると、その会話の画面が開き、入力欄から画像を添えて最初の指示を送れる", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "作る" }).click();
  await page.getByRole("button", { name: "会話を始める" }).click();
  await page.getByRole("combobox", { name: "プロジェクト" }).selectOption({ label: "shop-api" });
  await page.getByRole("combobox", { name: "作業する場所" }).selectOption("project");
  await capture(page, "会話を始めるでプロジェクトと作業する場所を選ぶ");

  await page.getByRole("button", { name: "始める", exact: true }).click();
  await expect(page).toHaveURL(/\/conversations\/[^/?]+$/);
  const reply = page.getByRole("textbox", { name: "返事" });
  await expect(reply).toBeFocused();
  await capture(page, "始めると空の会話の画面が開き、入力欄にフォーカスが置かれる");

  await page.getByRole("button", { name: "足す" }).click();
  await page.getByLabel("画像").setInputFiles({
    name: "screen.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    ),
  });
  await expect(page.getByRole("button", { name: "添えた画像 1" })).toBeVisible();
  await reply.fill("この画面の崩れを直して");
  await capture(page, "入力欄の + から画像を添えて最初の指示を書く");

  await page.getByRole("button", { name: "送る", exact: true }).click();
  await expect(page.getByRole("button", { name: "画像 1 / 1" })).toBeVisible();
  await expect(page.getByText("画像を見て、崩れを直します。")).toBeVisible();
  await capture(page, "画像を添えた最初の指示が会話に並び、AI が作業を始める");
});

test("（US-081）スマホで Markdown の表を開くと、列を揃えた表で出て、画面より広い表は表だけを横に送って読める", async ({
  page,
  request,
}) => {
  const started = await request.post("/api/conversations", {
    data: { projectId: "e2e-shop-api", workspace: { kind: "project" } },
  });
  await expect(started).toBeOK();
  const { conversation } = (await started.json()) as { conversation: { id: string } };
  await expect(
    await request.post(`/api/conversations/${conversation.id}/messages`, {
      data: { text: "スマホで表を見せて", images: [], mode: "send", clientMessageId: randomUUID() },
    }),
  ).toBeOK();

  await page.goto(`/conversations/${conversation.id}`);
  const table = page.getByRole("table");
  await expect(table).toBeVisible();
  const scroller = table.locator("xpath=..");
  const lastColumn = table.getByRole("columnheader", { name: "次に起きること" });
  await expect(lastColumn).not.toBeInViewport({ ratio: 1 });
  await expect(page.locator('[data-shadow="right"]')).toBeVisible();
  await capture(page, "会話を開くと AI の発言の表が列を揃えて出て、右端に影が出る");

  await scroller.hover();
  await page.mouse.wheel(1000, 0);
  await expect(lastColumn).toBeInViewport({ ratio: 1 });
  await expect(page.locator('[data-shadow="left"]')).toBeVisible();
  const others = await scroller.evaluate((element) => {
    const scrolled = [];
    for (let parent = element.parentElement; parent; parent = parent.parentElement)
      if (parent.scrollLeft !== 0) scrolled.push(parent.tagName);
    return {
      scrolled,
      pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
  expect(others).toEqual({ scrolled: [], pageOverflow: false });
  await capture(page, "表を左に送ると右の列が見え、会話の画面は横に動かない");
});

test("スマホで会話の差分を横に送っても、追加行と削除行の背景色が右端まで続く", async ({
  page,
  request,
}) => {
  const started = await request.post("/api/conversations", {
    data: { projectId: "e2e-shop-api", workspace: { kind: "project" } },
  });
  await expect(started).toBeOK();
  const { conversation } = (await started.json()) as { conversation: { id: string } };
  await expect(
    await request.post(`/api/conversations/${conversation.id}/messages`, {
      data: {
        text: "スマホで予約の差分を見せて",
        images: [],
        mode: "send",
        clientMessageId: randomUUID(),
      },
    }),
  ).toBeOK();

  await page.goto(`/conversations/${conversation.id}`);
  const file = page.getByText("reservation.ts", { exact: true });
  await expect(file).toBeVisible();
  const scroller = file.locator("xpath=following-sibling::*");
  await scroller.hover();
  await page.mouse.wheel(1000, 0);
  await expect.poll(() => scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await capture(page, "会話の差分を右端まで横スクロールした状態");

  const right = await scroller.evaluate((element) => element.getBoundingClientRect().right);
  for (const code of [/getPreviousReservationWindowForCustomer/, /getReservationWindow\(item\)/]) {
    const row = scroller.getByText(code).locator("xpath=../..");
    const background = await row.evaluate((element) => ({
      right: element.getBoundingClientRect().right,
      color: getComputedStyle(element).backgroundColor,
    }));
    expect(background.color).not.toBe("rgba(0, 0, 0, 0)");
    expect(background.right).toBeGreaterThanOrEqual(right - 1);
  }
  expect(await page.evaluate(() => document.documentElement.scrollLeft)).toBe(0);
});

test("（US-081）スマホで AI の発言に Mermaid の図があると、図が描かれ、押すと画面いっぱいに出る", async ({
  page,
  request,
}) => {
  const started = await request.post("/api/conversations", {
    data: { projectId: "e2e-shop-api", workspace: { kind: "project" } },
  });
  await expect(started).toBeOK();
  const { conversation } = (await started.json()) as { conversation: { id: string } };
  await expect(
    await request.post(`/api/conversations/${conversation.id}/messages`, {
      data: {
        text: "スマホで予約の流れを図にして",
        images: [],
        mode: "send",
        clientMessageId: randomUUID(),
      },
    }),
  ).toBeOK();

  await page.goto(`/conversations/${conversation.id}`);
  const diagram = page.getByRole("button", { name: "図 1 / 1" });
  await expect(diagram).toBeVisible();
  await expect
    .poll(() => diagram.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
  expect((await diagram.boundingBox())?.height).toBe(256);
  await capture(page, "AI の発言の Mermaid の図が高さをそろえた枠に描かれる");

  await diagram.click();
  const viewer = page.getByRole("dialog", { name: "画像のビューア" });
  await expect(viewer.getByRole("heading", { name: "図 1 / 1" })).toBeVisible();
  await capture(page, "図を押すと図のビューアに画面いっぱいに出る");
});

const issueTest = test.extend<{ project: string }>({
  project: async ({ browserName }, use) => {
    const home = process.env.SUKUNA_E2E_HOME;
    if (!home) throw new Error("E2E のデータディレクトリがありません。");
    const path = realpathSync(mkdtempSync(join(home, `phone-issue-${browserName}-`)));
    const project = basename(path);
    const db = new Database(databasePath(home), { fileMustExist: true });
    try {
      db.prepare(
        "INSERT INTO projects (id,name,path,default_branch,auto_stages) VALUES (?, ?, ?, 'main', '[]')",
      ).run(project, project, path);
      await use(project);
    } finally {
      try {
        db.transaction(() => {
          db.prepare("DELETE FROM issues WHERE project_id=?").run(project);
          db.prepare("DELETE FROM projects WHERE id=?").run(project);
        })();
      } finally {
        db.close();
        rmSync(path, { recursive: true, force: true });
      }
    }
  },
});

designTest(
  "（US-029）スマホで設計を承認すると、issue が実装待ちになる",
  async ({ page, issue }) => {
    await page.goto(`/issues/${issue}`);
    const approve = page.getByRole("button", { name: "承認する" });
    await expect(approve).toBeVisible();
    await page.getByRole("button", { name: /設計\.md/ }).click();
    await capture(page, "設計レビューに修正方針と設計書の差分が出る");

    await approve.click();
    await expect(page.getByRole("heading", { name: "一覧" })).toBeVisible();
    await page.getByRole("button", { name: "プロジェクト" }).click();
    await page.getByRole("link", { name: /^在庫/ }).click();
    await expect(
      page
        .getByRole("region", { name: "実装待ち" })
        .getByRole("link")
        .filter({ hasText: designTitle }),
    ).toBeVisible();
    await capture(page, "承認した issue がプロジェクトの実装待ちに並ぶ");
  },
);

issueTest(
  "（US-059）スマホで題名と本文を書いて確定すると、issue が精査待ちになる",
  async ({ page, project }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "作る" }).click();
    await page.getByRole("button", { name: "issue を作る" }).click();
    await page.getByRole("combobox", { name: "プロジェクト" }).selectOption({ label: project });
    await page.getByRole("textbox", { name: "題名" }).fill("スマホで作る issue");
    await page.getByRole("textbox", { name: "本文" }).fill("外出先で気づいたことを書く");
    await capture(page, "issue を作るの画面に題名と本文を書く");

    await page.getByRole("button", { name: "確定する" }).click();
    await expect(page.getByRole("heading", { name: "一覧" })).toBeVisible();
    await page.getByRole("button", { name: "プロジェクト" }).click();
    await page.getByRole("link", { name: new RegExp(`^${project}`) }).click();
    await expect(
      page
        .getByRole("region", { name: "作業中" })
        .getByRole("link")
        .filter({ hasText: "スマホで作る issue" }),
    ).toBeVisible();
    await capture(page, "確定した issue がプロジェクトに並ぶ");
  },
);

test("（US-088）スマホからプロバイダーを切り替えると、同じ会話を開いた PC に届く", async ({
  page,
  browser,
  request,
  baseURL,
}) => {
  const created = await request.post("/api/conversations", {
    data: { projectId: "e2e-shop-api", workspace: { kind: "project" } },
  });
  await expect(created).toBeOK();
  const { conversation } = (await created.json()) as { conversation: { id: string } };
  const url = `/conversations/${conversation.id}`;
  const desktop = await browser.newContext({
    ...devices["Desktop Chrome"],
    baseURL,
    viewport: { width: 1200, height: 850 },
  });
  try {
    const pc = await desktop.newPage();
    await pc.goto(url);
    await pc.getByRole("button", { name: "会話の設定" }).click();
    const pcDialog = pc.getByRole("dialog", { name: "会話の設定" });
    const pcSelect = pcDialog.getByRole("combobox", { name: "プロバイダー" });
    await expect(pcSelect).toBeEnabled();
    await expect(pcSelect).toHaveValue("claude");

    await page.goto(url);
    await page.getByRole("button", { name: "この会話", exact: true }).click();
    await capture(page, "phone の「この会話」メニュー");
    await page.getByRole("button", { name: "会話の設定", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "会話の設定" });
    await settings.getByRole("combobox", { name: "プロバイダー" }).selectOption("codex");
    const save = settings.getByRole("button", { name: "切り替える" });
    await capture(page, "phone で Codex を選んだ状態");
    await save.click();
    await expect(pcSelect).toHaveValue("codex");
    await expect(pcDialog.getByRole("button", { name: "切り替える" })).toBeDisabled();
    await capture(pc, "スマホの変更後、desktop の設定も Codex になる");
    await settings.getByRole("button", { name: "閉じる" }).click();
    await expect(settings).toBeHidden();
    await expect(
      page.locator('[data-event-type="provider_changed"]').filter({ hasText: "Codex" }),
    ).toBeVisible();
    await expect(page.getByText("Codex", { exact: true })).toBeVisible();
    await capture(page, "phone で会話に戻ると切り替えの区切りが出る");
  } finally {
    await desktop.close();
  }
});
