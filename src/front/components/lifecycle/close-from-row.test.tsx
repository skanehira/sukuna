import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { InboxCard, InboxResponse, ProjectsResponse } from "../../../shared/inbox/schema";
import type { ClosingSummary } from "../../../shared/lifecycle";
import { App, type ScreenLoader } from "../../App";
import { createBrowserController } from "../../lib/browser";
import { createConversationApi } from "../../lib/conversation/api";
import type { Snapshot } from "../../lib/conversation/types";
import { createConversationWorkspace } from "../../lib/conversation/workspace";
import { createInboxApi, InboxStore } from "../../lib/inbox-store";
import { board, card } from "../../lib/inbox.test-support";
import { createLifecycleApi } from "../../lib/lifecycle/api";
import { createCloseRunner } from "../../lib/lifecycle/workspace";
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

vi.setConfig({ testTimeout: 15_000 });

const tree = "sukuna";
const inboxTitle = "一覧";
const projectTitle = "shop-api";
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
  remaining: { ...emptySummary.remaining, stock: { questions: 1, instructions: 0 } },
};
const dialog = () => screen.queryByRole("dialog", { name: "会話を閉じますか?" });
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
      homeTerminals: [],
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
      provider: "claude",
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
function unmount() {
  cleanup();
  disposals.splice(0).forEach((dispose) => dispose());
}
afterEach(unmount);

function mount(
  url: string,
  data = initialData(),
  respond?: (request: Request) => Response | Promise<Response> | undefined,
  closing?: ReturnType<typeof createCloseRunner>,
) {
  window.history.replaceState({}, "", url);
  const requests: Request[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    requests.push({ method, path });
    const custom = await respond?.({ method, path });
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
    { inbox, lifecycle: { api: createLifecycleApi(fetcher), closing } },
  );
  const rowActions = {
    closeConversation: workspace.closeConversation,
    withdraw: inboxApi.withdraw,
  };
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
  { region: inboxTitle, order: "前", action: "元の会話から j dd を一度だけ実行する", nextId: "c2" },
  { region: tree, order: "後", action: "元の会話から j dd を一度だけ実行する", nextId: "c2" },
  { region: inboxTitle, order: "後", action: "元の行がなければ後続の j dd を捨てる", nextId: null },
])(
  "$region で dd の確認結果が所属確認の $order に届き、別プロジェクトが外れた画面で $action",
  async ({ region, order, nextId }) => {
    const closing = createCloseRunner();
    let finish!: (response: Response) => void;
    const summary = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const app = mount(
      "/",
      initialData(),
      ({ path }) => (path.endsWith("/closing-summary") ? summary : undefined),
      closing,
    );
    await find(region, c1.title);
    const view = choose(region, c1.title);
    key(view, "d", "d", "j");
    closing.suspend();
    const membership = app.controller.holdKeys();
    key(view, "d", "d");
    expect(app.requests.filter(({ path }) => path.endsWith("/closing-summary"))).toEqual([
      { method: "GET", path: "/api/conversations/c1/closing-summary" },
    ]);
    const checked = () => act(async () => finish(Response.json(emptySummary)));
    if (order === "前") await checked();
    unmount();
    closing.retain(["p"], true);
    sessionStorage.clear();
    const data = initialData();
    data.inbox.columns
      .find((column) => column.name === "urgent")!
      .cards.unshift(card({ key: "conversation:c0", id: "c0", title: "会話: 先頭" }));
    if (!nextId) removeConversation(data, "c1");
    const next = mount(
      "/",
      data,
      ({ path }) => {
        if (path.endsWith("/close")) {
          removeConversation(data, "c1");
          return new Promise<Response>(() => {});
        }
        if (path.endsWith("/closing-summary")) return Response.json(leftover);
      },
      closing,
    );
    membership.end(false);
    await find(region, nextId ? c1.title : c2.title);
    if (order === "後") await checked();
    await waitFor(() =>
      expect(next.requests.filter(({ path }) => path.startsWith("/api/conversations/"))).toEqual([
        { method: "POST", path: "/api/conversations/c1/close" },
        ...(nextId ? [{ method: "GET", path: "/api/conversations/c2/closing-summary" }] : []),
      ]),
    );
    expect(next.controller.currentLine()?.id).toBe(nextId ? "conversation:c2" : "conversation:c0");
  },
);

