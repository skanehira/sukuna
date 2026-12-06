import { eq } from "drizzle-orm";
import { once } from "node:events";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { conversations, issues, notifications, questions } from "../../../../shared/db/schema";
import { notificationsResponseSchema } from "../../../../shared/inbox/notification";
import { serverMessageSchema, type ServerMessage } from "../../../../shared/ws";
import { createApp } from "../../../app";
import { WsHub } from "../../../ws-hub";
import { incomingWith } from "../../identity/test-support";
import { inboxFixture } from "../test-support";
import { createInboxRepository } from "./inbox-repository";
import { createNotificationRepository } from "./notification-repository";

const f = inboxFixture();
const sockets = new Set<() => Promise<void>>();
afterEach(async () => {
  for (const stop of sockets) await stop();
  sockets.clear();
});

function decode(data: RawData): unknown {
  const bytes =
    data instanceof ArrayBuffer
      ? Buffer.from(data)
      : Array.isArray(data)
        ? Buffer.concat(data)
        : data;
  return JSON.parse(bytes.toString("utf8"));
}

async function listen(hub: WsHub) {
  const socketServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  socketServer.on("connection", (socket) => {
    hub.add(socket);
    socket.on("message", (raw) => hub.receive(socket, decode(raw)));
    socket.on("close", () => hub.remove(socket));
  });
  await once(socketServer, "listening");
  const address = socketServer.address();
  if (address === null || typeof address === "string") throw new Error("expected TCP address");
  const clients: WebSocket[] = [];
  sockets.add(async () => {
    clients.forEach((client) => client.terminate());
    await new Promise<void>((resolve, reject) =>
      socketServer.close((error) => (error ? reject(error) : resolve())),
    );
  });
  return async () => {
    const messages: ServerMessage[] = [];
    const client = new WebSocket("ws://127.0.0.1:" + address.port);
    clients.push(client);
    client.on("message", (raw) => messages.push(serverMessageSchema.parse(decode(raw))));
    await once(client, "open");
    const flush = async () => {
      const pong = once(client, "pong");
      client.ping();
      await pong;
    };
    const send = async (message: unknown) => {
      client.send(JSON.stringify(message));
      await flush();
    };
    await send({ op: "shown", topics: [] });
    return {
      send,
      flush,
      received: () =>
        messages.flatMap((m) =>
          m.type === "notification" || m.type === "notification_dismissed"
            ? [{ type: m.type, payload: m.payload }]
            : [],
        ),
    };
  };
}

function server() {
  let at = 1000;
  let id = 0;
  const hub = new WsHub(f.sqlite, {
    inbox: { repository: createInboxRepository(() => f.db), resetTime: () => "12:34" },
    now: () => at,
    id: () => String(++id),
  });
  const app = createApp({
    build: "test",
    inbox: {
      repository: createInboxRepository(() => f.db),
      resetTime: () => "12:34",
      notifications: {
        list: (limit) => hub.listNotifications(limit),
        dismiss: (ids) => hub.dismissNotifications(ids),
      },
    },
  });
  function connect() {
    const messages: ServerMessage[] = [];
    const client = {
      bufferedAmount: 0,
      send: (raw: string) => messages.push(serverMessageSchema.parse(JSON.parse(raw))),
      close: () => {},
    };
    hub.add(client);
    return {
      client,
      received: () =>
        messages.flatMap((m) =>
          m.type === "notification" || m.type === "notification_dismissed"
            ? [{ type: m.type, payload: m.payload }]
            : [],
        ),
    };
  }
  return {
    hub,
    connect,
    at: (value: number) => {
      at = value;
    },
    async list() {
      const response = await app.request("/api/notifications", {}, incomingWith("127.0.0.1", 5000));
      return notificationsResponseSchema.parse(await response.json()).notifications;
    },
    async dismiss(body: unknown) {
      const response = await app.request(
        "/api/notifications/dismiss",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        incomingWith("127.0.0.1", 5000),
      );
      return { status: response.status, body: (await response.json()) as unknown };
    },
    changed(conversationId: string, runState: "working" | "waiting_answer" | "idle") {
      hub.notice({
        kind: "conversation",
        conversation_id: conversationId,
        project_id: "p",
        issue_id: null,
        seq: 1,
        run_state: runState,
      });
    },
  };
}

function waitForAnswer(id: string, text = "どちらですか") {
  f.event(id, 1, "assistant_text", { text: "確認します" });
  f.db
    .insert(questions)
    .values({ id: "q-" + id, conversationId: id, seq: 1, kind: "text", text })
    .run();
  f.db
    .update(conversations)
    .set({ lastSeq: 1, runState: "waiting_answer" })
    .where(eq(conversations.id, id))
    .run();
}

