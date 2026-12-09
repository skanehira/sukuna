import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { InboxCard, InboxResponse, ProjectsResponse } from "../../../shared/inbox/schema";
import { App, type ScreenLoader } from "../../App";
import { createBrowserController } from "../../lib/browser";
import { createConversationApi } from "../../lib/conversation/api";
import type { Snapshot } from "../../lib/conversation/types";
import { createConversationWorkspace } from "../../lib/conversation/workspace";
import { createInboxApi, InboxStore } from "../../lib/inbox-store";
import { board, card } from "../../lib/inbox.test-support";
import { createLifecycleApi } from "../../lib/lifecycle/api";
import type { RealtimeSocket } from "../../lib/realtime";
import { parseRoute } from "../../lib/routes";
import { worktreeSelection } from "../../lib/worktree-location";
import { InboxPage } from "../../pages/inbox";
import { registerBoardActions } from "../board/Board";
import { fullMotion } from "../working-line";
import { ProjectPage } from "../../pages/project";
import { createNavigation } from "../../shell/navigation";
import { Tree, registerTreeActions } from "../tree";
import { lineView } from "../../items/item-window.test-support";
import { itemRows } from "../../items/item-window.test-support";

vi.setConfig({ testTimeout: 15_000 });

const tree = "sukuna";
const inboxTitle = "一覧";
const projectTitle = "shop-api";
const closing = (title: string) => "会話を締めくくる: " + title;
const emptySummary = {
  working: false,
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
  git: true,
};
type Request = { method: string; path: string };
type Data = { inbox: InboxResponse; projects: ProjectsResponse; project: InboxResponse };

function issueCard(id: string, number: number, title: string, patch: Partial<InboxCard> = {}) {
  return card({
    key: `issue:${id}`,
    kind: "issue",
    id,
    title: `#${number} ${title}`,
    issue: { number, state: "triage", stopReason: null },
    ...patch,
  });
}
function closedCard(id: string, number: number, title: string, state: "done" | "withdrawn") {
  return issueCard(id, number, title, {
    sign: state,
    section: null,
    reason: null,
    status: "",
    stage: null,
    unread: false,
    closedAt: 60_000,
    issue: { number, state, stopReason: null },
  });
}
const c1 = card({ key: "conversation:c1", id: "c1", title: "会話: 予約 API の壁打ち" });
const c2 = card({
  key: "conversation:c2",
  id: "c2",
  title: "会話: 在庫の相談",
  sign: "instruction",
  section: "instruction",
  reason: "turn_ended",
});
function initialData(): Data {
  return {
    inbox: board({ urgent: [c1, c2, issueCard("i1", 42, "在庫の引き当て")] }),
    projects: {
      urgent: [],
      projects: [
        {
          id: "p",
          name: "shop-api",
          flowPaused: false,
          counts: { decision: 0, instruction: 0, working: 0 },
          conversations: [
            { id: "c1", title: "予約 API の壁打ち", sign: "decision", unread: false },
            { id: "c2", title: "", sign: "instruction", unread: false },
          ],
          issues: [
            {
              id: "i1",
              number: 42,
              title: "在庫の引き当て",
              state: "triage",
              sign: "decision",
              unread: false,
            },
          ],
          terminals: [],
        },
      ],
    },
    project: board(
      {
        urgent: [issueCard("i1", 42, "在庫の引き当て")],
        reply: [c1, { ...c2, title: "会話: (題名なし)" }],
        done: [
          closedCard("d1", 7, "済んだ件", "done"),
          closedCard("w1", 8, "やめた件", "withdrawn"),
        ],
      },
      { draft: true, totals: { done: 3 } },
    ),
  };
}
function snapshot(id: string): Snapshot {
  return {
    conversation: {
      id,
      projectId: "p",
      projectName: "shop-api",
      kind: "chat",
      issueId: null,
      parentConversationId: null,
      title: id === "c1" ? "予約 API の壁打ち" : "在庫の相談",
      cwd: "/workspace",
      worktree: null,
      runState: "idle",
      stopReason: null,
      resetsAt: null,
      lastSeq: 0,
      lastReadSeq: 0,
      lastPosition: null,
      closedAt: null,
    },
    draft: null,
    queue: [],
    pendingAnswers: null,
    pendingPermission: null,
    backgroundWait: null,
  };
}
function removeCard(data: Data, id: string) {
  for (const column of [...data.inbox.columns, ...data.project.columns])
    column.cards = column.cards.filter((value) => value.id !== id);
}
function removeConversation(data: Data, id: string) {
  removeCard(data, id);
  for (const project of data.projects.projects)
    project.conversations = project.conversations.filter((value) => value.id !== id);
}
function removeIssue(data: Data, id: string) {
  removeCard(data, id);
  for (const project of data.projects.projects)
    project.issues = project.issues.filter((value) => value.id !== id);
}