it.each([
  ["一覧", "/", inboxTitle, "main", "会話: 予約 API の壁打ち", "c1", "予約 API の壁打ち"],
  ["ツリー", "/", tree, "tree", "会話: (題名なし)", "c2", "(題名なし)"],
  [
    "プロジェクトの画面",
    "/projects/p",
    projectTitle,
    "main",
    "会話: (題名なし)",
    "c2",
    "(題名なし)",
  ],
])(
  "（US-076）%s の、残りの無い会話の行で dd を押すと、会話を開かずに確認を出さずに閉じ、その画面のまま行が外れる",
  async (_place, url, region, side, line, id, title) => {
    const app = mount(url);
    await find(region, line);
    key(choose(region, line), "d", "d");
    await waitFor(() =>
      expect(app.notify).toHaveBeenCalledWith(
        `会話: ${title} を閉じました。Space b の一覧から開き直せます`,
        "info",
      ),
    );
    await waitFor(() => expect(lines(region)).not.toContainEqual(expect.stringContaining(line)));
    expect({
      requests: app.requests.filter(({ path }) => path.startsWith("/api/conversations/")),
      dialog: dialog(),
      url: location.pathname,
      active: app.controller.snapshot().active,
    }).toEqual({
      requests: [
        { method: "GET", path: `/api/conversations/${id}/closing-summary` },
        { method: "POST", path: `/api/conversations/${id}/close` },
      ],
      dialog: null,
      url,
      active: side,
    });
  },
);
it("（US-076）一覧の会話の行の dd で出たモーダルで n を押すと、閉じずに一覧に残り、カーソルが一覧の行に戻る", async () => {
  const app = mount("/", initialData(), ({ path }) =>
    path.endsWith("/closing-summary") ? Response.json(leftover) : undefined,
  );
  await find(inboxTitle, "会話: 予約 API の壁打ち");
  key(choose(inboxTitle, "会話: 予約 API の壁打ち"), "d", "d");
  await waitFor(() => expect(dialog()).not.toBeNull());
  act(() => {
    fireEvent.keyDown(dialog()!, { key: "n" });
  });
  expect({
    dialog: dialog(),
    active: app.controller.snapshot().active,
    line: app.controller.currentLine()?.id,
    closes: closeRequests(app.requests),
  }).toEqual({ dialog: null, active: "main", line: "conversation:c1", closes: [] });
});
it("モーダルを出したまま別の画面へ移っても、移った先の会話の行の dd で残りを確かめ直す", async () => {
  const app = mount("/", initialData(), ({ path }) =>
    path.endsWith("/closing-summary") ? Response.json(leftover) : undefined,
  );
  await find(inboxTitle, "会話: 予約 API の壁打ち");
  key(choose(inboxTitle, "会話: 予約 API の壁打ち"), "d", "d");
  await waitFor(() => expect(dialog()).not.toBeNull());
  await act(async () => app.controller.navigate("/projects/p"));
  await find(projectTitle, "会話: (題名なし)");
  key(choose(projectTitle, "会話: (題名なし)"), "d", "d");
  await waitFor(() => expect(dialog()).not.toBeNull());
  expect(app.requests.filter(({ path }) => path.endsWith("/closing-summary"))).toEqual([
    { method: "GET", path: "/api/conversations/c1/closing-summary" },
    { method: "GET", path: "/api/conversations/c2/closing-summary" },
  ]);
});
it("残りを確かめているあいだに別のウィンドウへ移っても、モーダルでやめると dd を押したウィンドウの行へ戻る", async () => {
  let resolveSummary: (response: Response) => void = () => {};
  const app = mount("/", initialData(), ({ path }) =>
    path.endsWith("/closing-summary")
      ? new Promise<Response>((resolve) => {
          resolveSummary = resolve;
        })
      : undefined,
  );
  await find(inboxTitle, "会話: 予約 API の壁打ち");
  await find(tree, "会話: 予約 API の壁打ち");
  key(choose(inboxTitle, "会話: 予約 API の壁打ち"), "d", "d");
  act(() => app.controller.focus("tree"));
  await act(async () => resolveSummary(Response.json(leftover)));
  await waitFor(() => expect(dialog()).not.toBeNull());
  act(() => {
    fireEvent.keyDown(dialog()!, { key: "n" });
  });
  expect({
    active: app.controller.snapshot().active,
    line: app.controller.currentLine()?.id,
  }).toEqual({ active: "main", line: "conversation:c1" });
});

