import { expect, it, vi } from "vite-plus/test";
import { createBrowserNotifications, createNotificationCenter } from "./notifications";
import { InboxApiError, InboxStore, createInboxApi } from "./inbox-store";
import type { InboxCard, InboxResponse } from "../../shared/inbox/schema";
import { board, card } from "./inbox.test-support";

function row(section: InboxCard["section"], unread: boolean): InboxCard {
  return card({
    sign: section === "working" ? "working" : (section ?? "waiting"),
    section,
    reason: "turn_ended",
    unread,
    lastActivityAt: 0,
  });
}
function data(rows: InboxCard[]): InboxResponse {
  return board({
    urgent: rows.filter((r) => r.section === "decision" || r.section === "instruction"),
    reply: rows.filter((r) => r.section === "working"),
  });
}
function timers() {
  return {
    schedule(callback: () => void, ms: number) {
      const timeout = setTimeout(callback, ms);
      return () => clearTimeout(timeout);
    },
  };
}

function fixture({
  inbox,
  title = () => {},
}: {
  inbox: (query: { project?: string; closed: boolean }) => Promise<InboxResponse>;
  title?: (value: string) => void;
}) {
  const app = createBrowserNotifications({ title });
  const storage = new Map<string, string>();
  const store = new InboxStore(
    {
      inbox,
      projects: async () => ({ urgent: [], projects: [], homeTerminals: [] }),
    },
    {
      ...timers(),
      now: () => Date.now(),
      storage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => void storage.set(key, value),
      },
    },
    app.updateTitle,
  );
  return {
    reload: store.reload,
    receive: (message: Parameters<typeof store.receive>[0]) => store.receive(message),
    dispose: () => store.dispose(),
    store,
  };
}

it("未読の判断待ちと指示待ちだけをタイトルに数え、更新を1秒にまとめる", async () => {
  vi.useFakeTimers();
  let inbox = data([
    row("decision", true),
    row("instruction", true),
    row("instruction", false),
    row("working", true),
  ]);
  const titles: string[] = [];
  let reads = 0;
  const app = fixture({
    inbox: async () => {
      reads++;
      return inbox;
    },
    title: (title) => titles.push(title),
  });
  try {
    await app.reload();
    expect({ reads, titles }).toEqual({ reads: 1, titles: ["(2) sukuna"] });
    inbox = data([row("decision", false)]);
    app.receive({ topic: "inbox", seq: 1, type: "changed", payload: {} });
    app.receive({ topic: "inbox", seq: 2, type: "changed", payload: {} });
    await vi.advanceTimersByTimeAsync(999);
    expect({ reads, titles }).toEqual({ reads: 1, titles: ["(2) sukuna"] });
    await vi.advanceTimersByTimeAsync(1);
    expect({ reads, titles }).toEqual({ reads: 2, titles: ["(2) sukuna", "sukuna"] });
  } finally {
    app.dispose();
    vi.useRealTimers();
  }
});

it.each(["reload", "changed"] as const)(
  "%s の一時503後に次の変化がなくても件数が回復する",
  async (request) => {
    vi.useFakeTimers();
    const titles: string[] = [];
    let reads = 0;
    const app = fixture({
      inbox: createInboxApi(async () => {
        if (++reads === 1) return new Response("一時停止", { status: 503 });
        return Response.json(data([row("decision", true)]));
      }).inbox,
      title: (title) => titles.push(title),
    });
    try {
      const triggerDelay = request === "changed" ? 1000 : 0;
      if (request === "reload") void app.reload();
      else app.receive({ topic: "inbox", seq: 1, type: "changed", payload: {} });
      await vi.advanceTimersByTimeAsync(triggerDelay);
      await vi.advanceTimersByTimeAsync(999);
      expect({ reads, titles }).toEqual({ reads: 1, titles: [] });
      await vi.advanceTimersByTimeAsync(1);
      expect({ reads, titles }).toEqual({ reads: 2, titles: ["(1) sukuna"] });
    } finally {
      app.dispose();
      vi.useRealTimers();
    }
  },
);

it.each([
  { status: 503, attempts: 3 },
  { status: 401, attempts: 1 },
] as const)(
  "$status の取得失敗を繰り返し続けず、次の通常更新は取得する",
  async ({ status, attempts }) => {
    vi.useFakeTimers();
    let reads = 0;
    let intermittent = true;
    const titles: string[] = [];
    const app = fixture({
      inbox: async () => {
        reads++;
        if (intermittent) throw new InboxApiError("failure", "取得失敗", status);
        return data([row("decision", true)]);
      },
      title: (title) => titles.push(title),
    });
    try {
      await app.reload();
      await vi.advanceTimersByTimeAsync(7000);
      expect({ reads, titles }).toEqual({ reads: attempts, titles: [] });
      intermittent = false;
      await app.reload();
      expect({ reads, titles }).toEqual({ reads: attempts + 1, titles: ["(1) sukuna"] });
    } finally {
      app.dispose();
      vi.useRealTimers();
    }
  },
);

