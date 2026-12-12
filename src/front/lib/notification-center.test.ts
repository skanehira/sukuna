import { expect, it, vi } from "vite-plus/test";
import type { NotificationItem } from "../../shared/inbox/notification";
import { ManualClock } from "../../test/manual-clock";
import { createNotificationCenter, formatNotificationTime, type CenterItem } from "./notifications";

const item = (id: string, minute: number, url: string | null = `/conversations/${id}`) =>
  ({
    id,
    kind: "decision",
    level: "info",
    title: `会話 ${id} (shop-api)`,
    body: "設計の承認を待っています",
    url,
    created_at: new Date(Date.UTC(2026, 11, 6, 6, minute)).toISOString(),
  }) satisfies NotificationItem;

function setup(listed: NotificationItem[] = []) {
  const clock = new ManualClock(Date.UTC(2026, 11, 6, 7, 0));
  const reports: string[] = [];
  let ids = 0;
  const api = {
    list: vi.fn(async () => listed),
    dismiss: vi.fn(async (_ids: string[]) => {}),
  };
  const center = createNotificationCenter({
    api,
    report: (message) => reports.push(message),
    schedule: clock.setTimeout,
    now: clock.now,
    id: () => String(++ids),
  });
  const ids_ = () => center.snapshot().items.map(({ id }) => id);
  const notify = (payload: NotificationItem) =>
    center.receive({ topic: "app", seq: 1, type: "notification", payload });
  return { clock, api, center, reports, ids: ids_, notify };
}

it("起動すると消していない通知を新しい順に並べる", async () => {
  const s = setup([item("a", 1), item("c", 3), item("b", 3)]);
  s.center.start();
  await s.clock.advance(0);
  expect(s.ids()).toEqual(["c", "b", "a"]);
});

it("読み直しに失敗したら最後の一覧を残し、エラーのメッセージ「通知を読み込めませんでした」を出す", async () => {
  const s = setup([item("a", 1)]);
  await s.center.reload();
  s.api.list.mockRejectedValueOnce(new Error("offline"));
  await s.center.reload();
  expect({ ids: s.ids(), reports: s.reports }).toEqual({
    ids: ["a"],
    reports: ["通知を読み込めませんでした"],
  });
});

it("配信の notification を一覧の先頭に足してバナーに出し、同じ識別子は足さない", () => {
  const s = setup();
  s.notify(item("a", 1));
  s.notify(item("b", 2));
  s.notify(item("b", 2));
  expect({
    ids: s.ids(),
    mode: s.center.snapshot().mode,
    banner: s.center.snapshot().banner?.id,
  }).toEqual({
    ids: ["b", "a"],
    mode: "banner",
    banner: "b",
  });
});

it("バナーは 6 秒で引っ込み、次の通知が届くと数え直す", async () => {
  const s = setup();
  s.notify(item("a", 1));
  await s.clock.advance(5_999);
  const before = s.center.snapshot().mode;
  s.notify(item("b", 2));
  await s.clock.advance(5_999);
  const restarted = s.center.snapshot().mode;
  await s.clock.advance(1);
  expect([before, restarted, s.center.snapshot().mode]).toEqual(["banner", "banner", "hidden"]);
});

it.each([
  { label: "マウスが乗っている", pause: "hover" },
  { label: "タブが隠れている", pause: "hidden" },
] as const)("$label あいだはバナーの 6 秒を数えない", async ({ pause }) => {
  const s = setup();
  s.notify(item("a", 1));
  await s.clock.advance(2_000);
  if (pause === "hover") s.center.hover(true);
  else s.center.visibility(false);
  await s.clock.advance(60_000);
  const paused = s.center.snapshot().mode;
  if (pause === "hover") s.center.hover(false);
  else s.center.visibility(true);
  await s.clock.advance(3_999);
  const before = s.center.snapshot().mode;
  await s.clock.advance(1);
  expect([paused, before, s.center.snapshot().mode]).toEqual(["banner", "banner", "hidden"]);
});

it.each([
  { label: "マウスが乗っている", pause: "hover" },
  { label: "タブが隠れている", pause: "hidden" },
] as const)("$label あいだに届いた通知のバナーは、戻ってから 6 秒で引っ込む", async ({ pause }) => {
  const s = setup();
  if (pause === "hover") s.center.hover(true);
  else s.center.visibility(false);
  s.notify(item("a", 1));
  await s.clock.advance(60_000);
  const paused = s.center.snapshot().mode;
  if (pause === "hover") s.center.hover(false);
  else s.center.visibility(true);
  await s.clock.advance(6_000);
  expect([paused, s.center.snapshot().mode]).toEqual(["banner", "hidden"]);
});

