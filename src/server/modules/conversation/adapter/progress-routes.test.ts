import type { AgentPort } from "../../../../runner/modules/conversation/domain/agent-port";
import { err } from "neverthrow";
import { WsHub, type HubClient } from "../../../ws-hub";
import type { ServerMessage } from "../../../../shared/ws";
import { ManualClock } from "../../../../test/manual-clock";
import { seedTimelineImport } from "../../../../shared/progress/test-helpers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { createApp } from "../../../app";
import { incomingWith } from "../../identity/test-support";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import {
  conversations,
  conversationEvents,
  issues,
  issueEvents,
} from "../../../../shared/db/schema";
import { createProgressRepository } from "./progress-repository";
import { progressResponseSchema } from "../../../../shared/progress/schema";
import { startRunnerApp } from "../../../../runner/app";
import { ScriptedAgent } from "../../../../runner/modules/conversation/adapter/scripted-agent";
import {
  ClaudeAgentSdk,
  type SdkApi,
} from "../../../../runner/modules/conversation/adapter/claude-agent-sdk";
import { RunnerLink } from "../../../runner-link";
import { createMessageRepository } from "./message-repository";
import type { MessageDependencies } from "../domain/message-port";
import { testEnvironment } from "../../../../test/directories";

let home: string;
let database: OpenedDatabase;
beforeEach(() => {
  home = createTempHome();
  database = openMigratedDatabase(home);
});
afterEach(() => {
  database.close();
  removeTempHome(home);
});

function app(runner?: MessageDependencies["runner"]) {
  return createApp({
    build: "test",
    messages: runner
      ? { runner, repository: createMessageRepository(database), now: Date.now }
      : undefined,
    progress: {
      repository: createProgressRepository(database.db, database.sqlite),
    },
  });
}
function seedConversation(
  id = "chat",
  kind: "chat" | "triage" | "design" | "impl" | "thread" = "chat",
  issueId: string | null = null,
) {
  database.db
    .insert(conversations)
    .values({
      id,
      kind,
      issueId,
      projectId: "project",
      cwd: "/work",
      sessionId: id,
      runState: "working",
    })
    .run();
  database.db
    .insert(conversationEvents)
    .values([
      {
        conversationId: id,
        seq: 1,
        type: "user_message",
        payload: { origin: "developer", text: "依頼" },
        createdAt: 100,
      },
      {
        conversationId: id,
        seq: 2,
        type: "tool_use",
        payload: { name: "Bash", input: { command: "npm test" } },
        createdAt: 200,
      },
    ])
    .run();
}
const progress = {
  conversationId: "chat",
  activity: {
    stage: "reply",
    stageLabel: "応答",
    stageStartedAt: 100,
    lastAction: "Bash(npm test)",
    lastActionAt: 200,
  },
  readError: null,
};
const emptyTimeline = {
  defaultTreeId: null,
  trees: [],
  tasks: [],
  history: [],
  reports: [],
  comments: [],
  unresolvedComments: [],
};
const absent = { ...progress, timeline: emptyTimeline };

