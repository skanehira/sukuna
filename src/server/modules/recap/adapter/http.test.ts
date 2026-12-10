import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import { openDatabase } from "../../../../shared/db/open";
import { createApp } from "../../../app";
import { incomingWith } from "../../identity/test-support";
import { createRecapDependencies } from "./dependencies";
import { recapResponseSchema } from "../../../../shared/recap/api";
import type { RecapDependencies } from "../domain/ports";
import { directoriesIn } from "../../../../test/directories";
import { WsHub, type HubClient } from "../../../ws-hub";
import type { ServerMessage } from "../../../../shared/ws";

describe("会話の直近と既読の API", () => {
  let home: string;
  let database: OpenedDatabase;
  let root: string;
  let deps: RecapDependencies;
  let notices: string[];
  beforeEach(() => {
    home = createTempHome();
    database = openMigratedDatabase(home);
    root = join(home, "project");
    mkdirSync(root);
    database.sqlite
      .prepare("INSERT INTO projects (id,name,path,default_branch) VALUES ('p','test',?,'main')")
      .run(root);
    database.sqlite
      .prepare(
        "INSERT INTO conversations (id,project_id,kind,cwd,title,last_seq) VALUES ('c','p','chat',?,'予約 API',20)",
      )
      .run(join(home, "worktree"));
    notices = [];
    deps = createRecapDependencies(
      () => database.db,
      (id) => notices.push(id),
    );
  });
  afterEach(() => {
    database.close();
    removeTempHome(home);
  });
  function request(path: string, method = "GET", body?: unknown) {
    return createApp({
      build: "test",
      recap: deps,
    }).request(
      `/api/conversations/${path}`,
      {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      },
      incomingWith("127.0.0.1", 50000),
    );
  }
  function event(seq: number, type: string, payload: unknown, createdAt = seq * 100) {
    database.sqlite
      .prepare(
        "INSERT INTO conversation_events (conversation_id,seq,type,payload,created_at) VALUES ('c',?,?,?,?)",
      )
      .run(seq, type, JSON.stringify(payload), createdAt);
  }
  it("US-073: 順序通りの未回答質問・画像の書きかけ・未送信の件数と終了済みスレッドを返す", async () => {
    event(1, "user_message", { text: "最初", origin: "developer", images: [] });
    event(5, "user_message", { text: "自動の指示", origin: "flow", images: [] });
    event(6, "turn_end", {});
    database.sqlite
      .prepare(
        "INSERT INTO questions (id,conversation_id,seq,kind,text,answered) VALUES (?,?,?,?,?,?)",
      )
      .run("z", "c", 5, "choice", "どちらにしますか?", 0);
    database.sqlite
      .prepare(
        "INSERT INTO questions (id,conversation_id,seq,kind,text,answered) VALUES (?,?,?,?,?,?)",
      )
      .run("a", "c", 5, "choice", "次の質問?", 0);
    database.sqlite
      .prepare(
        "INSERT INTO questions (id,conversation_id,seq,kind,text,answered) VALUES (?,?,?,?,?,?)",
      )
      .run("b", "c", 2, "text", "そのままの質問?", 0);
    database.sqlite
      .prepare(
        "INSERT INTO questions (id,conversation_id,seq,kind,text,answered) VALUES (?,?,?,?,?,?)",
      )
      .run("x", "c", 1, "text", "回答済み", 1);
    database.sqlite
      .prepare(
        "INSERT INTO drafts (conversation_id,text,images,updated_at,updated_by) VALUES ('c','',?,1,'tab')",
      )
      .run('["image.png"]');
    for (const [id, stockState] of [
      ["s1", "stocked"],
      ["s2", "stocked"],
      ["s3", "sent"],
      ["s4", "cancelled"],
    ])
      database.sqlite
        .prepare(
          "INSERT INTO stock_items (id,conversation_id,kind,text,state) VALUES (?,'c','instruction','text',?)",
        )
        .run(id, stockState);
    for (const [id, runState, closedAt] of [
      ["t1", "working", null],
      ["t2", "idle", 1],
      ["t3", "waiting_answer", null],
    ])
      database.sqlite
        .prepare(
          "INSERT INTO conversations (id,project_id,kind,cwd,parent_conversation_id,run_state,closed_at) VALUES (?,'p','thread',?,'c',?,?)",
        )
        .run(id, root, runState, closedAt);
    database.sqlite
      .prepare(
        "INSERT INTO queued_instructions (id,conversation_id,text,position,created_at) VALUES ('q','c','text',1,1)",
      )
      .run();
    const response = await request("c/recap");
    expect(response.status).toBe(200);
    expect(recapResponseSchema.parse(await response.json())).toEqual({
      questions: [
        { id: "b", seq: 2, kind: "text", text: "そのままの質問?" },
        { id: "z", seq: 5, kind: "choice", text: "どちらにしますか?" },
        { id: "a", seq: 5, kind: "choice", text: "次の質問?" },
      ],
      pendingPermission: null,
      draft: { exists: true },
      counts: { stock: 2, threads: 3, activeThreads: 1, queue: 1 },
      lastReadSeq: 0,
      lastPosition: null,
    });
  });
  it("空の会話と空の書きかけには空の直近を返す", async () => {
    database.sqlite
      .prepare(
        "INSERT INTO drafts (conversation_id,text,images,updated_at,updated_by) VALUES ('c','', '[]',1,'tab')",
      )
      .run();
    expect(recapResponseSchema.parse(await (await request("c/recap")).json())).toEqual({
      questions: [],
      pendingPermission: null,
      draft: { exists: false },
      counts: { stock: 0, threads: 0, activeThreads: 0, queue: 0 },
      lastReadSeq: 0,
      lastPosition: null,
    });
  });
  it("待機中の許可の確認だけを返し、許可済みや停止後には残さない", async () => {
    event(2, "permission_request", {
      request_id: "old",
      tool_name: "Read",
      input: {},
      title: "古い確認",
    });
    event(3, "permission_decision", { request_id: "old", behavior: "allow" });
    event(4, "permission_request", {
      request_id: "r",
      tool_name: "Write",
      input: {},
      title: "docs/a.md",
    });
    database.sqlite
      .prepare("UPDATE conversations SET run_state='waiting_permission' WHERE id='c'")
      .run();
    const expected = {
      questions: [],
      pendingPermission: { requestId: "r", seq: 4, toolName: "Write", summary: "docs/a.md" },
      draft: { exists: false },
      counts: { stock: 0, threads: 0, activeThreads: 0, queue: 0 },
      lastReadSeq: 0,
      lastPosition: null,
    };
    expect(await (await request("c/recap")).json()).toEqual(expected);
    event(5, "permission_decision", { request_id: "r", behavior: "deny" });
    expect(await (await request("c/recap")).json()).toEqual({
      ...expected,
      pendingPermission: null,
    });
    event(6, "permission_request", { request_id: "stopped", tool_name: "Read", input: {} });
    database.sqlite.prepare("UPDATE conversations SET run_state='stopped' WHERE id='c'").run();
    expect(await (await request("c/recap")).json()).toEqual({
      ...expected,
      pendingPermission: null,
    });
  });
  it("無関係な許可への回答では現在の確認を消さない", async () => {
    event(4, "permission_request", {
      request_id: "r",
      tool_name: "Write",
      input: {},
      title: "docs/a.md",
    });
    event(5, "permission_decision", { request_id: "unrelated", behavior: "allow" });
    database.sqlite
      .prepare("UPDATE conversations SET run_state='waiting_permission' WHERE id='c'")
      .run();
    const expected = {
      questions: [],
      pendingPermission: { requestId: "r", seq: 4, toolName: "Write", summary: "docs/a.md" },
      draft: { exists: false },
      counts: { stock: 0, threads: 0, activeThreads: 0, queue: 0 },
      lastReadSeq: 0,
      lastPosition: null,
    };
    expect(await (await request("c/recap")).json()).toEqual(expected);
  });
  function question(id: string, seq: number, kind: "text" | "choice", conversationId = "c") {
    database.sqlite
      .prepare("INSERT INTO questions (id,conversation_id,seq,kind,text) VALUES (?,?,?,?,?)")
      .run(id, conversationId, seq, kind, `質問 ${id}`);
  }
  async function questionIds() {
    return recapResponseSchema
      .parse(await (await request("c/recap")).json())
      .questions.map((value) => value.id);
  }
  it.each([
    { origin: "developer", kept: false },
    { origin: "interrupt", kept: false },
    { origin: "stock", kept: false },
    { origin: "answer_text", kept: false },
    { origin: "queued", kept: true },
    { origin: "flow", kept: true },
    { origin: "resume", kept: true },
    { origin: "finish_proposal", kept: true },
  ])(
    "US-073: 文章の質問の後に由来 $origin の発言があると、判断待ちに残る: $kept",
    async ({ origin, kept }) => {
      event(2, "assistant_text", { text: "質問 t", parent_tool_use_id: null });
      question("t", 2, "text");
      event(3, "user_message", { text: "次の指示", origin, images: [] });
      expect(await questionIds()).toEqual(kept ? ["t"] : []);
    },
  );
  it("US-073: 選択式の質問と、開発者の発言より後の文章の質問は、発言があっても判断待ちに残る", async () => {
    question("choice", 2, "choice");
    event(3, "user_message", { text: "次の指示", origin: "developer", images: [] });
    question("later", 4, "text");
    expect(await questionIds()).toEqual(["choice", "later"]);
  });
  it("US-073: 開発者の発言の後に、更新が前の番の文章の質問を足しても判断待ちに出さない", async () => {
    event(3, "user_message", { text: "次の指示", origin: "developer", images: [] });
    question("earlier", 2, "text");
    question("current", 4, "text");
    expect(await questionIds()).toEqual(["current"]);
  });
  it("文章の質問のあとに送った発言を取り消すと、その質問は判断待ちに残る", async () => {
    question("asked", 1, "text");
    event(2, "user_message", { text: "A で", origin: "developer", images: [] });
    event(3, "retracted", { seq: 2, client_id: "reply" });
    expect(await questionIds()).toEqual(["asked"]);
  });
  it("取り消した返事を送り直すと、ほかの会話の取り消しに関わらず、文章の質問は判断待ちから外れる", async () => {
    database.sqlite
      .prepare("INSERT INTO conversations (id,project_id,kind,cwd) VALUES ('d','p','chat',?)")
      .run(root);
    question("asked", 1, "text");
    const reply = { text: "A で", origin: "developer", images: [] };
    event(2, "user_message", reply);
    event(3, "retracted", { seq: 2, client_id: "reply" });
    event(4, "user_message", reply);
    database.sqlite
      .prepare(
        "INSERT INTO conversation_events (conversation_id,seq,type,payload,created_at) VALUES ('d',1,'retracted',?,1)",
      )
      .run(JSON.stringify({ seq: 4, client_id: "other" }));
    expect(await questionIds()).toEqual([]);
  });
  describe("文章の質問を判断済みにする", () => {
    function subscribe() {
      const hub = new WsHub(database.sqlite);
      const sent: ServerMessage[] = [];
      const client: HubClient = {
        bufferedAmount: 0,
        send: (data) => sent.push(JSON.parse(data)),
        close: () => {},
      };
      hub.add(client);
      hub.receive(client, { op: "subscribe", topic: "conversation:c" });
      hub.receive(client, { op: "subscribe", topic: "inbox" });
      sent.length = 0;
      deps = {
        ...deps,
        changed: (id) =>
          hub.notice({ kind: "conversation_parts", conversation_id: id, parts: ["recap"] }),
      };
      return sent;
    }
    it("US-073: 204 で answered を立て、直近と一覧の変化を配り、2 回目は何も配らない", async () => {
      question("t", 2, "text");
      question("other", 3, "text");
      const sent = subscribe();
      const first = await request("c/questions/t/dismiss", "POST");
      expect({ status: first.status, sent }).toEqual({
        status: 204,
        sent: [
          { topic: "conversation:c", seq: 20, type: "changed", payload: { parts: ["recap"] } },
          {
            topic: "inbox",
            seq: 1,
            type: "changed",
            payload: { conversation_ids: ["c"], issue_ids: [], project_ids: ["p"] },
          },
        ],
      });
      const second = await request("c/questions/t/dismiss", "POST");
      expect({ status: second.status, sent: sent.length }).toEqual({ status: 204, sent: 2 });
      expect(
        database.sqlite.prepare("SELECT id,answered FROM questions ORDER BY id").all(),
      ).toEqual([
        { id: "other", answered: 0 },
        { id: "t", answered: 1 },
      ]);
    });
    it("選択式の質問は 400 で拒み、answered を立てない", async () => {
      question("choice", 2, "choice");
      const sent = subscribe();
      const response = await request("c/questions/choice/dismiss", "POST");
      expect({ status: response.status, body: await response.json(), sent }).toEqual({
        status: 400,
        body: {
          error: { code: "invalid_input", message: "選択式の質問は、会話で答えてください" },
        },
        sent: [],
      });
      expect(database.sqlite.prepare("SELECT answered FROM questions").get()).toEqual({
        answered: 0,
      });
    });
    it.each([
      { name: "無い質問", path: "c/questions/missing/dismiss" },
      { name: "別の会話の質問", path: "c/questions/elsewhere/dismiss" },
      { name: "無い会話", path: "missing/questions/elsewhere/dismiss" },
    ])("$name は 404 を返し、answered を立てない", async ({ path }) => {
      database.sqlite
        .prepare("INSERT INTO conversations (id,project_id,kind,cwd) VALUES ('d','p','chat',?)")
        .run(root);
      question("elsewhere", 2, "text", "d");
      const response = await request(path, "POST");
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 404,
        body: {
          error: {
            code: "not_found",
            message: "会話か質問が見つかりません。会話を開き直してください。",
          },
        },
      });
      expect(database.sqlite.prepare("SELECT answered FROM questions").get()).toEqual({
        answered: 0,
      });
    });
  });
  it("SQLite が書き込み中でも内部のエラーコードを公開せず再操作を案内する", async () => {
    question("t", 2, "text");
    const other = openDatabase(directoriesIn(home));
    database.sqlite.pragma("busy_timeout = 0");
    other.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const response = await request("c/questions/t/dismiss", "POST");
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: "internal",
          message: "会話の状況を読み書きできませんでした。もう一度操作してください。",
        },
      });
    } finally {
      other.sqlite.exec("ROLLBACK");
      other.close();
    }
    expect(database.sqlite.prepare("SELECT answered FROM questions").get()).toEqual({
      answered: 0,
    });
  });
  it("既読は増やす方向に last_seq まで進め、位置は後着の端末の値にする", async () => {
    for (const [body, expected] of [
      [
        { readSeq: 12, position: 10 },
        { last_read_seq: 12, last_position: 10 },
      ],
      [
        { readSeq: 3, position: 2 },
        { last_read_seq: 12, last_position: 2 },
      ],
      [{ readSeq: 50 }, { last_read_seq: 20, last_position: 2 }],
      [{}, { last_read_seq: 20, last_position: 2 }],
    ]) {
      expect((await request("c/read", "POST", body)).status).toBe(204);
      expect(
        database.sqlite
          .prepare("SELECT last_read_seq,last_position FROM conversations WHERE id='c'")
          .get(),
      ).toEqual(expected);
    }
    expect(notices).toEqual(["c", "c", "c", "c"]);
  });
  it.each([
    ["GET", "missing/recap"],
    ["POST", "missing/read"],
  ])("%s %s は見つからない応答を返す", async (method, path) => {
    const response = await request(path, method, method === "POST" ? {} : undefined);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: {
        code: "not_found",
        message: "会話が見つかりません。会話を開き直してください。",
      },
    });
  });
  it.each([{ readSeq: -1 }, { position: 1.5 }])("不正な既読入力 %j は拒否する", async (body) => {
    expect((await request("c/read", "POST", body)).status).toBe(400);
    expect(
      database.sqlite
        .prepare("SELECT last_read_seq,last_position FROM conversations WHERE id='c'")
        .get(),
    ).toEqual({ last_read_seq: 0, last_position: null });
  });
});