it("開いた一覧のときに届いた通知はバナーを出さずに一覧の先頭に足し、カーソルは同じ通知に留まる", () => {
  const s = setup();
  s.notify(item("a", 1));
  s.center.open();
  s.notify(item("b", 2));
  expect({
    ids: s.ids(),
    mode: s.center.snapshot().mode,
    cursor: s.center.snapshot().cursor,
  }).toEqual({
    ids: ["b", "a"],
    mode: "open",
    cursor: "a",
  });
});

it("（US-034）開き先のある通知を選ぶと開き先を返し、その通知を消して領域を閉じる", () => {
  const s = setup();
  s.notify(item("a", 1));
  s.notify(item("b", 2));
  s.center.open();
  const result = s.center.choose("b");
  expect({
    result,
    ids: s.ids(),
    dismissed: s.api.dismiss.mock.calls,
    mode: s.center.snapshot().mode,
  }).toEqual({
    result: { kind: "open", url: "/conversations/b" },
    ids: ["a"],
    dismissed: [[["b"]]],
    mode: "hidden",
  });
});

it.each([
  { how: "開き先の無い通知を選ぶ", act: "choose" },
  { how: "× か dd で消す", act: "dismiss" },
] as const)(
  "（US-034）$how と、画面を移らずにその通知だけが消え、カーソルは次の通知へ移る",
  ({ act }) => {
    const s = setup();
    s.notify(item("a", 1));
    s.notify(item("b", 2, null));
    s.center.open();
    const result =
      act === "choose" ? s.center.choose("b") : (s.center.dismiss("b"), { kind: "removed" });
    expect({
      result,
      ids: s.ids(),
      dismissed: s.api.dismiss.mock.calls,
      mode: s.center.snapshot().mode,
      cursor: s.center.snapshot().cursor,
    }).toEqual({
      result: { kind: "removed" },
      ids: ["a"],
      dismissed: [[["b"]]],
      mode: "open",
      cursor: "a",
    });
  },
);

it("最後の通知を消すとカーソルは前の通知へ移り、無ければ「表示を減らす」へ移る", () => {
  const s = setup();
  s.notify(item("a", 1));
  s.notify(item("b", 2));
  s.center.open();
  s.center.moveTo("last");
  s.center.dismiss("a");
  const previous = s.center.snapshot().cursor;
  s.center.dismiss("b");
  expect([previous, s.center.snapshot().cursor]).toEqual(["b", "collapse"]);
});

it("消す API が失敗したら通知を一覧に戻し、応答の message をエラーのメッセージに出す", async () => {
  const s = setup();
  s.notify(item("a", 1));
  s.api.dismiss.mockRejectedValueOnce(new Error("通知を消せませんでした。"));
  s.center.dismiss("a");
  const removed = s.ids();
  await s.clock.advance(0);
  expect({ removed, restored: s.ids(), reports: s.reports }).toEqual({
    removed: [],
    restored: ["a"],
    reports: ["通知を消せませんでした。"],
  });
});

it("ほかの端末で消えた通知を外し、バナーに出していれば引っ込める", () => {
  const s = setup();
  s.notify(item("a", 1));
  s.notify(item("b", 2));
  s.center.receive({
    topic: "app",
    seq: 2,
    type: "notification_dismissed",
    payload: { ids: ["b"] },
  });
  expect({ ids: s.ids(), mode: s.center.snapshot().mode }).toEqual({ ids: ["a"], mode: "hidden" });
});

it("すべて消すは、出しているサーバーの通知の識別子を送り、このタブだけの通知は送らずに消してから読み直す", async () => {
  const s = setup([item("a", 1), item("b", 2)]);
  await s.center.reload();
  s.center.addLocal("update", {
    title: "sukuna",
    body: "アプリが更新されました。選ぶと読み直して新しい版にします",
    level: "info",
    url: null,
  });
  s.api.list.mockResolvedValueOnce([item("old", 0)]);
  await s.center.dismissAll();
  expect({ sent: s.api.dismiss.mock.calls, ids: s.ids() }).toEqual({
    sent: [[["b", "a"]]],
    ids: ["old"],
  });
});

