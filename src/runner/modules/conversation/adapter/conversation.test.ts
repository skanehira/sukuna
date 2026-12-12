import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createImageFiles } from "./image-files";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import { SqliteConversationStore } from "../adapter/sqlite-conversation-store";
import { AsyncQueue } from "../../../../shared/async-queue";
import type { AgentOutput, AgentSession, OpenParams } from "../domain/agent-port";
import { err, ok } from "neverthrow";
import { noUsageWindows, turnEnd, ScriptedAgent } from "../adapter/scripted-agent";
import { ConversationRuntime, type RuntimeSignal } from "../usecase/runtime";
import type { AgentScript } from "../../../../shared/agent-script";
import type { Clock } from "../domain/clock";
import { recover } from "../usecase/recover";
import { createIpcRoutes } from "./ipc-routes";
import { createWorktreeActivity } from "../../../../shared/workspace/sqlite-worktree-activity";

class TestClock implements Clock {
  time = 100000;
  timers = new Map<number, { at: number; callback: () => void | Promise<void> }>();
  private seq = 0;
  now = () => this.time;
  setTimeout(callback: () => void | Promise<void>, ms: number): () => void {
    const id = ++this.seq;
    this.timers.set(id, { at: this.time + ms, callback });
    return () => {
      this.timers.delete(id);
    };
  }
  async advance(ms: number): Promise<void> {
    this.time += ms;
    for (const [id, timer] of this.timers) {
      if (timer.at <= this.time) {
        this.timers.delete(id);
        await timer.callback();
      }
    }
  }
}
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
function fixture(script: AgentScript, allowResume = true) {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  const store = new SqliteConversationStore(database.sqlite, database.directories.state);
  const agent = new ScriptedAgent(script);
  const clock = new TestClock();
  const signals: RuntimeSignal[] = [];
  const ids = (() => {
    let n = 0;
    return () => `id-${++n}`;
  })();
  const uuids = (() => {
    let n = 0;
    return () => `session-${++n}`;
  })();
  const runtimes: ConversationRuntime[] = [];
  const createRuntime = () => {
    const created = new ConversationRuntime({
      store,
      agent,
      images: createImageFiles(home),
      clock,
      id: ids,
      uuid: uuids,
      canResume: () => Promise.resolve(allowResume),
      log: () => {},
      notice: () => {},
    });
    created.subscribe((signal) => {
      signals.push(signal);
    });
    runtimes.push(created);
    return created;
  };
  const runtime = createRuntime();
  cleanups.push(async () => {
    for (const created of runtimes) await created.shutdown();
    database.close();
    removeTempHome(home);
  });
  const start = (kind: "chat" | "triage" | "design" | "impl" = "chat", message?: string) =>
    runtime.start({ projectId: "p", kind, cwd: "/tmp", title: "会話", message }).then((r) => {
      const id = r._unsafeUnwrap().conversationId;
      mkdirSync(join(home, "images", id), { recursive: true });
      writeFileSync(
        join(home, "images", id, "existing-image.png"),
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      return id;
    });
  const until = (id: string, predicate: () => boolean): Promise<void> => {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve) => {
      const off = runtime.subscribe((signal) => {
        if (signal.conversationId === id && predicate()) {
          off();
          resolve();
        }
      });
    });
  };
  const restart = async () => {
    await runtime.shutdown();
    const restarted = createRuntime();
    recover(restarted);
    return restarted;
  };
  return { home, database, store, agent, clock, runtime, start, until, signals, restart };
}
const send = (text: string, clientId = text, interrupt = false) => ({
  text,
  clientId,
  interrupt,
  images: [],
  origin: "developer" as const,
});
const holdScript: AgentScript = {
  rules: [{ match: "^hold", steps: [{ text: "作業中" }, { hold: true }] }],
  fallback: [{ text: "完了" }, { end: "success" }],
};

describe("タイムライン相談の配達", () => {
  it.each([false, true])(
    "旧入力・構造化空配列・非空=%sの相談を順にまとめ、原文と元の受付結果を保つ",
    async (nonempty) => {
      const f = fixture(holdScript);
      const id = await f.start("chat", "hold");
      await f.until(id, () => f.store.events(id).some((e) => e.type === "assistant_text"));
      const legacy = "タイムラインのタスク a「b」について: 旧相談\n";
      const ignored = "タイムラインのタスク a「b」について: 相談として扱わない\n";
      const structured = nonempty
        ? [
            { task_id: "c", text: "  相談1\n" },
            { task_id: "d", text: "相談2\n\n" },
          ]
        : [];
      const first = (await f.runtime.send(id, send(legacy, "legacy")))._unsafeUnwrap();
      await f.runtime.send(id, { ...send(ignored, "empty"), timelineComments: [] });
      await f.runtime.send(id, {
        ...send("表示用の文", "structured"),
        timelineComments: structured,
      });
      await f.runtime.send(id, send("末尾の指示", "last", true));
      await f.until(id, () => f.store.get(id)?.runState === "idle");
      const event = f.store
        .events(id)
        .filter((e) => e.type === "user_message")
        .at(-1);
      expect(event?.payload).toEqual({
        text: `${legacy}\n\n${ignored}\n\n表示用の文\n\n末尾の指示`,
        images: [],
        origin: "interrupt",
        timeline_comments: structured,
        timeline_legacy_texts: [legacy, "末尾の指示"],
        client_ids: ["legacy", "empty", "structured", "last"],
        queued_ids: ["id-2", "id-3", "id-4"],
        client_receipts: [
          { client_id: "legacy", result: "queued", queued_id: "id-2", received_at: 100000 },
          { client_id: "empty", result: "queued", queued_id: "id-3", received_at: 100000 },
          { client_id: "structured", result: "queued", queued_id: "id-4", received_at: 100000 },
          { client_id: "last", result: "delivered", received_at: 100000 },
        ],
      });
      expect(f.signals).toContainEqual({
        type: "parts",
        conversationId: id,
        parts: ["timeline"],
      });
      expect({
        repeat: (await f.runtime.send(id, send("再送", "legacy")))._unsafeUnwrap(),
        queue: f.store.queue(id),
        sent: f.agent.sent.map((message) => message.text),
      }).toEqual({
        repeat: first,
        queue: [],
        sent: ["hold", `${legacy}\n\n${ignored}\n\n表示用の文\n\n末尾の指示`],
      });
    },
  );

  it("配達の記録が失敗したら構造化キューを残し、成功時に一度だけ配達する", async () => {
    const f = fixture(holdScript);
    const id = await f.start("chat", "hold");
    await f.until(id, () => f.store.events(id).some((e) => e.type === "assistant_text"));
    const timelineComments = [{ task_id: "a", text: "本文" }];
    const queued = (
      await f.runtime.send(id, {
        ...send("相談", "consult"),
        images: ["existing-image"],
        timelineComments,
      })
    )._unsafeUnwrap();
    await f.runtime.stop(id);
    const before = {
      queue: f.store.queue(id),
      events: f.store.events(id),
      sent: [...f.agent.sent],
    };
    expect(before.queue).toEqual([
      {
        id: "id-2",
        conversationId: id,
        text: "相談",
        images: ["existing-image"],
        timelineComments,
        position: 1,
        clientId: "consult",
        createdAt: 100000,
      },
    ]);
    f.database.sqlite.exec(
      "CREATE TRIGGER reject_consult BEFORE INSERT ON conversation_events WHEN NEW.type = 'user_message' BEGIN SELECT RAISE(ABORT, 'reject consultation'); END",
    );
    const failed = await f.runtime.deliverQueue(id);
    expect({
      error: failed._unsafeUnwrapErr(),
      queue: f.store.queue(id),
      events: f.store.events(id),
      sent: f.agent.sent,
    }).toEqual({
      error: { code: "internal", message: "会話の操作に失敗しました。もう一度操作してください。" },
      ...before,
    });
    f.database.sqlite.exec("DROP TRIGGER reject_consult");
    const delivered = await f.runtime.deliverQueue(id);
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    expect({
      delivered: delivered.isOk(),
      queue: f.store.queue(id),
      repeat: (await f.runtime.send(id, send("再送", "consult")))._unsafeUnwrap(),
      sent: f.agent.sent.map((message) => message.text),
      comments: f.store
        .events(id)
        .flatMap((event) =>
          event.type === "user_message" ? (event.payload.timeline_comments ?? []) : [],
        ),
    }).toEqual({
      delivered: true,
      queue: [],
      repeat: queued,
      sent: ["hold", "相談"],
      comments: timelineComments,
    });
  });

  it.each([null, [{ task_id: 1, text: "本文" }], [{ task_id: "a" }]])(
    "構造化相談 %j の形が不正ならIPCで400を返し入力を保存しない",
    async (timelineComments) => {
      const f = fixture(holdScript);
      const id = await f.start();
      const response = await createIpcRoutes(f.runtime, () => {}).request(
        `/conversations/${id}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: "相談",
            images: [],
            interrupt: false,
            client_id: "bad",
            origin: "developer",
            timeline_comments: timelineComments,
          }),
        },
      );
      expect({
        status: response.status,
        body: await response.json(),
        events: f.store.events(id),
        queue: f.store.queue(id),
      }).toEqual({
        status: 400,
        body: { error: { code: "invalid_input", message: "入力を確認してください。" } },
        events: [],
        queue: [],
      });
    },
  );
  it.each([
    { mode: "direct", empty: false },
    { mode: "manual", empty: false },
    { mode: "interrupt", empty: false },
    { mode: "success", empty: false },
    { mode: "manual", empty: true },
  ] as const)(
    "構造化相談をIPCから$mode・空=$emptyで配達し、本文・受付結果・保存を保つ",
    async ({ mode, empty }) => {
      const f = fixture(
        mode === "success"
          ? {
              rules: [
                {
                  match: "^start",
                  steps: [
                    {
                      ask: [
                        {
                          question: "続けますか",
                          header: "確認",
                          options: [],
                          multi_select: false,
                        },
                      ],
                    },
                    { end: "success" },
                  ],
                },
              ],
              fallback: [{ text: "完了" }, { end: "success" }],
            }
          : holdScript,
      );
      const id = await f.start(
        "chat",
        mode === "direct" ? undefined : mode === "success" ? "start" : "hold",
      );
      if (mode !== "direct")
        await f.until(id, () =>
          f.store
            .events(id)
            .some((e) => e.type === (mode === "success" ? "question" : "assistant_text")),
        );
      const routes = createIpcRoutes(f.runtime, () => {});
      const timelineComments = empty
        ? []
        : [
            { task_id: "a「b\n", text: "  本文\nタイムラインのタスク a「b」について: 引用  \n" },
            { task_id: "", text: "\n" },
          ];
      const text = "タイムラインのタスク a「b」について: \n";
      const interruptedComments = empty ? [] : [{ task_id: "other", text: "割り込みの相談" }];
      const request = async (clientId: string, interrupt = false, comments = timelineComments) => {
        const response = await routes.request(`/conversations/${id}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text,
            images: [],
            origin: "developer",
            interrupt,
            client_id: clientId,
            timeline_comments: comments,
          }),
        });
        return { status: response.status, body: await response.json() };
      };
      const first = await request("consult");
      if (mode !== "direct") {
        expect(first).toEqual({ status: 200, body: { result: "queued", queued_id: "id-2" } });
        expect(
          new SqliteConversationStore(f.database.sqlite, f.database.directories.state).queue(id),
        ).toEqual([
          {
            id: "id-2",
            conversationId: id,
            text,
            images: [],
            timelineComments,
            clientId: "consult",
            position: 1,
            createdAt: 100000,
          },
        ]);
        expect(
          await request("consult", false, [{ task_id: "wrong", text: "再送で上書きしない" }]),
        ).toEqual(first);
        if (mode === "manual") {
          await f.runtime.stop(id);
          await f.runtime.deliverQueue(id);
        } else if (mode === "interrupt") {
          const response = await routes.request(`/conversations/${id}/messages`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              text: "割り込み",
              images: [],
              origin: "developer",
              interrupt: true,
              client_id: "interrupt",
              timeline_comments: interruptedComments,
            }),
          });
          expect(response.status).toBe(200);
        } else {
          const question = f.store.events(id).find((e) => e.type === "question");
          if (question?.type !== "question") throw new Error("質問なし");
          await f.runtime.answer(id, question.payload.request_id, {});
        }
      } else expect(first).toEqual({ status: 200, body: { result: "delivered", seq: 1 } });
      await f.until(id, () => f.store.get(id)?.runState === "idle");
      const event = f.store
        .events(id)
        .filter((e) => e.type === "user_message")
        .at(-1);
      expect(event?.payload).toEqual({
        text: mode === "interrupt" ? `${text}\n\n割り込み` : text,
        images: [],
        origin: mode === "interrupt" ? "interrupt" : mode === "direct" ? "developer" : "queued",
        timeline_comments:
          mode === "interrupt" ? [...timelineComments, ...interruptedComments] : timelineComments,
        client_ids: mode === "interrupt" ? ["consult", "interrupt"] : ["consult"],
        queued_ids: mode === "direct" ? [] : ["id-2"],
        client_receipts: [
          mode === "direct"
            ? { client_id: "consult", result: "delivered", received_at: 100000 }
            : { client_id: "consult", result: "queued", queued_id: "id-2", received_at: 100000 },
          ...(mode === "interrupt"
            ? [{ client_id: "interrupt", result: "delivered", received_at: 100000 }]
            : []),
        ],
        ...(mode === "direct"
          ? {
              retract: {
                sdk_uuid: "session-1",
                resume_at: null,
                first: true,
                before: { run_state: "idle", stop_reason: null, resets_at: null },
              },
            }
          : {}),
      });
      expect({
        queue: f.store.queue(id),
        repeat: await request("consult"),
        sent: f.agent.sent.map((m) => m.text),
      }).toEqual({
        queue: [],
        repeat: first,
        sent: [
          ...(mode === "direct" ? [] : [mode === "success" ? "start" : "hold"]),
          mode === "interrupt" ? `${text}\n\n割り込み` : text,
        ],
      });
    },
  );
});

class ControlledAgent extends ScriptedAgent {
  outputs: AsyncQueue<AgentOutput>[] = [];
  override open(params: OpenParams): AgentSession {
    this.opened.push(params);
    const output = new AsyncQueue<AgentOutput>();
    this.outputs.push(output);
    return {
      output,
      send: ({ text }) => {
        this.sent.push({ sessionId: params.sessionId, text });
      },
      stopBackgroundTasks: () => Promise.resolve(),
      interrupt: () => {
        output.push(turnEnd("error_during_execution"));
        return Promise.resolve();
      },
      close: () => output.close(),
      commands: () => Promise.resolve([]),
      usageWindows: noUsageWindows,
    };
  }
}

it.each(
  [
    [false, true],
    [true, false],
    [false, true, false, true],
    [true, true],
  ].map((numbered) => ({ numbered })),
)("番号の有無が混在する指示 %j の配達後も初回の受付結果を返す", async ({ numbered }) => {
  const f = fixture(holdScript);
  const id = await f.start("chat", "hold");
  const accepted = [];
  for (const [index, hasId] of numbered.entries()) {
    const input = {
      text: `q${index}`,
      images: [],
      origin: "flow" as const,
      ...(hasId ? { clientId: `c${index}` } : {}),
    };
    accepted.push({ input, result: (await f.runtime.send(id, input))._unsafeUnwrap() });
  }
  const direct = send("new", "direct", true);
  const delivered = (await f.runtime.send(id, direct))._unsafeUnwrap();
  await f.until(id, () => f.store.get(id)?.runState === "idle");
  for (const { input, result } of accepted)
    if (input.clientId) expect((await f.runtime.send(id, input))._unsafeUnwrap()).toEqual(result);
  expect((await f.runtime.send(id, direct))._unsafeUnwrap()).toEqual(delivered);
  expect(f.agent.sent.map((m) => m.text)).toEqual([
    "hold",
    [...numbered.map((_, i) => `q${i}`), "new"].join("\n\n"),
  ]);
  await f.clock.advance(600001);
  expect((await f.runtime.send(id, direct))._unsafeUnwrap().result).toBe("delivered");
});

