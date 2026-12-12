import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { createLifecycleSearchFixture } from "../../../test/lifecycle-search-fixture";
import { App } from "../../App";
import type { BufferController } from "../../buffer/controller";
import { createBrowserController } from "../../lib/browser";
import { createConversationApi } from "../../lib/conversation/api";
import type { ConversationEnvironment } from "../../lib/conversation/session";
import type { Snapshot } from "../../lib/conversation/types";
import { createConversationWorkspace } from "../../lib/conversation/workspace";
import type { ClosingSummary } from "../../../shared/lifecycle";
import { createLifecycleApi } from "../../lib/lifecycle/api";
import type { RealtimeSocket } from "../../lib/realtime";
import { parseRoute } from "../../lib/routes";
import { createNavigation } from "../../shell/navigation";
import { lineView } from "../../items/item-window.test-support";

vi.setConfig({ testTimeout: 15_000 });

const mainTitle = "会話: 在庫の設計";
const listTitle = "会話とスレッドの一覧";
const searchTitle = "issue と会話を検索";

function conversation(id: string): Snapshot {
  const thread = id.startsWith("t");
  return {
    conversation: {
      id,
      projectId: "p1",
      projectName: "予約",
      kind: thread ? "thread" : id === "issue-conv" ? "issue" : "chat",
      issueId: id === "issue-conv" ? "i1" : null,
      provider: "claude",
      parentConversationId: thread ? (id === "t-issue" ? "issue-conv" : "c1") : null,
      title: thread ? "在庫の質問" : "在庫の設計",
      cwd: "/workspace",
      worktree: null,
      runState: "idle",
      stopReason: null,
      resetsAt: null,
      lastSeq: thread ? 1 : 0,
      lastReadSeq: 0,
      lastPosition: null,
      closedAt: id === "closed" ? 90_000 : null,
    },
    draft: null,
    queue: [],
    pendingAnswers: null,
    pendingPermission: null,
    backgroundWait: null,
  };
}

const emptySummary: ClosingSummary = {
  runState: "idle",
  remaining: {
    uncommitted: { ok: true, items: [], more: 0 },
    unpushed: { ok: true, count: 0, upstream: true },
    stock: { questions: 0, instructions: 0 },
    runningThreads: [],
  },
  git: true,
};
const leftover: ClosingSummary = {
  ...emptySummary,
  remaining: { ...emptySummary.remaining, stock: { questions: 0, instructions: 1 } },
};
const footer = "閉じても、会話の内容と未送信のストックは残ります。続きを送ると再開します。";
type Request = { method: string; path: string; body: unknown };
const thread = (id: string, title: string, closedAt: number | null, lastActivityAt: number) => ({
  id,
  title,
  runState: "working",
  closedAt,
  lastActivityAt,
});
const results = [
  {
    type: "issue",
    id: "i1",
    projectId: "p1",
    number: 1,
    title: "在庫確認",
    state: "draft",
    lastActivityAt: 90_000,
  },
  {
    type: "conversation",
    kind: "chat",
    id: "c1",
    projectId: "p1",
    title: "在庫の設計",
    runState: "idle",
    closedAt: null,
    lastActivityAt: 80_000,
  },
  {
    type: "conversation",
    kind: "thread",
    id: "t1",
    projectId: "p1",
    parentId: "c1",
    title: "在庫の質問",
    runState: "working",
    closedAt: 69_000,
    lastActivityAt: 70_000,
  },
];

beforeEach(() => sessionStorage.clear());

