import { describe, expect, it, vi, afterEach } from "vite-plus/test";
import {
  inboxResponseSchema,
  projectsResponseSchema,
  type InboxResponse,
  type ProjectsResponse,
} from "../../shared/inbox/schema";
import { InboxStore, createInboxApi, type BoardQuery, type InboxApi } from "./inbox-store";
import { board, card } from "./inbox.test-support";

const empty: InboxResponse = board({});
const projects: ProjectsResponse = { urgent: [], projects: [], homeTerminals: [] };
const projectBoard: InboxResponse = board({}, { draft: true });
function fixture() {
  vi.useFakeTimers();
  const api = {
    inbox: vi.fn(async (query: BoardQuery) => (query.project === undefined ? empty : projectBoard)),
    projects: vi.fn(async () => projects),
  } satisfies InboxApi;
  const store = new InboxStore(api, {
    now: () => Date.now(),
    schedule: (fn, ms) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    storage: new MapStorage(),
  });
  return { api, store };
}
class MapStorage {
  private values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}
afterEach(() => vi.useRealTimers());

type ResourceKind = "inbox" | "projects" | "board";
const resourceKinds: ResourceKind[] = ["inbox", "projects", "board"];
function listingData(version: number) {
  return {
    inbox: inboxResponseSchema.parse(board({ urgent: [card({ title: `会話: 予約-${version}` })] })),
    projects: projectsResponseSchema.parse({
      homeTerminals: [],
      urgent: [],
      projects: [
        {
          id: "p",
          name: `project-${version}`,
          flowPaused: false,
          counts: { decision: 0, instruction: 0, working: 0 },
          conversations: [],
          issues: [],
          terminals: [],
        },
      ],
    }),
    board: inboxResponseSchema.parse(
      board({ reply: [card({ title: `会話: 作業-${version}` })] }, { draft: true }),
    ),
  };
}
function delayedFixture(kind: ResourceKind, delayedRequest = 1) {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  let version = 0;
  const starts: number[] = [];
  const gate: { resolve?: () => void; reject?: (error: Error) => void } = {};
  const pending = new Promise<void>((resolve, reject) => {
    gate.resolve = resolve;
    gate.reject = reject;
  });
  const get = async <T>(resourceKind: ResourceKind, data: T) => {
    if (resourceKind !== kind) return data;
    starts.push(Date.now());
    if (starts.length === delayedRequest) await pending;
    return data;
  };
  const api: InboxApi = {
    inbox: (query) =>
      query.project === undefined
        ? get("inbox", listingData(version).inbox)
        : get("board", listingData(version).board),
    projects: () => get("projects", listingData(version).projects),
  };
  const store = new InboxStore(api, {
    now: () => Date.now(),
    schedule: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    storage: new MapStorage(),
  });
  const resource = kind === "board" ? store.board("p") : store[kind];
  return {
    store,
    resource,
    starts,
    gate,
    version: (value: number) => {
      version = value;
    },
  };
}