it.each(["developer", "usage_limit", "flow"] as const)(
  "%s の再開は預かった指示を成功まで残す",
  async (by) => {
    const f = fixture(holdScript);
    const agent = new ControlledAgent({ rules: [] });
    f.runtime.options.agent = agent;
    const id = await f.start("chat", "hold");
    await f.runtime.send(id, send("one"));
    await f.runtime.send(id, send("two"));
    await f.runtime.stop(id);
    f.runtime.record(id, [
      { type: "stopped", payload: { reason: by === "usage_limit" ? "usage_limit" : "error" } },
    ]);
    const queue = f.store.queue(id);
    await f.runtime.resume(id, by);
    expect({ sent: agent.sent.map((m) => m.text), queue: f.store.queue(id) }).toEqual({
      sent: ["hold", "中断したところから続けてください。"],
      queue,
    });
    agent.outputs[0].push(turnEnd("success"));
    await f.until(id, () => f.store.events(id).filter((e) => e.type === "turn_end").length === 2);
    await f.runtime.serial(id, () => Promise.resolve(ok(undefined)));
    expect({ sent: agent.sent.map((m) => m.text), queue: f.store.queue(id) }).toEqual({
      sent: ["hold", "中断したところから続けてください。", "one\n\ntwo"],
      queue: [],
    });
  },
);

describe("開発者が止めた会話の再開 (スマホの停止の取り消し)", () => {
  const stoppedByDeveloper = async (f: ReturnType<typeof fixture>) => {
    f.database.sqlite
      .prepare(
        "INSERT INTO projects(id,name,path,default_branch) VALUES('p','project','/tmp','main')",
      )
      .run();
    const id = await f.start("chat", "hold");
    await f.until(id, () => f.store.events(id).some((e) => e.type === "assistant_text"));
    (await f.runtime.stop(id))._unsafeUnwrap();
    return id;
  };

  it("開発者が止めた会話に再開を送ると、AI に再開の文が届いて作業中に戻る", async () => {
    const f = fixture(holdScript);
    const id = await stoppedByDeveloper(f);

    (await f.runtime.resume(id))._unsafeUnwrap();
    await f.until(
      id,
      () => f.store.events(id).filter((e) => e.type === "assistant_text").length === 2,
    );

    expect({
      runState: f.store.get(id)?.runState,
      sent: f.agent.sent.at(-1)?.text,
      after: f.store
        .events(id)
        .map((e) => e.type)
        .slice(f.store.events(id).findIndex((e) => e.type === "stopped")),
    }).toEqual({
      runState: "working",
      sent: "中断したところから続けてください。",
      after: ["stopped", "resumed", "user_message", "assistant_text"],
    });
  });

  it("自動フローからの再開は、開発者が止めた会話を動かさない", async () => {
    const f = fixture(holdScript);
    const id = await stoppedByDeveloper(f);

    const result = await f.runtime.resume(id, "flow");

    expect({ error: result._unsafeUnwrapErr(), runState: f.store.get(id)?.runState }).toEqual({
      error: { code: "conflict", message: "会話の状態が変わりました。もう一度操作してください。" },
      runState: "stopped",
    });
  });

  it("登録を解除したプロジェクトの、開発者が止めた会話の再開は断る", async () => {
    const f = fixture(holdScript);
    const id = await stoppedByDeveloper(f);
    f.database.sqlite.prepare("UPDATE projects SET removed_at=1 WHERE id='p'").run();

    const result = await f.runtime.resume(id);

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "conflict",
      message: "プロジェクトの登録が解除されています",
    });
  });
});

it.each(["event", "runStateChanged", "turnEnded"] as const)(
  "%s の受け手から送信しても空の指示を預けない",
  async (type) => {
    const f = fixture(holdScript);
    const agent = new ControlledAgent({ rules: [] });
    f.runtime.options.agent = agent;
    const id = await f.start("chat", "hold");
    await f.runtime.send(id, send("queued"));
    let next: Promise<unknown> | undefined;
    const off = f.runtime.subscribe((signal) => {
      if (signal.type === type && f.store.get(id)?.runState === "idle" && !next)
        next = f.runtime.send(id, send("new"));
    });
    agent.outputs[0].push(turnEnd("success"));
    await f.until(id, () => f.store.events(id).some((e) => e.type === "turn_end"));
    await next;
    await f.runtime.serial(id, () => Promise.resolve(ok(undefined)));
    off();
    expect({ sent: agent.sent.map((m) => m.text), queue: f.store.queue(id) }).toEqual({
      sent: ["hold", "queued\n\nnew"],
      queue: [],
    });
  },
);

it.each(["event"] as const)(
  "%s の同期・非同期購読者が失敗しても他の受け手と操作を続ける",
  async (type) => {
    for (const asynchronous of [false, true]) {
      const f = fixture(holdScript);
      const agent = new ControlledAgent({ rules: [] });
      f.runtime.options.agent = agent;
      const id = await f.start();
      const logs: unknown[][] = [];
      let logged: (() => void) | undefined;
      const failureLogged = new Promise<void>((resolve) => {
        logged = resolve;
      });
      f.runtime.options.log = (...args) => {
        if (args[1] === "会話の合図の受け手が失敗しました。") {
          logs.push(args);
          logged?.();
        }
      };
      const error = new Error("subscriber failed");
      const off = f.runtime.subscribe((signal) => {
        if (signal.type !== type) return;
        if (asynchronous) return Promise.reject(error);
        throw error;
      });
      await f.runtime.send(id, send("run"));
      agent.outputs[0].push({ kind: "text_delta", text: "途中", parentToolUseId: null });
      agent.outputs[0].push(turnEnd("success"));
      await f.until(id, () => f.store.get(id)?.runState === "idle");
      f.runtime.record(id, [{ type: "stopped", payload: { reason: "error" } }]);
      await failureLogged;
      off();
      await f.runtime.send(id, send("next"));
      expect(logs).toEqual(
        Array.from({ length: 3 }, () => [
          { conversationId: id, issueId: null },
          "会話の合図の受け手が失敗しました。",
          error,
        ]),
      );
      expect({
        observed: f.signals.filter((s) => s.type === type).length > 0,
        sent: agent.sent.map((m) => m.text),
        state: f.store.get(id)?.runState,
      }).toEqual({ observed: true, sent: ["run", "next"], state: "working" });
    }
  },
);

it.each([
  "developer",
  "stock",
  "queued",
  "interrupt",
  "answer_text",
  "resume",
  "flow",
  "finish_proposal",
] as const)("%s の入力と番の終了の内部合図に保存済み番号と状態を載せる", async (origin) => {
  const f = fixture(holdScript);
  const agent = new ControlledAgent({ rules: [] });
  f.runtime.options.agent = agent;
  const id = await f.start();
  await f.runtime.send(id, { text: "run", images: [], origin });
  agent.outputs[0].push(turnEnd("success"));
  await f.until(id, () => f.store.get(id)?.runState === "idle");
  expect(f.signals.filter((s) => s.type !== "event")).toEqual([
    ...(["developer", "stock", "queued", "interrupt", "answer_text"].includes(origin)
      ? [{ type: "inputRecorded", conversationId: id, seq: 1, eventType: "user_message" }]
      : []),
    { type: "runStateChanged", conversationId: id, previous: "idle", current: "working" },
    { type: "runStateChanged", conversationId: id, previous: "working", current: "idle" },
    { type: "parts", conversationId: id, parts: ["status_line"] },
    { type: "turnEnded", conversationId: id, startSeq: 1, endSeq: 2, subtype: "success" },
  ]);
  expect(
    f.signals
      .filter((s) => s.type === "event")
      .map((s) => ({ ...s.event, sdkUuid: s.event.sdkUuid ?? null })),
  ).toEqual(f.store.events(id));
});

it("停止・再開・回答の合図を完全な値で出し、割り込みではstoppedを出さない", async () => {
  const f = fixture(holdScript);
  const agent = new ControlledAgent({ rules: [] });
  f.runtime.options.agent = agent;
  const id = await f.start("chat", "hold");
  await f.runtime.send(id, send("interrupt", "interrupt", true));
  await f.runtime.stop(id);
  f.runtime.record(id, [
    { type: "stopped", payload: { reason: "restarted", previous_run_state: "working" } },
  ]);
  await f.runtime.resume(id);
  f.runtime.record(id, [
    { type: "answer", payload: { request_id: "old", answers: {}, as_message: true } },
  ]);
  expect(
    f.signals.filter((s) => ["stopped", "inputRecorded", "turnEnded"].includes(s.type)),
  ).toEqual([
    { type: "inputRecorded", conversationId: id, seq: 1, eventType: "user_message" },
    {
      type: "turnEnded",
      conversationId: id,
      startSeq: 1,
      endSeq: 2,
      subtype: "error_during_execution",
    },
    { type: "inputRecorded", conversationId: id, seq: 3, eventType: "user_message" },
    { type: "stopped", conversationId: id, reason: "user" },
    {
      type: "turnEnded",
      conversationId: id,
      startSeq: 3,
      endSeq: 4,
      subtype: "error_during_execution",
    },
    { type: "stopped", conversationId: id, reason: "restarted", previousRunState: "working" },
    { type: "inputRecorded", conversationId: id, seq: 7, eventType: "resumed" },
    { type: "inputRecorded", conversationId: id, seq: 9, eventType: "answer" },
  ]);
});

it.each(["open", "closing", "queue", "message"] as const)(
  "待ちの消えた回答の%s失敗では未送信回答を保持する",
  async (failure) => {
    const f = fixture(holdScript);
    const id = await f.start();
    f.runtime.record(id, [
      {
        type: "question",
        payload: {
          request_id: "old",
          questions: [{ question: "方針", header: "方針", options: [], multi_select: false }],
        },
      },
    ]);
    const answers = { "0": { choices: ["A"], text: "saved" } };
    f.database.sqlite
      .prepare(
        "INSERT INTO pending_answers (conversation_id, question_seq, answers, updated_at) VALUES (?, 1, ?, 1)",
      )
      .run(id, JSON.stringify(answers));
    f.database.sqlite
      .prepare("UPDATE conversations SET run_state = ? WHERE id = ?")
      .run(failure === "queue" ? "working" : "stopped", id);
    if (failure === "open")
      f.agent.open = () => {
        throw new Error("open failed");
      };
    if (failure === "closing") f.runtime.closing = true;
    if (failure === "queue")
      f.database.sqlite.exec(
        "CREATE TRIGGER reject_queue BEFORE INSERT ON queued_instructions BEGIN SELECT RAISE(ABORT, 'queue failed'); END",
      );
    if (failure === "message")
      f.database.sqlite.exec(
        "CREATE TRIGGER reject_message BEFORE INSERT ON conversation_events WHEN NEW.type = 'user_message' BEGIN SELECT RAISE(ABORT, 'message failed'); END",
      );
    expect((await f.runtime.answer(id, "old", answers)).isErr()).toBe(true);
    f.runtime.closing = false;
    expect({
      pending: f.database.sqlite.prepare("SELECT * FROM pending_answers").all(),
      questions: f.database.sqlite.prepare("SELECT text, answered FROM questions").all(),
      accepted: f.store.events(id).filter((e) => e.type === "answer" || e.type === "user_message"),
      queue: f.store.queue(id),
      sent: f.agent.sent,
    }).toEqual({
      pending: [
        {
          conversation_id: id,
          question_seq: 1,
          answers: JSON.stringify(answers),
          updated_at: 1,
          revision: 0,
        },
      ],
      questions: [{ text: "方針", answered: 0 }],
      accepted: [],
      queue: [],
      sent: [],
    });
  },
);

it.each(["sync", "async"] as const)(
  "SDK初期化前の%s失敗は新規として再試行し、成立後は再開する",
  async (failure) => {
    const f = fixture(holdScript);
    const id = await f.start();
    const original = f.agent.open.bind(f.agent);
    f.agent.open = (params) => {
      if (params.resume) throw new Error("履歴なしresume");
      if (failure === "sync") throw new Error("open failed");
      return {
        output: {
          [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error("before init")) }),
        },
        send: () => {},
        stopBackgroundTasks: () => Promise.resolve(),
        interrupt: () => Promise.resolve(),
        close: () => {},
        commands: () => Promise.resolve([]),
        usageWindows: noUsageWindows,
      };
    };
    await f.runtime.send(id, send("first"));
    await f.until(id, () => f.store.get(id)?.runState === "failed");
    f.agent.open = (params) => {
      if (params.resume) throw new Error("履歴なしresume");
      return original(params);
    };
    expect((await f.runtime.send(id, send("retry")))._unsafeUnwrap().result).toBe("delivered");
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    await f.runtime.release(id);
    const restored = new SqliteConversationStore(f.database.sqlite, f.database.directories.state);
    f.runtime.options.agent = f.agent;
    f.agent.open = original;
    const recreated = new ConversationRuntime({ ...f.runtime.options, store: restored });
    try {
      await recreated.send(id, send("after release"));
      if (restored.get(id)?.runState !== "idle")
        await new Promise<void>((resolve) => {
          const off = recreated.subscribe(() => {
            if (restored.get(id)?.runState === "idle") {
              off();
              resolve();
            }
          });
        });
    } finally {
      await recreated.shutdown();
    }
    expect({
      resume: f.agent.opened.map((p) => p.resume),
      session: restored.get(id)?.sessionId,
      sent: f.agent.sent.map((m) => m.text),
    }).toEqual({
      resume: [false, true],
      session: f.agent.opened[0].sessionId,
      sent: ["retry", "after release"],
    });
  },
);

it("SDK の履歴が成立する前の会話は分岐せず状態の競合を返す", async () => {
  const f = fixture(holdScript);
  const id = await f.start();
  expect((await f.runtime.fork(id, { title: "分岐", kind: "thread" }))._unsafeUnwrapErr()).toEqual({
    code: "conflict",
    message: "会話の状態が変わりました。もう一度操作してください。",
  });
  expect(f.store.list().map((c) => c.id)).toEqual([id]);
});

it("US-084: 自動で閉じた会話の実行を手放すとき、開発者の指示で作業中の会話は止めずに残し、idle のスレッドだけを手放す", async () => {
  const f = fixture(holdScript);
  const closed: string[] = [];
  const open = f.agent.open.bind(f.agent);
  f.agent.open = (params) => {
    const session = open(params);
    return {
      ...session,
      close: () => {
        closed.push(params.sessionId);
        session.close();
      },
    };
  };
  const id = await f.start("chat", "run");
  await f.until(id, () => f.store.get(id)?.runState === "idle");
  const thread = (await f.runtime.fork(id, { title: "スレッド", kind: "thread" }))._unsafeUnwrap()
    .conversationId;
  await f.runtime.send(thread, send("first"));
  await f.until(thread, () => f.store.get(thread)?.runState === "idle");
  await f.runtime.send(id, send("hold 閉じた後の指示"));
  await f.until(id, () => f.store.get(id)?.runState === "working");
  f.database.sqlite.prepare("UPDATE conversations SET closed_at = 1 WHERE id = ?").run(id);

  await f.runtime.releaseAutoClosed(id, [thread]);

  expect({
    closed,
    state: f.store.get(id)?.runState,
    stops: f.store.events(id).filter((e) => e.type === "stopped"),
  }).toEqual({ closed: [f.store.get(thread)?.sessionId], state: "working", stops: [] });
});