const disposals: (() => void)[] = [];
beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  disposals.splice(0).forEach((dispose) => dispose());
});

function mount(
  url: string,
  data = initialData(),
  respond?: (request: Request) => Response | undefined,
) {
  window.history.replaceState({}, "", url);
  const requests: Request[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    requests.push({ method, path });
    const custom = respond?.({ method, path });
    if (custom) return custom;
    if (path === "/api/inbox") return Response.json(structuredClone(data.inbox));
    if (path === "/api/projects") return Response.json(structuredClone(data.projects));
    if (path.startsWith("/api/inbox?project=p"))
      return Response.json(structuredClone(data.project));
    if (path.endsWith("/closing-summary")) return Response.json(emptySummary);
    if (method === "POST" && path.endsWith("/close")) {
      removeConversation(data, path.split("/")[3]);
      return Response.json({ closedAt: 100_000, worktree: null });
    }
    if (method === "POST" && path.endsWith("/withdraw")) {
      removeIssue(data, path.split("/")[3]);
      return Response.json({ stoppedDependents: [] });
    }
    if (path.includes("/events?")) return Response.json({ events: [], lastSeq: 0, hasMore: false });
    return Response.json(snapshot(path.split("/").at(-1)!));
  };
  const timer = (fn: () => void, ms: number) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  };
  const inboxApi = createInboxApi(fetcher);
  const inbox = new InboxStore(inboxApi, {
    now: () => 120_000,
    schedule: timer,
    storage: sessionStorage,
  });
  const navigation = createNavigation(parseRoute(url), () => {});
  const browser = createBrowserController(window, navigation.open);
  const notify = vi.fn<(message: string, kind: "error" | "info") => void>();
  browser.controller.options.notify = notify;
  const socket: RealtimeSocket = {
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send: () => {},
    close: () => {},
  };
  const conversationApi = createConversationApi(fetcher);
  const workspace = createConversationWorkspace(
    conversationApi,
    browser.controller,
    { clientId: "test", id: () => "msg", now: () => 120_000, schedule: timer },
    () => socket,
    { inbox, lifecycle: { api: createLifecycleApi(fetcher), openExternal: () => {} } },
  );
  const rowActions = { openClosing: workspace.openClosing, withdraw: inboxApi.withdraw };
  const stops = [
    workspace.start(),
    registerBoardActions(browser.controller, ["inbox", "project"]),
    registerTreeActions(browser.controller, inbox, rowActions, { end: async () => {} }),
  ];
  const pageOptions = {
    store: inbox,
    controller: browser.controller,
    rows: rowActions,
    removeWorktree: async () => {
      throw Error("not used");
    },
    worktreeSelection: worktreeSelection(window.sessionStorage),
    motion: fullMotion,
    schedule: timer,
  };
  const loadScreen: ScreenLoader = async (route) => {
    if (route.kind === "home")
      return {
        kind: "ready",
        title: inboxTitle,
        fullWindow: true,
        content: <InboxPage {...pageOptions} />,
      };
    if (route.kind === "project" && route.id)
      return {
        kind: "ready",
        title: "プロジェクト",
        fullWindow: true,
        content: (
          <ProjectPage
            key={route.id}
            {...pageOptions}
            id={route.id}
            startConversation={conversationApi.start}
          />
        ),
      };
    return workspace.loadScreen(route);
  };
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <App
        controller={browser.controller}
        navigation={navigation}
        loadScreen={loadScreen}
        renderTree={(route) => (
          <Tree
            store={inbox}
            route={route}
            terminals={{ open: async () => {} }}
            motion={fullMotion}
            schedule={() => () => {}}
          />
        )}
        renderRight={workspace.renderRight}
      />
    </SWRConfig>,
  );
  disposals.push(() => {
    stops.forEach((stop) => stop());
    inbox.dispose();
    browser.dispose();
  });
  return { controller: browser.controller, requests, notify, data };
}