function mount(
  url = "/conversations/c1",
  respond?: (request: Request) => Response | Promise<Response> | undefined,
  environment?: Partial<ConversationEnvironment>,
) {
  window.history.replaceState({}, "", url);
  const requests: Request[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = {
      path: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    };
    requests.push(request);
    const custom = await respond?.(request);
    if (custom) return custom;
    if (request.path.endsWith("/closing-summary")) return Response.json(emptySummary);
    if (request.path === "/api/projects")
      return Response.json({
        projects: [
          { id: "p1", name: "予約", conversations: [], issues: [] },
          { id: "p2", name: "棚卸", conversations: [], issues: [] },
        ],
      });
    if (request.path === "/api/projects/p1/conversations")
      return Response.json({
        conversations: [
          {
            id: "closed",
            title: "閉じた相談",
            runState: "idle",
            closedAt: 75_000,
            lastActivityAt: 75_000,
            threads: [
              thread("t2", "後の子スレッド", 77_000, 77_000),
              thread("t1", "先の子スレッド", null, 76_000),
            ],
          },
        ],
        issueThreads: [
          {
            issue: { id: "i1", number: 1, title: "issue の親" },
            threads: [thread("t-issue", "issue の子", null, 82_000)],
          },
        ],
      });
    if (request.path === "/api/projects/p2/conversations")
      return Response.json({
        conversations: [
          {
            id: "c2",
            title: "新しい相談",
            runState: "waiting_answer",
            closedAt: null,
            lastActivityAt: 90_000,
            threads: [],
          },
        ],
        issueThreads: [],
      });
    if (request.path.startsWith("/api/search?"))
      return Response.json({ results, truncated: false });
    if (request.method === "DELETE") return Response.json({ deleted: ["closed", "t1", "t2"] });
    if (request.path.endsWith("/close"))
      return Response.json({ closedAt: 100_000, worktree: null });
    if (request.path.endsWith("/messages"))
      return Response.json({ result: "delivered", queueItem: null }, { status: 202 });
    if (request.path.includes("/events?")) {
      const events = request.path.includes("/t")
        ? [
            {
              seq: 1,
              type: "assistant_text",
              payload: { text: "在庫を確認しました", parent_tool_use_id: null },
              createdAt: 1,
            },
          ]
        : [];
      return Response.json({ events, lastSeq: events.length, hasMore: false });
    }
    const id = request.path.split("/").at(-1)!;
    return Response.json(conversation(id));
  };
  const navigation = createNavigation(parseRoute(url), () => {});
  const browser = createBrowserController(window, navigation.open);
  const send = vi.fn<(data: string) => void>();
  const socket: RealtimeSocket = {
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send,
    close: vi.fn(),
  };
  const workspace = createConversationWorkspace(
    createConversationApi(fetcher),
    browser.controller,
    {
      clientId: "test",
      id: () => "msg",
      now: () => 100_000,
      schedule: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
      ...environment,
    },
    () => socket,
    { lifecycle: { api: createLifecycleApi(fetcher) } },
  );
  const stop = workspace.start();
  const ui = render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <App
        controller={browser.controller}
        navigation={navigation}
        loadScreen={workspace.loadScreen}
        renderRight={workspace.renderRight}
      />
    </SWRConfig>,
  );
  return {
    controller: browser.controller,
    requests,
    socket,
    send,
    close() {
      ui.unmount();
      stop();
      browser.dispose();
    },
  };
}

function editor(region: string): EditorView {
  return lineView(screen.getByRole("region", { name: region }));
}

function key(view: EditorView, ...keys: string[]) {
  act(() => {
    for (const key of keys) fireEvent.keyDown(view.contentDOM, { key });
  });
}
function choose(region: string, text: string) {
  const view = editor(region);
  const line = Array.from({ length: view.state.doc.lines }, (_, index) =>
    view.state.doc.line(index + 1),
  ).find((line) => line.text.includes(text));
  expect(line).toBeDefined();
  act(() => {
    view.contentDOM.focus();
    view.dispatch({ selection: { anchor: line!.from } });
  });
  return view;
}
const dialog = () => screen.queryByRole("dialog", { name: "会話を閉じますか?" });
function press(value: string) {
  act(() => {
    fireEvent.keyDown(dialog()!, { key: value });
  });
}
const closeRequests = (requests: Request[]) =>
  requests.filter(({ method, path }) => method === "POST" && path.endsWith("/close"));
async function find(region: string, text: string) {
  await screen.findByRole("region", { name: region });
  await waitFor(() => expect(editor(region).state.doc.toString()).toContain(text));
}

it("（US-076）残りのある会話のモーダルで n を押すと、閉じずに会話へ戻り、指示を書ける", async () => {
  const app = mount("/conversations/c1", (request) =>
    request.path.endsWith("/closing-summary") ? Response.json(leftover) : undefined,
  );
  try {
    await screen.findByRole("region", { name: mainTitle });
    key(editor(mainTitle), " ", "z");
    await waitFor(() => expect(dialog()).not.toBeNull());
    press("n");
    expect(dialog()).toBeNull();
    expect(editor(mainTitle).hasFocus).toBe(true);
    key(editor(mainTitle), "i");
    expect(screen.getByRole("textbox", { name: "指示" })).toBeVisible();
    expect(closeRequests(app.requests)).toEqual([]);
  } finally {
    app.close();
  }
});

it("（US-076）AI が作業中で確かめられなかった項目がある会話では、残りだけを並べたモーダルが出て、y で止める指定を付けて閉じ、一覧へ移る", async () => {
  const app = mount("/conversations/c1", (request) =>
    request.path.endsWith("/closing-summary")
      ? Response.json({
          ...emptySummary,
          runState: "working",
          remaining: {
            ...emptySummary.remaining,
            uncommitted: { ok: false, error: "10 秒で取得を打ち切りました" },
          },
        })
      : undefined,
  );
  try {
    await screen.findByRole("region", { name: mainTitle });
    key(editor(mainTitle), " ", "z");
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(dialog()!.textContent).toBe(
      "会話を閉じますか?y AI を止めて閉じるn やめる" +
        "会話: 在庫の設計 に、残っているものがあります。" +
        "AI の作業作業中です。閉じると止めます" +
        "未コミットの変更確かめられませんでした (10 秒で取得を打ち切りました)" +
        footer,
    );
    press("y");
    await screen.findByRole("region", { name: "一覧" });
    expect(app.requests.filter((r) => r.method === "POST")).toEqual([
      { method: "POST", path: "/api/conversations/c1/close", body: { stopIfWorking: true } },
    ]);
    expect(dialog()).toBeNull();
  } finally {
    app.close();
  }
});