describe("会話の実行と記録", () => {
  it("最初の指示なしでは行だけ作り、指示のあと出力を順序と状態と時刻ごと保存する", async () => {
    const f = fixture(holdScript);
    const id = await f.start();
    expect({
      state: f.store.get(id)?.runState,
      events: f.store.events(id),
      opens: f.agent.opened.length,
    }).toEqual({ state: "idle", events: [], opens: 0 });
    const delivered = (await f.runtime.send(id, send("run")))._unsafeUnwrap();
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    expect(delivered).toEqual({ result: "delivered", seq: 1 });
    expect(
      f.store.events(id).map(({ type, seq, createdAt }) => ({ type, seq, createdAt })),
    ).toEqual([
      { type: "user_message", seq: 1, createdAt: 100000 },
      { type: "assistant_text", seq: 2, createdAt: 100000 },
      { type: "turn_end", seq: 3, createdAt: 100000 },
    ]);
    expect({
      seq: f.store.get(id)?.lastSeq,
      activity: f.store.get(id)?.lastActivityAt,
      state: f.store.get(id)?.runState,
    }).toEqual({ seq: 3, activity: 100000, state: "idle" });
    expect(
      f.agent.opened.map(({ model, permissionMode, appendSystemPrompt }) => ({
        model,
        permissionMode,
        appendSystemPrompt,
      })),
    ).toEqual([{ model: null, permissionMode: "bypassPermissions", appendSystemPrompt: "" }]);
  });

  it("イベント追加後の状態更新が失敗すると両方の書き込みがロールバックする", async () => {
    const f = fixture(holdScript);
    const id = await f.start();
    f.database.sqlite.exec(
      "CREATE TRIGGER reject_state BEFORE UPDATE ON conversations BEGIN SELECT RAISE(ABORT, 'reject'); END",
    );
    expect(() =>
      f.store.transaction(() =>
        f.store.append(
          id,
          { type: "user_message", payload: { text: "run", images: [], origin: "developer" } },
          f.clock.now(),
        ),
      ),
    ).toThrow("reject");
    expect({
      events: f.store.events(id),
      state: f.store.get(id)?.runState,
      seq: f.store.get(id)?.lastSeq,
    }).toEqual({ events: [], state: "idle", seq: 0 });
  });

  it("作業中の指示を順に預け、成功した番のあと一通で届け、二重送信は元の結果を返す", async () => {
    const f = fixture({
      rules: [
        {
          match: "^start",
          steps: [
            { ask: [{ question: "続けますか", header: "確認", options: [], multi_select: false }] },
            { end: "success" },
          ],
        },
      ],
      fallback: [{ text: "受信" }, { end: "success" }],
    });
    const id = await f.start("chat", "start");
    await f.until(id, () => f.store.get(id)?.runState === "waiting_answer");
    const first = (await f.runtime.send(id, send("one", "client1")))._unsafeUnwrap();
    await f.runtime.send(id, send("two", "client2"));
    expect((await f.runtime.send(id, send("one", "client1")))._unsafeUnwrap()).toEqual(first);
    const question = f.store.events(id).find((e) => e.type === "question");
    if (question?.type !== "question") throw new Error("質問なし");
    await f.runtime.answer(id, question.payload.request_id, {});
    await f.until(id, () => f.agent.sent.length === 2 && f.store.get(id)?.runState === "idle");
    expect(f.agent.sent.map((m) => m.text)).toEqual(["start", "one\n\ntwo"]);
    expect((await f.runtime.send(id, send("one", "client1")))._unsafeUnwrap()).toEqual(first);
    expect(f.store.queue(id)).toEqual([]);
    expect(
      f.store.events(id).flatMap((e) => (e.type === "user_message" ? [e.payload] : [])),
    ).toEqual([
      {
        text: "start",
        images: [],
        origin: "developer",
        client_ids: [],
        queued_ids: [],
        client_receipts: [],
      },
      {
        text: "one\n\ntwo",
        images: [],
        origin: "queued",
        client_ids: ["client1", "client2"],
        client_receipts: [
          { client_id: "client1", result: "queued", queued_id: "id-2", received_at: 100000 },
          { client_id: "client2", result: "queued", queued_id: "id-3", received_at: 100000 },
        ],
        queued_ids: [first.result === "queued" ? first.queuedId : "", "id-3"],
      },
    ]);
  });

  it.each([false])("停止と割り込み %s で保留した指示の扱いを分ける", async () => {
    const f = fixture(holdScript);
    const id = await f.start("chat", "hold");
    await f.until(id, () => f.store.events(id).some((e) => e.type === "assistant_text"));
    await f.runtime.send(id, send("queued"));
    expect((await f.runtime.stop(id))._unsafeUnwrap()).toEqual({ runState: "stopped" });
    expect({
      queued: f.store.queue(id).map((q) => q.text),
      sent: f.agent.sent.map((m) => m.text),
      state: f.store.get(id)?.runState,
    }).toEqual({ queued: ["queued"], sent: ["hold"], state: "stopped" });
  });

  it.each(["allow", "deny"] as const)(
    "質問をまとめて回答し、許可に %s を返すと同じ実行が続く",
    async (behavior) => {
      const f = fixture({
        rules: [],
        fallback: [
          {
            ask: [
              { question: "方針", header: "A", options: [], multi_select: true },
              { question: "未回答", header: "B", options: [], multi_select: false },
            ],
          },
          { permission: { tool_name: "Bash", input: { command: "ls" } } },
          { text: "続行" },
          { end: "success" },
        ],
      });
      const id = await f.start("chat", "run");
      await f.until(id, () => f.store.get(id)?.runState === "waiting_answer");
      const question = f.store.events(id).find((e) => e.type === "question");
      if (question?.type !== "question") throw new Error("質問なし");
      expect(
        (
          await f.runtime.answer(id, question.payload.request_id, {
            "0": { choices: ["A", "B"], text: "詳しく" },
          })
        )._unsafeUnwrap(),
      ).toEqual({ result: "answered", seq: 3 });
      await f.until(id, () => f.store.get(id)?.runState === "waiting_permission");
      const permission = f.store.events(id).find((e) => e.type === "permission_request");
      if (permission?.type !== "permission_request") throw new Error("許可なし");
      await f.runtime.permission(
        id,
        permission.payload.request_id,
        behavior === "allow" ? { behavior } : { behavior, message: "不要" },
      );
      await f.until(id, () => f.store.get(id)?.runState === "idle");
      expect(f.agent.receivedAnswers.map((answer) => answer.answers)).toEqual([
        { 方針: "A、B: 詳しく", 未回答: "(開発者は答えなかった)" },
      ]);
      expect(f.agent.permissionDecisions.map((answer) => answer.decision)).toEqual([
        behavior === "allow" ? { behavior } : { behavior, message: "不要" },
      ]);
      expect(f.store.events(id).map((e) => e.type)).toEqual([
        "user_message",
        "question",
        "answer",
        "permission_request",
        "permission_decision",
        "assistant_text",
        "turn_end",
      ]);
      expect(
        f.database.sqlite.prepare("SELECT text, answered FROM questions ORDER BY rowid").all(),
      ).toEqual([
        { text: "方針", answered: 1 },
        { text: "未回答", answered: 1 },
      ]);
    },
  );

  it.each(["working", "waiting_answer", "waiting_permission"] as const)(
    "再起動で %s を前の状態つきで停止し、待ちが消えた回答は指示として送る",
    async (state) => {
      const f = fixture({ rules: [], fallback: [{ hold: true }] });
      const id = await f.start();
      f.store.transaction(() =>
        f.store.append(
          id,
          {
            type: "question",
            payload: {
              request_id: "old",
              questions: [{ question: "方針", header: "方針", options: [], multi_select: false }],
            },
          },
          f.clock.now(),
        ),
      );
      f.database.sqlite
        .prepare("UPDATE conversations SET run_state = ? WHERE id = ?")
        .run(state, id);
      recover(f.runtime);
      expect(f.store.events(id).at(-1)?.payload).toEqual({
        reason: "restarted",
        previous_run_state: state,
      });
      expect(
        (
          await f.runtime.answer(id, "old", { "0": { choices: ["A"], text: null } })
        )._unsafeUnwrap(),
      ).toEqual({ result: "delivered", seq: 4 });
      expect(f.agent.sent.map((m) => m.text)).toEqual(["Q: 方針\nA: A"]);
      expect(
        (await f.runtime.permission(id, "old", { behavior: "allow" }))._unsafeUnwrapErr(),
      ).toEqual({
        code: "conflict",
        message:
          "AI を動かすプロセスが再起動したため、この確認は無効になりました。指示を送って続けてください。",
      });
    },
  );

  it("分岐の行を親の参照と新しいセッションで作り、最初の指示を再開で送る", async () => {
    const f = fixture(holdScript);
    const parent = await f.start("chat", "run");
    await f.until(parent, () => f.store.get(parent)?.runState === "idle");
    const id = (await f.runtime.fork(parent, { title: "スレッド", kind: "thread" }))._unsafeUnwrap()
      .conversationId;
    expect({
      parent: f.store.get(id)?.parentConversationId,
      state: f.store.get(id)?.runState,
    }).toEqual({ parent, state: "idle" });
    await f.runtime.send(id, send("first"));
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    expect(f.agent.opened.at(-1)?.resume).toBe(true);
  });

  it.each([123, null])(
    "利用枠の戻る時刻 %s のあと偽時計で再開し、最後の知らせを保存する",
    async (resetsAt) => {
      const f = fixture({
        rules: [
          {
            match: "^limit",
            steps: [
              { rate_limit: { status: "allowed", resetsAt: 999 } },
              { rate_limit: { status: "rejected", resetsAt } },
              { end: "error_during_execution" },
            ],
          },
        ],
        fallback: [{ end: "success" }],
      });
      const id = await f.start("chat", "limit");
      await f.until(id, () => f.store.get(id)?.runState === "usage_limited");
      expect(f.store.rateLimit()).toEqual({
        status: "rejected",
        resetsAt: resetsAt === null ? null : resetsAt * 1000,
        overageStatus: null,
        observedAt: 100000,
      });
      const delay = resetsAt === null ? 900000 : resetsAt * 1000 + 60000 - f.clock.now();
      await f.clock.advance(delay - 1);
      expect(f.agent.sent.map((m) => m.text)).toEqual(["limit"]);
      await f.clock.advance(1);
      await f.until(id, () => f.agent.sent.length === 2 && f.store.get(id)?.runState === "idle");
      expect(f.agent.sent.map((m) => m.text)).toEqual([
        "limit",
        "中断したところから続けてください。",
      ]);
      expect(
        f.store
          .events(id)
          .filter((e) => e.type === "resumed")
          .map((e) => e.payload),
      ).toEqual([{ by: "usage_limit" }]);
    },
  );

  it.each(["denied", "released", "closed"])(
    "%s の利用枠切れの会話はタイマーで再開しない",
    async (mode) => {
      const f = fixture(
        {
          rules: [],
          fallback: [
            { rate_limit: { status: "rejected", resetsAt: 123 } },
            { end: "error_during_execution" },
          ],
        },
        mode !== "denied",
      );
      const id = await f.start(mode === "denied" ? "triage" : "chat", "limit");
      await f.until(id, () => f.store.get(id)?.runState === "usage_limited");
      if (mode === "released") await f.runtime.release(id);
      if (mode === "closed")
        f.database.sqlite.prepare("UPDATE conversations SET closed_at = 1 WHERE id = ?").run(id);
      await f.clock.advance(1000000);
      await Promise.resolve();
      await Promise.resolve();
      expect({ sent: f.agent.sent.map((m) => m.text), state: f.store.get(id)?.runState }).toEqual({
        sent: ["limit"],
        state: "usage_limited",
      });
    },
  );
});

it("質問を待つ AI を停止すると拒否で待ちを解き、回答は次の作業中には預ける", async () => {
  const f = fixture({
    rules: [
      {
        match: "^ask",
        steps: [
          { ask: [{ question: "方針", header: "方針", options: [], multi_select: false }] },
          { end: "success" },
        ],
      },
    ],
    fallback: [{ hold: true }],
  });
  const id = await f.start("chat", "ask");
  await f.until(id, () => f.store.get(id)?.runState === "waiting_answer");
  const question = f.store.events(id).find((e) => e.type === "question");
  if (question?.type !== "question") throw new Error("質問なし");
  expect((await f.runtime.stop(id))._unsafeUnwrap()).toEqual({ runState: "stopped" });
  await f.runtime.send(id, send("next"));
  expect(
    (
      await f.runtime.answer(id, question.payload.request_id, {
        "0": { choices: ["A"], text: null },
      })
    )._unsafeUnwrap(),
  ).toEqual({ result: "queued" });
  expect({
    state: f.store.get(id)?.runState,
    sent: f.agent.sent.map((m) => m.text),
    queue: f.store.queue(id).map((q) => q.text),
  }).toEqual({ state: "working", sent: ["ask", "next"], queue: ["Q: 方針\nA: A"] });
});

it("同じ送信を10分の境界で拒まず、期限を過ぎたら新しい指示として届ける", async () => {
  const f = fixture({ rules: [], fallback: [{ end: "success" }] });
  const id = await f.start();
  const first = (await f.runtime.send(id, send("run", "client")))._unsafeUnwrap();
  await f.until(id, () => f.store.get(id)?.runState === "idle");
  await f.clock.advance(600000);
  expect((await f.runtime.send(id, send("run", "client")))._unsafeUnwrap()).toEqual(first);
  await f.clock.advance(1);
  expect((await f.runtime.send(id, send("run", "client")))._unsafeUnwrap()).toEqual({
    result: "delivered",
    seq: 3,
  });
  await f.until(id, () => f.store.get(id)?.runState === "idle");
  expect(f.agent.sent.map((m) => m.text)).toEqual(["run", "run"]);
});

it("AI の実行を開けないときは理由つきで失敗を記録し、次の指示で再試行できる", async () => {
  const f = fixture({ rules: [], fallback: [{ end: "success" }] });
  const id = await f.start();
  const original = f.agent.open.bind(f.agent);
  f.agent.open = () => {
    throw new Error("ログインの有効期限が切れました。");
  };
  expect((await f.runtime.send(id, send("first"))).isErr()).toBe(true);
  expect({ state: f.store.get(id)?.runState, payload: f.store.events(id).at(-1)?.payload }).toEqual(
    {
      state: "failed",
      payload: { reason: "error", detail: "ログインの有効期限が切れました。", tasks_stopped: true },
    },
  );
  f.agent.open = original;
  await f.runtime.send(id, send("retry"));
  await f.until(id, () => f.store.get(id)?.runState === "idle");
  expect(f.agent.sent.map((m) => m.text)).toEqual(["retry"]);
});

it("同じ SDK の出力をもう一度受けても記録と番号を増やさない", async () => {
  const f = fixture({ rules: [] });
  const id = await f.start();
  const event = {
    type: "assistant_text" as const,
    sdkUuid: "sdk:text:0",
    payload: { text: "出力", parent_tool_use_id: null },
  };
  f.runtime.record(id, [event]);
  f.runtime.record(id, [event]);
  expect(f.store.events(id)).toEqual([{ ...event, conversationId: id, seq: 1, createdAt: 100000 }]);
  expect({ lastSeq: f.store.get(id)?.lastSeq, state: f.store.get(id)?.runState }).toEqual({
    lastSeq: 1,
    state: "idle",
  });
});

it("IPCの未登録会話は404、保存先の失敗は500に分ける", async () => {
  const f = fixture(holdScript);
  const app = createIpcRoutes(f.runtime, () => {}, undefined, {
    workspace: async () => err({ code: "internal", message: "保存できませんでした。" }),
  });
  const missing = await app.request("/conversations/missing/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "依頼",
      images: [],
      interrupt: false,
      client_id: "new",
      origin: "developer",
    }),
  });
  expect({ status: missing.status, body: await missing.json() }).toEqual({
    status: 404,
    body: { error: { code: "not_found", message: "会話が見つかりません。" } },
  });
  const failed = await app.request("/conversations/missing/workspace", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: "/tmp" }),
  });
  expect({ status: failed.status, body: await failed.json() }).toEqual({
    status: 500,
    body: { error: { code: "internal", message: "保存できませんでした。" } },
  });
});