function editor(region: string): EditorView {
  return lineView(screen.getByRole("region", { name: region }));
}
function key(view: EditorView, ...keys: string[]) {
  act(() => {
    for (const value of keys) fireEvent.keyDown(view.contentDOM, { key: value });
  });
}
function lines(region: string) {
  return editor(region).state.doc.toString().split("\n");
}
function choose(region: string, text: string) {
  const view = editor(region);
  const index = lines(region).findIndex((line) => line.includes(text));
  expect(index).toBeGreaterThanOrEqual(0);
  act(() => {
    view.contentDOM.focus();
    view.dispatch({ selection: { anchor: view.state.doc.line(index + 1).from } });
  });
  return view;
}
async function find(region: string, text: string) {
  await screen.findByRole("region", { name: region });
  await waitFor(() => expect(lines(region).some((line) => line.includes(text))).toBe(true));
}
const closeRequests = (requests: Request[]) =>
  requests.filter(({ method, path }) => method === "POST" && path.endsWith("/close"));

it.each([
  ["一覧", "/", inboxTitle, "会話: 予約 API の壁打ち", "予約 API の壁打ち"],
  ["ツリー", "/", tree, "会話: (題名なし)", "(題名なし)"],
  ["プロジェクトの画面", "/projects/p", projectTitle, "会話: (題名なし)", "(題名なし)"],
])(
  "%s の会話の行で dd を押すと、主の画面を変えずに右に「会話を締めくくる: <題名>」を開く",
  async (_place, url, region, line, title) => {
    const app = mount(url);
    await find(region, line);
    key(choose(region, line), "d", "d");
    const right = await screen.findByRole("region", { name: closing(title) });
    await waitFor(() => expect(editor(closing(title)).hasFocus).toBe(true));
    expect(right).toBeVisible();
    expect(location.pathname).toBe(url);
    expect(app.requests.filter(({ path }) => path.startsWith("/api/conversations/"))).toEqual([
      {
        method: "GET",
        path: `/api/conversations/${title === "(題名なし)" ? "c2" : "c1"}/closing-summary`,
      },
    ]);
  },
);

function menuTexts(region: string) {
  const window = editor(region).contentDOM;
  return itemRows(window)
    .filter((row) => row.dataset.kind === "menu")
    .map((row) => row.querySelector(".item-text")?.textContent ?? "");
}

it("（US-076）一覧の行から開いた締めくくりで「やめて戻る」を選ぶと、閉じずに一覧の行へカーソルを戻す", async () => {
  const app = mount("/");
  await find(inboxTitle, "会話: 予約 API の壁打ち");
  key(choose(inboxTitle, "会話: 予約 API の壁打ち"), "d", "d");
  const right = closing("予約 API の壁打ち");
  await find(right, "やめて戻る");
  expect(menuTexts(right)).toEqual(["1  この会話を閉じる", "2  やめて戻る"]);
  key(choose(right, "やめて戻る"), "Enter");
  await waitFor(() => expect(app.controller.right.current).toBeNull());
  expect(app.controller.snapshot().active).toBe("main");
  expect(app.controller.currentLine()?.id).toBe("conversation:c1");
  expect(closeRequests(app.requests)).toEqual([]);
});

it("一覧の行から開いた締めくくりで閉じると、一覧のまま読み直して行を外し、お知らせに行の題名を出す", async () => {
  const app = mount("/");
  await find(inboxTitle, "会話: 予約 API の壁打ち");
  key(choose(inboxTitle, "会話: 予約 API の壁打ち"), "d", "d");
  const right = closing("予約 API の壁打ち");
  await find(right, "この会話を閉じる");
  key(choose(right, "この会話を閉じる"), "Enter");
  await waitFor(() =>
    expect(app.notify).toHaveBeenCalledWith(
      "会話: 予約 API の壁打ち を閉じました。Space b の一覧から開き直せます",
      "info",
    ),
  );
  expect(closeRequests(app.requests)).toEqual([
    { method: "POST", path: "/api/conversations/c1/close" },
  ]);
  expect(location.pathname).toBe("/");
  await waitFor(() =>
    expect(app.controller.windowLines("main").map((line) => line.id)).toEqual([
      "conversation:c2",
      "issue:i1",
    ]),
  );
  expect(app.controller.right.current).toBeNull();
  expect(app.controller.snapshot().active).toBe("main");
});