it("（US-076）残りの無い会話は確認を出さずに閉じ、閉じているあいだにもう一度閉じる操作をしても送らず、閉じたら一覧へ移って worktree を消したことを出す", async () => {
  let finish: (response: Response) => void = () => {};
  const closing = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const app = mount("/conversations/c1", (request) =>
    request.path.endsWith("/close") ? closing : undefined,
  );
  try {
    await screen.findByRole("region", { name: mainTitle });
    key(editor(mainTitle), " ", "z");
    await waitFor(() => expect(closeRequests(app.requests)).toHaveLength(1));
    expect(dialog()).toBeNull();
    expect(screen.getByLabelText("メッセージ")).toHaveTextContent("会話を閉じています");
    key(editor(mainTitle), " ", "z");
    await act(async () => {});
    expect(closeRequests(app.requests)).toEqual([
      { method: "POST", path: "/api/conversations/c1/close", body: { stopIfWorking: false } },
    ]);
    await act(async () =>
      finish(
        Response.json({
          closedAt: 100_000,
          worktree: { name: "chat-20261206-2229", result: "removed", message: null },
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("メッセージ")).toHaveTextContent(
        "会話: 在庫の設計 を閉じ、worktree chat-20261206-2229 を消しました。Space b の一覧から開き直せます",
      ),
    );
    expect(location.pathname).toBe("/");
  } finally {
    app.close();
  }
});

it.each([["在庫の質問", "/conversations/c1?thread=t1"]])(
  "検索結果「%s」で Enter を押すと対応する対象を開く",
  async (title, path) => {
    const app = mount();
    try {
      await screen.findByRole("region", { name: mainTitle });
      key(editor(mainTitle), " ", "f");
      const command = screen.getByRole("textbox", { name: "コマンド" });
      expect(command).toHaveValue("find ");
      fireEvent.change(command, { target: { value: "find 在庫" } });
      fireEvent.keyDown(command, { key: "Enter" });
      await find(searchTitle, title);
      expect(
        screen.getByRole("region", { name: searchTitle }).querySelectorAll(".cm-editor"),
      ).toHaveLength(0);
      key(choose(searchTitle, title), "Enter");
      await waitFor(() => expect(location.pathname + location.search).toBe(path));
      expect(app.requests).toContainEqual({
        method: "GET",
        path: "/api/search?q=%E5%9C%A8%E5%BA%AB",
        body: null,
      });
      const panel = await screen.findByRole("region", { name: "スレッド: 在庫の質問" });
      await within(panel).findByText("在庫を確認しました");
    } finally {
      app.close();
    }
  },
);

it("SQLite の検索応答で閉じた会話・終えたスレッド・下書き issue を表示し、Enter で開く", async () => {
  const server = createLifecycleSearchFixture();
  const query = "在庫";
  const searchUrl = "/search?" + new URLSearchParams({ q: query });
  const app = mount(searchUrl, ({ path }) =>
    path.startsWith("/api/search?") ? server.request(path) : undefined,
  );
  try {
    const targets = [
      ["在庫の閉じた相談", "/conversations/closed"],
      ["在庫の終えたスレッド", "/conversations/closed?thread=t1"],
      ["引き当ての改善", "/issues/i1/edit"],
    ] as const;
    for (const [title] of targets) await find(searchTitle, title);
    expect(editor(searchTitle).state.doc.toString()).toContain("3 件");
    for (const [title, url] of targets) {
      await find(searchTitle, title);
      key(choose(searchTitle, title), "Enter");
      await waitFor(() => expect(location.pathname + location.search).toBe(url));
      await act(async () => app.controller.navigate(searchUrl));
    }
  } finally {
    await act(async () => app.close());
    server.close();
  }
});

it("プロジェクト横断で親子を並べ、y 以外では削除せず、y で選んだ会話だけを削除する", async () => {
  const app = mount();
  try {
    await screen.findByRole("region", { name: mainTitle });
    key(editor(mainTitle), " ", "b");
    await find(listTitle, "後の子スレッド");
    expect(
      screen.getByRole("region", { name: listTitle }).querySelectorAll(".cm-editor"),
    ).toHaveLength(0);
    const rows = editor(listTitle)
      .state.doc.toString()
      .split("\n")
      .filter((line) => line.includes("秒前"));
    expect(rows).toEqual([
      "会話: 新しい相談  判断待ち  棚卸  10秒前",
      "#1 issue の親    予約  18秒前",
      "  スレッド: issue の子  作業中  予約  18秒前",
      "会話: 閉じた相談  閉じた  予約  25秒前",
      "  スレッド: 先の子スレッド  作業中  予約  24秒前",
      "  スレッド: 後の子スレッド  終了  予約  23秒前",
    ]);
    const view = choose(listTitle, "会話: 閉じた相談");
    key(view, "d", "d");
    expect(screen.getByLabelText("操作の確認")).toHaveTextContent(
      "「閉じた相談」とそのスレッドを削除しますか?",
    );
    key(view, "Escape");
    expect({
      confirmation: screen.queryByLabelText("操作の確認"),
      message: screen.queryByLabelText("メッセージ"),
    }).toEqual({ confirmation: null, message: null });
    expect(app.requests.filter((r) => r.method === "DELETE")).toEqual([]);
    key(view, "d", "d", "y");
    await waitFor(() =>
      expect(app.requests.filter((r) => r.method === "DELETE")).toEqual([
        { method: "DELETE", path: "/api/conversations/closed", body: null },
      ]),
    );
    await act(async () => {});
    expect(screen.queryByLabelText("メッセージ")).toBeNull();
  } finally {
    app.close();
  }
});

it("会話とスレッドの一覧の issue の行で dd を押すと、取り下げる場所を知らせて削除しない", async () => {
  const app = mount("/convs");
  try {
    await find(listTitle, "#1 issue の親");
    key(choose(listTitle, "#1 issue の親"), "d", "d");
    expect(screen.getByRole("alert").textContent).toBe(
      "! issue は、一覧・ツリー・プロジェクトの画面で dd を押して取り下げます",
    );
    expect(app.requests.filter((r) => r.method === "DELETE")).toEqual([]);
  } finally {
    app.close();
  }
});

it("閉じる要求が 409 になると、状態が変わったことを出して会話に残り、残りを確かめ直さない", async () => {
  const app = mount("/conversations/c1", (request) => {
    if (request.path.endsWith("/closing-summary")) return Response.json(leftover);
    if (request.path.endsWith("/close"))
      return Response.json(
        { error: { code: "conflict", message: "AI が作業中です。止めて閉じるか、やめてください" } },
        { status: 409 },
      );
  });
  try {
    await screen.findByRole("region", { name: mainTitle });
    key(editor(mainTitle), " ", "z");
    await waitFor(() => expect(dialog()).not.toBeNull());
    press("y");
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "! 会話の状態が変わったので、閉じませんでした。もう一度閉じる操作をすると、残りを確かめ直します",
      ),
    );
    expect({
      summaries: app.requests.filter(({ path }) => path.endsWith("/closing-summary")).length,
      path: location.pathname,
    }).toEqual({ summaries: 1, path: "/conversations/c1" });
  } finally {
    app.close();
  }
});