it("破棄すると予約した再試行を止める", async () => {
  vi.useFakeTimers();
  let reads = 0;
  const app = fixture({
    inbox: async () => {
      reads++;
      throw new InboxApiError("runner_unavailable", "一時停止", 503);
    },
    title: () => {},
  });
  try {
    await app.reload();
    app.dispose();
    await vi.advanceTimersByTimeAsync(3000);
    expect(reads).toBe(1);
  } finally {
    app.dispose();
    vi.useRealTimers();
  }
});

it("背景の未読件数と表示中の一覧が同じGETを使い、画面を離れても件数を更新する", async () => {
  vi.useFakeTimers();
  const titles: string[] = [];
  let rows = data([row("decision", true)]);
  const inbox = vi.fn(async () => rows);
  const app = fixture({ inbox, title: (title) => titles.push(title) });
  try {
    const unsubscribe = app.store.inbox.subscribe(() => {});
    await app.store.inbox.load();
    expect(inbox).toHaveBeenCalledTimes(1);
    expect(app.store.inbox.snapshot().data).toEqual(rows);
    expect(titles).toEqual(["(1) sukuna"]);

    rows = data([row("decision", true), row("instruction", true)]);
    app.receive({ topic: "inbox", seq: 1, type: "changed", payload: {} });
    await vi.advanceTimersByTimeAsync(1000);
    expect(inbox).toHaveBeenCalledTimes(2);
    expect(app.store.inbox.snapshot().data).toEqual(rows);
    expect(titles).toEqual(["(1) sukuna", "(2) sukuna"]);
    unsubscribe();

    rows = data([]);
    app.receive({ topic: "inbox", seq: 2, type: "changed", payload: {} });
    await vi.advanceTimersByTimeAsync(1000);
    expect(inbox).toHaveBeenCalledTimes(3);
    expect(titles.at(-1)).toBe("sukuna");

    rows = data([row("instruction", true)]);
    const unsubscribeAgain = app.store.inbox.subscribe(() => {});
    await app.store.inbox.load();
    expect(inbox).toHaveBeenCalledTimes(4);
    expect(app.store.inbox.snapshot().data).toEqual(rows);
    expect(titles.at(-1)).toBe("(1) sukuna");
    unsubscribeAgain();
  } finally {
    app.dispose();
    vi.useRealTimers();
  }
});

it("接続前の取得を待ったあとの読み直しも、一時503から回復する", async () => {
  vi.useFakeTimers();
  const titles: string[] = [];
  let finishFirst: (value: InboxResponse) => void = () => {};
  const first = new Promise<InboxResponse>((resolve) => {
    finishFirst = resolve;
  });
  const inbox = vi
    .fn(async () => data([row("decision", true)]))
    .mockReturnValueOnce(first)
    .mockRejectedValueOnce(new InboxApiError("runner_unavailable", "一時停止", 503));
  const app = fixture({ inbox, title: (value) => titles.push(value) });
  try {
    const unsubscribe = app.store.inbox.subscribe(() => {});
    const reloading = app.reload();
    finishFirst(data([]));
    await reloading;
    expect(inbox).toHaveBeenCalledTimes(2);
    expect(titles).toEqual(["sukuna"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(inbox).toHaveBeenCalledTimes(3);
    expect(titles).toEqual(["sukuna", "(1) sukuna"]);
    unsubscribe();
  } finally {
    app.dispose();
    vi.useRealTimers();
  }
});

it("（US-034）通知を消しても、一覧の要対応のカードとタブの題名の件数は変わらない", async () => {
  let reads = 0;
  const titles: string[] = [];
  const app = fixture({
    inbox: async () => {
      reads++;
      return data([row("decision", true)]);
    },
    title: (title) => titles.push(title),
  });
  const center = createNotificationCenter({
    api: { list: async () => [], dismiss: async () => {} },
    report: () => {},
    schedule: () => () => {},
    now: () => 0,
    id: () => "local",
  });
  try {
    await app.reload();
    const before = app.store.inbox.snapshot();
    center.receive({
      topic: "app",
      seq: 1,
      type: "notification",
      payload: {
        id: "n",
        kind: "decision",
        level: "info",
        title: "c (shop-api)",
        body: "どちらですか",
        url: "/conversations/c",
        created_at: "2026-12-06T06:00:00.000Z",
      },
    });
    center.dismiss("n");
    app.receive({ topic: "app", seq: 2, type: "notification_dismissed", payload: { ids: ["n"] } });
    expect({
      reads,
      titles,
      board: app.store.inbox.snapshot() === before,
      notifications: center.snapshot().items,
    }).toEqual({ reads: 1, titles: ["(1) sukuna"], board: true, notifications: [] });
  } finally {
    app.dispose();
  }
});