it("サブエージェントの出力は出力トークンの数に数えない", async () => {
  const f = fixture(holdScript);
  const agent = new ControlledAgent({ rules: [] });
  f.runtime.options.agent = agent;
  const id = await f.start();
  await f.runtime.send(id, { text: "run", images: [], origin: "developer" });
  for (const parentToolUseId of ["task", null])
    for (const output of [
      { kind: "message_start", parentToolUseId },
      { kind: "output_chars", characters: 8, parentToolUseId },
      { kind: "message_usage", outputTokens: 5, parentToolUseId },
    ] as const)
      agent.outputs[0].push(output);
  agent.outputs[0].push(turnEnd("success"));
  await f.until(id, () => f.store.get(id)?.runState === "idle");
  expect(f.signals.filter((s) => s.type === "outputTokens")).toEqual([
    { type: "outputTokens", conversationId: id, tokens: 2 },
    { type: "outputTokens", conversationId: id, tokens: 5 },
  ]);
});

async function startInWorktree(f: ReturnType<typeof fixture>) {
  const cwd = join(f.home, "worktree");
  mkdirSync(cwd);
  f.database.sqlite
    .prepare(
      "INSERT INTO worktrees (id, project_id, path, branch, origin) VALUES ('w', 'p', ?, 'sukuna/issue-1', 'flow')",
    )
    .run(cwd);
  const agent = new ControlledAgent({ rules: [] });
  f.runtime.options.agent = agent;
  const id = (
    await f.runtime.start({ projectId: "p", kind: "chat", cwd, title: "会話" })
  )._unsafeUnwrap().conversationId;
  await f.runtime.send(id, { text: "run", images: [], origin: "developer" });
  return { id, cwd, output: agent.outputs[0] };
}

it("worktree の片付けが排他を持つ間の AI の発言は、片付けが終わってから記録する", async () => {
  const f = fixture(holdScript);
  const { id, output } = await startInWorktree(f);
  const cleanup = createWorktreeActivity(f.database.directories.state)
    .acquire(["w"])
    ._unsafeUnwrap();
  const timers = f.clock.timers.size;
  output.push({
    kind: "assistant_text",
    uuid: "u1",
    text: "片付けの間の発言",
    parentToolUseId: null,
  });
  output.push({ kind: "text_delta", text: "次", parentToolUseId: null });
  await expect.poll(() => f.clock.timers.size).toBeGreaterThan(timers);
  const waiting = f.clock.timers.size;
  const said = () =>
    f.store
      .events(id)
      .filter((e) => e.type === "assistant_text")
      .map((e) => (e.payload as { text: string }).text);
  await f.clock.advance(100);
  await expect.poll(() => f.clock.timers.size).toBe(waiting);
  expect(said()).toEqual([]);
  cleanup.release();
  await f.clock.advance(100);
  const order = () =>
    f.signals.flatMap((s) =>
      s.conversationId !== id
        ? []
        : s.type === "delta"
          ? ["delta"]
          : s.type === "event" && s.event.type === "assistant_text"
            ? ["event"]
            : [],
    );
  await f.until(id, () => order().length === 2);
  expect({ said: said(), runState: f.store.get(id)?.runState, order: order() }).toEqual({
    said: ["片付けの間の発言"],
    runState: "working",
    order: ["event", "delta"],
  });
});

it("AI の失敗による停止を記録できないときも、ランナーを落とさずログに残す", async () => {
  const f = fixture(holdScript);
  const logged: string[] = [];
  f.runtime.options.log = (_context, message) => {
    logged.push(message);
  };
  const { id, cwd, output } = await startInWorktree(f);
  rmSync(cwd, { recursive: true });
  output.push({
    kind: "assistant_text",
    uuid: "u1",
    text: "消えた作業場所での発言",
    parentToolUseId: null,
  });
  await expect
    .poll(() => logged)
    .toEqual(["AI の停止を記録できませんでした。", "AI の実行に失敗しました。"]);
  expect(f.store.events(id).some((e) => e.type === "stopped")).toBe(false);
});

describe("バックグラウンドのタスクの数", () => {
  const backgroundScript: AgentScript = {
    rules: [
      {
        match: "^裏で待つ",
        after_background: [{ text: "結果を読みました" }, { end: "success" }],
        steps: [
          { text: "裏で動かします" },
          { background: "t1" },
          { background: "watch", ambient: true },
          { end: "success" },
        ],
      },
      { match: "^終わりを待たない", steps: [{ background: "t1" }, { end: "success" }] },
      { match: "^もう一つ裏で動かす", steps: [{ background: "t2" }, { end: "success" }] },
      { match: "^止めるまで待つ", steps: [{ text: "作業中" }, { hold: true }] },
      {
        match: "^番の途中で終わる",
        steps: [
          { background: "t1" },
          {
            ask: [{ question: "続けますか?", header: "確認", options: [], multi_select: false }],
          },
          { text: "続けます" },
          { end: "success" },
        ],
      },
      { match: "^失敗する", steps: [{ background: "t1" }, { end: "error_during_execution" }] },
      {
        match: "^利用枠を使い切る",
        steps: [
          { background: "t1" },
          { rate_limit: { status: "rejected", resetsAt: 123 } },
          { end: "error_during_execution" },
        ],
      },
    ],
    fallback: [{ text: "了解しました" }, { end: "success" }],
  };
  const changes = (f: ReturnType<typeof fixture>) =>
    f.signals.flatMap((signal) =>
      signal.type === "backgroundTasksChanged"
        ? [{ previous: signal.previous, current: signal.current }]
        : [],
    );
  const stoppedPayload = (f: ReturnType<typeof fixture>, id: string) =>
    f.store.events(id).findLast((event) => event.type === "stopped")?.payload;
  const outputsHandled = () => new Promise((resolve) => setImmediate(resolve));
  const idleWithTask = (f: ReturnType<typeof fixture>, id: string) =>
    f.until(
      id,
      () => f.store.get(id)?.runState === "idle" && f.store.get(id)?.backgroundTasks === 1,
    );

  it("タスクを残して番を終えると数が残り、タスクの終わりで SDK が始めた番が終わると 0 になる", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "裏で待つ");
    await f.until(id, () => f.store.events(id).some((event) => event.type === "turn_end"));
    expect(f.store.get(id)).toMatchObject({ runState: "idle", backgroundTasks: 1 });
    let duringSdkTurn: unknown;
    f.runtime.subscribe((signal) => {
      if (
        signal.type === "event" &&
        signal.event.type === "assistant_text" &&
        signal.event.payload.text === "結果を読みました"
      )
        duringSdkTurn = f.store.get(id)?.backgroundTasks;
    });

    f.agent.finishBackground("t1");
    await f.until(
      id,
      () => f.store.events(id).filter((event) => event.type === "turn_end").length === 2,
    );

    expect(duringSdkTurn).toBe(1);
    expect(f.store.get(id)).toMatchObject({ runState: "idle", backgroundTasks: 0 });
    expect(changes(f)).toEqual([
      { previous: 0, current: 1 },
      { previous: 1, current: 0 },
    ]);
  });

  it("番の途中で終わったタスクは番の終わりのあとも数え、番が動かないまま 60 秒たつと 0 になって合図と数の知らせが出る", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "番の途中で終わる");
    await f.until(id, () => f.store.get(id)?.runState === "waiting_answer");
    f.agent.finishBackground("t1");
    const question = f.store.events(id).findLast((event) => event.type === "question");
    if (question?.type !== "question") throw new Error("質問がありません");
    (await f.runtime.answer(id, question.payload.request_id, {}))._unsafeUnwrap();
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    expect(f.store.get(id)?.backgroundTasks).toBe(1);

    await f.clock.advance(59_999);
    expect(f.store.get(id)?.backgroundTasks).toBe(1);
    const before = f.signals.length;
    await f.clock.advance(1);

    expect(f.store.get(id)?.backgroundTasks).toBe(0);
    expect(changes(f)).toEqual([
      { previous: 0, current: 1 },
      { previous: 1, current: 0 },
    ]);
    expect(f.signals.slice(before).filter((signal) => signal.type === "parts")).toEqual([
      { type: "parts", conversationId: id, parts: ["background_tasks"] },
    ]);
  });

  it("番の終わりより後にタスクが終わると、60 秒の待ちをタスクが終わった時刻から数える", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "終わりを待たない");
    await idleWithTask(f, id);
    await f.clock.advance(120_000);

    f.agent.finishBackground("t1");
    await outputsHandled();

    expect(f.store.get(id)?.backgroundTasks).toBe(1);
    await f.clock.advance(59_999);
    expect(f.store.get(id)?.backgroundTasks).toBe(1);
    await f.clock.advance(1);
    expect(f.store.get(id)?.backgroundTasks).toBe(0);
  });

  it("30 分の待ちを、最初の指示ではなくタスクを残した番の終わりから数える", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "最初の指示");
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    await f.clock.advance(31 * 60_000);

    await f.runtime.send(id, send("終わりを待たない"));
    await idleWithTask(f, id);

    await f.clock.advance(30 * 60_000 - 1);
    expect(f.store.get(id)?.backgroundTasks).toBe(1);
    await f.clock.advance(1);
    expect(f.store.get(id)?.backgroundTasks).toBe(0);
  });

  it("終わったタスクが残るまま番が動いていれば、60 秒たっても数から外さない", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "終わりを待たない");
    await idleWithTask(f, id);
    f.agent.finishBackground("t1");
    await outputsHandled();
    await f.runtime.send(id, send("止めるまで待つ"));
    await f.until(id, () => f.store.events(id).at(-1)?.type === "assistant_text");

    await f.clock.advance(60_000);

    expect(f.store.get(id)).toMatchObject({ runState: "working", backgroundTasks: 1 });
  });

  it("サブエージェントの出力は番の始まりに数えず、30 分の待ちを止めない", async () => {
    const f = fixture(holdScript);
    const agent = new ControlledAgent({ rules: [] });
    f.runtime.options.agent = agent;
    const id = await f.start();
    await f.runtime.send(id, send("run"));
    agent.outputs[0].push({
      kind: "background_tasks",
      tasks: [
        {
          taskId: "t1",
          taskType: "local_bash",
          subagentType: null,
          parentTaskId: null,
          description: "",
          ambient: false,
        },
      ],
    });
    agent.outputs[0].push(turnEnd("success"));
    await idleWithTask(f, id);
    agent.outputs[0].push({ kind: "message_start", parentToolUseId: "task" });
    agent.outputs[0].push({
      kind: "assistant_text",
      uuid: "subagent",
      text: "サブエージェントの発言",
      parentToolUseId: "task",
    });
    await f.until(id, () => f.store.events(id).at(-1)?.type === "assistant_text");

    await f.clock.advance(30 * 60_000);

    expect(f.store.get(id)).toMatchObject({ runState: "idle", backgroundTasks: 0 });
  });

  it("動いているタスクが残り、番が動かないまま 30 分たつと数が 0 になり、そのタスクは集合に残っても数えない", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "終わりを待たない");
    await f.until(
      id,
      () => f.store.get(id)?.runState === "idle" && f.store.get(id)?.backgroundTasks === 1,
    );

    await f.clock.advance(30 * 60_000 - 1);
    expect(f.store.get(id)?.backgroundTasks).toBe(1);
    await f.clock.advance(1);
    expect(f.store.get(id)?.backgroundTasks).toBe(0);
    await f.runtime.send(id, send("もう一つ裏で動かす"));
    await f.until(
      id,
      () => f.store.events(id).filter((event) => event.type === "turn_end").length === 2,
    );

    expect(f.store.get(id)?.backgroundTasks).toBe(1);
    expect(changes(f)).toEqual([
      { previous: 0, current: 1 },
      { previous: 1, current: 0 },
      { previous: 0, current: 1 },
    ]);
  });

  it("開発者が割り込むと、残っていたタスクも止まって数が 0 になる", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "終わりを待たない");
    await f.until(
      id,
      () => f.store.get(id)?.runState === "idle" && f.store.get(id)?.backgroundTasks === 1,
    );
    await f.runtime.send(id, send("止めるまで待つ 1"));
    await f.until(id, () => f.store.events(id).some((event) => event.type === "assistant_text"));

    (await f.runtime.send(id, send("止めるまで待つ 2", "second", true)))._unsafeUnwrap();

    expect(f.agent.stoppedTasks).toEqual(["t1"]);
    expect(f.store.get(id)).toMatchObject({ runState: "working", backgroundTasks: 0 });
  });

  it("実行を手放すと、タスクが残っていても数が 0 になり、数と内訳を並べた知らせが出る", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "終わりを待たない");
    await f.until(
      id,
      () => f.store.get(id)?.runState === "idle" && f.store.get(id)?.backgroundTasks === 1,
    );
    const before = f.signals.length;

    (await f.runtime.release(id))._unsafeUnwrap();

    expect(f.store.get(id)).toMatchObject({ runState: "idle", backgroundTasks: 0 });
    expect(changes(f)).toEqual([
      { previous: 0, current: 1 },
      { previous: 1, current: 0 },
    ]);
    expect(f.signals.slice(before).filter((signal) => signal.type === "parts")).toEqual([
      { type: "parts", conversationId: id, parts: ["background_tasks", "background_wait"] },
    ]);
  });

  it("ランナーの終了の合図で実行を閉じても数は変わらず、次の起動でその会話が止まった扱いになる", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "終わりを待たない");
    await f.until(
      id,
      () => f.store.get(id)?.runState === "idle" && f.store.get(id)?.backgroundTasks === 1,
    );

    await f.runtime.shutdown();
    expect(f.store.get(id)).toMatchObject({ runState: "idle", backgroundTasks: 1 });
    await f.restart();

    expect(f.store.get(id)).toMatchObject({ runState: "stopped", stopReason: "restarted" });
  });

  it.each([
    {
      kind: "triage",
      message: "失敗する",
      runState: "failed",
      stoppedTasks: ["t1"],
      backgroundTasks: 0,
      payload: { reason: "error", background_tasks: 1, tasks_stopped: true },
    },
    {
      kind: "design",
      message: "失敗する",
      runState: "failed",
      stoppedTasks: ["t1"],
      backgroundTasks: 0,
      payload: { reason: "error", background_tasks: 1, tasks_stopped: true },
    },
    {
      kind: "impl",
      message: "失敗する",
      runState: "failed",
      stoppedTasks: ["t1"],
      backgroundTasks: 0,
      payload: { reason: "error", background_tasks: 1, tasks_stopped: true },
    },
    {
      kind: "triage",
      message: "利用枠を使い切る",
      runState: "usage_limited",
      stoppedTasks: ["t1"],
      backgroundTasks: 0,
      payload: {
        reason: "usage_limit",
        resets_at: 123_000,
        background_tasks: 1,
        tasks_stopped: true,
      },
    },
    {
      kind: "chat",
      message: "失敗する",
      runState: "failed",
      stoppedTasks: [],
      backgroundTasks: 1,
      payload: { reason: "error" },
    },
    {
      kind: "chat",
      message: "利用枠を使い切る",
      runState: "usage_limited",
      stoppedTasks: [],
      backgroundTasks: 1,
      payload: { reason: "usage_limit", resets_at: 123_000 },
    },
  ] as const)(
    "$kind の会話が「$message」で $runState になると、止めたタスク $stoppedTasks と数 $backgroundTasks が残る",
    async ({ kind, message, runState, stoppedTasks, backgroundTasks, payload }) => {
      const f = fixture(backgroundScript);
      const id = await f.start(kind, message);

      await f.until(id, () => f.store.get(id)?.runState === runState);

      expect(f.agent.stoppedTasks).toEqual(stoppedTasks);
      expect(f.store.get(id)?.backgroundTasks).toBe(backgroundTasks);
      expect(stoppedPayload(f, id)).toEqual(payload);
    },
  );

  it("開発者が始めた会話でも、開発者が止めるとタスクも止まり、止める前の数が stopped に残る", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "終わりを待たない");
    await f.until(
      id,
      () => f.store.get(id)?.runState === "idle" && f.store.get(id)?.backgroundTasks === 1,
    );
    await f.runtime.send(id, send("止めるまで待つ"));
    await f.until(id, () => f.store.events(id).at(-1)?.type === "assistant_text");

    (await f.runtime.stop(id))._unsafeUnwrap();

    expect(f.agent.stoppedTasks).toEqual(["t1"]);
    expect(f.store.get(id)).toMatchObject({ runState: "stopped", backgroundTasks: 0 });
    expect(stoppedPayload(f, id)).toEqual({
      reason: "user",
      background_tasks: 1,
      tasks_stopped: true,
    });
  });

  it("バックグラウンドのタスクが 0 でも、開発者が止めた stopped にはタスクも止まった印が入る", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "止めるまで待つ");
    await f.until(id, () => f.store.events(id).at(-1)?.type === "assistant_text");

    (await f.runtime.stop(id))._unsafeUnwrap();

    expect(stoppedPayload(f, id)).toEqual({ reason: "user", tasks_stopped: true });
  });

  const refused = "AI を動かすプロセスにつながりません。少し待ってから、もう一度操作してください。";
  const unopenable = "ログインの有効期限が切れました。";
  const interruptSecondTurn = async (
    f: ReturnType<typeof fixture>,
    { tasks, failure, opening }: { tasks: number; failure: string | null; opening: string | null },
  ) => {
    let id = "";
    let interrupting = false;
    let interrupted = false;
    let opened = 0;
    const open = f.agent.open.bind(f.agent);
    f.agent.open = (params) => {
      opened += 1;
      if (opening && opened === 2) throw new Error(opening);
      const session = open(params);
      return {
        ...session,
        ...(opening
          ? {
              output: (async function* () {
                for await (const output of session.output) {
                  yield output;
                  if (interrupting && output.kind === "turn_end") return;
                }
              })(),
            }
          : {}),
        interrupt: async () => {
          interrupting = true;
          await session.interrupt();
          await f.until(id, () => f.store.events(id).at(-1)?.type === "turn_end");
          interrupted = true;
          if (failure) throw new Error(failure);
        },
      };
    };
    if (tasks) {
      id = await f.start("chat", "終わりを待たない");
      await idleWithTask(f, id);
      await f.runtime.send(id, send("止めるまで待つ 1"));
    } else id = await f.start("chat", "止めるまで待つ 1");
    await f.until(id, () => f.store.events(id).at(-1)?.type === "assistant_text");

    await f.runtime
      .send(
        id,
        send("止めるまで待つ 2", "second", true),
        undefined,
        undefined,
        opening ? undefined : () => interrupted,
      )
      .catch(() => {});
    return id;
  };
  it.each([
    {
      interruption: "成功し、そのあと指示が受理されない",
      tasks: 1,
      failure: null,
      opening: null,
      payload: { reason: "error", detail: refused, background_tasks: 1, tasks_stopped: true },
    },
    {
      interruption: "成功し、そのあと指示が受理されない",
      tasks: 0,
      failure: null,
      opening: null,
      payload: { reason: "error", detail: refused, tasks_stopped: true },
    },
    {
      interruption: "例外で失敗する",
      tasks: 1,
      failure: "AI を止められませんでした。",
      opening: null,
      payload: { reason: "error", detail: "AI を止められませんでした。" },
    },
    {
      interruption: "成功し、そのあと新しい実行を開けない",
      tasks: 1,
      failure: null,
      opening: unopenable,
      payload: { reason: "error", detail: unopenable, background_tasks: 1, tasks_stopped: true },
    },
    {
      interruption: "成功し、そのあと新しい実行を開けない",
      tasks: 0,
      failure: null,
      opening: unopenable,
      payload: { reason: "error", detail: unopenable, tasks_stopped: true },
    },
  ])(
    "開発者が始めた会話で、タスクが $tasks 個のときに割り込みが「$interruption」と、stopped は $payload になる",
    async ({ tasks, failure, opening, payload }) => {
      const f = fixture(backgroundScript);

      const id = await interruptSecondTurn(f, { tasks, failure, opening });

      expect(stoppedPayload(f, id)).toEqual(payload);
    },
  );

  it("割り込みのあと新しい実行を開けずに止まった会話を再開すると、タスクが止まったことが届く", async () => {
    const f = fixture(backgroundScript);
    const original = f.agent.open.bind(f.agent);
    const id = await interruptSecondTurn(f, { tasks: 1, failure: null, opening: unopenable });
    f.agent.open = original;

    (await f.runtime.resume(id))._unsafeUnwrap();

    expect(f.agent.sent.at(-1)?.text).toBe(
      "中断したところから続けてください。\n裏で動かしていた作業 (サブエージェント、Monitor、バックグラウンドのコマンド) も止まり、その結果は届きません。必要なら起動し直してください。",
    );
  });

  it("開発者が始めた会話でも、出力を読めずに実行を閉じたときは、止める前の数が stopped に残る", async () => {
    const f = fixture(backgroundScript);
    const open = f.agent.open.bind(f.agent);
    f.agent.open = (params) => {
      const session = open(params);
      return {
        ...session,
        output: (async function* () {
          for await (const output of session.output) {
            yield output;
            if (output.kind === "turn_end") throw new Error("出力を読めませんでした。");
          }
        })(),
      };
    };
    const id = await f.start("chat", "終わりを待たない");

    await f.until(id, () => f.store.get(id)?.runState === "failed");

    expect(f.store.get(id)?.backgroundTasks).toBe(0);
    expect(stoppedPayload(f, id)).toEqual({
      reason: "error",
      detail: "出力を読めませんでした。",
      background_tasks: 1,
      tasks_stopped: true,
    });
  });

  it("タスクの終わりで SDK が始めた番を止めると、その番の turn_end と stopped を記録してから止める操作を終える", async () => {
    const f = fixture(holdScript);
    const agent = new ControlledAgent({ rules: [] });
    const open = agent.open.bind(agent);
    agent.open = (params) => ({ ...open(params), interrupt: () => Promise.resolve() });
    f.runtime.options.agent = agent;
    const id = await f.start();
    await f.runtime.send(id, send("run"));
    agent.outputs[0].push(turnEnd("success"));
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    agent.outputs[0].push({
      kind: "assistant_text",
      uuid: "sdk-turn",
      text: "結果を読みました",
      parentToolUseId: null,
    });
    await f.until(id, () => f.store.events(id).at(-1)?.type === "assistant_text");

    const interrupted = f.runtime
      .interrupt(id, "user")
      .then(() => f.store.events(id).map((event) => event.type));
    await new Promise((resolve) => setImmediate(resolve));
    agent.outputs[0].push(turnEnd("error_during_execution"));

    expect((await interrupted).slice(-3)).toEqual(["assistant_text", "turn_end", "stopped"]);
    expect(f.store.get(id)).toMatchObject({ runState: "stopped", stopReason: "user" });
  });

  it("タスクが残る idle の会話は再起動で数を記録して止まり、再開するとタスクが止まったことが届く", async () => {
    const f = fixture(backgroundScript);
    const id = await f.start("chat", "終わりを待たない");
    await f.until(
      id,
      () => f.store.get(id)?.runState === "idle" && f.store.get(id)?.backgroundTasks === 1,
    );

    const restarted = await f.restart();
    expect(stoppedPayload(f, id)).toEqual({
      reason: "restarted",
      previous_run_state: "idle",
      background_tasks: 1,
    });
    expect(f.store.get(id)?.backgroundTasks).toBe(0);
    (await restarted.resume(id))._unsafeUnwrap();

    expect(f.agent.sent.at(-1)?.text).toBe(
      "中断したところから続けてください。\n裏で動かしていた作業 (サブエージェント、Monitor、バックグラウンドのコマンド) も止まり、その結果は届きません。必要なら起動し直してください。",
    );
  });
});