it("ツリーの会話の行の dd で出たモーダルで y を押すと閉じ、プロジェクトの画面とツリーを読み直し、カーソルをツリーへ戻す", async () => {
  const app = mount("/projects/p", initialData(), ({ path }) =>
    path.endsWith("/closing-summary") ? Response.json(leftover) : undefined,
  );
  await find(projectTitle, "会話: 予約 API の壁打ち");
  await find(tree, "会話: 予約 API の壁打ち");
  key(choose(tree, "会話: 予約 API の壁打ち"), "d", "d");
  await waitFor(() => expect(dialog()).not.toBeNull());
  act(() => {
    fireEvent.keyDown(dialog()!, { key: "y" });
  });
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
  await waitFor(() => expect(location.pathname).toBe("/"));
  await screen.findByRole("region", { name: inboxTitle });
  expect(closeRequests(app.requests)).toEqual([
    { method: "POST", path: "/api/conversations/c1/close" },
  ]);
});

it.each([
  {
    label: "閉じ終えた",
    reply: () => Response.json({ closedAt: 100_000, worktree: null }),
    notice: ["会話: 予約 API の壁打ち を閉じました。Space b の一覧から開き直せます", "info"],
  },
  {
    label: "閉じられなかった",
    reply: () =>
      Response.json(
        { error: { code: "runner_unavailable", message: "ランナーにつながりません" } },
        { status: 503 },
      ),
    notice: ["ランナーにつながりません", "error"],
  },
])(
  "一覧で dd j dd と続けて押すと、確かめるあいだのキーは溜まって次の会話の確かめに移り、前の会話を「$label」の応答はメッセージだけで伝わる",
  async ({ reply, notice }) => {
    const summaries = new Map<string, (response: Response) => void>();
    const closes = new Map<string, (response: Response) => void>();
    const app = mount("/", initialData(), ({ method, path }) => {
      const id = path.split("/")[3]!;
      if (path.endsWith("/closing-summary"))
        return new Promise<Response>((resolve) => summaries.set(id, resolve));
      if (method === "POST" && path.endsWith("/close"))
        return new Promise<Response>((resolve) => closes.set(id, resolve));
    });
    await find(inboxTitle, "会話: 予約 API の壁打ち");
    key(choose(inboxTitle, "会話: 予約 API の壁打ち"), "d", "d", "j", "d", "d");
    await waitFor(() => expect([...summaries.keys()]).toEqual(["c1"]));
    await act(async () => summaries.get("c1")!(Response.json(emptySummary)));
    await waitFor(() => expect([...summaries.keys()]).toEqual(["c1", "c2"]));
    await act(async () => closes.get("c1")!(reply()));
    await waitFor(() => expect(app.notify).toHaveBeenLastCalledWith(...notice));
    await act(async () => summaries.get("c2")!(Response.json(emptySummary)));
    await waitFor(() =>
      expect(closeRequests(app.requests)).toEqual([
        { method: "POST", path: "/api/conversations/c1/close" },
        { method: "POST", path: "/api/conversations/c2/close" },
      ]),
    );
    expect(location.pathname).toBe("/");
  },
);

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
  "%s の会話と issue 以外の行の dd では何も起きず、会話の行の dd ではその会話を閉じる",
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
    await waitFor(() =>
      expect(closeRequests(app.requests)).toEqual([
        { method: "POST", path: "/api/conversations/c1/close" },
      ]),
    );
  },
);