it("ツリーの行から開いた締めくくりで閉じると、プロジェクトの画面とツリーを読み直し、カーソルをツリーへ戻す", async () => {
  const app = mount("/projects/p");
  await find(projectTitle, "会話: 予約 API の壁打ち");
  await find(tree, "会話: 予約 API の壁打ち");
  key(choose(tree, "会話: 予約 API の壁打ち"), "d", "d");
  const right = closing("予約 API の壁打ち");
  await find(right, "この会話を閉じる");
  key(choose(right, "この会話を閉じる"), "Enter");
  await waitFor(() => expect(lines(tree)).not.toContain("?会話: 予約 API の壁打ち"));
  expect(lines(tree)).toEqual([
    "一覧",
    "要対応0",
    "要対応はありません",
    "shop-api",
    "›会話: (題名なし)",
    "?#42 在庫の引き当て",
    "アプリ",
    "設定",
    "ヘルプ",
  ]);
  expect(
    app.controller
      .windowLines("main")
      .filter((line) => line.group === "reply")
      .map((line) => line.id),
  ).toEqual(["conversation:c2", "start"]);
  expect(location.pathname).toBe("/projects/p");
  expect(app.controller.snapshot().active).toBe("tree");
});

it("ツリーの行から、主に開いている会話を閉じると一覧へ移る", async () => {
  const app = mount("/conversations/c1");
  await screen.findByRole("region", { name: "会話: 予約 API の壁打ち" });
  await find(tree, "会話: 予約 API の壁打ち");
  key(choose(tree, "会話: 予約 API の壁打ち"), "d", "d");
  const right = closing("予約 API の壁打ち");
  await find(right, "この会話を閉じる");
  key(choose(right, "この会話を閉じる"), "Enter");
  await waitFor(() => expect(location.pathname).toBe("/"));
  await screen.findByRole("region", { name: inboxTitle });
  expect(closeRequests(app.requests)).toEqual([
    { method: "POST", path: "/api/conversations/c1/close" },
  ]);
});

it("締めくくりを開いたまま別の会話の行で dd を押すと右を切り替え、Ctrl+h で前の会話の締めくくりへ戻らない", async () => {
  const app = mount("/");
  await find(inboxTitle, "会話: 予約 API の壁打ち");
  key(choose(inboxTitle, "会話: 予約 API の壁打ち"), "d", "d");
  await find(closing("予約 API の壁打ち"), "この会話を閉じる");
  key(choose(inboxTitle, "会話: 在庫の相談"), "d", "d");
  const next = closing("在庫の相談");
  await find(next, "この会話を閉じる");
  expect(app.controller.right.current).toMatchObject({ view: "closing", target: "c2" });
  act(() => {
    fireEvent.keyDown(editor(next).contentDOM, { key: "h", ctrlKey: true });
  });
  await waitFor(() => expect(app.controller.right.current).toBeNull());
  expect(closeRequests(app.requests)).toEqual([]);
});

it("一覧の行から開いた締めくくりを、ツリーの同じ会話の行の dd で開き直してからやめると、カーソルをツリーへ戻す", async () => {
  const app = mount("/");
  await find(inboxTitle, "会話: 予約 API の壁打ち");
  await find(tree, "会話: 予約 API の壁打ち");
  key(choose(inboxTitle, "会話: 予約 API の壁打ち"), "d", "d");
  const right = closing("予約 API の壁打ち");
  await find(right, "やめて戻る");
  key(choose(tree, "会話: 予約 API の壁打ち"), "d", "d");
  await waitFor(() => expect(editor(right).hasFocus).toBe(true));
  key(choose(right, "やめて戻る"), "Enter");
  await waitFor(() => expect(app.controller.right.current).toBeNull());
  expect(app.controller.snapshot().active).toBe("tree");
  expect(closeRequests(app.requests)).toEqual([]);
});

it("ツリーの行の dd で締めくくりの確認を開き、Space m でツリーを閉じてから q で確認を閉じると、主のウィンドウが操作中になる", async () => {
  const app = mount("/");
  await find(tree, "会話: 予約 API の壁打ち");
  key(choose(tree, "会話: 予約 API の壁打ち"), "d", "d");
  const right = closing("予約 API の壁打ち");
  await find(right, "やめて戻る");
  await waitFor(() => expect(editor(right).hasFocus).toBe(true));
  key(editor(right), " ", "m");
  expect(screen.queryByRole("region", { name: tree })).toBeNull();
  key(editor(right), "q");
  await waitFor(() => expect(app.controller.right.current).toBeNull());
  expect(app.controller.snapshot().active).toBe("main");
  expect(closeRequests(app.requests)).toEqual([]);
});