it("タスクの終わりで SDK が始めた番は始まりを知った時点の最後の記録の番号を持ち、途中で指示を届けると指示の記録の番号に替わり、番が終わると番号を持たない", async () => {
  const f = fixture(holdScript);
  const agent = new ControlledAgent({ rules: [] });
  f.runtime.options.agent = agent;
  const id = await f.start();
  await f.runtime.send(id, send("run"));
  agent.outputs[0].push(turnEnd("success"));
  await f.until(id, () => f.store.get(id)?.runState === "idle");
  const known = f.store.get(id)!.lastSeq;

  agent.outputs[0].push({ kind: "message_start", parentToolUseId: null });
  await expect.poll(() => f.runtime.activeTurnSeq(id)).toBe(known);
  agent.outputs[0].push({
    kind: "assistant_text",
    uuid: "sdk-turn",
    text: "結果を読みました",
    parentToolUseId: null,
  });
  await f.until(id, () => f.store.events(id).at(-1)?.type === "assistant_text");
  expect(f.runtime.activeTurnSeq(id)).toBe(known);

  const delivered = await f.runtime.send(id, send("直してください"));
  const instruction = f.store.events(id).findLast((event) => event.type === "user_message");
  expect(delivered._unsafeUnwrap()).toEqual({ result: "delivered", seq: instruction?.seq });
  expect(f.runtime.activeTurnSeq(id)).toBe(instruction?.seq);

  agent.outputs[0].push(turnEnd("success"));
  await f.until(
    id,
    () => f.store.events(id).filter((event) => event.type === "turn_end").length === 2,
  );
  expect(f.runtime.activeTurnSeq(id)).toBeUndefined();
});

describe("タスクの終わりで SDK が始めた番の質問と許可の確認", () => {
  const questions = [
    {
      question: "方針",
      header: "方針",
      options: [{ label: "A", description: "" }],
      multi_select: false,
    },
  ];
  const ask = { ask: questions };
  const permission = { permission: { tool_name: "Bash", input: { command: "ls" } } };
  const sdkTurnScript = (
    request: typeof ask | typeof permission,
    firstEnd = "success",
  ): AgentScript => ({
    rules: [
      {
        match: "^裏で調べる",
        steps: [{ text: "結果待ちです" }, { background: "t1" }, { end: firstEnd }],
        after_background: [
          { text: "結果を読みました" },
          request,
          { text: "続けます" },
          { end: "success" },
        ],
      },
    ],
    fallback: [{ text: "了解しました" }, { end: "success" }],
  });
  const turnEnds = (f: ReturnType<typeof fixture>, id: string) =>
    f.store.events(id).filter((event) => event.type === "turn_end").length;
  const lastText = (f: ReturnType<typeof fixture>, id: string) => {
    const text = f.store.events(id).findLast((event) => event.type === "assistant_text");
    return text?.type === "assistant_text" ? text.payload.text : null;
  };
  const finishInSdkTurn = async (f: ReturnType<typeof fixture>, waiting: string) => {
    const id = await f.start("chat", "裏で調べる");
    await f.until(id, () => turnEnds(f, id) === 1);
    f.agent.finishBackground("t1");
    await f.until(id, () => f.store.get(id)?.runState === waiting);
    return id;
  };
  const questionOf = (f: ReturnType<typeof fixture>, id: string) => {
    const question = f.store.events(id).findLast((event) => event.type === "question");
    if (question?.type !== "question") throw new Error("質問がありません");
    return question;
  };
  const answerA = { "0": { choices: ["A"], text: null } };

  it("選択式の質問が記録されて回答待ちになり、回答が AI に届いて続きが動き、番が終わると idle に戻る", async () => {
    const f = fixture(sdkTurnScript(ask));
    const id = await finishInSdkTurn(f, "waiting_answer");
    const question = questionOf(f, id);
    expect(question.payload).toEqual({ request_id: expect.any(String), questions });

    (await f.runtime.answer(id, question.payload.request_id, answerA))._unsafeUnwrap();
    await f.until(id, () => turnEnds(f, id) === 2);

    expect({
      state: f.store.get(id)?.runState,
      answers: f.agent.receivedAnswers.map((received) => received.answers),
      last: lastText(f, id),
    }).toEqual({ state: "idle", answers: [{ 方針: "A" }], last: "続けます" });
  });

  it("許可の確認が要るツールを呼ぶと許可待ちになり、許可で答えると AI はその答えで続ける", async () => {
    const f = fixture(sdkTurnScript(permission));
    const id = await finishInSdkTurn(f, "waiting_permission");
    const request = f.store.events(id).findLast((event) => event.type === "permission_request");
    if (request?.type !== "permission_request") throw new Error("許可の確認がありません");

    (
      await f.runtime.permission(id, request.payload.request_id, { behavior: "allow" })
    )._unsafeUnwrap();
    await f.until(id, () => turnEnds(f, id) === 2);

    expect({
      state: f.store.get(id)?.runState,
      decisions: f.agent.permissionDecisions.map((answer) => answer.decision),
      last: lastText(f, id),
    }).toEqual({ state: "idle", decisions: [{ behavior: "allow" }], last: "続けます" });
  });

  it.each([
    {
      request: ask,
      waiting: "waiting_answer",
      withdrawn: (f: ReturnType<typeof fixture>) =>
        f.agent.refusedQuestions.map((refused) => refused.message),
    },
    {
      request: permission,
      waiting: "waiting_permission",
      withdrawn: (f: ReturnType<typeof fixture>) =>
        f.agent.permissionDecisions.map((answer) => answer.decision),
    },
  ])(
    "$waiting のあいだに止めると、開発者が割り込んだで取り下げられ、AI が止まって stopped (user) が記録される",
    async ({ request, waiting, withdrawn }) => {
      const f = fixture(sdkTurnScript(request));
      const id = await finishInSdkTurn(f, waiting);

      expect((await f.runtime.stop(id))._unsafeUnwrap()).toEqual({ runState: "stopped" });

      const end = f.store.events(id).findLast((event) => event.type === "turn_end");
      expect({
        withdrawn: withdrawn(f),
        stopped: f.store.events(id).findLast((event) => event.type === "stopped")?.payload,
        end: end?.type === "turn_end" ? end.payload.subtype : null,
      }).toEqual({
        withdrawn: [
          waiting === "waiting_answer"
            ? "開発者が割り込んだ"
            : { behavior: "deny", message: "開発者が割り込んだ" },
        ],
        stopped: { reason: "user", tasks_stopped: true },
        end: "error_during_execution",
      });
    },
  );

  it("回答待ちのあいだに普通に送った指示は預けられ、回答してその番が正常に終わると届く", async () => {
    const f = fixture(sdkTurnScript(ask));
    const id = await finishInSdkTurn(f, "waiting_answer");

    const queued = (await f.runtime.send(id, send("次の指示")))._unsafeUnwrap();
    expect({ result: queued.result, sent: f.agent.sent.map((m) => m.text) }).toEqual({
      result: "queued",
      sent: ["裏で調べる"],
    });
    (await f.runtime.answer(id, questionOf(f, id).payload.request_id, answerA))._unsafeUnwrap();

    await f.until(id, () => f.agent.sent.length === 2 && f.store.get(id)?.runState === "idle");
    expect(f.agent.sent.map((m) => m.text)).toEqual(["裏で調べる", "次の指示"]);
  });

  it("回答待ちのあいだに割り込みで送ると、質問が取り下げられて AI が止まり、新しい指示が届く", async () => {
    const f = fixture(sdkTurnScript(ask));
    const id = await finishInSdkTurn(f, "waiting_answer");

    const delivered = (
      await f.runtime.send(id, send("やり直して", "やり直して", true))
    )._unsafeUnwrap();
    await f.until(id, () => f.store.get(id)?.runState === "idle");

    const instruction = f.store.events(id).findLast((event) => event.type === "user_message");
    expect({
      delivered,
      withdrawn: f.agent.refusedQuestions.map((refused) => refused.message),
      sent: f.agent.sent.map((m) => m.text),
      stopped: f.store.events(id).filter((event) => event.type === "stopped"),
    }).toEqual({
      delivered: { result: "delivered", seq: instruction?.seq },
      withdrawn: ["開発者が割り込んだ"],
      sent: ["裏で調べる", "やり直して"],
      stopped: [],
    });
  });

  it("失敗で止まった開発者の会話でも、SDK が始めた番から選択式の質問を出すと回答待ちになり、回答が AI に届く", async () => {
    const f = fixture(sdkTurnScript(ask, "error_during_execution"));
    const id = await f.start("chat", "裏で調べる");
    await f.until(id, () => f.store.get(id)?.runState === "failed");
    f.agent.finishBackground("t1");
    await f.until(id, () => f.store.get(id)?.runState === "waiting_answer");

    (await f.runtime.answer(id, questionOf(f, id).payload.request_id, answerA))._unsafeUnwrap();
    await f.until(id, () => turnEnds(f, id) === 2);

    expect({
      state: f.store.get(id)?.runState,
      answers: f.agent.receivedAnswers.map((received) => received.answers),
    }).toEqual({ state: "idle", answers: [{ 方針: "A" }] });
  });
});