describe("進捗の API と SQLite に保存したタイムライン", () => {
  it.each(
    [
      {
        name: "別IDで同じ前置き",
        tasks: [
          { id: "a「b", title: "c" },
          { id: "a", title: "b「c" },
        ],
        text: "タイムラインのタスク a「b「c」について: 本文",
        reason: "ambiguous_task",
      },
      {
        name: "別IDの前置き包含",
        tasks: [
          { id: "a", title: "b" },
          { id: "a「b」について: x", title: "c" },
        ],
        text: "タイムラインのタスク a「b」について: x「c」について: 本文",
        reason: "ambiguous_boundary",
      },
      {
        name: "同じIDの現旧題名包含",
        tasks: [
          { id: "a", title: "b" },
          { id: "a", title: "b」について: c" },
        ],
        text: "タイムラインのタスク a「b」について: c」について: 本文",
        reason: "ambiguous_boundary",
      },
      {
        name: "同じIDと同じ前置き",
        tasks: [
          { id: "a", title: "b" },
          { id: "a", title: "b" },
        ],
        text: "タイムラインのタスク a「b」について: 本文",
        reason: null,
      },
      {
        name: "改行を含む題名の中の前置き",
        tasks: [
          { id: "a", title: "b\nタイムラインのタスク c「d」について: e" },
          { id: "c", title: "d" },
        ],
        text: "タイムラインのタスク a「b\nタイムラインのタスク c「d」について: e」について: 本文",
        reason: "ambiguous_boundary",
      },
    ].flatMap((condition) => [false, true].map((structured) => ({ ...condition, structured }))),
  )(
    "$name の構造化=$structuredをAPIで正本から取り込み、旧文面の曖昧さを返す",
    async ({ tasks, text, reason, structured }) => {
      seedConversation();
      database.db
        .update(conversations)
        .set({ runState: "idle" })
        .where(eq(conversations.id, "chat"))
        .run();
      const seen = new Set<string>();
      const journal = tasks.map((task, index) => {
        const op = seen.has(task.id) ? "update" : "add";
        seen.add(task.id);
        return { at: index + 1, toolUseId: String(index), ops: [{ op, ...task }] };
      });
      seedTimelineImport(database.db, "chat", {
        journal,
        comments: [{ at: 50, taskId: tasks[0]!.id, text: "ファイル" }],
      });
      const origins = [
        "developer",
        "queued",
        "interrupt",
        "stock",
        "answer_text",
        "flow",
        "resume",
        "finish_proposal",
      ];
      const body = structured ? "  本文\r\nタイムラインのタスク a「b」について: 引用\n\n" : "本文";
      database.db
        .insert(conversationEvents)
        .values(
          origins.map((origin, index) => ({
            conversationId: "chat",
            seq: index + 3,
            type: "user_message",
            createdAt: 300 + index,
            payload: {
              origin,
              text,
              ...(structured ? { timeline_comments: [{ task_id: tasks[0]!.id, text: body }] } : {}),
            },
          })),
        )
        .run();
      const response = await app().request(
        "/api/conversations/chat/progress",
        {},
        incomingWith("127.0.0.1", 1234),
      );
      const result = progressResponseSchema.parse(await response.json());
      expect({
        status: response.status,
        comments: result.timeline?.comments,
        unresolvedComments: result.timeline?.unresolvedComments,
      }).toEqual({
        status: 200,
        comments: [
          { at: 50, taskId: tasks[0]!.id, text: "ファイル" },
          ...(!structured && reason !== null
            ? []
            : origins
                .slice(0, 5)
                .map((_origin, index) => ({ at: 300 + index, taskId: tasks[0]!.id, text: body }))),
        ],
        unresolvedComments:
          !structured && reason !== null
            ? origins.slice(0, 5).map((_origin, index) => ({ at: 300 + index, text, reason }))
            : [],
      });
    },
  );

  it.each(["present", "empty", "omitted"])(
    "$metadata 構造化相談を公開HTTPから保存したあと進捗APIが同じIDと本文を返す: %s",
    async (metadata) => {
      const agent = new ScriptedAgent({ rules: [], fallback: [{ text: "受信" }, { hold: true }] });
      const runner = await startRunnerApp({
        database,
        agent,
        environment: testEnvironment(home),
        log: () => {},
      });
      try {
        const id = (
          await runner.runtime.start({ projectId: "p", kind: "chat", title: "会話", cwd: home })
        )._unsafeUnwrap().conversationId;
        const comments = [
          { task_id: "a「b", text: "  本文\n" },
          { task_id: "a", text: "\n別の相談  \n" },
        ];
        const response = await app(
          new RunnerLink({
            socket: join(home, "runner.sock"),
            log: () => {},
            notice: () => {},
            connection: () => {},
          }),
        ).request(
          `/api/conversations/${id}/messages`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              text: "タイムラインのタスク a「b「c」について:   本文\n",
              images: [],
              clientMessageId: "consult",
              mode: "send",
              ...(metadata === "omitted"
                ? {}
                : { timeline_comments: metadata === "empty" ? [] : comments }),
            }),
          },
          incomingWith("127.0.0.1", 1234),
        );
        expect({ status: response.status, body: await response.json() }).toEqual({
          status: 202,
          body: { result: "delivered", queueItem: null },
        });
        seedTimelineImport(database.db, id, {
          journal: [
            {
              at: 1,
              toolUseId: "tasks",
              ops: [
                { op: "add", id: "a「b", title: "c" },
                { op: "add", id: "a", title: "b「c" },
              ],
            },
          ],
        });
        const progress = await app().request(
          `/api/conversations/${id}/progress`,
          {},
          incomingWith("127.0.0.1", 1234),
        );
        const parsed = progressResponseSchema.parse(await progress.json());
        const stored = database.db
          .select()
          .from(conversationEvents)
          .where(eq(conversationEvents.conversationId, id))
          .all()
          .find((event) => event.type === "user_message");
        expect({
          status: progress.status,
          comments: parsed.timeline?.comments,
          unresolvedComments: parsed.timeline?.unresolvedComments,
        }).toEqual({
          status: 200,
          comments:
            metadata === "present"
              ? comments.map((comment) => ({
                  at: stored?.createdAt,
                  taskId: comment.task_id,
                  text: comment.text,
                }))
              : [],
          unresolvedComments:
            metadata === "omitted"
              ? [
                  {
                    at: stored?.createdAt,
                    text: "タイムラインのタスク a「b「c」について:   本文\n",
                    reason: "ambiguous_task",
                  },
                ]
              : [],
        });
        expect(agent.sent.map((message) => message.text)).toEqual([
          "タイムラインのタスク a「b「c」について:   本文\n",
        ]);
      } finally {
        await runner.shutdown();
      }
    },
  );
  it("計画がまだ無い会話では空のタイムラインを返す", async () => {
    seedConversation();
    const response = await app().request(
      "/api/conversations/chat/progress",
      {},
      incomingWith("127.0.0.1", 1234),
    );
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 200,
      body: absent,
    });
  });

  it.each(["conversations", "issues"])("存在しない %s は 404 not_found", async (target) => {
    const response = await app().request(
      `/api/${target}/missing/progress`,
      {},
      incomingWith("127.0.0.1", 1234),
    );
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 404,
      body: {
        error: {
          code: "not_found",
          message:
            target === "issues"
              ? "issue が見つかりません。開き直してください。"
              : "会話が見つかりません。開き直してください。",
        },
      },
    });
  });

  it("タイムラインの読み取りが失敗しても作業状況とエラーを返す", async () => {
    seedConversation();
    database.sqlite.exec("DROP TABLE timeline_imports");
    const response = await app().request(
      "/api/conversations/chat/progress",
      {},
      incomingWith("127.0.0.1", 1234),
    );
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 200,
      body: {
        ...progress,
        timeline: null,
        readError: "作業の状況を取得できませんでした。もう一度開いてください。",
      },
    });
  });

  it.each([
    ["triage", null, "triage", "triage", "精査"],
    ["design", null, "design", "design", "設計"],
    ["design_review", null, "design", "design", "設計"],
    ["ready", null, "impl", "implement", "実装"],
    ["implementing", null, "impl", "review", "レビュー"],
    ["done", null, "impl", "implement", "実装"],
    ["stopped", "implementing", "impl", "review", "レビュー"],
  ] as const)(
    "issue の %s から担当の会話を選ぶ",
    async (state, previous, kind, stage, stageLabel) => {
      database.db
        .insert(issues)
        .values({
          id: "issue",
          projectId: "project",
          number: 1,
          title: "作業",
          state,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      for (const conversationKind of ["triage", "design", "impl"] as const)
        seedConversation(conversationKind, conversationKind, "issue");
      database.db
        .insert(issueEvents)
        .values([
          {
            issueId: "issue",
            seq: 1,
            type: "state_changed",
            payload: { from: "ready", to: previous ?? state },
            createdAt: 50,
          },
          {
            issueId: "issue",
            seq: 2,
            type: "stage_changed",
            payload: { stage: "review" },
            createdAt: 60,
          },
        ])
        .run();
      const active =
        state === "triage" || state === "design" || state === "implementing" || state === "stopped";
      if (!active)
        database.db
          .update(conversations)
          .set({ runState: "idle" })
          .where(eq(conversations.id, kind))
          .run();
      const response = await app().request(
        "/api/issues/issue/progress",
        {},
        incomingWith("127.0.0.1", 1234),
      );
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 200,
        body: {
          ...absent,
          conversationId: kind,
          activity: active
            ? {
                ...absent.activity,
                stage,
                stageLabel,
                stageStartedAt: stage === "review" ? 60 : 50,
              }
            : null,
        },
      });
    },
  );

  it.each(["draft", "withdrawn", "implementing"] as const)(
    "%s の issue に担当が無ければ null を返す",
    async (state) => {
      database.db
        .insert(issues)
        .values({
          id: "issue",
          projectId: "project",
          number: 1,
          title: "作業",
          state,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      const response = await app().request(
        "/api/issues/issue/progress",
        {},
        incomingWith("127.0.0.1", 1234),
      );
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 200,
        body: { conversationId: null, activity: null, timeline: null, readError: null },
      });
    },
  );

  it("停止した会話の activity は null でもタイムラインは読める", async () => {
    database.db
      .insert(conversations)
      .values({
        id: "chat",
        kind: "thread",
        projectId: "project",
        cwd: "/work",
        runState: "stopped",
      })
      .run();
    const response = await app().request(
      "/api/conversations/chat/progress",
      {},
      incomingWith("127.0.0.1", 1234),
    );
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 200,
      body: { conversationId: "chat", activity: null, timeline: emptyTimeline, readError: null },
    });
  });

  it.each([["t", "作業"]])(
    "ID %s・題名 %s の会話の相談を移行したコメントと合成する",
    async (taskId, title) => {
      seedConversation();
      database.db
        .insert(conversationEvents)
        .values([
          {
            conversationId: "chat",
            seq: 3,
            type: "user_message",
            payload: {
              origin: "developer",
              text: `タイムラインのタスク ${taskId}「${title}」について: 確認`,
            },
            createdAt: 300,
          },
          {
            conversationId: "chat",
            seq: 4,
            type: "user_message",
            payload: {
              origin: "developer",
              text: `タイムラインのタスク ${taskId}「変更前の${title}」について: 会話だけの相談`,
            },
            createdAt: 400,
          },
        ])
        .run();
      seedTimelineImport(database.db, "chat", {
        comments: [{ at: 300, taskId, text: "確認" }],
        journal: [
          { at: 1, toolUseId: "t", ops: [{ op: "add", id: taskId, title: `変更前の${title}` }] },
          { at: 2, toolUseId: "rename", ops: [{ op: "update", id: taskId, title }] },
        ],
      });
      const response = await app().request(
        "/api/conversations/chat/progress",
        {},
        incomingWith("127.0.0.1", 1234),
      );
      const body = progressResponseSchema.parse(await response.json());
      expect({ status: response.status, body }).toEqual({
        status: 200,
        body: {
          conversationId: "chat",
          activity: {
            stage: "reply",
            stageLabel: "応答",
            stageStartedAt: 400,
            lastAction: "応答を作成中",
            lastActionAt: null,
          },
          timeline: {
            defaultTreeId: taskId,
            trees: [
              {
                id: taskId,
                title,
                status: "pending",
                completed: 0,
                parts: { pending: 1, in_progress: 0, completed: 0, blocked: 0 },
                leaves: { total: 1, pending: 1, in_progress: 0, completed: 0, blocked: 0 },
                startedAt: 1,
              },
            ],
            tasks: [
              {
                id: taskId,
                parent: null,
                title,
                status: "pending",
                weight: 1,
                completed: 0,
                units: "0 / 1",
              },
            ],
            history: [
              {
                at: 2,
                taskId,
                title,
                from: "pending",
                to: "pending",
                weight: 1,
                completedBefore: 0,
                completedAfter: 0,
                description: null,
                note: null,
                agentId: null,
              },
              {
                at: 1,
                taskId,
                title: `変更前の${title}`,
                from: null,
                to: "pending",
                weight: 1,
                completedBefore: 0,
                completedAfter: 0,
                description: null,
                note: null,
                agentId: null,
              },
            ],
            reports: [],
            unresolvedComments: [],
            comments: [
              { at: 300, taskId, text: "確認" },
              { at: 400, taskId, text: "会話だけの相談" },
            ],
          },
          readError: null,
        },
      });
    },
  );

  it.each([{ id: "t1", title: "題名" }])(
    "既知の ID $id と現旧題名 $title から相談を混ぜずに返す",
    async ({ id, title }) => {
      seedConversation();
      database.db
        .update(conversations)
        .set({ runState: "idle" })
        .where(eq(conversations.id, "chat"))
        .run();
      const others = [
        { id: "other", title: "別" },
        { id: "task", title: "元タスク" },
      ];
      const tasks = [{ id, title }, ...others];
      const oldTitle = `変更前の${title}`;
      const text = "  確認してください\nタイムラインのタスク の説明も見直す\n本文の続き  ";
      const origins = [
        "developer",
        "queued",
        "interrupt",
        "stock",
        "answer_text",
        "flow",
        "resume",
        "finish_proposal",
      ];
      database.db
        .insert(conversationEvents)
        .values(
          origins.map((origin, index) => ({
            conversationId: "chat",
            seq: index + 3,
            type: "user_message",
            createdAt: 300 + index,
            payload: {
              origin,
              text: `下書き\n\nタイムラインのタスク other「別」について: 別の相談\n別の続き\n\nタイムラインのタスク ${id}「${index === 0 ? oldTitle : title}」について: ${text}\n\nタイムラインのタスク ${others[1]!.id}「元タスク」について: もう一方の相談`,
              timeline_comments: [
                { task_id: "other", text: "別の相談\n別の続き" },
                { task_id: id, text },
                { task_id: others[1]!.id, text: "もう一方の相談" },
              ],
            },
          })),
        )
        .run();
      seedTimelineImport(database.db, "chat", {
        journal: [
          {
            at: 1,
            toolUseId: "add",
            ops: tasks.map((task) => ({
              op: "add",
              ...task,
              title: task.id === id ? oldTitle : task.title,
            })),
          },
          { at: 2, toolUseId: "rename", ops: [{ op: "update", id, title }] },
        ],
        comments: [
          { at: 300, taskId: id, text },
          { at: 50, taskId: id, text: "ファイルの相談" },
        ],
      });
      const response = await app().request(
        "/api/conversations/chat/progress",
        {},
        incomingWith("127.0.0.1", 1234),
      );
      const body = progressResponseSchema.parse(await response.json());
      const history = (at: number, taskId: string, taskTitle: string, from: "pending" | null) => ({
        at,
        taskId,
        title: taskTitle,
        from,
        to: "pending",
        weight: 1,
        completedBefore: 0,
        completedAfter: 0,
        description: null,
        note: null,
        agentId: null,
      });
      expect({ status: response.status, body }).toEqual({
        status: 200,
        body: {
          conversationId: "chat",
          activity: null,
          readError: null,
          timeline: {
            defaultTreeId: others[1]!.id,
            trees: tasks.map((task) => ({
              ...task,
              status: "pending",
              completed: 0,
              parts: { pending: 1, in_progress: 0, completed: 0, blocked: 0 },
              leaves: { total: 1, pending: 1, in_progress: 0, completed: 0, blocked: 0 },
              startedAt: 1,
            })),
            tasks: tasks.map((task) => ({
              ...task,
              parent: null,
              status: "pending",
              weight: 1,
              completed: 0,
              units: "0 / 1",
            })),
            history: [
              history(2, id, title, "pending"),
              ...tasks
                .toReversed()
                .map((task) => history(1, task.id, task.id === id ? oldTitle : task.title, null)),
            ],
            reports: [],
            unresolvedComments: [],
            comments: [
              { at: 50, taskId: id, text: "ファイルの相談" },
              { at: 300, taskId: id, text },
              { at: 300, taskId: "other", text: "別の相談\n別の続き" },
              { at: 300, taskId: others[1]!.id, text: "もう一方の相談" },
              ...[301, 302, 303, 304].flatMap((at) => [
                { at, taskId: "other", text: "別の相談\n別の続き" },
                { at, taskId: id, text },
                { at, taskId: others[1]!.id, text: "もう一方の相談" },
              ]),
            ],
          },
        },
      });
    },
  );
});