it.each([
  { received: 0, sent: 100 },
  { received: 1, sent: 100 },
])(
  "100 件を読んだ後に $received 件届くと、すべて消すは新しい順の $sent 件を送る",
  async ({ received }) => {
    const listed = Array.from({ length: 100 }, (_, minute) => item(`n${minute}`, minute));
    const s = setup(listed);
    await s.center.reload();
    const arrived = Array.from({ length: received }, (_, index) => item(`new${index}`, 100));
    arrived.forEach(s.notify);
    await s.center.dismissAll();
    expect(s.api.dismiss.mock.calls).toEqual([
      [[...arrived, ...listed.toReversed()].slice(0, 100).map(({ id }) => id)],
    ]);
  },
);

it.each([
  {
    label: "配信で通知が届いた",
    during: async (s: ReturnType<typeof setup>) => s.notify(item("b", 2)),
    expected: { ids: ["b", "a"], mode: "banner" },
  },
  {
    label: "ほかの端末で通知が消えた",
    during: async (s: ReturnType<typeof setup>) =>
      s.center.receive({
        topic: "app",
        seq: 2,
        type: "notification_dismissed",
        payload: { ids: ["a"] },
      }),
    expected: { ids: [], mode: "hidden" },
  },
  {
    label: "dd で通知を消した",
    during: async (s: ReturnType<typeof setup>) => s.center.dismiss("a"),
    expected: { ids: [], mode: "hidden" },
  },
  {
    label: "dd で消した通知を、消す API の失敗で戻した",
    during: async (s: ReturnType<typeof setup>) => {
      s.api.dismiss.mockRejectedValueOnce(new Error("通知を消せませんでした。"));
      s.center.dismiss("a");
      await expect.poll(s.ids).toEqual(["a"]);
    },
    expected: { ids: ["a"], mode: "hidden" },
  },
])(
  "読み直しの応答を待つあいだに起きたこと ($label) を、応答で打ち消さない",
  async ({ during, expected }) => {
    const s = setup([item("a", 1)]);
    await s.center.reload();
    let respond!: (items: NotificationItem[]) => void;
    s.api.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          respond = resolve;
        }),
    );
    const reloading = s.center.reload();
    await during(s);
    respond([item("a", 1)]);
    await reloading;
    expect({ ids: s.ids(), mode: s.center.snapshot().mode }).toEqual(expected);
  },
);

it("バナーを押して開いたあとに届いた通知のバナーは、6 秒で引っ込む", async () => {
  const s = setup();
  s.notify(item("a", 1));
  s.center.hover(true);
  s.center.choose("a");
  s.notify(item("b", 2));
  await s.clock.advance(6_000);
  expect(s.center.snapshot().mode).toBe("hidden");
});

it("このタブだけの通知は同じ種類のものを置き換え、アプリの更新を選ぶと読み直す", () => {
  const s = setup();
  const update = { title: "sukuna", body: "更新", level: "info" as const, url: null };
  s.center.addLocal("update", update);
  s.center.addLocal("update", update);
  const [only] = s.center.snapshot().items;
  expect({
    count: s.center.snapshot().items.length,
    chosen: s.center.choose(only!.id),
    sent: s.api.dismiss.mock.calls,
  }).toEqual({ count: 1, chosen: { kind: "reload" }, sent: [] });
});

it("Space u で開くと最新の通知にカーソルを置き、0 件なら「表示を減らす」に置く", () => {
  const empty = setup();
  empty.center.open();
  const s = setup();
  s.notify(item("a", 1));
  s.notify(item("b", 2));
  s.center.open();
  expect([empty.center.snapshot().cursor, s.center.snapshot().cursor]).toEqual(["collapse", "b"]);
});

it("j と k は見出しの行とカードのあいだを動き、端で止まる", () => {
  const s = setup();
  s.notify(item("a", 1));
  s.notify(item("b", 2));
  s.center.open();
  const seen: string[] = [];
  for (const step of [-1, -1, 1, 1, 1]) {
    s.center.move(step);
    seen.push(s.center.snapshot().cursor);
  }
  expect(seen).toEqual(["collapse", "collapse", "b", "a", "a"]);
});

it.each([
  { label: "今日", at: new Date(2026, 11, 6, 15, 56).getTime(), text: "15:56" },
  { label: "昨日", at: new Date(2026, 11, 5, 15, 56).getTime(), text: "昨日、15:56" },
  { label: "今年のそれより前", at: new Date(2026, 11, 4, 15, 56).getTime(), text: "12/04 15:56" },
  { label: "去年以前", at: new Date(2025, 11, 4, 15, 56).getTime(), text: "2025/12/04 15:56" },
])("$label に作った通知の時刻は $text と書く", ({ at, text }) => {
  expect(formatNotificationTime(at, new Date(2026, 11, 6, 16, 0).getTime())).toBe(text);
});