it(":close で Git の管理外の会話を閉じる操作をすると、ストックの残りだけを並べ、閉じる要求が 503 なら会話に残ってエラーを出す", async () => {
  const app = mount("/conversations/c1", (request) => {
    if (request.path.endsWith("/closing-summary"))
      return Response.json({
        runState: "idle",
        git: false,
        remaining: { stock: { questions: 2, instructions: 1 }, runningThreads: [] },
      });
    if (request.path.endsWith("/close"))
      return Response.json(
        { error: { code: "runner_unavailable", message: "ランナーにつながりません" } },
        { status: 503 },
      );
  });
  try {
    await screen.findByRole("region", { name: mainTitle });
    await act(async () => app.controller.command("close"));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(dialog()!.textContent).toBe(
      "会話を閉じますか?y 閉じるn やめる" +
        "会話: 在庫の設計 に、残っているものがあります。" +
        "未送信のストック質問 2 件、指示 1 件" +
        footer,
    );
    press("y");
    expect((await screen.findByRole("alert")).textContent).toBe("! ランナーにつながりません");
    expect(location.pathname).toBe("/conversations/c1");
  } finally {
    app.close();
  }
});

it.each<{ label: string; open: (controller: BufferController) => void }>([
  {
    label: "ほかの確認",
    open: (controller) => controller.confirm("ほかの確認", controller.context(), () => {}),
  },
  { label: "画像のモーダル", open: (controller) => controller.openImageModal(["/a.png"], 0) },
  {
    label: "機能のモーダル",
    open: (controller) => controller.openModal({ content: null, receiveKey() {} }),
  },
])(
  "残りを確かめているあいだに「$label」が開かれると、残りがあってもモーダルを出さずに閉じず、閉じなかったことを出す",
  async ({ open }) => {
    let resolveSummary: (response: Response) => void = () => {};
    const summary = new Promise<Response>((resolve) => {
      resolveSummary = resolve;
    });
    const app = mount("/conversations/c1", (request) =>
      request.path.endsWith("/closing-summary") ? summary : undefined,
    );
    try {
      await screen.findByRole("region", { name: mainTitle });
      key(editor(mainTitle), " ", "z");
      act(() => open(app.controller));
      await act(async () => resolveSummary(Response.json(leftover)));
      expect({
        dialog: dialog(),
        message: app.controller.snapshot().notice,
        closes: closeRequests(app.requests),
      }).toEqual({
        dialog: null,
        message: { message: "残っているものがあるので、閉じませんでした", kind: "info" },
        closes: [],
      });
    } finally {
      app.close();
    }
  },
);