type Server = ReturnType<typeof server>;
type Connection = ReturnType<Server["connect"]>;

const decision = {
  id: "1",
  kind: "decision",
  level: "info",
  title: "c (project-p)",
  body: "どちらですか",
  url: "/conversations/c",
  created_at: "1970-01-01T00:00:01.000Z",
} as const;

describe("通知の一覧と消去", () => {
  it("（US-034）読み直しても別の端末でも消していない通知が並び、1 つの端末で消すとほかの端末からも消える", async () => {
    const s = server();
    const open = await listen(s.hub);
    const first = await open();
    const second = await open();
    f.conversation("c", { runState: "working" });
    s.changed("c", "working");
    waitForAnswer("c");
    s.changed("c", "waiting_answer");

    const listed = [await s.list(), await s.list()];
    const response = await s.dismiss({ ids: ["1"] });
    const afterDismiss = await s.list();
    await Promise.all([first.flush(), second.flush()]);

    expect({
      listed,
      response,
      afterDismiss,
      first: first.received(),
      second: second.received(),
    }).toEqual({
      listed: [[decision], [decision]],
      response: { status: 200, body: { dismissed: ["1"] } },
      afterDismiss: [],
      first: [
        { type: "notification", payload: decision },
        { type: "notification_dismissed", payload: { ids: ["1"] } },
      ],
      second: [
        { type: "notification", payload: decision },
        { type: "notification_dismissed", payload: { ids: ["1"] } },
      ],
    });
  });

  it("消してある通知と無い識別子は飛ばし、飛ばしただけなら配らずに 200 を返す", async () => {
    const s = server();
    const client = s.connect();
    f.conversation("c", { runState: "working" });
    s.changed("c", "working");
    waitForAnswer("c");
    s.changed("c", "waiting_answer");
    await s.dismiss({ ids: ["1"] });

    const again = await s.dismiss({ ids: ["1", "missing"] });

    expect({
      again,
      dismissals: client.received().filter((m) => m.type !== "notification"),
    }).toEqual({
      again: { status: 200, body: { dismissed: [] } },
      dismissals: [{ type: "notification_dismissed", payload: { ids: ["1"] } }],
    });
  });

  it.each([
    { label: "0 件", ids: [] as string[], status: 400 },
    { label: "100 件", ids: Array.from({ length: 100 }, (_, i) => "n" + i), status: 200 },
    { label: "101 件", ids: Array.from({ length: 101 }, (_, i) => "n" + i), status: 400 },
  ])("消す識別子が $label なら $status を返す", async ({ ids, status }) => {
    const s = server();
    const response = await s.dismiss({ ids });
    expect(response).toEqual(
      status === 200
        ? { status, body: { dismissed: [] } }
        : {
            status,
            body: {
              error: { code: "invalid_input", message: "消す通知を 1〜100 件で指定してください。" },
            },
          },
    );
  });

  it.each([
    {
      path: "ほかの端末で会話を見た",
      act: async (s: Server, other: Connection) =>
        s.hub.receive(other.client, { op: "shown", topics: ["conversation:c"] }),
    },
    {
      path: "待ちが解けた",
      act: async (s: Server) => {
        f.db
          .update(conversations)
          .set({ runState: "working" })
          .where(eq(conversations.id, "c"))
          .run();
        s.changed("c", "working");
      },
    },
    {
      path: "会話を閉じるか削除して取り下げた",
      act: (s: Server) => s.hub.withdrawNotifications({ kind: "conversations", ids: ["c"] }),
    },
  ])("$path ときは、判断待ちの通知を消して全部の接続へ配る", async ({ act }) => {
    const s = server();
    const first = s.connect();
    const second = s.connect();
    s.hub.receive(first.client, { op: "shown", topics: [] });
    f.conversation("c", { runState: "working" });
    s.changed("c", "working");
    waitForAnswer("c");
    s.changed("c", "waiting_answer");
    s.at(2000);

    await act(s, second);

    const dismissed = { type: "notification_dismissed", payload: { ids: ["1"] } };
    expect({
      first: first.received().at(-1),
      second: second.received().at(-1),
      listed: await s.list(),
    }).toEqual({ first: dismissed, second: dismissed, listed: [] });
  });

  it("ほかの端末で issue を見たときは、issue の通知を消して配る", async () => {
    const s = server();
    const client = s.connect();
    s.hub.receive(client.client, { op: "shown", topics: [] });
    f.issue("i", 13, { state: "design" });
    f.conversation("design", { kind: "design", issueId: "i", runState: "working" });
    s.changed("design", "working");
    f.db.update(issues).set({ state: "design_review" }).where(eq(issues.id, "i")).run();
    s.hub.notice({ kind: "issue", issue_id: "i", project_id: "p", seq: 1 });

    s.hub.receive(client.client, { op: "shown", topics: ["issue:i"] });

    expect(client.received().map(({ type }) => type)).toEqual([
      "notification",
      "notification_dismissed",
    ]);
  });

  it("同じ対象の指示待ちの通知は、判断待ちの通知を記録すると消えて配られる", () => {
    const s = server();
    const client = s.connect();
    f.conversation("c", { runState: "working" });
    s.changed("c", "working");
    f.event("c", 1, "assistant_text", { text: "終わりました" });
    f.event("c", 2, "turn_end");
    f.db
      .update(conversations)
      .set({ lastSeq: 2, runState: "idle", recapSeq: 2 })
      .where(eq(conversations.id, "c"))
      .run();
    s.changed("c", "idle");
    s.at(2000);
    f.db
      .insert(questions)
      .values({ id: "q-c", conversationId: "c", seq: 2, kind: "text", text: "どちらですか" })
      .run();
    f.db
      .update(conversations)
      .set({ runState: "waiting_answer" })
      .where(eq(conversations.id, "c"))
      .run();
    s.changed("c", "waiting_answer");

    expect(
      client.received().map(({ payload }) => ("kind" in payload ? payload.kind : payload)),
    ).toEqual(["instruction", { ids: ["1"] }, "decision"]);
  });
});