it("PC では新着の ID が表示先の一覧にもある場合だけ、その一覧の本文を一度バナーに出す", async () => {
  let list = [item("old", 0)];
  const center = createNotificationCenter({
    api: { list: async () => list, dismiss: async () => {} },
    scoped: true,
    report: () => {},
    schedule: () => () => {},
    now: () => 0,
    id: () => "id",
  });
  const receive = async (id: string) => {
    const updated = new Promise<void>((resolve) => {
      const stop = center.subscribe(() => {
        stop();
        resolve();
      });
    });
    center.receive({
      topic: "app",
      seq: 1,
      type: "notification",
      payload: { ...item(id, 2), body: "配信の本文" },
    });
    await updated;
  };
  await receive("hidden");
  expect([center.snapshot().items, center.snapshot().banner]).toEqual([list, null]);
  list = [item("new", 1), ...list];
  await receive("new");
  expect(center.snapshot().banner).toEqual(item("new", 1));
  center.collapse();
  await receive("new");
  expect(center.snapshot().mode).toBe("hidden");
});

it("タブの更新通知は共通で、確定事項の案は元の所属だけに残し、戻ってもバナーを再生しない", () => {
  const locals = new Map<string, CenterItem>();
  let count = 0;
  function open(id: string) {
    return createNotificationCenter({
      locals,
      workspaceId: id,
      api: { list: async () => [], dismiss: async () => {} },
      schedule: () => () => {},
      now: () => 0,
      report: () => {},
      id: () => String(++count),
    });
  }
  const first = open("a");
  const content = { title: "案", body: "本文", level: "info", url: null } as const;
  first.addLocal("proposal", content);
  first.addLocal("update", { ...content, title: "更新" });
  const other = open("b");
  expect(other.snapshot().items.map((i) => i.title)).toEqual(["更新"]);
  other.dismiss(other.snapshot().items[0]!.id);
  const back = open("a");
  expect([back.snapshot().items.map((i) => i.title), back.snapshot().mode]).toEqual([
    ["案"],
    "hidden",
  ]);
});

it("別タブでプロジェクトが移ったら、確定事項の案は移動先だけで復元する", async () => {
  const locals = new Map<string, CenterItem>();
  function open(workspaceId: string, projectIds: string[]) {
    return createNotificationCenter({
      locals,
      workspaceId,
      projectIds,
      api: { list: async () => [], dismiss: async () => {} },
      schedule: () => () => {},
      now: () => 0,
      report: () => {},
      id: () => "n",
    });
  }
  const first = open("a", ["p"]);
  first.addLocal("proposal", { title: "案", body: "本文", level: "info", url: null }, "p");
  const previous = open("a", []);
  const next = open("b", ["p"]);
  expect([previous.snapshot().items, next.snapshot().items]).toEqual([[], first.snapshot().items]);
  const projects: string[] = [];
  const waiting = open("b", projects);
  projects.push("p");
  await waiting.reload();
  expect([waiting.snapshot().items, waiting.snapshot().banner]).toEqual([
    first.snapshot().items,
    null,
  ]);
});

it("PC で通知の消去に失敗したら所属を再確認し、別端末で消したカードを戻さない", async () => {
  const list = vi.fn(async () => [item("moved", 1), item("removed", 2), item("kept", 3)]);
  let fail!: (reason: Error) => void;
  const dismiss = new Promise<void>((_, reject) => {
    fail = reject;
  });
  const report = vi.fn();
  const center = createNotificationCenter({
    scoped: true,
    api: { list, dismiss: () => dismiss },
    report,
    now: () => 0,
    schedule: () => () => {},
    id: () => "id",
  });
  await center.reload();
  const pending = center.dismissAll();
  center.receive({
    topic: "app",
    seq: 1,
    type: "notification_dismissed",
    payload: { ids: ["removed"] },
  });
  list.mockResolvedValue([item("removed", 2), item("kept", 3)]);
  fail(new Error("保存失敗"));
  await pending;
  expect([center.snapshot().items, center.snapshot().banner, report.mock.calls]).toEqual([
    [item("kept", 3)],
    null,
    [["保存失敗"]],
  ]);
});