it("残りを確かめているあいだに別の画面へ移ると、確かめをやめてキーを溜めず、あとから届いた残りではモーダルを出さない", async () => {
  let resolveSummary: (response: Response) => void = () => {};
  const summary = new Promise<Response>((resolve) => {
    resolveSummary = resolve;
  });
  const app = mount("/conversations/c1", (request) =>
    request.path.endsWith("/closing-summary") ? summary : undefined,
  );
  try {
    await screen.findByRole("region", { name: mainTitle });
    key(editor(mainTitle), " ", "z");
    await act(async () => app.controller.navigate("/convs"));
    await find(listTitle, "会話: 新しい相談");
    const list = choose(listTitle, "会話: 新しい相談");
    key(list, "j");
    expect(app.controller.currentLine()?.text).toContain("#1 issue の親");
    await act(async () => resolveSummary(Response.json(leftover)));
    expect({ dialog: dialog(), notice: app.controller.snapshot().notice }).toEqual({
      dialog: null,
      notice: null,
    });
  } finally {
    app.close();
  }
});

it("issue の会話を締めくくるキーは取り下げ先を案内し、確認の API を呼ばない", async () => {
  const app = mount("/conversations/issue-conv");
  try {
    await screen.findByRole("region", { name: mainTitle });
    key(editor(mainTitle), " ", "z");
    expect(screen.getByRole("alert").textContent).toBe(
      "! 締めくくれるのは会話です。issue は、一覧・ツリー・プロジェクトの画面で dd を押して取り下げます",
    );
    expect(dialog()).toBeNull();
    expect(app.requests.filter(({ path }) => path.endsWith("/closing-summary"))).toEqual([]);
  } finally {
    app.close();
  }
});

it("閉じた会話を開いても読み取りだけで、入力欄から送ったときに再開を知らせる", async () => {
  const app = mount("/conversations/closed", (request) => {
    if (request.path.endsWith("/draft")) return Response.json({ draft: null, applied: true });
    if (request.path.endsWith("/closing-summary")) return Response.json(leftover);
  });
  try {
    await screen.findByRole("region", { name: mainTitle });
    expect(await screen.findByRole("status", { name: "メッセージ" })).toHaveTextContent(
      /^閉じた会話です。続きを書いて送ると再開します$/,
    );
    expect(app.requests.map(({ method }) => method).every((method) => method === "GET")).toBe(true);
    key(editor(mainTitle), " ", "z");
    await waitFor(() => expect(dialog()).not.toBeNull());
    press("n");
    expect(app.requests.map(({ method }) => method).every((method) => method === "GET")).toBe(true);
    key(editor(mainTitle), "i");
    const input = EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
    act(() => input.dispatch({ changes: { from: 0, insert: "続きをお願いします" } }));
    key(input, "Escape", "Enter");
    await waitFor(() =>
      expect(screen.getByRole("status", { name: "メッセージ" })).toHaveTextContent(
        /^会話を再開し、一覧に戻しました$/,
      ),
    );
    expect(app.requests.find(({ path }) => path.endsWith("/messages"))?.body).toMatchObject({
      text: "続きをお願いします",
    });
  } finally {
    app.close();
  }
});

it("issue の下のスレッドは元の会話を特定し、右に記録を出す", async () => {
  const app = mount("/convs");
  try {
    await find(listTitle, "issue の子");
    key(choose(listTitle, "issue の子"), "Enter");
    await waitFor(() =>
      expect(location.pathname + location.search).toBe("/conversations/issue-conv?thread=t-issue"),
    );
    const preview = await screen.findByRole("region", { name: "スレッド: 在庫の質問" });
    expect(await within(preview).findByText("在庫を確認しました")).toBeVisible();
    await act(async () => app.controller.navigate("/conversations/c1"));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "スレッド: 在庫の質問" })).toBeNull(),
    );
  } finally {
    app.close();
  }
});