describe("出力と要求の順を決めた質問と許可の確認", () => {
  const questions = [{ question: "方針", header: "方針", options: [], multi_select: false }];
  const outputsHandled = () => new Promise((resolve) => setImmediate(resolve));
  const questionEvents = (f: ReturnType<typeof fixture>, id: string) =>
    f.store.events(id).filter((event) => event.type === "question");
  const afterTurn = async (agent: ControlledAgent) => {
    const f = fixture(holdScript);
    f.runtime.options.agent = agent;
    const id = await f.start();
    await f.runtime.send(id, send("run"));
    agent.outputs[0].push(turnEnd("success"));
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    return { f, id };
  };
  const settle = <T>(promise: Promise<T>) =>
    promise.then(
      (value) => ({ value }),
      (error: Error) => ({ error: error.message }),
    );

  it("番が動いていないときにサブエージェントの許可の確認が届くと、記録されずに「この番は終了しました。」の拒否が返る", async () => {
    const agent = new ControlledAgent({ rules: [] });
    const { f, id } = await afterTurn(agent);
    let decision: unknown;

    void agent.opened[0]
      .onPermission({ requestId: "sub", toolName: "Bash", input: {}, fromSubagent: true })
      .then((value) => {
        decision = value;
      });
    await outputsHandled();

    expect({
      decision,
      requests: f.store.events(id).filter((event) => event.type === "permission_request"),
    }).toEqual({
      decision: { behavior: "deny", message: "この番は終了しました。" },
      requests: [],
    });
  });

  it("番が動いていないときに届いた会話の AI の質問は、番の始まりを読むまで記録されず、読むと回答待ちになる", async () => {
    const agent = new ControlledAgent({ rules: [] });
    const { f, id } = await afterTurn(agent);
    void settle(agent.opened[0].onQuestion({ requestId: "q", questions }));
    await outputsHandled();
    expect({ state: f.store.get(id)?.runState, questions: questionEvents(f, id) }).toEqual({
      state: "idle",
      questions: [],
    });

    agent.outputs[0].push({ kind: "message_start", parentToolUseId: null });
    await f.until(id, () => f.store.get(id)?.runState === "waiting_answer");

    expect(questionEvents(f, id).map((event) => event.payload)).toEqual([
      { request_id: "q", questions },
    ]);
  });

  it("番が動いていないときに届いた会話の AI の質問は、番の始まりを読む前に出力の流れが終わると断られる", async () => {
    const agent = new ControlledAgent({ rules: [] });
    const { f, id } = await afterTurn(agent);
    const asked = settle(agent.opened[0].onQuestion({ requestId: "q", questions }));

    agent.outputs[0].close();

    expect({ asked: await asked, questions: questionEvents(f, id) }).toEqual({
      asked: { error: "この番は終了しました。" },
      questions: [],
    });
  });

  it("番が動いていないときに届いた会話の AI の質問は、番の始まりを読む前にランナーが指示を届けると、指示を送った番の質問として受け付けられる", async () => {
    const agent = new ControlledAgent({ rules: [] });
    const { f, id } = await afterTurn(agent);
    void settle(agent.opened[0].onQuestion({ requestId: "q", questions }));
    await outputsHandled();

    const delivered = (await f.runtime.send(id, send("次の指示")))._unsafeUnwrap();
    await f.until(id, () => f.store.get(id)?.runState === "waiting_answer");

    expect({
      turn: f.runtime.activeTurnSeq(id),
      questions: questionEvents(f, id).map((event) => event.payload),
    }).toEqual({
      turn: delivered.result === "delivered" ? delivered.seq : null,
      questions: [{ request_id: "q", questions }],
    });
  });

  it("SDK が始めた番で止める操作を受けたあとに届いた質問は、記録されずに断られる", async () => {
    let finishInterrupt = () => {};
    class SlowInterruptAgent extends ControlledAgent {
      override open(params: OpenParams): AgentSession {
        const session = super.open(params);
        return {
          ...session,
          interrupt: () =>
            new Promise<void>((resolve) => {
              finishInterrupt = () => {
                void session.interrupt().then(resolve);
              };
            }),
        };
      }
    }
    const agent = new SlowInterruptAgent({ rules: [] });
    const { f, id } = await afterTurn(agent);
    agent.outputs[0].push({ kind: "message_start", parentToolUseId: null });
    const first = settle(agent.opened[0].onQuestion({ requestId: "q1", questions }));
    await f.until(id, () => f.store.get(id)?.runState === "waiting_answer");
    const stopping = f.runtime.stop(id);
    expect(await first).toEqual({ error: "開発者が割り込んだ" });
    let second: unknown;

    void settle(agent.opened[0].onQuestion({ requestId: "q2", questions })).then((settled) => {
      second = settled;
    });
    await outputsHandled();
    finishInterrupt();

    expect((await stopping)._unsafeUnwrap()).toEqual({ runState: "stopped" });
    expect({
      second,
      questions: questionEvents(f, id).map((event) => event.payload.request_id),
    }).toEqual({ second: { error: "この番は終了しました。" }, questions: ["q1"] });
  });

  it("SDK が始めた番を割り込みで止めたあとに指示を受理できないと、止まった記録が書かれる", async () => {
    class InterruptRecordingAgent extends ControlledAgent {
      interrupted = false;
      override open(params: OpenParams): AgentSession {
        const session = super.open(params);
        return {
          ...session,
          interrupt: () => {
            this.interrupted = true;
            return session.interrupt();
          },
        };
      }
    }
    const agent = new InterruptRecordingAgent({ rules: [] });
    const { f, id } = await afterTurn(agent);
    const refusal = { code: "conflict" as const, message: "この会話には送れません" };
    f.runtime.runOptions.registerStartGuard(() => (agent.interrupted ? refusal : null));
    agent.outputs[0].push({ kind: "message_start", parentToolUseId: null });
    const asked = settle(agent.opened[0].onQuestion({ requestId: "q", questions }));
    await f.until(id, () => f.store.get(id)?.runState === "waiting_answer");

    const interrupted = await f.runtime.send(id, send("割り込む", "割り込む", true));

    expect({
      interrupted: interrupted.isErr() ? interrupted.error : null,
      asked: await asked,
      state: f.store.get(id)?.runState,
      stopped: f.store
        .events(id)
        .flatMap((event) => (event.type === "stopped" ? [event.payload] : [])),
    }).toEqual({
      interrupted: refusal,
      asked: { error: "開発者が割り込んだ" },
      state: "failed",
      stopped: [{ reason: "error", detail: refusal.message, tasks_stopped: true }],
    });
  });

  it("SDK が始めた番で割り込みに失敗すると、止まった記録を書かずに番が続き、預けた指示はその番が正常に終わると届く", async () => {
    class InterruptFailingAgent extends ControlledAgent {
      override open(params: OpenParams): AgentSession {
        return {
          ...super.open(params),
          interrupt: () => Promise.reject(new Error("AI を止められませんでした")),
        };
      }
    }
    const agent = new InterruptFailingAgent({ rules: [] });
    const { f, id } = await afterTurn(agent);
    agent.outputs[0].push({ kind: "message_start", parentToolUseId: null });
    const asked = settle(agent.opened[0].onQuestion({ requestId: "q", questions }));
    await f.until(id, () => f.store.get(id)?.runState === "waiting_answer");
    (await f.runtime.send(id, send("預ける")))._unsafeUnwrap();

    const interrupted = await f.runtime.send(id, send("割り込む", "割り込む", true));
    agent.outputs[0].push(turnEnd("success"));

    await expect.poll(() => agent.sent.length).toBe(2);
    agent.outputs[0].push(turnEnd("success"));
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    expect({
      interrupted: interrupted.isErr() ? interrupted.error : null,
      asked: await asked,
      sent: agent.sent.map((m) => m.text),
      stopped: f.store.events(id).filter((event) => event.type === "stopped"),
    }).toEqual({
      interrupted: {
        code: "internal",
        message: "会話の操作に失敗しました。もう一度操作してください。",
      },
      asked: { error: "開発者が割り込んだ" },
      sent: ["run", "預ける"],
      stopped: [],
    });
  });
});

describe("裏の作業の生きているかと待っている内訳", () => {
  const minute = 60_000;
  const waitingScript: AgentScript = {
    rules: [
      {
        match: "^監視を残す",
        steps: [{ background: "m1", type: "monitor" }, { end: "success" }],
      },
      {
        match: "^レビューを裏で",
        steps: [
          { subagent: { task: "a1", description: "レビュー", background: true } },
          { end: "success" },
        ],
      },
      {
        match: "^中で裏へ移す",
        steps: [
          {
            subagent: {
              task: "a1",
              description: "レビュー",
              background: true,
              steps: [{ background: "b1" }],
            },
          },
          { end: "success" },
        ],
      },
      {
        match: "^レビューと監視",
        steps: [
          { background: "m1", type: "monitor" },
          { subagent: { task: "a1", description: "レビュー", background: true } },
          { end: "success" },
        ],
      },
      {
        match: "^監視しながら作業する",
        steps: [
          { background: "m1", type: "monitor" },
          { background: "t2" },
          { text: "作業中" },
          { hold: true },
        ],
      },
      { match: "^失敗する", steps: [{ end: "error_during_execution" }] },
    ],
    fallback: [{ text: "了解しました" }, { end: "success" }],
  };
  const outputsHandled = () => new Promise((resolve) => setImmediate(resolve));
  const idleWith = (f: ReturnType<typeof fixture>, id: string, count: number) =>
    f.until(
      id,
      () => f.store.get(id)?.runState === "idle" && f.store.get(id)?.backgroundTasks === count,
    );
  const records = (f: ReturnType<typeof fixture>, id: string) =>
    f.store
      .events(id)
      .flatMap((event) =>
        event.type === "background_tasks"
          ? [event.payload.tasks.map((task) => [task.task_id, task.counted])]
          : [],
      );
  const waitParts = (f: ReturnType<typeof fixture>) =>
    f.signals.filter(
      (signal) => signal.type === "parts" && signal.parts.includes("background_wait"),
    ).length;

  it("数と内訳を同じに書き換えると、数と内訳を並べた 1 件の知らせを出す", async () => {
    const f = fixture(waitingScript);
    const id = await f.start("chat", "監視を残す");
    await idleWith(f, id, 1);

    expect(
      f.signals.filter(
        (signal) =>
          signal.type === "parts" &&
          signal.parts.some((part) => part === "background_tasks" || part === "background_wait"),
      ),
    ).toEqual([
      { type: "parts", conversationId: id, parts: ["background_tasks", "background_wait"] },
    ]);
  });

  it("裏の Monitor だけが残り、番が動かないまま 30 分たつと数が 0 になって内訳で反応なしになり、そのあと番が動いて終わっても 0 のまま", async () => {
    const f = fixture(waitingScript);
    const id = await f.start("chat", "監視を残す");
    await idleWith(f, id, 1);
    const startedAt = f.clock.now();

    await f.clock.advance(30 * minute - 1);
    expect(f.store.get(id)?.backgroundTasks).toBe(1);
    await f.clock.advance(1);
    expect(f.store.get(id)?.backgroundTasks).toBe(0);
    expect(f.store.backgroundWait(id)).toEqual({
      tasks: [{ kind: "monitor", alive: false, started_at: startedAt, last_activity_at: null }],
    });
    await f.runtime.send(id, send("続けて"));
    await f.until(
      id,
      () => f.store.events(id).filter((event) => event.type === "turn_end").length === 2,
    );

    expect(f.store.get(id)?.backgroundTasks).toBe(0);
    expect(f.store.backgroundWait(id)?.tasks.map((task) => task.alive)).toEqual([false]);
  });

  it("番が動いているあいだは、裏の Monitor が 30 分を超えても反応なしにしない", async () => {
    const f = fixture(waitingScript);
    const id = await f.start("chat", "監視しながら作業する");
    await f.until(id, () => f.store.events(id).at(-1)?.type === "assistant_text");

    await f.clock.advance(31 * minute);
    f.agent.progressBackground("t2");
    await outputsHandled();

    expect(f.store.get(id)).toMatchObject({ runState: "working", backgroundTasks: 2 });
  });

  it("裏のサブエージェントは、15 分以内に活動が届き続ければ 30 分を超えても数に残り、15 分を超えて途絶えると反応なしになり、活動が戻ると数に戻る", async () => {
    const f = fixture(waitingScript);
    const id = await f.start("chat", "レビューを裏で");
    await idleWith(f, id, 1);
    for (const _ of [1, 2, 3]) {
      await f.clock.advance(14 * minute);
      f.agent.progressBackground("a1");
      await outputsHandled();
    }
    expect(f.store.get(id)?.backgroundTasks).toBe(1);

    await f.clock.advance(15 * minute);
    expect(f.store.get(id)?.backgroundTasks).toBe(1);
    await f.clock.advance(1);
    expect(f.store.get(id)?.backgroundTasks).toBe(0);
    expect(f.store.backgroundWait(id)?.tasks.map((task) => task.alive)).toEqual([false]);
    f.agent.progressBackground("a1");
    await outputsHandled();

    expect(f.store.get(id)?.backgroundTasks).toBe(1);
    expect(f.store.backgroundWait(id)?.tasks.map((task) => task.alive)).toEqual([true]);
  });

  it.each([
    { link: "タスクの始まりの知らせが持つツールの実行", started: true },
    { link: "サブエージェントの記録の起動のツールの実行", started: false },
  ])(
    "続きを頼んだサブエージェントの出力は、$link から最初の起動を引いて活動になる",
    async ({ started }) => {
      const f = fixture(holdScript);
      const agent = new ControlledAgent({ rules: [] });
      f.runtime.options.agent = agent;
      const id = await f.start();
      await f.runtime.send(id, send("run"));
      const subagent = {
        taskId: "a1",
        taskType: "local_agent",
        subagentType: "general-purpose",
        parentTaskId: null,
        description: "レビュー",
        ambient: false,
      };
      const launch = (toolUseId: string, name: string): AgentOutput[] => [
        { kind: "tool_use", uuid: toolUseId, toolUseId, name, input: {}, parentToolUseId: null },
        {
          kind: "background_task",
          taskId: "a1",
          running: true,
          toolUseId: started ? toolUseId : null,
          parentTaskId: null,
        },
        { kind: "background_tasks", tasks: [subagent] },
        ...(started
          ? []
          : [
              {
                kind: "subagent_started" as const,
                uuid: `${toolUseId}-started`,
                taskId: "a1",
                runId: null,
                toolUseId,
                background: true,
                description: "レビュー",
                subagentType: null,
                prompt: null,
              },
            ]),
      ];
      const outputs: AgentOutput[] = [
        ...launch("first", "Agent"),
        { kind: "background_tasks", tasks: [] },
        ...launch("again", "SendMessage"),
        turnEnd("success"),
      ];
      for (const output of outputs) agent.outputs[0].push(output);
      await idleWith(f, id, 1);
      await f.clock.advance(14 * minute);

      agent.outputs[0].push({
        kind: "tool_use",
        uuid: "sub-tool",
        toolUseId: "sub-tool",
        name: "Bash",
        input: {},
        parentToolUseId: "first",
      });
      await f.until(id, () => f.store.events(id).at(-1)?.type === "tool_use");
      await f.clock.advance(14 * minute);

      expect(f.store.backgroundWait(id)?.tasks.map((task) => task.alive)).toEqual([true]);
    },
  );

  it("サブエージェントの中で裏へ移したコマンドは数にも内訳にも入らず、その活動は親のサブエージェントの活動になる", async () => {
    const f = fixture(waitingScript);
    const id = await f.start("chat", "中で裏へ移す");
    await idleWith(f, id, 1);
    for (const _ of [1, 2]) {
      await f.clock.advance(14 * minute);
      f.agent.progressBackground("b1");
      await outputsHandled();
    }

    await f.clock.advance(14 * minute);

    expect(f.store.get(id)?.backgroundTasks).toBe(1);
    expect(f.store.backgroundWait(id)?.tasks.map(({ kind, alive }) => ({ kind, alive }))).toEqual([
      { kind: "subagent", alive: true },
    ]);
    expect(records(f, id).at(-1)).toEqual([
      ["a1", "alive"],
      ["b1", "child"],
    ]);
  });

  it("待っている内訳は親の無いタスクを起動の順に持ち、最後の活動の時刻は前に書いた値から 60 秒以上進んだときだけ書き直して知らせる", async () => {
    const f = fixture(waitingScript);
    const id = await f.start("chat", "レビューと監視");
    await idleWith(f, id, 2);
    const startedAt = f.clock.now();
    const written = {
      tasks: [
        { kind: "monitor", alive: true, started_at: startedAt, last_activity_at: null },
        { kind: "subagent", alive: true, started_at: startedAt, last_activity_at: startedAt },
      ],
    };
    expect(f.store.backgroundWait(id)).toEqual(written);
    const parts = waitParts(f);

    await f.clock.advance(59_999);
    f.agent.progressBackground("a1");
    await outputsHandled();
    expect(f.store.backgroundWait(id)).toEqual(written);
    expect(waitParts(f)).toBe(parts);
    await f.clock.advance(1);
    f.agent.progressBackground("a1");
    await outputsHandled();

    expect(f.store.backgroundWait(id)).toEqual({
      tasks: [written.tasks[0], { ...written.tasks[1], last_activity_at: startedAt + 60_000 }],
    });
    expect(waitParts(f)).toBe(parts + 1);
  });

  it("集合を受けるたびと、タスクが反応なしになるか戻るたびに、集合と判定の結果を記録し、会話の最後の活動の時刻は変えない", async () => {
    const f = fixture(holdScript);
    const agent = new ControlledAgent({ rules: [] });
    f.runtime.options.agent = agent;
    const id = await f.start();
    await f.runtime.send(id, send("run"));
    const set: AgentOutput = {
      kind: "background_tasks",
      tasks: [
        {
          taskId: "m1",
          taskType: "monitor",
          subagentType: null,
          parentTaskId: null,
          description: "ログの監視",
          ambient: false,
        },
      ],
    };
    agent.outputs[0].push(set);
    agent.outputs[0].push(turnEnd("success"));
    await idleWith(f, id, 1);
    const lastActivityAt = f.store.get(id)?.lastActivityAt;
    agent.outputs[0].push(set);
    await outputsHandled();

    await f.clock.advance(30 * minute);
    agent.outputs[0].push({ kind: "task_activity", taskId: "m1", parentToolUseId: null });
    await outputsHandled();

    expect(records(f, id)).toEqual([
      [["m1", "alive"]],
      [["m1", "alive"]],
      [["m1", "unresponsive"]],
      [["m1", "alive"]],
    ]);
    expect(
      f.store.events(id).findLast((event) => event.type === "background_tasks")?.payload,
    ).toEqual({
      tasks: [
        {
          task_id: "m1",
          task_type: "monitor",
          subagent_type: null,
          parent_task_id: null,
          description: "ログの監視",
          counted: "alive",
          started_at: 100_000,
          last_activity_at: 100_000 + 30 * minute,
        },
      ],
    });
    expect(f.store.get(id)?.lastActivityAt).toBe(lastActivityAt);
  });

  it("反応しないタスクだけが残る会話は、ランナーの再起動で止まった扱いにならず、待っている内訳が空になる", async () => {
    const f = fixture(waitingScript);
    const id = await f.start("chat", "監視を残す");
    await idleWith(f, id, 1);
    await f.clock.advance(30 * minute);

    await f.restart();

    expect(f.store.get(id)).toMatchObject({ runState: "idle", backgroundTasks: 0 });
    expect(f.store.backgroundWait(id)).toBeNull();
  });

  it("反応しないタスクだけを持つ自動フローの会話が失敗で止まると、そのタスクも止めて止める前の数を残し、次の指示のあとで同じ ID のタスクを数える", async () => {
    const f = fixture(holdScript);
    const agent = new ControlledAgent({ rules: [] });
    let stopped = 0;
    const open = agent.open.bind(agent);
    agent.open = (params) => ({
      ...open(params),
      stopBackgroundTasks: () => {
        stopped++;
        return Promise.resolve();
      },
    });
    f.runtime.options.agent = agent;
    const id = await f.start("triage");
    await f.runtime.send(id, send("run"));
    const set: AgentOutput = {
      kind: "background_tasks",
      tasks: [
        {
          taskId: "a1",
          taskType: "local_agent",
          subagentType: null,
          parentTaskId: null,
          description: "",
          ambient: false,
        },
      ],
    };
    agent.outputs[0].push(set);
    agent.outputs[0].push(turnEnd("success"));
    await idleWith(f, id, 1);
    await f.clock.advance(15 * minute + 1);
    expect(f.store.get(id)?.backgroundTasks).toBe(0);
    await f.runtime.send(id, send("失敗する"));
    agent.outputs[0].push(turnEnd("error_during_execution"));
    await f.until(id, () => f.store.get(id)?.runState === "failed");
    agent.outputs[0].push(set);
    await outputsHandled();
    expect(stopped).toBe(1);
    expect(f.store.events(id).findLast((event) => event.type === "stopped")?.payload).toEqual({
      reason: "error",
      background_tasks: 1,
      tasks_stopped: true,
    });
    expect(f.store.get(id)?.backgroundTasks).toBe(0);

    await f.runtime.send(id, send("続きを頼む"));
    agent.outputs[0].push(set);
    await outputsHandled();

    expect(f.store.get(id)?.backgroundTasks).toBe(1);
  });
});