it.each([
  ["一覧", inboxTitle, "#42 在庫の引き当て"],
  ["ツリー", tree, "#42 在庫の引き当て"],
])(
  "（US-005）%s の issue の行で dd を押して y で答えると、取り下げて読み直し、その行を外す",
  async (_place, region, line) => {
    const app = mount("/");
    await find(region, line);
    const view = choose(region, line);
    key(view, "d", "d");
    expect(screen.getByLabelText("操作の確認").textContent).toBe(
      "#42 在庫の引き当て を取り下げて閉じますか? (y / n)",
    );
    key(view, "y");
    await waitFor(() =>
      expect(lines(region).some((value) => value.includes("#42 在庫の引き当て"))).toBe(false),
    );
    expect(
      app.requests.filter(({ method, path }) => method === "POST" && path.endsWith("/withdraw")),
    ).toEqual([{ method: "POST", path: "/api/issues/i1/withdraw" }]);
    expect(app.notify.mock.calls).toEqual([]);
  },
);

it.each(["done", "withdrawn"] as const)(
  "一覧の %s の issue の行で dd を押すと、取り下げの確認を出さずに閉じていることを知らせる",
  async (state) => {
    const data = initialData();
    data.inbox = board({
      urgent: [
        issueCard("i1", 42, "在庫の引き当て", { issue: { number: 42, state, stopReason: null } }),
      ],
    });
    const app = mount("/", data);
    await find(inboxTitle, "#42 在庫の引き当て");
    key(choose(inboxTitle, "#42 在庫の引き当て"), "d", "d");
    expect(app.notify.mock.calls).toEqual([
      ["#42 は閉じています。スレッドに答えるか、スレッドを終えると一覧から外れます", "error"],
    ]);
    expect(app.controller.snapshot().confirmation).toBeNull();
  },
);

it.each([
  ["#7 済んだ件", 7],
  ["#8 やめた件", 8],
] as const)(
  "プロジェクトの画面の残した worktree の無い完了と取り下げのカード %s で dd を押すと、確認を出さずに残した worktree が無いことを知らせる",
  async (text, number) => {
    const app = mount("/projects/p");
    await find(projectTitle, text);
    key(choose(projectTitle, text), "d", "d");
    expect({
      confirmation: app.controller.snapshot().confirmation,
      right: app.controller.right.current,
      notices: app.notify.mock.calls,
      url: location.pathname,
    }).toEqual({
      confirmation: null,
      right: null,
      notices: [[`#${number} に残した worktree はありません`, "info"]],
      url: "/projects/p",
    });
  },
);

it.each([
  [
    "ツリー",
    "/",
    tree,
    ["一覧", "要対応はありません", "shop-api", "設定", "ヘルプ"],
    "会話: 予約 API の壁打ち",
  ],
  [
    "プロジェクトの画面",
    "/projects/p",
    projectTitle,
    ["ほか 1 件を表示する", "会話を始める"],
    "会話: 予約 API の壁打ち",
  ],
])(
  "%s の会話と issue 以外の行の dd では何も起きず、会話の行の dd では締めくくりを開く",
  async (_place, url, region, rows, conversation) => {
    const app = mount(url);
    await find(region, conversation);
    for (const text of rows) {
      const view = choose(region, text);
      expect(app.controller.currentLine()?.text.replace("  ", "").includes(text)).toBe(true);
      key(view, "d", "d");
      expect({
        confirmation: app.controller.snapshot().confirmation,
        right: app.controller.right.current,
        notices: app.notify.mock.calls,
        url: location.pathname,
      }).toEqual({ confirmation: null, right: null, notices: [], url });
    }
    key(choose(region, conversation), "d", "d");
    await screen.findByRole("region", { name: closing("予約 API の壁打ち") });
  },
);

it("行から開いた締めくくりを取得できないときは、q で dd を押した画面へ戻れることを示す", async () => {
  mount("/", initialData(), ({ path }) =>
    path.endsWith("/closing-summary")
      ? Response.json(
          { error: { code: "runner_unavailable", message: "ランナーにつながりません" } },
          { status: 503 },
        )
      : undefined,
  );
  await find(inboxTitle, "会話: 予約 API の壁打ち");
  key(choose(inboxTitle, "会話: 予約 API の壁打ち"), "d", "d");
  const right = closing("予約 API の壁打ち");
  await find(right, "ランナーにつながりません");
  expect(lines(right)).toEqual(["ランナーにつながりません", "q で戻る"]);
});