it("（US-014）右のスレッドの記録でもツールの結果の画像を並びに出し、画像の行で Enter を押すとモーダルに出す", async () => {
  const url = "/api/conversations/t1/images/01J0000000000000000000000A";
  const app = mount("/conversations/c1?thread=t1", (request) =>
    request.path.startsWith("/api/conversations/t1/events?")
      ? Response.json({
          events: [
            {
              seq: 1,
              createdAt: 1,
              type: "tool_use",
              payload: {
                tool_use_id: "t",
                name: "take_screenshot",
                input: {},
                parent_tool_use_id: null,
              },
            },
            {
              seq: 2,
              createdAt: 1,
              type: "tool_result",
              payload: {
                tool_use_id: "t",
                is_error: false,
                content: "Took a screenshot.",
                truncated: false,
                bytes: 18,
                images: [{ id: "01J0000000000000000000000A", media_type: "image/png" }],
              },
            },
          ],
          lastSeq: 2,
          hasMore: false,
        })
      : undefined,
  );
  try {
    const threadTitle = "スレッド: 在庫の質問";
    await find(threadTitle, "▸ ツールの実行を表示 (1 件)");
    key(choose(threadTitle, "▸ ツールの実行を表示 (1 件)"), "Enter");
    await find(threadTitle, "▸ 結果を表示 (1 行・画像 1 件)");
    const preview = screen.getByRole("region", { name: threadTitle });
    expect(within(preview).queryByRole("img", { name: "画像 1 / 1" })).toBeNull();
    key(choose(threadTitle, "▸ 結果を表示 (1 行・画像 1 件)"), "Enter");
    await find(threadTitle, "画像 1 / 1");
    expect(within(preview).getByRole("img", { name: "画像 1 / 1" })).toHaveAttribute("src", url);
    key(choose(threadTitle, "画像 1 / 1"), "Enter");
    await waitFor(() =>
      expect(app.controller.snapshot().imageModal).toEqual({ urls: [url], index: 0 }),
    );
  } finally {
    app.close();
  }
});

it("（US-047）右のスレッドの記録でも発言の画像を並びに出し、画像 2 件の 2 件目の行で Enter を押すと発言の画像の並びの 2 件目からモーダルに出す", async () => {
  const urls = ["A", "B"].map(
    (id) => `/api/conversations/t1/images/01J000000000000000000000${id}0`,
  );
  const app = mount("/conversations/c1?thread=t1", (request) =>
    request.path.startsWith("/api/conversations/t1/events?")
      ? Response.json({
          events: [
            {
              seq: 1,
              createdAt: 1,
              type: "user_message",
              payload: {
                text: "この画面を見て",
                images: ["A", "B"].map((id) => ({
                  path: `images/t1/01J000000000000000000000${id}0.png`,
                  media_type: "image/png",
                })),
                origin: "developer",
              },
            },
          ],
          lastSeq: 1,
          hasMore: false,
        })
      : undefined,
  );
  try {
    const threadTitle = "スレッド: 在庫の質問";
    await find(threadTitle, "画像 2 / 2");
    const preview = screen.getByRole("region", { name: threadTitle });
    expect(within(preview).getByRole("img", { name: "画像 2 / 2" })).toHaveAttribute(
      "src",
      urls[1],
    );
    key(choose(threadTitle, "画像 2 / 2"), "Enter");
    await waitFor(() => expect(app.controller.snapshot().imageModal).toEqual({ urls, index: 1 }));
  } finally {
    app.close();
  }
});

it("（US-014）右に開いたスレッドの記録でもまとまりと結果を畳んで出し、要約の行の Enter で開閉でき、イベントが届いても開いたまとまりと結果は開いたまま残る", async () => {
  const records: unknown[] = [
    {
      seq: 1,
      createdAt: 1,
      type: "user_message",
      payload: { text: "調べて", images: [], origin: "developer" },
    },
    ...[
      ["read", "Read", { file_path: "/tmp/shop/src/a.ts" }],
      ["bash", "Bash", { command: "ls" }],
    ].map(([id, name, input], index) => ({
      seq: index + 2,
      createdAt: 1,
      type: "tool_use",
      payload: { tool_use_id: id, name, input, parent_tool_use_id: null },
    })),
    ...[
      ["read", "一\n\n  二"],
      ["bash", "a.ts"],
      ["missing", "記録の無い実行"],
    ].map(([id, content], index) => ({
      seq: index + 4,
      createdAt: 1,
      type: "tool_result",
      payload: { tool_use_id: id, is_error: false, content, truncated: false, bytes: 0 },
    })),
  ];
  const app = mount("/conversations/c1?thread=t1", (request) =>
    request.path.startsWith("/api/conversations/t1/events?")
      ? Response.json({ events: records, lastSeq: records.length, hasMore: false })
      : undefined,
  );
  try {
    act(() => app.socket.onopen?.());
    const threadTitle = "スレッド: 在庫の質問";
    await find(threadTitle, "▸ ツールの実行を表示 (3 件)");
    const folded = ["あなた", "調べて", "AI", "▸ ツールの実行を表示 (3 件)"];
    expect(editor(threadTitle).state.doc.toString()).toBe(folded.join("\n"));
    key(choose(threadTitle, "▸ ツールの実行を表示 (3 件)"), "Enter");
    const collapsed = [
      "あなた",
      "調べて",
      "AI",
      "▾ ツールの実行を隠す (3 件)",
      "● Read(/tmp/shop/src/a.ts)",
      "● Bash(ls)",
      "  ▸ 結果を表示 (2 行・Read(/tmp/shop/src/a.ts))",
      "  ▸ 結果を表示 (1 行・Bash(ls))",
      "  ▸ 結果を表示 (1 行)",
    ];
    await waitFor(() =>
      expect(editor(threadTitle).state.doc.toString()).toBe(collapsed.join("\n")),
    );
    key(choose(threadTitle, "▸ 結果を表示 (2 行・Read"), "Enter");
    const opened = [
      ...collapsed.slice(0, 6),
      "  ▾ 結果を隠す (2 行・Read(/tmp/shop/src/a.ts))",
      "  ⎿  一",
      "       二",
      ...collapsed.slice(7),
    ];
    await waitFor(() => expect(editor(threadTitle).state.doc.toString()).toBe(opened.join("\n")));
    records.push({
      seq: 7,
      createdAt: 1,
      type: "assistant_text",
      payload: { text: "読みました", parent_tool_use_id: null },
    });
    act(() =>
      app.socket.onmessage?.({
        data: JSON.stringify({
          topic: "conversation:t1",
          seq: 7,
          type: "event",
          payload: {
            ...(records[6] as object),
            conversation_id: "t1",
            created_at: 1,
            sdk_uuid: null,
          },
        }),
      }),
    );
    await find(threadTitle, "読みました");
    expect(editor(threadTitle).state.doc.toString()).toBe(
      [...opened, "AI", "読みました"].join("\n"),
    );
    key(choose(threadTitle, "▾ 結果を隠す (2 行・Read"), "Enter");
    await waitFor(() =>
      expect(editor(threadTitle).state.doc.toString()).toBe(
        [...collapsed, "AI", "読みました"].join("\n"),
      ),
    );
    key(choose(threadTitle, "▾ ツールの実行を隠す (3 件)"), "Enter");
    await waitFor(() =>
      expect(editor(threadTitle).state.doc.toString()).toBe(
        [...folded, "AI", "読みました"].join("\n"),
      ),
    );
  } finally {
    app.close();
  }
});