it.each(resourceKinds)("%s は再接続と対象の配信で読み直す", async (kind) => {
  const f = delayedFixture(kind, 0);
  const stop = f.resource.subscribe(() => {});
  try {
    await f.resource.load();
    expect(f.resource.snapshot().data).toEqual(listingData(0)[kind]);
    f.version(1);
    await f.store.reload();
    expect(f.resource.snapshot()).toEqual({
      data: listingData(1)[kind],
      error: null,
      loading: false,
      now: 0,
    });
    f.version(2);
    f.store.receive({ topic: "inbox", seq: 0, type: "changed", payload: { project_ids: ["p"] } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.resource.snapshot()).toEqual({
      data: listingData(2)[kind],
      error: null,
      loading: false,
      now: 1000,
    });
    expect(f.starts).toEqual([0, 0, 1000]);
  } finally {
    stop();
    f.store.dispose();
  }
});

describe("一覧の先行取得と再接続・再表示", () => {
  const kind = "inbox";
  it.each(["reload", "reopen"] as const)(
    "先行GETが完了した後の%sでも最新を取得する",
    async (trigger) => {
      const f = delayedFixture(kind);
      const stop = f.resource.subscribe(() => {});
      f.gate.resolve?.();
      await f.resource.load();
      expect(f.resource.snapshot().data).toEqual(listingData(0)[kind]);
      f.version(1);
      let stopAgain: (() => void) | undefined;
      if (trigger === "reload") await f.store.reload();
      else {
        stop();
        stopAgain = f.resource.subscribe(() => {});
        await f.resource.load();
      }
      expect(f.resource.snapshot()).toEqual({
        data: listingData(1)[kind],
        error: null,
        loading: false,
        now: 0,
      });
      expect(f.starts).toEqual([0, 0]);
      stopAgain?.();
      stop();
    },
  );
  it.each([
    ["reload", false],
    ["reload", true],
    ["reopen", false],
    ["reopen", true],
  ] as const)(
    "%s時に先行GETが失敗=%sでも、その後の新しい一覧を取得する",
    async (trigger, failed) => {
      const f = delayedFixture(kind);
      const stop = f.resource.subscribe(() => {});
      f.version(1);
      const renewed = trigger === "reload" ? f.store.reload() : undefined;
      if (trigger === "reopen") stop();
      const stopAgain = trigger === "reopen" ? f.resource.subscribe(() => {}) : undefined;
      if (failed) f.gate.reject?.(new Error("切断前のGETが失敗しました"));
      else f.gate.resolve?.();
      await (renewed ?? f.resource.load());
      expect(f.resource.snapshot()).toEqual({
        data: listingData(1)[kind],
        error: null,
        loading: false,
        now: 0,
      });
      expect(f.starts).toEqual([0, 0]);
      stopAgain?.();
      stop();
      f.store.dispose();
    },
  );

  it("同じ画面の同時購読は最初のGETを共有する", async () => {
    const f = delayedFixture(kind);
    const stop = f.resource.subscribe(() => {});
    const stopSecond = f.resource.subscribe(() => {});
    f.gate.resolve?.();
    await f.resource.load();
    expect(f.resource.snapshot().data).toEqual(listingData(0)[kind]);
    expect(f.starts).toEqual([0]);
    stop();
    stopSecond();
  });

  it("再接続を待つ間に画面を離れたら読み直さず、次の再表示で最新を取得する", async () => {
    const f = delayedFixture(kind);
    const stop = f.resource.subscribe(() => {});
    f.version(1);
    const renewed = f.store.reload();
    stop();
    f.gate.resolve?.();
    await renewed;
    expect(f.starts).toEqual([0]);
    const stopAgain = f.resource.subscribe(() => {});
    await f.resource.load();
    expect(f.resource.snapshot().data).toEqual(listingData(1)[kind]);
    expect(f.starts).toEqual([0, 0]);
    stopAgain();
  });
});

describe("一覧のchangedの間隔", () => {
  const kind = "inbox";
  it.each(["fast", "slow", "failure"] as const)(
    "GETが%sでも開始間隔を1秒以上に保ち、最後の変更を反映する",
    async (speed) => {
      const f = delayedFixture(kind, speed === "fast" ? 0 : 2);
      const stop = f.resource.subscribe(() => {});
      await f.resource.load();
      const changed = (version: number) => {
        f.version(version);
        f.store.receive({
          topic: "inbox",
          seq: 0,
          type: "changed",
          payload: { project_ids: ["p"] },
        });
      };
      changed(1);
      await vi.advanceTimersByTimeAsync(1100);
      changed(2);
      await vi.advanceTimersByTimeAsync(1100);
      changed(3);
      await vi.advanceTimersByTimeAsync(900);
      if (speed === "failure") f.gate.reject?.(new Error("遅いGETが失敗しました"));
      else f.gate.resolve?.();
      await vi.advanceTimersByTimeAsync(100);
      for (let index = 1; index < f.starts.length; index++)
        expect(f.starts[index] - f.starts[index - 1]).toBeGreaterThanOrEqual(1000);
      await vi.advanceTimersByTimeAsync(2000);
      expect(f.resource.snapshot()).toEqual({
        data: listingData(3)[kind],
        error: null,
        loading: false,
        now: f.starts.at(-1),
      });
      expect(f.starts).toEqual(speed === "fast" ? [0, 1000, 2100, 3200] : [0, 1000, 3100]);
      stop();
      f.store.dispose();
    },
  );
});

describe("一覧の読み直し", () => {
  it("読み直しの途中で完了を展開しても、そのあと全件を取得する", async () => {
    const { api, store } = fixture();
    const stop = store.board("p").subscribe(() => {});
    await store.board("p").load();
    const resolvers: ((value: InboxResponse) => void)[] = [];
    const pending = new Promise<InboxResponse>((resolve) => resolvers.push(resolve));
    api.inbox.mockImplementationOnce(() => pending);
    const refreshing = store.reload();
    const expanded = store.expandClosed("p");
    resolvers[0](projectBoard);
    await refreshing;
    await expanded;
    expect(api.inbox.mock.calls).toEqual([
      [{ project: "p", closed: false }],
      [{ project: "p", closed: false }],
      [{ project: "p", closed: true }],
    ]);
    stop();
  });

  it("配信が途切れていても30秒ごとに経過を計算し直す時計が進み、閉じると止まる", async () => {
    const { store } = fixture();
    const stop = store.inbox.subscribe(() => {});
    await store.reload();
    const initial = store.inbox.snapshot().now;
    await vi.advanceTimersByTimeAsync(30000);
    expect(store.inbox.snapshot().now).toBe(initial + 30000);
    stop();
    await vi.advanceTimersByTimeAsync(30000);
    expect(store.inbox.snapshot().now).toBe(initial + 30000);
  });
  it("取り下げはPOSTで送り、失敗の文面を呼び出し元へ返す", async () => {
    const requests: { path: string; method: string }[] = [];
    const api = createInboxApi(async (input, init) => {
      requests.push({
        path: input instanceof Request ? input.url : input.toString(),
        method: init?.method ?? "GET",
      });
      return requests.length === 1
        ? Response.json({ stoppedDependents: [3] })
        : Response.json(
            { error: { code: "runner_unavailable", message: "ランナーにつながりません" } },
            { status: 503 },
          );
    });
    expect(await api.withdraw("a b")).toEqual({ stoppedDependents: [3] });
    await expect(api.withdraw("c")).rejects.toThrow("ランナーにつながりません");
    expect(requests).toEqual([
      { path: "/api/issues/a%20b/withdraw", method: "POST" },
      { path: "/api/issues/c/withdraw", method: "POST" },
    ]);
  });
  it("changedが続いても1秒に1回読み、対象projectだけを入れ替える", async () => {
    const { api, store } = fixture();
    const view = store.board("p");
    const stop = [
      store.inbox.subscribe(() => {}),
      store.projects.subscribe(() => {}),
      view.subscribe(() => {}),
    ];
    await Promise.all([store.inbox.load(), store.projects.load(), view.load()]);
    const next = board({ urgent: [card()] });
    const nextBoard = board({ reply: [card({ title: "会話: 更新後" })] }, { draft: true });
    api.inbox.mockImplementation(async (query) => (query.project === undefined ? next : nextBoard));
    const boardCalls = () => api.inbox.mock.calls.filter(([query]) => query.project === "p");
    store.receive({ topic: "inbox", seq: 0, type: "changed", payload: { project_ids: ["q"] } });
    await vi.advanceTimersByTimeAsync(500);
    store.receive({ topic: "inbox", seq: 0, type: "changed", payload: { project_ids: ["q"] } });
    expect(store.inbox.snapshot().data).toEqual(empty);
    await vi.advanceTimersByTimeAsync(500);
    expect(store.inbox.snapshot().data).toEqual(next);
    expect(api.inbox.mock.calls.length - boardCalls().length).toBe(2);
    expect(api.projects).toHaveBeenCalledTimes(2);
    expect(boardCalls()).toHaveLength(1);
    store.receive({ topic: "inbox", seq: 0, type: "changed", payload: { project_ids: ["p"] } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(view.snapshot().data).toEqual(nextBoard);
    expect(boardCalls()).toHaveLength(2);
    stop.forEach((fn) => fn());
  });

  it("取得が失敗しても最後の一覧を残し、再接続で読み直してエラーを消す", async () => {
    const { api, store } = fixture();
    const stop = store.inbox.subscribe(() => {});
    await store.reload();
    api.inbox.mockRejectedValueOnce(new Error("サーバーにつながりません。"));
    await store.reload();
    expect(store.inbox.snapshot()).toEqual({
      data: empty,
      error: { code: "network_error", message: "サーバーにつながりません。" },
      loading: false,
      now: Date.now(),
    });
    const next = { columns: [] };
    api.inbox.mockResolvedValue(next);
    await store.reload();
    expect(store.inbox.snapshot()).toEqual({
      data: next,
      error: null,
      loading: false,
      now: Date.now(),
    });
    stop();
  });

  it.each([
    ["プロジェクトのボード", "p" as const],
    ["一覧のボード", undefined],
  ])("%sの完了の展開をタブに残し、再表示でも全件を要求する", async (_, id) => {
    const { api, store } = fixture();
    const view = id === undefined ? store.inbox : store.board(id);
    const query = (closed: boolean) => [{ ...(id === undefined ? {} : { project: id }), closed }];
    const stop = view.subscribe(() => {});
    await view.load();
    await store.expandClosed(id);
    expect(api.inbox.mock.calls).toEqual([query(false), query(true)]);
    stop();
    const stopAgain = view.subscribe(() => {});
    await view.load();
    expect(api.inbox.mock.calls).toEqual([query(false), query(true), query(true)]);
    stopAgain();
  });
  it("ボードの取得は project と closed を問い合わせに付ける", async () => {
    const paths: string[] = [];
    const api = createInboxApi(async (input) => {
      paths.push(input instanceof Request ? input.url : input.toString());
      return Response.json(empty);
    });
    await api.inbox({ closed: false });
    await api.inbox({ project: "a b", closed: true });
    expect(paths).toEqual(["/api/inbox", "/api/inbox?project=a+b&closed=all"]);
  });
});