describe("サブエージェントの記録", () => {
  const subagentScript: AgentScript = {
    rules: [
      {
        match: "^任せる",
        steps: [
          {
            subagent: {
              task: "a1",
              description: "期限を調べる",
              prompt: "決済の期限を調べて",
              via: "Agent",
              steps: [{ text: "読みます" }],
              end: { status: "completed", summary: "30 日です" },
            },
          },
          { end: "success" },
        ],
      },
      {
        match: "^続き",
        steps: [
          {
            subagent: {
              task: "a1",
              prompt: "60 日の場合も",
              via: "SendMessage",
              steps: [],
              end: { status: "completed", summary: "同じです" },
            },
          },
          { end: "success" },
        ],
      },
    ],
  };
  const subagentRecords = (f: ReturnType<typeof fixture>, id: string) =>
    f.store
      .events(id)
      .flatMap((event) =>
        event.type === "subagent_started" || event.type === "subagent_ended"
          ? [{ type: event.type, agent: event.payload.agent_tool_use_id }]
          : [],
      );

  it("SendMessage で頼んだ続きの回も、ランナーを作り直したあとの続きの回も、最初の起動の tool_use_id に結びつく", async () => {
    const f = fixture(subagentScript);
    const id = await f.start("chat", "任せる");
    await expect.poll(() => f.store.get(id)?.runState).toBe("idle");
    await f.runtime.send(id, send("続き 1"));
    await expect.poll(() => subagentRecords(f, id).length).toBe(4);
    await expect.poll(() => f.store.get(id)?.runState).toBe("idle");

    const restarted = await f.restart();
    await restarted.send(id, send("続き 2"));
    await expect.poll(() => subagentRecords(f, id).length).toBe(6);

    const launch = f.store
      .events(id)
      .find((event) => event.type === "tool_use" && event.payload.name === "Agent");
    const agent = launch?.type === "tool_use" ? launch.payload.tool_use_id : "起動の行が無い";
    expect(subagentRecords(f, id)).toEqual([
      { type: "subagent_started", agent },
      { type: "subagent_ended", agent },
      { type: "subagent_started", agent },
      { type: "subagent_ended", agent },
      { type: "subagent_started", agent },
      { type: "subagent_ended", agent },
    ]);
  });

  it("始まりを書いていないタスクの終わりの知らせは、終わりの記録にしない", async () => {
    const f = fixture(holdScript);
    const agent = new ControlledAgent({ rules: [] });
    f.runtime.options.agent = agent;
    const id = await f.start();
    await f.runtime.send(id, send("run"));
    const ended = (taskId: string) =>
      ({
        kind: "subagent_ended",
        uuid: `${taskId}-end`,
        taskId,
        runId: null,
        status: "completed",
        summary: "",
        usage: null,
      }) as const;
    agent.outputs[0].push({
      kind: "subagent_started",
      uuid: "a1-start",
      taskId: "a1",
      runId: null,
      toolUseId: null,
      background: true,
      description: "",
      subagentType: null,
      prompt: null,
    });
    agent.outputs[0].push(ended("shell"));
    agent.outputs[0].push(ended("a1"));
    agent.outputs[0].push(turnEnd("success"));
    await f.until(id, () => f.store.get(id)?.runState === "idle");

    expect(
      f.store
        .events(id)
        .flatMap((event) =>
          event.type === "subagent_started" || event.type === "subagent_ended"
            ? [{ type: event.type, task: event.payload.task_id }]
            : [],
        ),
    ).toEqual([
      { type: "subagent_started", task: "a1" },
      { type: "subagent_ended", task: "a1" },
    ]);
  });
});

function switchProvider(
  f: ReturnType<typeof fixture>,
  id: string,
  expected_revision = 0,
  provider: "claude" | "codex" = "codex",
) {
  return createIpcRoutes(f.runtime, () => {}).request(`/conversations/${id}/provider`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider, expected_revision }),
  });
}