it("検索を開いたまま inbox の配信だけを受けて結果を読み直す", async () => {
  let changed = false;
  const app = mount("/search?q=在庫", (request) => {
    if (request.path.startsWith("/api/search?")) {
      return Response.json(
        changed
          ? { results: [{ ...results[0], title: "在庫の追加" }], truncated: true }
          : { results: [], truncated: false },
      );
    }
  });
  try {
    act(() => app.socket.onopen?.());
    await find(searchTitle, "一致する issue と会話はありません");
    changed = true;
    act(() =>
      app.socket.onmessage?.({
        data: JSON.stringify({ topic: "inbox", seq: 1, type: "changed", payload: {} }),
      }),
    );
    await find(searchTitle, "在庫の追加");
    expect(editor(searchTitle).state.doc.toString()).toContain("(100 件まで)");
  } finally {
    app.close();
  }
});

it("残りを確かめているあいだに Esc を押すと、確かめをやめ、あとから届いた応答では閉じない", async () => {
  let resolveSummary: (response: Response) => void = () => {};
  const summary = new Promise<Response>((resolve) => {
    resolveSummary = resolve;
  });
  const app = mount("/conversations/c1", (request) =>
    request.path.endsWith("/closing-summary") ? summary : undefined,
  );
  try {
    await screen.findByRole("region", { name: mainTitle });
    key(editor(mainTitle), " ", "z");
    expect(screen.getByLabelText("メッセージ")).toHaveTextContent(
      "残っているものを確かめています (Esc でやめる)",
    );
    key(editor(mainTitle), "Escape");
    expect(app.controller.snapshot().notice).toBeNull();
    await act(async () => resolveSummary(Response.json(emptySummary)));
    expect({ dialog: dialog(), closes: closeRequests(app.requests) }).toEqual({
      dialog: null,
      closes: [],
    });
  } finally {
    app.close();
  }
});

it.each([
  ["/convs", listTitle, "後の子スレッド", 0],
  ["/search?q=在庫", searchTitle, "在庫の質問", 0],
  ["/conversations/c1?thread=t1", "スレッド: 在庫の質問", "在庫を確認しました", 3],
])("%s の再読込で実行を読み込んでからカーソルを復元する", async (url, title, target, column) => {
  const first = mount(url);
  try {
    await find(title, target);
    const view = choose(title, target);
    act(() => view.dispatch({ selection: { anchor: view.state.selection.main.head + 3 } }));
  } finally {
    first.close();
  }
  const second = mount(url);
  try {
    await find(title, target);
    const view = editor(title);
    const head = view.state.selection.main.head;
    expect(view.state.doc.lineAt(head).text).toContain(target);
    expect(head - view.state.doc.lineAt(head).from).toBe(column);
  } finally {
    second.close();
  }
});

