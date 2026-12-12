import { expect, test } from "@playwright/test";
import { capture } from "./evidence";
import { forwardInboxSubscription } from "./fixture-socket";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });
test("API fixtureを使うUIブラウザ確認: 未読の先頭と直近を表示し、再読み込みでも直近を開いたまま戻す", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") errors.push(message.text());
  });
  let readSeq = 2;
  const events = [
    {
      seq: 1,
      createdAt: 1,
      type: "user_message",
      payload: { text: "予約APIの機能を整理してください。", images: [], origin: "developer" },
    },
    {
      seq: 2,
      createdAt: 2,
      type: "assistant_text",
      payload: {
        text: "検索・作成・取り消しの3つの機能に分けます。\n既存のAPIとセッションを使います。",
        parent_tool_use_id: null,
      },
    },
    {
      seq: 3,
      createdAt: 3,
      type: "user_message",
      payload: { text: "在庫の引き当ても同じAPIでやりたい。", images: [], origin: "developer" },
    },
    {
      seq: 4,
      createdAt: 4,
      type: "assistant_text",
      payload: {
        text: "在庫の引き当てを同じAPIへ追加します。\n期限切れの引き当てを戻す方法はどちらにしますか?\n期限を設定で変えられるようにしますか?",
        parent_tool_use_id: null,
      },
    },
  ];
  await page.routeWebSocket("**/ws", forwardInboxSubscription);
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/api/conversations/recap-ui/stock")
        return route.fulfill({ json: { items: [] } });
      if (path === "/api/conversations/recap-ui/threads")
        return route.fulfill({ json: { threads: [] } });
      if (path === "/api/workspaces")
        return route.fulfill({
          json: {
            workspaces: [
              { id: "00000000000000000000000000", name: "デフォルト", projectIds: ["p1"] },
            ],
          },
        });
      if (path === "/api/workspaces/00000000000000000000000000/contains")
        return route.fulfill({ json: { included: true } });
      if (
        path === "/api/me" ||
        path === "/api/health" ||
        path === "/api/settings" ||
        path === "/api/projects" ||
        path === "/api/inbox"
      )
        return route.continue();
      if (path.endsWith("/read")) {
        readSeq = Math.max(readSeq, request.postDataJSON().readSeq ?? 0);
        return route.fulfill({ status: 204 });
      }
      if (path.endsWith("/events"))
        return route.fulfill({ json: { events, lastSeq: 4, hasMore: false } });
      if (path.endsWith("/recap"))
        return route.fulfill({
          json: {
            questions: [
              {
                id: "q1",
                seq: 4,
                kind: "text",
                text: "期限切れの引き当てを戻す方法はどちらにしますか?",
              },
              { id: "q2", seq: 4, kind: "text", text: "期限を設定で変えられるようにしますか?" },
            ],
            pendingPermission: null,
            draft: { exists: true },
            counts: { stock: 2, threads: 1, activeThreads: 1, queue: 0 },
            lastReadSeq: readSeq,
            lastPosition: 1,
          },
        });
      if (path.endsWith("/commands"))
        return route.fulfill({ json: { commands: [], loading: false } });
      if (path === "/api/notifications") return route.fulfill({ json: { notifications: [] } });
      return route.fulfill({
        json: {
          conversation: {
            id: "recap-ui",
            projectId: "p",
            projectName: "shop-api",
            kind: "chat",
            issueId: null,
            parentConversationId: null,
            title: "予約APIの壁打ち",
            cwd: "/fixture/shop-api",
            worktree: null,
            runState: "idle",
            stopReason: null,
            resetsAt: null,
            lastSeq: 4,
            lastReadSeq: readSeq,
            lastPosition: 1,
            closedAt: null,
          },
          draft: null,
          queue: [],
          pendingAnswers: null,
          pendingPermission: null,
        },
      });
    },
  );
  await page.goto("/conversations/recap-ui?tail=1");
  await expect(page.getByRole("region", { name: "直近" })).toBeVisible();
  await expect
    .poll(async () => {
      const region = page.getByRole("region", { name: "会話: 予約APIの壁打ち" });
      const cursor = await region.locator(".cm-activeLine").boundingBox();
      const window = await region.locator(".cm-scroller").boundingBox();
      const marker = await region.getByText("ここから未読", { exact: true }).boundingBox();
      if (!cursor || !window || !marker) return false;
      return (
        marker.y >= window.y - 1 &&
        marker.y + marker.height <= cursor.y + 1 &&
        cursor.y - window.y <= marker.height + 6 &&
        cursor.y + cursor.height <= window.y + window.height
      );
    })
    .toBe(true);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await capture(page, "未読の先頭と直近の質問を表示");
  await page.reload();
  await expect(page.getByRole("region", { name: "直近" })).toBeVisible();
  expect(errors).toEqual([]);
});