describe("AI 側の知らせ", () => {
  it("（US-034）設計の流れの失敗は AI 側の知らせの通知になり、その会話を見ても残り、消すと消える", async () => {
    const s = server();
    const open = await listen(s.hub);
    const viewer = await open();
    const other = await open();
    f.issue("i", 13, { state: "design_review" });
    f.conversation("design", { kind: "design", issueId: "i" });
    const alert = {
      id: "1",
      kind: "alert",
      level: "error",
      title: "#13 i (project-p)",
      body: "設計書を反映できませんでした",
      url: "/conversations/design",
      created_at: "1970-01-01T00:00:01.000Z",
    };

    s.hub.notice({
      kind: "notice",
      level: "error",
      issue_id: "i",
      conversation_id: "design",
      message: "設計書を反映できませんでした",
    });
    await viewer.send({ op: "shown", topics: ["conversation:design", "issue:i"] });
    const whileShown = await s.list();
    await s.dismiss({ ids: ["1"] });
    await Promise.all([viewer.flush(), other.flush()]);

    const received = [
      { type: "notification", payload: alert },
      { type: "notification_dismissed", payload: { ids: ["1"] } },
    ];
    expect({
      whileShown,
      after: await s.list(),
      viewer: viewer.received(),
      other: other.received(),
    }).toEqual({ whileShown: [alert], after: [], viewer: received, other: received });
  });

  it("（US-034）預けた指示の画像を外して届けた知らせは、会話の通知の題名で info の AI 側の知らせになる", async () => {
    const s = server();
    f.conversation("c", { title: "在庫の確認" });

    s.hub.notice({
      kind: "notice",
      level: "info",
      conversation_id: "c",
      message: "画像 2 件が見つからないため、外して届けました",
    });

    expect(await s.list()).toEqual([
      {
        id: "1",
        kind: "alert",
        level: "info",
        title: "在庫の確認 (project-p)",
        body: "画像 2 件が見つからないため、外して届けました",
        url: "/conversations/c",
        created_at: "1970-01-01T00:00:01.000Z",
      },
    ]);
  });

  it.each([
    { kind: "thread", parent: "parent", title: "スレッド: c (project-p)" },
    { kind: "chat", parent: null, title: "(題名なし) (project-p)" },
  ] as const)("$kind の会話の AI 側の知らせの題名は $title", async ({ kind, parent, title }) => {
    const s = server();
    if (parent) f.conversation(parent);
    f.conversation("c", { kind, parentConversationId: parent, title: parent ? "c" : null });

    s.hub.notice({ kind: "notice", level: "error", conversation_id: "c", message: "失敗" });

    expect((await s.list()).map(({ title: t, url }) => ({ title: t, url }))).toEqual([
      { title, url: parent ? "/conversations/parent?thread=c" : "/conversations/c" },
    ]);
  });

  it("会話を付けない issue の知らせは issue を開き先にする", async () => {
    const s = server();
    f.issue("i", 7);

    s.hub.notice({
      kind: "notice",
      level: "error",
      issue_id: "i",
      message: "作業場所を確認できません",
    });

    expect((await s.list()).map(({ title, url }) => ({ title, url }))).toEqual([
      { title: "#7 i (project-p)", url: "/issues/i" },
    ]);
  });

  it.each([
    { length: 120, body: "あ".repeat(120) },
    { length: 121, body: "あ".repeat(120) + "…" },
  ])("$length 字の知らせは本文を 120 字で切る", async ({ length, body }) => {
    const s = server();
    f.conversation("c");
    s.hub.notice({
      kind: "notice",
      level: "info",
      conversation_id: "c",
      message: "あ".repeat(length),
    });
    expect((await s.list()).map((item) => item.body)).toEqual([body]);
  });

  it.each([
    { later: 10_000, count: 1 },
    { later: 10_001, count: 2 },
  ])(
    "同じ対象・同じ本文の知らせが $later ms 後に続くと $count 件になる",
    async ({ later, count }) => {
      const s = server();
      f.conversation("c");
      s.hub.notice({
        kind: "notice",
        level: "error",
        conversation_id: "c",
        message: "届けられません",
      });
      s.at(1000 + later);
      s.hub.notice({
        kind: "notice",
        level: "error",
        conversation_id: "c",
        message: "届けられません",
      });
      expect(await s.list()).toHaveLength(count);
    },
  );

  it.each([
    {
      label: "同じ対象で本文が違う",
      second: { conversation_id: "c", message: "設計書を反映できませんでした" },
      listed: [
        { body: "設計書を反映できませんでした", url: "/conversations/c" },
        { body: "届けられません", url: "/conversations/c" },
      ],
    },
    {
      label: "本文が同じで対象が違う",
      second: { conversation_id: "d", message: "届けられません" },
      listed: [
        { body: "届けられません", url: "/conversations/d" },
        { body: "届けられません", url: "/conversations/c" },
      ],
    },
  ])("$label 知らせは、10 秒以内に続いても 2 件とも並ぶ", async ({ second, listed }) => {
    const s = server();
    f.conversation("c");
    f.conversation("d");
    s.hub.notice({
      kind: "notice",
      level: "error",
      conversation_id: "c",
      message: "届けられません",
    });
    s.at(1000 + 5_000);
    s.hub.notice({ kind: "notice", level: "error", ...second });
    expect((await s.list()).map(({ body, url }) => ({ body, url }))).toEqual(listed);
  });

  it("AI 側の失敗の直後に判断待ちに入っても判断待ちの通知を出し、待ちが解けても AI 側の知らせは残る", async () => {
    const s = server();
    f.conversation("c");
    waitForAnswer("c");
    s.hub.notice({ kind: "notice", level: "error", conversation_id: "c", message: "失敗" });
    s.changed("c", "waiting_answer");
    const waiting = (await s.list()).map(({ kind }) => kind);
    f.db.update(conversations).set({ runState: "working" }).where(eq(conversations.id, "c")).run();
    s.changed("c", "working");

    expect({ waiting, after: (await s.list()).map(({ kind }) => kind) }).toEqual({
      waiting: ["decision", "alert"],
      after: ["alert"],
    });
  });

  it("プロジェクトを外すと AI 側の知らせも消えて配られる", () => {
    const s = server();
    const client = s.connect();
    f.conversation("c");
    s.hub.notice({ kind: "notice", level: "error", conversation_id: "c", message: "失敗" });
    s.hub.projectRemoved("p", 2000);
    expect(client.received().map(({ type }) => type)).toEqual([
      "notification",
      "notification_dismissed",
    ]);
  });
});

describe("通知の一覧の読み出し", () => {
  const insert = (id: string, createdAt: number, targetId = "c") =>
    f.db
      .insert(notifications)
      .values({
        id,
        targetKind: "conversation",
        targetId,
        reason: "question",
        title: "t",
        body: "b",
        createdAt,
      })
      .run();

  it("新しい順に並べ、作った時刻が同じなら識別子の大きい順にし、上限の件数で打ち切る", () => {
    f.conversation("c");
    insert("a", 100);
    insert("c", 200);
    insert("b", 200);
    const repository = createNotificationRepository(f.sqlite);
    expect([2, 3].map((limit) => repository.list(limit).map(({ id }) => id))).toEqual([
      ["c", "b"],
      ["c", "b", "a"],
    ]);
  });

  it("対象が消えた通知は返さない", () => {
    f.conversation("c");
    insert("kept", 100);
    insert("gone", 200, "deleted");
    expect(
      createNotificationRepository(f.sqlite)
        .list(100)
        .map(({ id }) => id),
    ).toEqual(["kept"]);
  });
});