it("右のスレッドの表示・再接続・終了を閲覧中の会話として配信する", async () => {
  const scheduled = new Map<number, () => void>();
  const app = mount("/conversations/c1?thread=t1", undefined, {
    schedule(callback, delay) {
      scheduled.set(delay, callback);
      return () => {
        if (scheduled.get(delay) === callback) scheduled.delete(delay);
      };
    },
  });
  const shown = () =>
    app.send.mock.calls
      .map(([wire]) => JSON.parse(wire))
      .filter((message) => message.op === "shown")
      .at(-1)
      ?.topics?.sort();
  try {
    act(() => app.socket.onopen?.());
    await find(mainTitle, "");
    const threadTitle = "スレッド: 在庫の質問";
    await find(threadTitle, "在庫を確認しました");
    expect(editor(threadTitle).contentDOM).toHaveFocus();
    expect(shown()).toEqual(["conversation:c1", "conversation:t1"]);
    act(() => {
      app.socket.onclose?.();
      scheduled.get(500)?.();
      app.socket.onopen?.();
    });
    expect(shown()).toEqual(["conversation:c1", "conversation:t1"]);
    key(editor(threadTitle), "q");
    expect(shown()).toEqual(["conversation:c1"]);
    expect(editor(mainTitle).contentDOM).toHaveFocus();
  } finally {
    app.close();
  }
});

it("一覧の経過表示を環境の30秒タイマーで更新し、画面を離れると解放する", async () => {
  let now = 100_000;
  const scheduled = new Set<() => void>();
  const app = mount("/convs", undefined, {
    now: () => now,
    schedule(callback, delay) {
      if (delay === 30_000) scheduled.add(callback);
      return () => scheduled.delete(callback);
    },
  });
  try {
    await find(listTitle, "10秒前");
    const [tick] = scheduled;
    expect(scheduled.size).toBe(1);
    now += 30_000;
    act(() => {
      scheduled.delete(tick);
      tick();
    });
    await find(listTitle, "40秒前");
    expect(scheduled.size).toBe(1);
  } finally {
    app.close();
  }
  expect(scheduled.size).toBe(0);
});

it("ワークスペースを切り替えて会話の画面を外したら、残りなしの応答が届いても会話を閉じない", async () => {
  let finish!: (response: Response) => void;
  const summary = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const app = mount("/conversations/c1", ({ path }) =>
    path.endsWith("/closing-summary") ? summary : undefined,
  );
  try {
    await screen.findByRole("region", { name: mainTitle });
    key(editor(mainTitle), " ", "z", "j");
    expect(app.requests.filter(({ path }) => path.endsWith("/closing-summary"))).toEqual([
      { method: "GET", path: "/api/conversations/c1/closing-summary", body: null },
    ]);
  } finally {
    app.close();
  }
  await act(async () => finish(Response.json(emptySummary)));
  expect([closeRequests(app.requests), app.controller.snapshot().notice]).toEqual([[], null]);
});

it("閉じる要求を送ってから画面を外したら、閉じた応答で通知も移動もしない", async () => {
  let finish!: (response: Response) => void;
  const closing = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const app = mount("/conversations/c1", ({ path }) =>
    path.endsWith("/close") ? closing : undefined,
  );
  try {
    await screen.findByRole("region", { name: mainTitle });
    key(editor(mainTitle), " ", "z");
    await waitFor(() =>
      expect(closeRequests(app.requests)).toEqual([
        { method: "POST", path: "/api/conversations/c1/close", body: { stopIfWorking: false } },
      ]),
    );
  } finally {
    app.close();
  }
  await act(async () => finish(Response.json({ closedAt: 10, worktree: null })));
  expect([app.controller.options.url, app.controller.snapshot().notice]).toEqual([
    "/conversations/c1",
    null,
  ]);
});

it("取り下げのキーを解除したときは :close のメッセージからキーだけを省く", async () => {
  const app = mount("/conversations/issue-conv");
  try {
    await screen.findByRole("region", { name: mainTitle });
    app.controller.options.keymap = {
      load: async () => ({ version: 1, entries: [{ context: "normal", keys: "dd", to: null }] }),
      save: vi.fn(),
      subscribe: () => () => {},
    };
    let stop!: () => void;
    await act(async () => {
      stop = app.controller.start();
    });
    await act(() => app.controller.command("close"));
    expect(screen.getByRole("alert").textContent).toBe(
      "! 締めくくれるのは会話です。issue は、一覧・ツリー・プロジェクトの画面で取り下げます",
    );
    stop();
  } finally {
    app.close();
  }
});

it("スレッドのプレビューで展開操作のない差分は残り行数だけを案内する", async () => {
  const event = {
    type: "diff",
    seq: 1,
    createdAt: 1,
    payload: {
      tool_use_id: "tool",
      change: "create",
      path: "x",
      hunks: [],
      content: Array.from({ length: 26 }, () => "a").join("\n"),
      truncated: false,
    },
  };
  const app = mount("/conversations/c1?thread=t1", (request) =>
    request.path.startsWith("/api/conversations/t1/events?")
      ? Response.json({ events: [event], lastSeq: 1, hasMore: false })
      : undefined,
  );
  try {
    const title = "スレッド: 在庫の質問";
    await find(title, "▸ ツールの実行を表示");
    key(choose(title, "▸ ツールの実行を表示"), "Enter");
    await find(title, "残り 16 行");
    const doc = editor(title).state.doc;
    expect(doc.line(doc.lines).text).toBe("1  残り 16 行  ");
  } finally {
    app.close();
  }
});
