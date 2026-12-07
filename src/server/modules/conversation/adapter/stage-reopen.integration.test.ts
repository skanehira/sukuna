import { ok } from "neverthrow";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { SqliteConversationStore } from "../../../../runner/modules/conversation/adapter/sqlite-conversation-store";
import { registerStageTool } from "../../../../runner/modules/conversation/adapter/stage-tool";
import { AppToolRegistry } from "../../../../runner/modules/conversation/usecase/app-tool-registry";
import { openDatabase, type OpenedDatabase } from "../../../../shared/db/open";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import { stockSendReceipt } from "../../../../shared/stock-send-receipts";
import { directoriesIn } from "../../../../test/directories";
import { createApp } from "../../../app";
import { incomingWith } from "../../identity/test-support";
import { createStockDependencies } from "../../stock/adapter/dependencies";
import { createWorkspaceDependencies } from "../../workspace/adapter/dependencies";
import { createConversationDependencies } from "./dependencies";

const closedAt = 200;
const reportedBeforeClose = closedAt;
const reportedAfterAcceptance = closedAt + 1;
const reopenedAt = 400;

let home: string;
let runnerDb: OpenedDatabase;
let server: OpenedDatabase;
let published: { id: string; parts: string[] }[];
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  home = createTempHome();
  runnerDb = openMigratedDatabase(home);
  server = openDatabase(directoriesIn(home));
  runnerDb.sqlite
    .prepare("INSERT INTO projects (id,name,path,default_branch) VALUES ('p','p',?,'main')")
    .run(home);
  const insert = runnerDb.sqlite.prepare(
    "INSERT INTO conversations (id,project_id,kind,cwd,stage,stage_changed_at,closed_at) VALUES (?,'p','chat',?,'implement',?,?)",
  );
  for (const id of ["before", "after"]) insert.run(id, home, reportedBeforeClose, closedAt);
  const registry = new AppToolRegistry();
  registerStageTool(registry, {
    store: new SqliteConversationStore(runnerDb.sqlite, runnerDb.directories.state),
    now: () => reportedAfterAcceptance,
    changed: () => {},
  });
  const tool = registry.all("chat").find((t) => t.name === "report_conversation_stage")!;
  const accepted = async (id: string) => {
    if (id === "after")
      await tool.handler(
        { stage: "implement" },
        { conversationId: id, projectId: "p", issueId: null },
      );
  };
  published = [];
  app = createApp({
    build: "test",
    conversations: createConversationDependencies({
      sqlite: server.sqlite,
      home,
      runner: {
        call: async (_method, path) => {
          await accepted(decodeURIComponent(path.split("/")[2]!));
          return ok({ status: 202, body: { result: "delivered", seq: 1 } });
        },
      },
      id: () => "unused",
      now: () => reopenedAt,
      changed: (id, parts) => published.push({ id, parts }),
      reopened: () => {},
    }),
    stock: createStockDependencies({
      database: () => server,
      workspace: createWorkspaceDependencies(() => server.db),
      runner: () => ({
        forward: async (_method, path, input) => {
          const id = decodeURIComponent(path.split("/")[2]!);
          const { attempt_id } = input as { attempt_id: string };
          const instructions = { count: 1, delivery: "delivered" } as const;
          runnerDb.db.transaction(
            (tx) => {
              const receipt = stockSendReceipt(tx, attempt_id, id);
              receipt.start([]);
              receipt.instructions(instructions, closedAt);
            },
            { behavior: "immediate" },
          );
          await accepted(id);
          return Response.json({ instructions, questions: [] });
        },
      }),
      changed: (id, parts) => published.push({ id, parts }),
      id: () => "unused",
      now: () => reopenedAt,
    }),
  });
});
afterEach(() => {
  server.close();
  runnerDb.close();
  removeTempHome(home);
});

const send = {
  指示の送信: (id: string) =>
    app.request(
      `/api/conversations/${id}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "続き", images: [], mode: "send", clientMessageId: id }),
      },
      incomingWith("127.0.0.1", 1),
    ),
  ストックの送信: (id: string) =>
    app.request(
      `/api/conversations/${id}/stock/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kinds: "instructions" }),
      },
      incomingWith("127.0.0.1", 1),
    ),
};

it.each(Object.keys(send) as (keyof typeof send)[])(
  "%sで実装の工程のまま閉じた会話を開き直すと、閉じる前に知らせた工程は応答に戻り、受け付けた後に知らせた工程は残る",
  async (path) => {
    for (const id of ["before", "after"]) expect((await send[path](id)).ok).toBe(true);
    expect(
      server.sqlite
        .prepare(
          "SELECT id, stage, stage_changed_at AS changedAt, closed_at AS closedAt FROM conversations ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: "after", stage: "implement", changedAt: reportedAfterAcceptance, closedAt: null },
      { id: "before", stage: null, changedAt: null, closedAt: null },
    ]);
    expect(published.filter(({ parts }) => parts.includes("stage"))).toEqual([
      { id: "before", parts: ["stage"] },
    ]);
  },
);

it("閉じた会話のスレッドへ指示を送ると、実装の工程のまま閉じた元の会話も開き直り、工程は応答に戻る", async () => {
  runnerDb.sqlite
    .prepare(
      "INSERT INTO conversations (id,project_id,kind,parent_conversation_id,cwd,closed_at) VALUES ('thread','p','thread','before',?,?)",
    )
    .run(home, closedAt);
  expect((await send.指示の送信("thread")).ok).toBe(true);
  expect(
    server.sqlite
      .prepare(
        "SELECT id, stage, stage_changed_at AS changedAt, closed_at AS closedAt FROM conversations ORDER BY id",
      )
      .all(),
  ).toEqual([
    { id: "after", stage: "implement", changedAt: reportedBeforeClose, closedAt },
    { id: "before", stage: null, changedAt: null, closedAt: null },
    { id: "thread", stage: null, changedAt: null, closedAt: null },
  ]);
  expect(published.filter(({ parts }) => parts.includes("stage"))).toEqual([
    { id: "before", parts: ["stage"] },
  ]);
});
