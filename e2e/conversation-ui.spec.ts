import { expect, test, type Locator } from "@playwright/test";
import type { Event, Snapshot } from "../src/front/lib/conversation/types";
import type { ClosingSummary } from "../src/front/lib/lifecycle/api";
import { capture } from "./evidence";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

test("メニューの行は横に並んだボタンとして出て、カーソルのあるボタンだけに sel の地と accent の輪郭が付く", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") errors.push(message.text());
  });
  const now = Date.now();
  const snapshot: Snapshot = {
    conversation: {
      id: "c1",
      projectId: "p1",
      projectName: "shop-api",
      kind: "chat",
      issueId: null,
      parentConversationId: null,
      title: "在庫の戻し方",
      cwd: "/fixture/shop-api",
      worktree: null,
      runState: "waiting_answer",
      stopReason: null,
      resetsAt: null,
      lastSeq: 2,
      lastReadSeq: 2,
      lastPosition: null,
      closedAt: null,
    },
    draft: null,
    queue: [],
    pendingAnswers: null,
    pendingPermission: null,
    backgroundWait: null,
  };
  const events: Event[] = [
    {
      seq: 1,
      createdAt: now - 60_000,
      type: "assistant_text",
      payload: { text: "確認したいことがあります。", parent_tool_use_id: null },
    },
    {
      seq: 2,
      createdAt: now - 30_000,
      type: "question",
      payload: {
        request_id: "q1",
        questions: [
          {
            question: "在庫を戻す方法は?",
            header: "方法",
            multi_select: false,
            options: [
              { label: "定期処理", description: "1分ごと" },
              { label: "次の処理", description: "必要なとき" },
            ],
          },
        ],
      },
    },
  ];
  const summary: ClosingSummary = {
    working: false,
    git: true,
    outputs: {
      issues: { ok: true, items: [] },
      files: { ok: true, items: [] },
      commits: { ok: true, items: [], more: 0 },
      prs: { ok: true, items: [] },
    },
    remaining: {
      uncommitted: { ok: true, items: [], more: 0 },
      unpushed: { ok: true, count: 0, upstream: true },
      stock: { questions: 0, instructions: 0 },
      runningThreads: [],
    },
    worktree: null,
  };
  await page.routeWebSocket("**/ws", () => {});
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/conversations/c1/stock") return route.fulfill({ json: { items: [] } });
      if (path === "/api/conversations/c1/threads") return route.fulfill({ json: { threads: [] } });
      if (
        path === "/api/me" ||
        path === "/api/health" ||
        path === "/api/settings" ||
        path === "/api/inbox"
      )
        return route.continue();
      if (path === "/api/projects")
        return route.fulfill({
          json: {
            projects: [
              { id: "p1", name: "shop-api", flowPaused: false, conversations: [], issues: [] },
            ],
          },
        });
      if (path === "/api/conversations/c1/closing-summary") return route.fulfill({ json: summary });
      if (path === "/api/conversations/c1/read") return route.fulfill({ status: 204 });
      if (path === "/api/conversations/c1/recap")
        return route.fulfill({
          json: {
            questions: [],
            pendingPermission: null,
            backgroundWait: null,
            draft: { exists: false },
            counts: { stock: 0, threads: 0, activeThreads: 0, queue: 0 },
            lastReadSeq: 2,
            lastPosition: null,
          },
        });
      if (path === "/api/conversations/c1/events")
        return route.fulfill({ json: { events, lastSeq: 2, hasMore: false } });
      if (path === "/api/conversations/c1/draft")
        return route.fulfill({ json: { draft: null, applied: true } });
      if (path === "/api/conversations/c1/commands")
        return route.fulfill({ json: { commands: [], loading: false } });
      if (path === "/api/conversations/c1") return route.fulfill({ json: snapshot });
      if (path === "/api/usage/windows") return route.fulfill({ json: { windows: null } });
      if (path === "/api/notifications") return route.fulfill({ json: { notifications: [] } });
      return route.fulfill({
        status: 404,
        json: { error: { code: "not_found", message: "fixture対象外です" } },
      });
    },
  );
  const style = (locator: Locator) =>
    locator.evaluate((element) => {
      const color = (name: string) => {
        const probe = document.createElement("span");
        probe.style.color = `var(--color-${name})`;
        document.body.append(probe);
        const value = getComputedStyle(probe).color;
        probe.remove();
        return value;
      };
      const computed = getComputedStyle(element);
      return {
        selBackground: computed.backgroundColor === color("sel"),
        accentOutline:
          computed.outlineStyle === "solid" &&
          computed.outlineWidth === "2px" &&
          computed.outlineColor === color("accent"),
      };
    });

  await page.goto("/conversations/c1");
  const conversation = page.getByRole("region", { name: "会話: 在庫の戻し方", exact: true });
  await expect(conversation.locator(".cm-menu-button")).toHaveCount(4);
  await conversation.locator(".cm-content").focus();
  await page.keyboard.press("/");
  await page.keyboard.type("Q1");
  await page.keyboard.press("Enter");
  await page.keyboard.press("0");
  await page.keyboard.press("j");
  const choice = conversation.locator(".cm-menu-cursor");
  await expect(choice).toHaveText("1  定期処理");
  expect(await style(choice)).toEqual({ selBackground: true, accentOutline: true });
  await capture(page, "選択式の質問の選択肢のボタンの並び");
  await page.keyboard.press("j");
  await expect(choice).toHaveText(/^4\s+回答をまとめて送る/);

  await page.keyboard.press("Space");
  await page.keyboard.press("z");
  const closing = page.getByRole("region", { name: "会話を締めくくる", exact: true });
  const buttons = closing.locator('[role="option"][data-kind="menu"]');
  await expect(buttons).toHaveCount(2);
  const selected = closing.locator('[role="option"][aria-selected="true"]');
  const onButton = closing.locator('[role="option"][data-kind="menu"][aria-selected="true"]');
  await expect(selected).toHaveCount(1);
  const opened = (await selected.getAttribute("data-line")) ?? "";
  await page.keyboard.press("g");
  await page.keyboard.press("g");
  await expect(selected).not.toHaveAttribute("data-line", opened);
  while ((await onButton.count()) === 0) {
    const before = (await selected.textContent()) ?? "";
    await page.keyboard.press("j");
    await expect(selected).not.toHaveText(before);
  }
  await page.keyboard.press("l");
  await expect(onButton).toHaveText("2  やめて会話に戻る");
  expect([await style(buttons.nth(1)), await style(buttons.nth(0))]).toEqual([
    { selBackground: true, accentOutline: true },
    { selBackground: false, accentOutline: false },
  ]);
  await capture(page, "締めくくりの確認のボタンの並び");
  expect(errors).toEqual([]);
});