it("一覧の会話の行の dd で残りを確かめられないときは、エラーのメッセージに応答の理由を出し、閉じない", async () => {
  const app = mount("/", initialData(), ({ path }) =>
    path.endsWith("/closing-summary")
      ? Response.json(
          { error: { code: "runner_unavailable", message: "ランナーにつながりません" } },
          { status: 503 },
        )
      : undefined,
  );
  await find(inboxTitle, "会話: 予約 API の壁打ち");
  key(choose(inboxTitle, "会話: 予約 API の壁打ち"), "d", "d");
  await waitFor(() =>
    expect(app.notify).toHaveBeenLastCalledWith("ランナーにつながりません", "error"),
  );
  expect(closeRequests(app.requests)).toEqual([]);
});

it.each([
  { when: "所属の確認中", key: "Escape", ctrlKey: false, completed: false },
  { when: "所属の確認後", key: "[", ctrlKey: true, completed: true },
])(
  "dd のあと $when でも取消キーで確認をやめ、会話を閉じない",
  async ({ key: cancel, ctrlKey, completed }) => {
    let finish!: (response: Response) => void;
    const summary = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const app = mount("/", initialData(), ({ path }) =>
      path.endsWith("/closing-summary") ? summary : undefined,
    );
    await find(inboxTitle, c1.title);
    const view = choose(inboxTitle, c1.title);
    key(view, "d", "d", "j");
    expect(app.requests.filter(({ path }) => path.endsWith("/closing-summary"))).toEqual([
      { method: "GET", path: "/api/conversations/c1/closing-summary" },
    ]);
    const checking = app.controller.holdKeys();
    if (completed) await act(async () => checking.end(true));
    fireEvent.keyDown(view.contentDOM, { key: cancel, ctrlKey });
    if (!completed) await act(async () => checking.end(true));
    await act(async () => finish(Response.json(emptySummary)));
    expect([
      closeRequests(app.requests),
      app.controller.currentLine()?.id,
      app.controller.snapshot().notice,
    ]).toEqual([[], "conversation:c1", null]);
  },
);

it("移動先の描画前に残りなしが届いても、元の行の会話を閉じない", async () => {
  let finish!: (response: Response) => void;
  const summary = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const app = mount("/", initialData(), ({ path }) =>
    path.endsWith("/closing-summary") ? summary : undefined,
  );
  await find(inboxTitle, c1.title);
  key(choose(inboxTitle, c1.title), "d", "d");
  await act(async () => {
    app.controller.changeScreen("/projects/p");
    finish(Response.json(emptySummary));
  });
  expect(app.requests.filter(({ path }) => path.startsWith("/api/conversations/"))).toEqual([
    { method: "GET", path: "/api/conversations/c1/closing-summary" },
  ]);
});

it("一覧を読み直している間にプレフィックスが変わったら新しいキーで会話の再開を案内する", async () => {
  let finish!: (response: Response) => void;
  const reload = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  let closing = false;
  const app = mount("/", initialData(), ({ path }) => {
    if (path.endsWith("/close")) closing = true;
    if (closing && path === "/api/inbox") return reload;
  });
  await find(inboxTitle, "会話: 予約 API の壁打ち");
  key(choose(inboxTitle, "会話: 予約 API の壁打ち"), "d", "d");
  await waitFor(() => expect(app.requests.filter((r) => r.path === "/api/inbox")).toHaveLength(2));
  app.controller.options.keymap = {
    load: async () => ({ version: 1, leader: ",", entries: [] }),
    save: vi.fn(),
    subscribe: () => () => {},
  };
  let stop!: () => void;
  await act(async () => {
    stop = app.controller.start();
  });
  await act(async () => finish(Response.json(app.data.inbox)));
  expect(app.notify).toHaveBeenLastCalledWith(
    "会話: 予約 API の壁打ち を閉じました。, b の一覧から開き直せます",
    "info",
  );
  stop();
});