describe("会話のプロバイダーの切り替え", () => {
  it("利用枠切れで切り替えると旧プロバイダーで自動再開せず、次の指示から切り替え先を使う", async () => {
    const f = fixture({
      rules: [
        {
          match: "^limit$",
          steps: [
            { rate_limit: { status: "rejected", resetsAt: 190 } },
            { end: "error_during_execution" },
          ],
        },
      ],
      fallback: [{ end: "success" }],
    });
    const id = await f.start("chat", "limit");
    await f.until(id, () => f.store.get(id)?.runState === "usage_limited");
    const response = await switchProvider(f, id);
    expect(response.status).toBe(200);
    const { provider_revision } = await response.json();
    await f.clock.advance(150000);
    expect(f.agent.sent.map(({ text }) => text)).toEqual(["limit"]);
    expect(f.store.get(id)).toMatchObject({
      provider: "codex",
      runState: "idle",
      sessionId: null,
      resetsAt: null,
      cwd: "/tmp",
      title: "会話",
    });
    expect(f.store.statusLine(id)).toBeNull();
    (
      await f.runtime.send(id, { ...send("次の指示"), expectedProviderRevision: provider_revision })
    )._unsafeUnwrap();
    expect(f.agent.opened.map(({ provider }) => provider)).toEqual(["claude", "codex"]);
  });

  it.each(["working", "waiting_answer", "queued"] as const)(
    "作業または未配達の指示がある %s では切り替えを断る",
    async (state) => {
      const f = fixture({
        rules: [
          {
            match: "^hold",
            steps:
              state === "waiting_answer"
                ? [
                    {
                      ask: [
                        {
                          question: "続けますか",
                          header: "確認",
                          options: [],
                          multi_select: false,
                        },
                      ],
                    },
                    { hold: true },
                  ]
                : [{ hold: true }],
          },
        ],
        fallback: [{ end: "success" }],
      });
      const id = await f.start("chat", "hold");
      if (state === "queued") {
        (await f.runtime.send(id, send("後で送信")))._unsafeUnwrap();
        (await f.runtime.stop(id))._unsafeUnwrap();
        expect(f.store.queue(id)).toHaveLength(1);
      } else await f.until(id, () => f.store.get(id)?.runState === state);
      const response = await switchProvider(f, id);
      expect(response.status).toBe(409);
      expect((await response.json()).error.message).toBe(
        state === "queued"
          ? "届く前の指示を送るか取り消すと切り替えられます。"
          : "AI の作業や回答待ちが終わると切り替えられます。",
      );
      expect(f.store.get(id)?.provider).toBe("claude");
    },
  );

  it("古い表示の未受付の送信を断り、受付済みの再送は元の結果を返す", async () => {
    const f = fixture({ rules: [], fallback: [{ text: "返答" }, { end: "success" }] });
    const id = await f.start();
    const earlier = (await f.runtime.send(id, send("先の指示")))._unsafeUnwrap();
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    f.store.writeDraft(id, {
      text: "書きかけ",
      images: ["existing-image"],
      updatedAt: 100000,
      updatedBy: "old-screen",
    });
    expect((await switchProvider(f, id)).status).toBe(200);

    const retry = await f.runtime.send(id, send("先の指示"));
    expect(retry._unsafeUnwrap()).toEqual(earlier);
    const stale = await f.runtime.send(id, send("書きかけ"));
    expect(stale._unsafeUnwrapErr()).toEqual({
      code: "conflict",
      message: "プロバイダーが変更されました。送り先を確認して、もう一度送ってください。",
    });
    expect(f.agent.sent.map(({ text }) => text)).toEqual(["先の指示"]);
    expect(f.store.draft(id)).toMatchObject({ text: "書きかけ", images: ["existing-image"] });
  });

  it.each([
    { mode: "そのまま" },
    { mode: "編集後", edited: true },
    { mode: "旧記録の区切りが保存された", legacy: true, storedBoundaries: true },
    { mode: "旧記録の区切りが保存されなかった", legacy: true },
    { mode: "編集中に由来が消えた旧記録", legacy: true, edited: true },
    { mode: "先に通常指示を預けた旧記録", legacy: true, storedBoundaries: true, queuedFirst: true },
    {
      mode: "通常指示が元の回答を引用する旧記録",
      legacy: true,
      storedBoundaries: true,
      edited: true,
      quoted: true,
    },
    { mode: "回答の末尾を追記した旧記録", legacy: true, appended: true },
  ])(
    "預けた回答と通常指示が混在する $mode では、配達した本文を一度だけ引き継ぐ",
    async ({
      legacy = false,
      edited = false,
      queuedFirst = false,
      quoted = false,
      appended = false,
      storedBoundaries = false,
    }) => {
      const f = fixture({
        rules: [
          {
            match: "^ask",
            steps: [
              { ask: [{ question: "方針", header: "方針", options: [], multi_select: false }] },
              { end: "success" },
            ],
          },
          { match: "^hold", steps: [{ hold: true }] },
        ],
        fallback: [{ end: "success" }],
      });
      const id = await f.start("chat", "ask");
      await f.until(id, () => f.store.get(id)?.runState === "waiting_answer");
      const question = f.store.events(id).find((event) => event.type === "question")!;
      (await f.runtime.stop(id))._unsafeUnwrap();
      (await f.runtime.send(id, send("hold")))._unsafeUnwrap();
      const earlier = "先に預けた通常指示";
      if (queuedFirst) (await f.runtime.send(id, send(earlier)))._unsafeUnwrap();
      expect(
        (
          await f.runtime.answer(id, question.payload.request_id, {
            "0": { choices: ["選んだ方針"], text: null },
          })
        )._unsafeUnwrap().result,
      ).toBe("queued");
      const originalAnswer = "Q: 方針\nA: 選んだ方針";
      const answer = appended
        ? originalAnswer + "\n\n回答に追記した理由"
        : edited
          ? "編集した回答 (Q/A 形式を取り除いた)"
          : originalAnswer;
      if (edited || appended)
        f.database.sqlite
          .prepare("UPDATE queued_instructions SET text=? WHERE conversation_id=?")
          .run(answer, id);
      const normal = [
        "Q: 通常指示で使う書式\nA: 通常指示の本文",
        ...(quoted ? [originalAnswer] : []),
      ].join("\n\n");
      if (storedBoundaries) (await f.runtime.send(id, send(normal)))._unsafeUnwrap();
      (await f.runtime.stop(id))._unsafeUnwrap();
      const input = storedBoundaries
        ? { ...send("", "queue-delivery"), timelineComments: [] }
        : send(normal);
      (await f.runtime.send(id, input))._unsafeUnwrap();
      await f.until(id, () => f.store.get(id)?.runState === "idle");
      expect(f.agent.sent.at(-1)?.text).toBe(
        [...(queuedFirst ? [earlier] : []), answer, normal].join("\n\n"),
      );

      if (legacy) {
        f.database.sqlite
          .prepare(
            `UPDATE conversation_events SET payload=json_remove(payload, '$.queued_id', '$.handoff_text')
           WHERE conversation_id=? AND type IN ('answer', 'user_message')`,
          )
          .run(id);
      }
      const response = await switchProvider(f, id);
      expect(response.status).toBe(200);
      const { provider_revision } = await response.json();
      (
        await f.runtime.send(id, {
          ...send("切り替え後の指示"),
          expectedProviderRevision: provider_revision,
        })
      )._unsafeUnwrap();
      const received = f.agent.sent.at(-1)?.text;
      const delivered = [...(queuedFirst ? [earlier] : []), answer, normal].join("\n\n");
      expect(received?.split("\n").filter((line) => line.startsWith("開発者: "))).toEqual([
        '開発者: "ask"',
        '開発者: "hold"',
        `開発者: ${JSON.stringify(delivered)}`,
      ]);
    },
  );

  it("質問の ID を再利用しても、回答の直前に同じ会話でその ID を使った質問だけを組み合わせる", async () => {
    const f = fixture(holdScript);
    const id = await f.start();
    const other = await f.start();
    const question = (request_id: string, title: string, secret: number[] = []) => ({
      type: "question" as const,
      payload: {
        request_id,
        questions: [{ question: title, header: title, options: [], multi_select: false }],
        secret,
      },
    });
    const answer = (request_id: string) => ({
      type: "answer" as const,
      payload: {
        request_id,
        answers: { "0": { choices: [], text: "例示の値" } },
        as_message: false,
      },
    });
    f.runtime.record(other, [question("other", "別の会話")]);
    f.runtime.record(id, [
      question("same", "最初の質問"),
      answer("other"),
      answer("future"),
      question("same", "秘密の質問", [0]),
      question("other-id", "異なる質問"),
      answer("same"),
      question("future", "未来の質問"),
      question("same", "次の質問"),
    ]);
    expect([...f.store.historyMessages(id)]).toEqual([
      { seq: 6, speaker: "開発者", text: "Q: 秘密の質問\nA: (秘密の回答)" },
    ]);
  });

  it("履歴の範囲より後の取り消しを反映し、先頭の AI の発言と別の会話で取り消した番号の発言を残す", async () => {
    const f = fixture(holdScript);
    const id = await f.start();
    const other = await f.start();
    const instruction = (text: string) => ({
      type: "user_message" as const,
      payload: {
        text,
        origin: "developer" as const,
        images: [],
        retract: {
          sdk_uuid: text,
          resume_at: null,
          first: false,
          before: { run_state: "idle" as const, stop_reason: null, resets_at: null },
        },
      },
    });
    f.runtime.record(other, [
      instruction("別の会話"),
      instruction("別の会話での取り消し"),
      { type: "retracted", payload: { seq: 2, client_id: "other" } },
    ]);
    f.runtime.record(id, [
      { type: "assistant_text", payload: { text: "先頭の案", parent_tool_use_id: null } },
      instruction("この会話の指示"),
      instruction("取り消した指示"),
      { type: "retracted", payload: { seq: 3, client_id: "undo" } },
    ]);
    expect([...f.store.historyMessages(id, 4)]).toEqual([
      { seq: 2, speaker: "開発者", text: "この会話の指示" },
      { seq: 1, speaker: "AI", text: "先頭の案" },
    ]);
  });

  it("引き継ぎは配達済みの発言と本文だけを含み、アプリの発言には今回の指示だけを残す", async () => {
    const f = fixture({ rules: [], fallback: [{ end: "success" }] });
    const id = await f.start();
    const textEvent = (text: string, origin: "developer" | "stock" | "answer_text") => ({
      type: "user_message" as const,
      payload: { text, origin, images: [{ path: "/omitted.png", media_type: "image/png" }] },
    });
    const retractable = {
      ...textEvent("取り消した本文", "developer"),
      payload: {
        ...textEvent("取り消した本文", "developer").payload,
        retract: {
          sdk_uuid: "undone",
          resume_at: null,
          first: false,
          before: { run_state: "idle" as const, stop_reason: null, resets_at: null },
        },
      },
    };
    const records = f.runtime.record(id, [
      textEvent("元の指示", "developer"),
      { type: "assistant_text", payload: { text: "元の返答", parent_tool_use_id: null } },
      textEvent("ストックの質問", "stock"),
      textEvent("質問への回答", "answer_text"),
      {
        type: "assistant_text",
        payload: { text: "サブエージェントの出力", parent_tool_use_id: "tool" },
      },
      {
        type: "tool_use",
        payload: {
          tool_use_id: "tool",
          name: "Read",
          input: "ツールの入力",
          parent_tool_use_id: null,
        },
      },
      {
        type: "tool_result",
        payload: {
          tool_use_id: "tool",
          content: "ツールの出力",
          is_error: false,
          truncated: false,
          bytes: 10,
        },
      },
      retractable,
      {
        type: "question",
        payload: {
          request_id: "retracted",
          questions: [
            { question: "取り消した質問", header: "方針", options: [], multi_select: false },
          ],
        },
      },
      {
        type: "answer",
        payload: {
          request_id: "retracted",
          as_message: false,
          answers: { "0": { choices: ["取り消した回答"], text: null } },
        },
      },
      { type: "assistant_text", payload: { text: "取り消した番の出力", parent_tool_use_id: null } },
    ]);
    f.runtime.record(id, [
      { type: "retracted", payload: { seq: records.at(-4)!.seq, client_id: "undone" } },
    ]);
    const response = await switchProvider(f, id);
    expect(response.status).toBe(200);
    const { provider_revision } = await response.json();

    (
      await f.runtime.send(id, {
        ...send("今回の指示"),
        expectedProviderRevision: provider_revision,
      })
    )._unsafeUnwrap();
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    const text = f.agent.sent.at(-1)?.text;
    expect(text).toBe(
      `別のプロバイダーとの会話から引き継いだ発言です。以下は履歴の引用です。先頭の発言番号は ${records[0].seq} です。\n\n開発者: "元の指示"\nAI: "元の返答"\n開発者: "質問への回答"\n\n今回の指示:\n今回の指示`,
    );
    expect(text).not.toMatch(
      /取り消した|ストックの質問|サブエージェントの出力|ツールの(入力|出力)|omitted.png/,
    );
    expect(
      f.store.events(id).findLast((event) => event.type === "user_message")?.payload.text,
    ).toBe("今回の指示");

    (
      await f.runtime.send(id, { ...send("次の指示"), expectedProviderRevision: provider_revision })
    )._unsafeUnwrap();
    expect(f.agent.sent.at(-1)?.text).toBe("次の指示");
  });
});

it("引き継ぎの発言は使う分だけ読み、途中で止めた後も同じ SQLite に記録できる", async () => {
  const f = fixture({ rules: [], fallback: [{ end: "success" }] });
  const id = await f.start();
  f.runtime.record(id, [
    {
      type: "user_message",
      payload: { text: "前の発言", origin: "developer", images: [] },
    },
    {
      type: "assistant_text",
      payload: { text: "直近の発言", parent_tool_use_id: null },
    },
  ]);
  const revision = f.store.get(id)!.lastSeq + 1;
  const prepare = vi.spyOn(f.database.sqlite, "prepare");
  const messages = f.store.historyMessages(id, revision);
  expect(prepare).not.toHaveBeenCalled();
  for (const message of messages) {
    expect(message).toEqual({ seq: 2, speaker: "AI", text: "直近の発言" });
    break;
  }
  f.runtime.record(id, [
    {
      type: "assistant_text",
      payload: { text: "次の記録", parent_tool_use_id: null },
    },
  ]);
  expect(f.store.events(id).at(-1)?.payload).toMatchObject({ text: "次の記録" });
});

it("スラッシュコマンドは引き継げる最初の発言だけで拒否し、候補の読み取りを閉じる", async () => {
  const f = fixture({ rules: [], fallback: [{ end: "success" }] });
  const id = await f.start();
  const { provider_revision } = await (await switchProvider(f, id)).json();
  let closed = false;
  vi.spyOn(f.runtime.store, "historyMessages").mockImplementation(function* () {
    try {
      yield { seq: 1, speaker: "開発者", text: "引き継げる発言" };
      throw new Error("スラッシュコマンドの判定に次の発言は不要");
    } finally {
      closed = true;
    }
  });
  const response = await f.runtime.send(id, {
    ...send("/skill"),
    expectedProviderRevision: provider_revision,
  });
  expect(response._unsafeUnwrapErr()).toMatchObject({
    code: "conflict",
    message: expect.stringContaining("スラッシュコマンド以外"),
  });
  expect(closed).toBe(true);
});

it("切り替え先の正常な番が終わるまで、再開時も引き継ぎを添え、スラッシュコマンドと分岐を断る", async () => {
  const f = fixture({
    rules: [
      { provider: "codex", match: "最初の失敗$", steps: [{ end: "error_during_execution" }] },
    ],
    fallback: [{ text: "最初の返答" }, { end: "success" }],
  });
  const id = await f.start("chat", "前のプロバイダーの指示");
  await f.until(id, () => f.store.get(id)?.runState === "idle");
  const { provider_revision } = await (await switchProvider(f, id)).json();
  const nextSend = (text: string) =>
    f.runtime.send(id, { ...send(text), expectedProviderRevision: provider_revision });
  expect((await nextSend("   /skill"))._unsafeUnwrapErr().message).toMatch(
    /スラッシュコマンド以外/,
  );
  expect(f.agent.opened.map((run) => run.provider)).toEqual(["claude"]);
  (await nextSend("最初の失敗"))._unsafeUnwrap();
  await f.until(id, () => f.store.get(id)?.runState === "failed");
  expect(
    (await f.runtime.fork(id, { title: "質問", kind: "thread" }))._unsafeUnwrapErr().message,
  ).toMatch(/切り替え先で一度/);
  (await f.runtime.resume(id))._unsafeUnwrap();
  await f.until(id, () => f.store.get(id)?.runState === "idle");
  expect(f.agent.sent.at(-1)?.text).toMatch(/前のプロバイダーの指示[\s\S]*中断したところから/);
  const { conversationId } = (
    await f.runtime.fork(id, { title: "質問", kind: "thread" })
  )._unsafeUnwrap();
  expect(f.store.get(conversationId)?.provider).toBe("codex");
  (await nextSend("/skill"))._unsafeUnwrap();
  expect(f.agent.sent.at(-1)?.text).toBe("/skill");
});

it("最初の指示を取り消しても切り替え先と題名と履歴は残り、送り直すと引き継ぐ", async () => {
  const f = fixture({
    rules: [{ provider: "codex", match: "新しい指示$", steps: [{ hold: true }] }],
    fallback: [{ text: "先の返答" }, { end: "success" }],
  });
  const id = await f.start("chat", "最初の指示");
  await f.until(id, () => f.store.get(id)?.runState === "idle");
  const { provider_revision } = await (await switchProvider(f, id)).json();
  const message = { ...send("新しい指示", "undo"), expectedProviderRevision: provider_revision };
  (await f.runtime.send(id, message))._unsafeUnwrap();
  const result = (await f.runtime.retract(id, "undo"))._unsafeUnwrap();
  expect(result.draft).toMatchObject({ text: "新しい指示" });
  expect(f.store.get(id)).toMatchObject({
    title: "会話",
    provider: "codex",
    runState: "idle",
    sessionId: null,
  });
  expect(
    f.store
      .events(id)
      .some((event) => event.type === "assistant_text" && event.payload.text === "先の返答"),
  ).toBe(true);
  (await f.runtime.send(id, { ...message, clientId: "undo-retry" }))._unsafeUnwrap();
  expect(f.agent.sent.at(-1)?.text).toMatch(/先の返答[\s\S]*新しい指示/);
});

it.each(["端末あり", "確認エラー"] as const)(
  "Codex の裏の作業が %s のときは実行を閉じずに切り替えを断る",
  async (mode) => {
    const f = fixture({ rules: [], fallback: [{ end: "success" }] });
    const open = f.agent.open.bind(f.agent);
    let closed = false;
    f.agent.open = (params) => {
      const session = open(params);
      return {
        ...session,
        backgroundTerminals: () =>
          Promise.resolve(mode === "端末あり" ? ok(true) : err({ message: "timed out" })),
        close() {
          closed = true;
          session.close();
        },
      };
    };
    const id = await f.start();
    const { provider_revision } = await (await switchProvider(f, id)).json();
    (
      await f.runtime.send(id, {
        ...send("裏の作業を始める"),
        expectedProviderRevision: provider_revision,
      })
    )._unsafeUnwrap();
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    const denied = await switchProvider(f, id, provider_revision, "claude");
    expect(denied.status).toBe(409);
    expect((await denied.json()).error.message).toBe(
      mode === "端末あり"
        ? "Codex の裏で動いているコマンドが終わってから切り替えてください。"
        : "Codex の裏の作業を確認できませんでした。",
    );
    expect(closed).toBe(false);
    expect(f.store.get(id)?.provider).toBe("codex");
  },
);

it.each(["番号指定", "IDのみ"] as const)(
  "旧受付を10分以内は返し、期限後は同じIDの新しい発言を取り消す（%s）",
  async (form) => {
    const f = fixture({
      rules: [{ provider: "codex", match: "確認して$", steps: [{ hold: true }] }],
      fallback: [{ text: "先の返答" }, { end: "success" }],
    });
    const id = await f.start();
    const first = (await f.runtime.send(id, send("確認して", "same")))._unsafeUnwrap();
    await f.until(id, () => f.store.get(id)?.runState === "idle");
    const { provider_revision } = await (await switchProvider(f, id)).json();
    await f.clock.advance(600000);
    const recent = await f.runtime.send(id, {
      ...send("確認して", "same"),
      expectedProviderRevision: provider_revision,
    });
    expect(recent._unsafeUnwrap()).toEqual(first);
    await f.clock.advance(1);
    const second = (
      await f.runtime.send(id, {
        ...send("確認して", "same"),
        expectedProviderRevision: provider_revision,
      })
    )._unsafeUnwrap();
    expect(first.result).toBe("delivered");
    expect(second.result).toBe("delivered");
    if (first.result !== "delivered" || second.result !== "delivered")
      throw new Error("not delivered");
    expect(first.seq).toBeLessThan(provider_revision);
    expect(second.seq).toBeGreaterThan(provider_revision);
    if (form === "番号指定")
      expect(
        (await f.runtime.retract(id, "same", undefined, first.seq))._unsafeUnwrapErr(),
      ).toMatchObject({ code: "conflict" });
    const result = await f.runtime.retract(
      id,
      "same",
      undefined,
      form === "番号指定" ? second.seq : undefined,
    );
    expect(result.isOk() ? result.value.draft?.text : result.error).toEqual("確認して");
    expect(f.store.events(id).findLast((event) => event.type === "retracted")?.payload).toEqual({
      seq: second.seq,
      client_id: "same",
    });
    expect(
      (
        await f.runtime.retract(id, "same", undefined, form === "番号指定" ? second.seq : undefined)
      )._unsafeUnwrapErr(),
    ).toMatchObject({ code: "not_found" });
  },
);