it.each([
  ["/api/conversations/chat/progress", "conversations"],
  ["/api/conversations/chat/progress", "conversation_events"],
  ["/api/issues/issue/progress", "issues"],
  ["/api/issues/issue/progress", "issue_events"],
  ["/api/issues/issue/progress", "conversations"],
  ["/api/issues/issue/progress", "conversation_events"],
])("%s の %s 読取り失敗は500と理由を返す", async (path, table) => {
  database.db
    .insert(issues)
    .values({
      id: "issue",
      projectId: "project",
      number: 1,
      title: "作業",
      state: "implementing",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  seedConversation("chat", "impl", "issue");
  database.sqlite.pragma("foreign_keys=OFF");
  database.sqlite.exec(`DROP TABLE ${table}`);
  const response = await app().request(path, {}, incomingWith("127.0.0.1", 1234));
  expect({ status: response.status, body: await response.json() }).toEqual({
    status: 500,
    body: {
      error: {
        code: "internal",
        message: "作業の状況を取得できませんでした。もう一度開いてください。",
      },
    },
  });
});
it.each([
  ["design_review", "design", [{ to: "design" }, { to: "design_review" }], "design", "設計", 50],
  ["stopped", "impl", [{ to: "implementing" }, { to: "stopped" }], "implement", "実装", 50],
  ["implementing", "impl", [], "implement", "実装", 100],
] as const)(
  "動作中の %s は対応する工程と直前の開始時刻を返す",
  async (state, kind, changes, stage, stageLabel, stageStartedAt) => {
    database.db
      .insert(issues)
      .values({
        id: "issue",
        projectId: "project",
        number: 1,
        title: "作業",
        state,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    seedConversation("chat", kind, "issue");
    for (const [index, payload] of changes.entries())
      database.db
        .insert(issueEvents)
        .values({
          issueId: "issue",
          seq: index + 1,
          type: "state_changed",
          payload,
          createdAt: 50 + index,
        })
        .run();
    const response = await app().request(
      "/api/issues/issue/progress",
      {},
      incomingWith("127.0.0.1", 1234),
    );
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 200,
      body: { ...absent, activity: { ...absent.activity, stage, stageLabel, stageStartedAt } },
    });
  },
);
it("AI が実装を始めたと知らせた開発者が始めた会話は、工程を実装、始まりを知らせた時刻で返す", async () => {
  seedConversation();
  database.db
    .update(conversations)
    .set({ stage: "implement", stageChangedAt: 150 })
    .where(eq(conversations.id, "chat"))
    .run();
  const response = await app().request(
    "/api/conversations/chat/progress",
    {},
    incomingWith("127.0.0.1", 1234),
  );
  expect({ status: response.status, body: await response.json() }).toEqual({
    status: 200,
    body: {
      ...absent,
      activity: { ...absent.activity, stage: "implement", stageLabel: "実装", stageStartedAt: 150 },
    },
  });
});
it("停止前の記録がないissueは会話なしの進捗を返す", async () => {
  database.db
    .insert(issues)
    .values({
      id: "issue",
      projectId: "project",
      number: 1,
      title: "作業",
      state: "stopped",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const response = await app().request(
    "/api/issues/issue/progress",
    {},
    incomingWith("127.0.0.1", 1234),
  );
  expect({ status: response.status, body: await response.json() }).toEqual({
    status: 200,
    body: { conversationId: null, activity: null, timeline: null, readError: null },
  });
});
it("プロバイダーのセッションが無い会話でも作業状況とタイムラインを返す", async () => {
  seedConversation();
  database.db.update(conversations).set({ sessionId: null }).run();
  const response = await app().request(
    "/api/conversations/chat/progress",
    {},
    incomingWith("127.0.0.1", 1234),
  );
  expect({ status: response.status, body: await response.json() }).toEqual({
    status: 200,
    body: absent,
  });
});

it("会話に保存した計画ツールの成功結果から、プラグインなしで計画を読む", async () => {
  seedConversation();
  database.db
    .insert(conversationEvents)
    .values([
      {
        conversationId: "chat",
        seq: 3,
        type: "tool_result",
        payload: { tool_use_id: "plan", is_error: false },
        createdAt: 300,
      },
      {
        conversationId: "chat",
        seq: 4,
        type: "tool_use",
        payload: {
          name: "mcp__sukuna__timeline_tasks",
          tool_use_id: "plan",
          input: { ops: [{ op: "add", id: "plan", title: "記録した計画" }] },
          parent_tool_use_id: null,
        },
        createdAt: 400,
      },
    ])
    .run();
  const response = await app().request(
    "/api/conversations/chat/progress",
    {},
    incomingWith("127.0.0.1", 1234),
  );
  const result = progressResponseSchema.parse(await response.json());
  expect(result.timeline?.tasks).toEqual([
    {
      id: "plan",
      title: "記録した計画",
      parent: null,
      status: "pending",
      weight: 1,
      completed: 0,
      units: "0 / 1",
    },
  ]);
});

it("実体のない移行操作を飛ばし、SQLite の旧ツール成功結果から計画を読み直す", async () => {
  seedConversation();
  seedTimelineImport(database.db, "chat", {
    journal: [{ at: 1, toolUseId: "empty-import", ops: [] }],
  });
  database.db
    .insert(conversationEvents)
    .values([
      {
        conversationId: "chat",
        seq: 3,
        type: "tool_use",
        createdAt: 300,
        payload: {
          name: "mcp__timeline__timeline_tasks",
          tool_use_id: "legacy",
          input: { ops: [{ op: "add", id: "legacy-plan", title: "旧ツールで保存した計画" }] },
          parent_tool_use_id: null,
        },
      },
      {
        conversationId: "chat",
        seq: 4,
        type: "tool_result",
        createdAt: 400,
        payload: { tool_use_id: "legacy", is_error: false },
      },
    ])
    .run();
  const response = await app().request(
    "/api/conversations/chat/progress",
    {},
    incomingWith("127.0.0.1", 1234),
  );
  expect(progressResponseSchema.parse(await response.json()).timeline?.tasks).toMatchObject([
    { id: "legacy-plan", title: "旧ツールで保存した計画" },
  ]);
});

it("後から保存したサブエージェントの開始を親の計画の履歴に結び付ける", async () => {
  seedConversation();
  database.db
    .insert(conversationEvents)
    .values([
      {
        conversationId: "chat",
        seq: 3,
        type: "tool_use",
        createdAt: 300,
        payload: {
          name: "mcp__sukuna__timeline_tasks",
          tool_use_id: "write",
          input: { ops: [{ op: "add", id: "plan", title: "委任した計画" }] },
          parent_tool_use_id: "agent-request",
        },
      },
      {
        conversationId: "chat",
        seq: 4,
        type: "tool_result",
        createdAt: 400,
        payload: { tool_use_id: "write", is_error: false },
      },
      {
        conversationId: "chat",
        seq: 5,
        type: "subagent_started",
        createdAt: 500,
        payload: { task_id: "saved-agent-id", agent_tool_use_id: "agent-request" },
      },
    ])
    .run();
  const response = await app().request(
    "/api/conversations/chat/progress",
    {},
    incomingWith("127.0.0.1", 1234),
  );
  expect(progressResponseSchema.parse(await response.json()).timeline?.history).toMatchObject([
    { taskId: "plan", title: "委任した計画", agentId: "saved-agent-id" },
  ]);
});

it("移行した計画の変更履歴と報告・相談を読み、更新の後に分岐した木を会話ごとに更新できる", async () => {
  const agent = new ScriptedAgent({
    rules: ["終了", "分岐を更新"].map((title) => ({
      match: title === "終了" ? "^完了$" : "^分岐を更新$",
      steps: [
        {
          tool: "mcp__sukuna__timeline_tasks",
          input: { ops: [{ op: "update", id: "plan", title, status: "completed" }] },
        },
        { end: "success" },
      ],
    })),
  });
  const runner = await startRunnerApp({
    database,
    agent,
    environment: testEnvironment(home),
    log: () => {},
  });
  const progress = async (id: string) => {
    const response = await app().request(
      `/api/conversations/${id}/progress`,
      {},
      incomingWith("127.0.0.1", 1234),
    );
    return progressResponseSchema.parse(await response.json()).timeline;
  };
  try {
    const { conversationId } = (
      await runner.runtime.start({
        projectId: "p",
        kind: "chat",
        title: "親",
        cwd: home,
      })
    )._unsafeUnwrap();
    runner.runtime.store.session(conversationId, "parent-session");
    seedTimelineImport(database.db, conversationId, {
      journal: [
        {
          at: 2,
          toolUseId: "import",
          agentId: "imported-agent",
          ops: [
            { op: "add", id: "plan", title: "移行した計画", status: "in_progress", done: [1, 2] },
          ],
        },
      ],
      reports: [{ at: 5, text: "移行した報告" }],
      comments: [{ at: 7, taskId: "plan", text: "移行した相談" }],
    });
    runner.runtime.record(conversationId, [
      {
        type: "tool_use",
        payload: {
          name: "timeline_tasks",
          tool_use_id: "legacy",
          parent_tool_use_id: null,
          input: {
            ops: [{ op: "add", id: "legacy", title: "旧記録の重複" }],
          },
        },
      },
      {
        type: "tool_result",
        payload: {
          tool_use_id: "legacy",
          is_error: false,
          content: "",
          bytes: 0,
          truncated: false,
        },
      },
    ]);
    const original = await progress(conversationId);
    expect({
      titles: original?.tasks.map(({ title }) => title),
      history: original?.history.map(({ agentId }) => agentId),
      reports: original?.reports,
      comments: original?.comments,
    }).toEqual({
      titles: ["移行した計画"],
      history: ["imported-agent"],
      reports: [{ at: 5, text: "移行した報告" }],
      comments: [{ at: 7, taskId: "plan", text: "移行した相談" }],
    });
    const child = (
      await runner.runtime.fork(conversationId, { kind: "thread", title: "子" })
    )._unsafeUnwrap().conversationId;
    expect(await progress(child)).toEqual({ ...original, reports: [], comments: [] });
    await runner.runtime.send(conversationId, { text: "完了", images: [], origin: "developer" });
    await runner.runtime.send(child, { text: "分岐を更新", images: [], origin: "developer" });
    await expect
      .poll(async () => ({
        parent: (await progress(conversationId))?.tasks.map(({ title, completed }) => [
          title,
          completed,
        ]),
        child: (await progress(child))?.tasks.map(({ title, completed }) => [title, completed]),
      }))
      .toEqual({ parent: [["終了", 1]], child: [["分岐を更新", 1]] });
  } finally {
    await runner.shutdown();
  }
});

it("購読が無くても定期レポートを保存し、空の生成結果は前の報告と会話に影響しない", async () => {
  const clock = new ManualClock(10_000);
  const agent = new ScriptedAgent({
    rules: [
      { match: "^最初$", steps: [{ text: "仕様を確認した" }, { end: "success" }] },
      { match: "^次$", steps: [{ text: "出力を修正した" }, { end: "success" }] },
    ],
    completions: [{ purpose: "timeline_report", match: "仕様を確認した", text: "## 確認した仕様" }],
  });
  const log = vi.fn();
  const runner = await startRunnerApp({
    database,
    agent,
    clock,
    environment: testEnvironment(home),
    log,
  });
  try {
    const { conversationId } = (
      await runner.runtime.start({
        projectId: "p",
        kind: "chat",
        title: "報告",
        cwd: home,
      })
    )._unsafeUnwrap();
    seedTimelineImport(database.db, conversationId, { reports: [{ at: 1, text: "移行した報告" }] });
    const send = async (text: string, number: number) => {
      await runner.runtime.send(conversationId, { text, images: [], origin: "developer" });
      await expect
        .poll(
          () =>
            runner.runtime.store.events(conversationId).filter(({ type }) => type === "turn_end")
              .length,
        )
        .toBe(number);
    };
    const reports = async () => {
      const response = await app().request(
        `/api/conversations/${conversationId}/progress`,
        {},
        incomingWith("127.0.0.1", 1234),
      );
      return progressResponseSchema.parse(await response.json()).timeline?.reports;
    };
    await send("最初", 1);
    await clock.advance(179_999);
    expect(await reports()).toEqual([{ at: 1, text: "移行した報告" }]);
    await clock.advance(1);
    const first = [
      { at: 190_000, text: "## 確認した仕様" },
      { at: 1, text: "移行した報告" },
    ];
    await expect.poll(reports).toEqual(first);
    await send("次", 2);
    await clock.advance(180_000);
    expect(await reports()).toEqual(first);
    expect(log.mock.calls.map(([entry]) => entry.message)).toContain(
      "タイムラインの定期レポートを生成できませんでした (報告本文が空)。",
    );
    expect(runner.runtime.store.get(conversationId)?.runState).toBe("idle");
    await send("次", 3);
  } finally {
    await runner.shutdown();
  }
});

it("停止中はレポートを作らず、同じ会話で再開した仕事の報告を保存する", async () => {
  const clock = new ManualClock(10_000);
  const agent = new ScriptedAgent({
    rules: [
      { match: "^中断$", steps: [{ text: "途中の記録" }, { hold: true }] },
      { match: "^続き$", steps: [{ text: "再開後の記録" }, { end: "success" }] },
    ],
    completions: [{ purpose: "timeline_report", match: "再開後の記録", text: "再開後の報告" }],
  });
  const runner = await startRunnerApp({
    database,
    agent,
    clock,
    environment: testEnvironment(home),
    log: () => {},
  });
  try {
    const { conversationId } = (
      await runner.runtime.start({
        projectId: "p",
        kind: "chat",
        title: "中断できる作業",
        cwd: home,
      })
    )._unsafeUnwrap();
    await runner.runtime.send(conversationId, { text: "中断", images: [], origin: "developer" });
    await expect
      .poll(() =>
        runner.runtime.store.events(conversationId).some(({ type }) => type === "assistant_text"),
      )
      .toBe(true);
    (await runner.runtime.stop(conversationId))._unsafeUnwrap();
    runner.runtime.record(conversationId, [
      {
        type: "subagent_ended",
        payload: {
          task_id: "late",
          run_id: null,
          agent_tool_use_id: null,
          status: "stopped",
          summary: "停止後に届いた終了",
          truncated: false,
          usage: null,
        },
      },
    ]);
    await clock.advance(180_000);
    expect(
      runner.runtime.store.readTimelineSnapshot((reader) =>
        reader.latestTimelineReport(conversationId),
      ),
    ).toEqual({
      throughSeq: undefined,
      savedAt: undefined,
      text: undefined,
    });
    (
      await runner.runtime.send(conversationId, { text: "続き", images: [], origin: "developer" })
    )._unsafeUnwrap();
    await expect.poll(() => runner.runtime.store.get(conversationId)?.runState).toBe("idle");
    await clock.advance(180_000);
    await expect
      .poll(
        () =>
          runner.runtime.store.readTimelineSnapshot((reader) =>
            reader.latestTimelineReport(conversationId),
          ).text,
      )
      .toBe("再開後の報告");
  } finally {
    await runner.shutdown();
  }
});

it("最新時刻と最大末尾が別のレポートにあっても、再起動後の期限と未報告の範囲を引き継ぐ", async () => {
  const clock = new ManualClock(100_000);
  const agent = new ScriptedAgent({
    rules: [{ match: "^再開した作業$", steps: [{ text: "再開後に調べた" }, { end: "success" }] }],
    completions: [{ purpose: "timeline_report", match: "再開後に調べた", text: "新しい報告" }],
  });
  const complete = vi.spyOn(agent, "complete");
  const runner = await startRunnerApp({
    database,
    agent,
    clock,
    environment: testEnvironment(home),
    log: () => {},
  });
  try {
    seedConversation();
    database.db
      .update(conversationEvents)
      .set({
        payload: { origin: "developer", text: "依頼", images: [] },
      })
      .where(eq(conversationEvents.seq, 1))
      .run();
    database.db
      .update(conversationEvents)
      .set({
        payload: {
          name: "Bash",
          input: { command: "npm test" },
          tool_use_id: "before",
          parent_tool_use_id: null,
        },
      })
      .where(eq(conversationEvents.seq, 2))
      .run();
    database.sqlite
      .prepare("UPDATE conversations SET last_seq=2, run_state='idle' WHERE id='chat'")
      .run();
    const store = runner.runtime.store;
    expect(store.saveTimelineReport("chat", 1, 90_000, "時刻が新しい報告")).toBe(true);
    expect(store.saveTimelineReport("chat", 2, 80_000, "番号が新しい報告")).toBe(true);
    await runner.runtime.send("chat", { text: "再開した作業", images: [], origin: "developer" });
    await expect.poll(() => store.get("chat")?.runState).toBe("idle");
    await clock.advance(169_999);
    expect(store.readTimelineSnapshot((reader) => reader.latestTimelineReport("chat")).text).toBe(
      "時刻が新しい報告",
    );
    await clock.advance(1);
    await expect
      .poll(() => store.readTimelineSnapshot((reader) => reader.latestTimelineReport("chat")).text)
      .toBe("新しい報告");
    expect(complete.mock.lastCall?.[0].prompt).toBe(
      "前回の報告:\n時刻が新しい報告\n\n現在の計画:\n計画はまだありません。\n\n今回の作業記録:\n開発者: 再開した作業\nAI: 再開後に調べた",
    );
  } finally {
    await runner.shutdown();
  }
});

it("定期レポートを作る途中で別の接続が移行記録を更新しても、同じ時点の計画と報告を渡す", async () => {
  const clock = new ManualClock(10_000);
  const agent = new ScriptedAgent({
    rules: [{ match: "^依頼$", steps: [{ text: "調査した" }, { end: "success" }] }],
    completions: [{ purpose: "timeline_report", match: "調査した", text: "今回の報告" }],
  });
  const complete = vi.spyOn(agent, "complete");
  const runner = await startRunnerApp({
    database,
    agent,
    clock,
    environment: testEnvironment(home),
    log: () => {},
  });
  const writer = new Database(database.sqlite.name, { timeout: 0 });
  try {
    const { conversationId: id } = (
      await runner.runtime.start({ projectId: "p", kind: "chat", title: "移行", cwd: home })
    )._unsafeUnwrap();
    const journal = (title: string) => [
      { at: 1, toolUseId: "import", ops: [{ op: "add", id: "plan", title }] },
    ];
    seedTimelineImport(database.db, id, {
      journal: journal("更新前の計画"),
      reports: [{ at: 1, text: "更新前の報告" }],
    });
    let writeOnRead = false;
    database.sqlite.function("update_timeline_after_report_read", (reports) => {
      if (writeOnRead) {
        writeOnRead = false;
        writer
          .prepare("UPDATE timeline_imports SET journal=?, reports=? WHERE conversation_id=?")
          .run(JSON.stringify(journal("更新後の計画")), '[{"at":2,"text":"更新後の報告"}]', id);
      }
      return reports;
    });
    database.sqlite.exec(`
      CREATE TEMP VIEW timeline_imports AS
      SELECT conversation_id, journal, update_timeline_after_report_read(reports) AS reports, comments
      FROM main.timeline_imports
    `);
    (
      await runner.runtime.send(id, { text: "依頼", images: [], origin: "developer" })
    )._unsafeUnwrap();
    await expect.poll(() => runner.runtime.store.get(id)?.runState).toBe("idle");
    writeOnRead = true;
    await clock.advance(180_000);
    const request = complete.mock.calls.find(([entry]) => entry.purpose === "timeline_report");
    expect(request?.[0].prompt).toBe(
      '前回の報告:\n更新前の報告\n\n現在の計画:\n- "更新前の計画" (ID "plan") pending 0.00%\n\n今回の作業記録:\n開発者: 依頼\nAI: 調査した',
    );
    expect(
      writer.prepare("SELECT reports FROM timeline_imports WHERE conversation_id=?").get(id),
    ).toEqual({ reports: '[{"at":2,"text":"更新後の報告"}]' });
  } finally {
    writer.close();
    await runner.shutdown();
  }
});

it("保存した計画・相談・定期レポートで購読者が読み直せ、ランナーとの再接続でも同じ記録番号から読める", async () => {
  const clock = new ManualClock(10_000);
  const agent = new ScriptedAgent({
    rules: [
      {
        match: "^計画$",
        steps: [
          {
            tool: "mcp__sukuna__timeline_tasks",
            input: { ops: [{ op: "add", id: "a", title: "CSV" }] },
          },
          { end: "success" },
        ],
      },
      { match: "^続けて$", steps: [{ text: "追加で動作を確認した" }, { end: "success" }] },
    ],
    completions: [
      { purpose: "timeline_report", match: "追加で動作を確認した", text: "追加の報告" },
      { purpose: "timeline_report", match: "timeline_tasks", text: "初回の報告" },
    ],
  });
  const runner = await startRunnerApp({
    database,
    agent,
    clock,
    environment: testEnvironment(home),
    log: () => {},
  });
  const hub = new WsHub(database.sqlite);
  let runnerConnected = false;
  const link = new RunnerLink({
    socket: join(home, "runner.sock"),
    clock,
    log: () => {},
    notice: (notice) => hub.notice(notice),
    connection: (connected) => {
      runnerConnected = connected;
      hub.connection(connected);
    },
  });
  try {
    const { conversationId: id } = (
      await runner.runtime.start({
        projectId: "p",
        kind: "chat",
        title: "配信",
        cwd: home,
      })
    )._unsafeUnwrap();
    const topic = `conversation:${id}` as const;
    const watching: ServerMessage[] = [];
    const watch = (seen: ServerMessage[], after = 0): HubClient => {
      const client = {
        bufferedAmount: 0,
        send: (value: string) => seen.push(JSON.parse(value)),
        close: () => {},
      };
      hub.add(client);
      hub.receive(client, { op: "subscribe", topic, after });
      return client;
    };
    const timeline = async () => {
      const response = await app().request(
        `/api/conversations/${id}/progress`,
        {},
        incomingWith("127.0.0.1", 1234),
      );
      return progressResponseSchema.parse(await response.json()).timeline;
    };
    const changed = () =>
      watching.filter(
        (message) => message.type === "changed" && message.payload.parts?.includes("timeline"),
      );
    watch(watching);
    link.start();
    await expect.poll(() => runnerConnected).toBe(true);
    watching.length = 0;
    expect((await timeline())?.tasks).toEqual([]);
    const send = async (text: string) => {
      (await runner.runtime.send(id, { text, origin: "developer", images: [] }))._unsafeUnwrap();
      await expect.poll(() => runner.runtime.store.get(id)?.runState).toBe("idle");
    };
    await send("計画");
    await expect.poll(() => changed().length).toBe(1);
    expect((await timeline())?.tasks).toMatchObject([{ id: "a", title: "CSV" }]);

    await send("タイムラインのタスク a「CSV」について: この方法で相談");
    await expect.poll(() => changed().length).toBe(2);
    expect((await timeline())?.comments).toMatchObject([{ taskId: "a", text: "この方法で相談" }]);

    const lastSeq = () => runner.runtime.store.get(id)!.lastSeq;
    const beforeFirstReport = lastSeq();
    await clock.advance(180_000);
    await expect.poll(() => changed().length).toBe(3);
    expect(changed().at(-1)?.seq).toBe(beforeFirstReport);
    expect(lastSeq()).toBe(beforeFirstReport);
    expect((await timeline())?.reports).toMatchObject([{ text: "初回の報告" }]);

    await send("続けて");
    const beforeSecondReport = lastSeq();
    link.stop();
    watching.length = 0;
    await clock.advance(180_000);
    expect(lastSeq()).toBe(beforeSecondReport);
    expect(changed()).toHaveLength(0);

    const resubscribed: ServerMessage[] = [];
    watch(resubscribed, beforeSecondReport);
    expect(resubscribed).toEqual([]);
    expect((await timeline())?.reports).toMatchObject([
      { text: "追加の報告" },
      { text: "初回の報告" },
    ]);

    link.start();
    const refresh = {
      topic,
      type: "changed",
      seq: beforeSecondReport,
      payload: { parts: ["timeline"] },
    };
    await expect
      .poll(() => ({ watching: changed(), resubscribed }))
      .toEqual({
        watching: [refresh],
        resubscribed: [refresh],
      });
    expect((await timeline())?.reports[0]).toMatchObject({ text: "追加の報告" });
  } finally {
    link.stop();
    await runner.shutdown();
  }
});

it.each(["call-first", "result-first"] as const)(
  "サブエージェントの計画は %s でも成功と呼び出しが揃うまで報告せず、重複結果を数えない",
  async (order) => {
    const clock = new ManualClock(10_000);
    const agent = new ScriptedAgent({
      rules: [{ match: "^待機$", steps: [{ hold: true }] }],
      completions: [{ purpose: "timeline_report", match: "子の作業", text: "子の進捗" }],
    });
    const complete = vi.spyOn(agent, "complete");
    const runner = await startRunnerApp({
      database,
      agent,
      clock,
      environment: testEnvironment(home),
      log: () => {},
    });
    try {
      const { conversationId: id } = (
        await runner.runtime.start({
          projectId: "p",
          kind: "chat",
          title: "サブエージェントの仕事",
          cwd: home,
        })
      )._unsafeUnwrap();
      (
        await runner.runtime.send(id, { text: "待機", images: [], origin: "developer" })
      )._unsafeUnwrap();
      const call = {
        type: "tool_use" as const,
        payload: {
          name: "mcp__sukuna__timeline_tasks",
          input: { ops: [{ op: "add", id: "child", title: "子の作業" }] },
          tool_use_id: "child-write",
          parent_tool_use_id: "child-call",
        },
      };
      const result = {
        type: "tool_result" as const,
        payload: {
          tool_use_id: "child-write",
          parent_tool_use_id: "child-call",
          is_error: false,
          content: "",
          bytes: 0,
          truncated: false,
        },
      };
      const intervals = () =>
        complete.mock.calls.filter(([request]) => request.purpose === "timeline_report");
      const [first, second] = order === "call-first" ? [call, result] : [result, call];
      runner.runtime.record(id, [first]);
      await clock.advance(180_000);
      expect(intervals()).toHaveLength(0);
      runner.runtime.record(id, [second]);
      const through = runner.runtime.store.get(id)?.lastSeq;
      await clock.advance(180_000);
      await expect
        .poll(() =>
          runner.runtime.store.readTimelineSnapshot((reader) => reader.latestTimelineReport(id)),
        )
        .toMatchObject({
          throughSeq: through,
          text: "子の進捗",
        });
      expect(intervals()[0]?.[0].prompt.split("\n\n今回の作業記録:\n")[1]).toBe(
        "開発者: 待機\nツール: mcp__sukuna__timeline_tasks (成功)",
      );
      runner.runtime.record(id, [result]);
      await clock.advance(180_000);
      expect(intervals()).toHaveLength(1);
    } finally {
      await runner.shutdown();
    }
  },
);

it.each([
  {
    label: "停止理由なし",
    terminalReason: undefined,
    limited: false,
    reason: "プロバイダーでの実行",
  },
  {
    label: "blocking_limit",
    terminalReason: "blocking_limit",
    limited: false,
    reason: "プロバイダーでの実行",
  },
  { label: "利用枠の拒否", terminalReason: "blocking_limit", limited: true, reason: "利用枠切れ" },
])(
  "Claude の $label で失敗した報告は公開せず、次の期限に同じ記録を使う",
  async ({ terminalReason, limited, reason }) => {
    const clock = new ManualClock(10_000);
    const log = vi.fn();
    const reportsFromSdk = ["最初の報告", "非公開の SDK エラー本文", "再試行で作った報告"];
    const query = vi.fn((_request: Parameters<SdkApi["query"]>[0]) => {
      const text = reportsFromSdk.shift()!;
      const failed = text === "非公開の SDK エラー本文";
      return {
        async *[Symbol.asyncIterator]() {
          if (failed && limited)
            yield { type: "rate_limit_event", rate_limit_info: { status: "rejected" } };
          yield {
            type: "assistant",
            uuid: "report-assistant",
            message: { content: [{ type: "text", text }] },
          };
          yield {
            type: "result",
            subtype: "success",
            is_error: failed,
            result: text,
            ...(failed && terminalReason ? { terminal_reason: terminalReason } : {}),
            usage: { input_tokens: 12, output_tokens: 34 },
          };
        },
        interrupt: async () => {},
        stopTask: async () => {},
        supportedCommands: async () => [],
        close: () => {},
      };
    });
    const claude = new ClaudeAgentSdk({ query, forkSession: async () => ({ sessionId: "fork" }) });
    const agent: AgentPort = new ScriptedAgent({
      rules: [
        { match: "^最初$", steps: [{ text: "仕様を確認した" }, { end: "success" }] },
        { match: "^次$", steps: [{ text: "出力を直した" }, { end: "success" }] },
      ],
    });
    vi.spyOn(agent, "complete").mockImplementation(async (request) =>
      request.purpose === "timeline_report"
        ? claude.complete(request)
        : err({ message: "題名なし" }),
    );
    const runner = await startRunnerApp({
      database,
      agent,
      clock,
      environment: testEnvironment(home),
      log,
    });
    try {
      const { conversationId: id } = (
        await runner.runtime.start({
          projectId: "p",
          kind: "chat",
          title: "定期レポート",
          cwd: home,
        })
      )._unsafeUnwrap();
      const reports = async () => {
        const response = await app().request(
          `/api/conversations/${id}/progress`,
          {},
          incomingWith("127.0.0.1", 1234),
        );
        return progressResponseSchema.parse(await response.json()).timeline?.reports;
      };
      const send = async (text: string) => {
        (await runner.runtime.send(id, { text, origin: "developer", images: [] }))._unsafeUnwrap();
        await expect.poll(() => runner.runtime.store.get(id)?.runState).toBe("idle");
      };

      await send("最初");
      await clock.advance(180_000);
      const previous = { at: 190_000, text: "最初の報告" };
      await expect.poll(reports).toEqual([previous]);

      await send("次");
      await clock.advance(180_000);
      await expect
        .poll(() => log.mock.calls.map(([entry]) => entry.message))
        .toContain(`タイムラインの定期レポートを生成できませんでした (${reason})。`);
      expect(JSON.stringify(log.mock.calls)).not.toContain("非公開の SDK エラー本文");
      expect(await reports()).toEqual([previous]);
      expect(runner.runtime.store.get(id)?.runState).toBe("idle");

      await clock.advance(179_999);
      expect(query).toHaveBeenCalledTimes(2);
      await clock.advance(1);
      await expect.poll(reports).toEqual([{ at: 550_000, text: "再試行で作った報告" }, previous]);
      const prompts = query.mock.calls.map(([request]) => request.prompt);
      const retryPrompt =
        "前回の報告:\n最初の報告\n\n現在の計画:\n計画はまだありません。\n\n今回の作業記録:\n開発者: 次\nAI: 出力を直した";
      expect(prompts.slice(1)).toEqual([retryPrompt, retryPrompt]);
    } finally {
      await runner.shutdown();
    }
  },
);

it.each([
  { kind: "usage_limit", reason: "利用枠切れ" },
  { kind: "connection", reason: "プロバイダーとの接続" },
  { kind: "request_rejected", reason: "プロバイダーによる要求の拒否" },
  { kind: "execution", reason: "プロバイダーでの実行" },
  { kind: undefined, reason: "プロバイダーによる生成" },
] as const)("プロバイダーの失敗はランナーのログに $reason と記録する", async ({ kind, reason }) => {
  const clock = new ManualClock(10_000);
  const log = vi.fn();
  const agent: AgentPort = new ScriptedAgent({
    rules: [{ match: "^失敗$", steps: [{ text: "途中の作業" }, { end: "success" }] }],
  });
  vi.spyOn(agent, "complete").mockImplementation(async (request) =>
    request.purpose === "timeline_report"
      ? err({ message: "非公開の入力を含む原因", ...(kind ? { kind } : {}) })
      : err({ message: "題名なし" }),
  );
  const runner = await startRunnerApp({
    database,
    agent,
    clock,
    environment: testEnvironment(home),
    log,
  });
  try {
    const { conversationId: id } = (
      await runner.runtime.start({
        projectId: "p",
        kind: "chat",
        title: "生成失敗",
        cwd: home,
      })
    )._unsafeUnwrap();
    (
      await runner.runtime.send(id, { text: "失敗", images: [], origin: "developer" })
    )._unsafeUnwrap();
    await expect.poll(() => runner.runtime.store.get(id)?.runState).toBe("idle");
    await clock.advance(180_000);
    await expect
      .poll(() => log.mock.calls.map(([entry]) => entry.message))
      .toContain(`タイムラインの定期レポートを生成できませんでした (${reason})。`);
    expect(JSON.stringify(log.mock.calls)).not.toContain("非公開の入力を含む原因");
    expect(
      runner.runtime.store.readTimelineSnapshot((reader) => reader.latestTimelineReport(id)).text,
    ).toBeUndefined();
  } finally {
    await runner.shutdown();
  }
});

it.each([
  {
    name: "10 KiB ちょうどの入力はすべて渡す",
    text: "a".repeat(10 * 1024 - Buffer.byteLength("開発者: 依頼\nAI: ")),
    finish: [],
    expected:
      "開発者: 依頼\nAI: " + "a".repeat(10 * 1024 - Buffer.byteLength("開発者: 依頼\nAI: ")),
  },
  {
    name: "省略の案内込みで 10 KiB に収め、UTF-8 と発言順を保つ",
    text: "案".repeat(3408),
    finish: [{ text: "最後" }],
    expected:
      "（古い記録の一部を省略しました）\nAI: " +
      "案".repeat(
        Math.floor(
          (10 * 1024 - Buffer.byteLength("（古い記録の一部を省略しました）\nAI: \nAI: 最後")) / 3,
        ),
      ) +
      "\nAI: 最後",
  },
])("定期レポートの作業記録は $name", async ({ text, finish, expected }) => {
  const clock = new ManualClock(10_000);
  const agent = new ScriptedAgent({
    rules: [{ match: "^依頼$", steps: [{ text }, ...finish, { end: "success" }] }],
    completions: [{ purpose: "timeline_report", match: "今回の作業記録", text: "報告" }],
  });
  const complete = vi.spyOn(agent, "complete");
  const runner = await startRunnerApp({
    database,
    agent,
    clock,
    environment: testEnvironment(home),
    log: () => {},
  });
  try {
    const { conversationId: id } = (
      await runner.runtime.start({ projectId: "p", kind: "chat", title: "上限", cwd: home })
    )._unsafeUnwrap();
    (
      await runner.runtime.send(id, { text: "依頼", images: [], origin: "developer" })
    )._unsafeUnwrap();
    await expect.poll(() => runner.runtime.store.get(id)?.runState).toBe("idle");
    await clock.advance(180_000);
    const request = complete.mock.calls.find(([entry]) => entry.purpose === "timeline_report");
    expect(request?.[0].prompt.split("\n\n今回の作業記録:\n")[1]).toBe(expected);
  } finally {
    await runner.shutdown();
  }
});
