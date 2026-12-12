import { historyInstructions } from "../../../../runner/modules/conversation/domain/history-instructions";
import { timelineInstructions } from "../../../../runner/modules/conversation/domain/timeline-instructions";
import { getRequestListener } from "@hono/node-server";
import { harnessInstructions } from "../../../../runner/modules/settings/domain/harness-instructions";
import { Hono } from "hono";
import { createServer } from "node:http";
import { createWorktreeActivity } from "../../../../shared/workspace/sqlite-worktree-activity";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type {
  ConversationSnapshot,
  ConversationEventsPage,
  ConversationQueueItem,
} from "../../../../shared/conversation/api";
import { afterAll, afterEach, expect, it, vi } from "vite-plus/test";
import { join } from "node:path";
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { err, ok } from "neverthrow";
import { issueInstructions } from "../../../../runner/modules/issue/domain/issue-instructions";
import { questionGuidance } from "../../../../runner/modules/recap/domain/question-guidance";
import { stageInstructions } from "../../../../runner/modules/conversation/domain/stage-instructions";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import type { AgentScript } from "../../../../shared/agent-script";
import type {
  AgentOutput,
  AgentSession,
  OpenParams,
} from "../../../../runner/modules/conversation/domain/agent-port";
import type { Clock } from "../../../../runner/modules/conversation/domain/clock";
import { ProviderRouter } from "../../../../runner/modules/conversation/adapter/provider-router";
import { ScriptedAgent } from "../../../../runner/modules/conversation/adapter/scripted-agent";
import { registerHistoryTools } from "../../../../runner/modules/conversation/adapter/history-tools";
import { startRunnerApp } from "../../../../runner/app";
import { createApp } from "../../../app";
import { RunnerLink, runnerUnavailable } from "../../../runner-link";
import { WsHub } from "../../../ws-hub";
import { incomingWith } from "../../identity/test-support";
import { createConversationDependencies } from "./dependencies";
import { createConversationRepository } from "./repository";
import { testEnvironment } from "../../../../test/directories";

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
class RecordingAgent extends ScriptedAgent {
  messages: { text: string; images: { data: Buffer; mediaType: string }[]; uuid?: string }[] = [];
  closedSessions: string[] = [];
  beforeInterrupt?: () => Promise<void>;
  beforeOutputEnd?: () => Promise<void>;
  beforeTurnEnd?: () => Promise<void>;
  beforeOutput?: (output: AgentOutput) => Promise<void> | undefined;
  beforeSend?: (params: OpenParams) => void;
  override open(params: OpenParams): AgentSession {
    const index = this.opened.length;
    const session = super.open(params);
    const finishOutput = () => this.beforeOutputEnd?.();
    const beforeTurnEnd = () => this.beforeTurnEnd?.();
    const beforeOutput = (output: AgentOutput) => this.beforeOutput?.(output);
    return {
      ...session,
      output: {
        async *[Symbol.asyncIterator]() {
          for await (const output of session.output) {
            if (output.kind === "turn_end") await beforeTurnEnd();
            const ready = beforeOutput(output);
            if (ready) await ready;
            yield output;
          }
          if (index === 0) await finishOutput();
        },
      },
      send: (message) => {
        this.beforeSend?.(params);
        this.messages.push(message);
        session.send(message);
      },
      close: () => {
        this.closedSessions.push(params.sessionId);
        session.close();
      },
      interrupt: async () => {
        await this.beforeInterrupt?.();
        await session.interrupt();
      },
      commands: async () => [{ name: "dev-spec", description: "設計ループ。手順を進める" }],
    };
  }
}
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII=",
  "base64",
);
class RunnerClock implements Clock {
  time = 1000;
  private timers = new Map<symbol, { at: number; callback: () => void | Promise<void> }>();
  now = () => this.time;
  setTimeout(callback: () => void | Promise<void>, ms: number): () => void {
    const id = Symbol();
    this.timers.set(id, { at: this.time + ms, callback });
    return () => this.timers.delete(id);
  }
  async advance(ms: number): Promise<void> {
    const until = this.time + ms;
    for (;;) {
      const next = [...this.timers].sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next || next[1].at > until) break;
      const [id, timer] = next;
      this.time = timer.at;
      this.timers.delete(id);
      await timer.callback();
    }
    this.time = until;
  }
}
async function fixture(
  script: AgentScript = { rules: [], fallback: [{ text: "受け取りました" }, { hold: true }] },
  ipcClock?: RunnerClock,
  codexAgent?: ScriptedAgent,
) {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  database.sqlite
    .prepare("INSERT INTO projects (id,name,path,default_branch) VALUES ('p','project',?,'main')")
    .run(home);
  const scriptPath = join(home, "agent.json");
  writeFileSync(scriptPath, JSON.stringify(script));
  const environment = testEnvironment(home, {
    SUKUNA_AGENT: "fake",
    SUKUNA_AGENT_SCRIPT: scriptPath,
  });
  const agent = new RecordingAgent(script);
  const runAgent = codexAgent ? new ProviderRouter(agent, codexAgent) : agent;
  const clock = new RunnerClock();
  let uuids = 0;
  const uuid = () => `uuid-${++uuids}`;
  let runner = await startRunnerApp({
    database,
    agent: runAgent,
    environment,
    clock,
    uuid,
    log: () => {},
  });
  const hub = new WsHub(database.sqlite);
  const notices: unknown[] = [];
  const link = new RunnerLink({
    socket: environment.socket,
    clock: ipcClock,
    now: ipcClock?.now,
    log: () => {},
    notice: (notice) => {
      notices.push(notice);
      hub.notice(notice);
    },
    connection: () => {},
  });
  const deps = createConversationDependencies({
    sqlite: database.sqlite,
    home,
    runner: link,
    id: (() => {
      let n = 0;
      return () => `01J0000000000000000000${String(++n).padStart(5, "0")}`;
    })(),
    now: clock.now,
    changed: (id, parts) => hub.notice({ kind: "conversation_parts", conversation_id: id, parts }),
    reopened: (ids) =>
      ids.forEach((id) =>
        hub.notice({ kind: "conversation_parts", conversation_id: id, parts: [] }),
      ),
  });
  const app = createApp({
    build: "test",
    conversations: deps,
  });
  const request = async <T = unknown>(path: string, method = "GET", input?: unknown) => {
    const response = await app.request(
      `/api${path}`,
      {
        method,
        ...(input === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(input) }),
      },
      incomingWith("127.0.0.1", 1),
    );
    return {
      status: response.status,
      body: (response.status === 204 ? null : await response.json()) as T,
    };
  };
  const start = async () => {
    const response = await request("/conversations", "POST", {
      projectId: "p",
      workspace: { kind: "project" },
    });
    expect(response.status).toBe(201);
    return (response.body as { conversation: { id: string } }).conversation.id;
  };
  const send = (
    id: string,
    text: string,
    clientMessageId = text,
    mode = "send",
    images: string[] = [],
  ) =>
    request<{ result: "delivered" | "queued"; queueItem: ConversationQueueItem | null }>(
      `/conversations/${id}/messages`,
      "POST",
      { text, images, clientMessageId, mode },
    );
  const upload = async (id: string, data = png, mediaType = "image/png") => {
    const response = await app.request(
      `/api/conversations/${id}/images`,
      { method: "POST", headers: { "content-type": mediaType }, body: data },
      incomingWith("127.0.0.1", 1),
    );
    return {
      status: response.status,
      body: (await response.json()) as { image: { id: string; mediaType: string; bytes: number } },
    };
  };
  cleanups.push(async () => {
    link.stop();
    await runner.shutdown();
    database.close();
    removeTempHome(home);
  });
  return {
    app,
    home,
    database,
    agent,
    clock,
    hub,
    link,
    notices,
    request,
    snapshot: (id: string) => request<ConversationSnapshot>(`/conversations/${id}`),
    resume: (id: string) => request(`/conversations/${id}/resume`, "POST"),
    start,
    send,
    upload,
    deps,
    runner: () => runner,
    restart: async () => {
      await runner.shutdown();
      runner = await startRunnerApp({
        database,
        agent: runAgent,
        environment,
        clock,
        uuid,
        log: () => {},
      });
    },
  };
}
const delivered = { status: 202, body: { result: "delivered", queueItem: null } };
const invalid = {
  status: 400,
  body: { error: { code: "invalid_input", message: "入力を確認してください。" } },
};
async function settled(f: Awaited<ReturnType<typeof fixture>>, id: string, state: string) {
  await expect.poll(() => f.runner().runtime.store.get(id)?.runState).toBe(state);
}

it("会話の状態に、番の終わりまでに集めたステータスラインの値とセッションの識別子を返す", async () => {
  const f = await fixture({
    session: {
      model: "claude-opus-5-5",
      modelDisplayName: "Opus 5.5",
      thinking: true,
      fast: false,
    },
    rules: [],
    fallback: [
      { text: "受け取りました" },
      {
        end: "success",
        values: {
          apiDurationMs: 397_000,
          costUsd: 3.57,
          contextTokens: 152_000,
          contextWindow: 1_000_000,
          effort: "high",
        },
      },
    ],
  });
  const id = await f.start();
  expect(await f.send(id, "始めて")).toEqual(delivered);
  await settled(f, id, "idle");
  const sessionId = f.runner().runtime.store.get(id)?.sessionId;
  expect({
    sessionId: typeof sessionId,
    statusLine: (await f.snapshot(id)).body.statusLine,
  }).toEqual({
    sessionId: "string",
    statusLine: {
      model: "Opus 5.5",
      effort: "high",
      thinking: true,
      fast: false,
      apiDurationMs: 397_000,
      costUsd: 3.57,
      contextPercent: 15.2,
      sessionId,
    },
  });
});

const resumeText = "中断したところから続けてください。";
const resumeAccepted = { status: 202, body: { runState: "working" } };
const resumeConflict = {
  status: 409,
  body: {
    error: { code: "conflict", message: "会話の状態が変わりました。もう一度操作してください。" },
  },
};
const rateLimit = [
  { rate_limit: { status: "rejected", resetsAt: 123 } },
  { end: "error_during_execution" },
] satisfies AgentScript["rules"][number]["steps"];

function limitAfterResume(resetsAt: number | null): AgentScript {
  return {
    rules: [
      {
        match: "^失敗$",
        steps: [{ end: "error_during_execution", terminal_reason: "api_error" }],
      },
      {
        match: `^${resumeText}$`,
        steps: [
          { rate_limit: { status: "rejected", resetsAt } },
          { end: "error_during_execution" },
        ],
      },
    ],
  };
}

function executionSettings(params: OpenParams) {
  return {
    sessionId: params.sessionId,
    resume: params.resume,
    cwd: params.cwd,
    model: params.model,
    permissionMode: params.permissionMode,
    instructions: params.appendSystemPrompt,
    tools: params.appTools.map(({ name, description, alwaysLoad }) => ({
      name,
      description,
      alwaysLoad,
    })),
  };
}

it.each([
  {
    reason: "api_error",
    runState: "failed",
    resetsAt: null,
    steps: [{ end: "error_during_execution", terminal_reason: "api_error" }],
  },
  { reason: "usage_limit", runState: "usage_limited", resetsAt: 123000, steps: rateLimit },
] satisfies {
  reason: string;
  runState: string;
  resetsAt: number | null;
  steps: AgentScript["rules"][number]["steps"];
}[])(
  "$reason を取得し、公開APIから保存済みセッションで再開の文だけを届ける",
  async ({ reason, runState, resetsAt, steps }) => {
    const f = await fixture({
      rules: [{ match: "^最初の指示$", steps }],
      fallback: [{ hold: true }],
    });
    f.database.sqlite
      .prepare("UPDATE projects SET model='sonnet', permission_mode='acceptEdits' WHERE id='p'")
      .run();
    const id = await f.start();
    expect(await f.send(id, "最初の指示")).toEqual(delivered);
    await settled(f, id, runState);
    const stopped = await f.snapshot(id);
    const first = executionSettings(f.agent.opened[0]!);
    expect({
      status: stopped.status,
      runState: stopped.body.conversation.runState,
      stopReason: stopped.body.conversation.stopReason,
      resetsAt: stopped.body.conversation.resetsAt,
      settings: {
        cwd: first.cwd,
        model: first.model,
        permissionMode: first.permissionMode,
        instructions: first.instructions,
        tools: first.tools.map((tool) => tool.name),
      },
    }).toEqual({
      status: 200,
      runState,
      stopReason: reason,
      resetsAt,
      settings: {
        cwd: f.home,
        model: "sonnet",
        permissionMode: "acceptEdits",
        instructions: `${issueInstructions(null)}\n\n${questionGuidance({ kind: "chat" })}\n\n${stageInstructions({ kind: "chat" })}\n\n${timelineInstructions("claude")}\n\n${historyInstructions}\n\n${harnessInstructions(null)}`,
        tools: [
          "issue_get",
          "issue_list",
          "issue_create",
          "issue_update",
          "issue_comment",
          "report_conversation_stage",
          "ask_developer",
          "timeline_tasks",
          "timeline_read",
          "history_search",
          "history_read",
        ],
      },
    });
    await f.restart();

    expect(await f.resume(id)).toEqual(resumeAccepted);
    expect(f.agent.opened.map(executionSettings)).toEqual([first, { ...first, resume: true }]);
    expect(f.agent.sent).toEqual([
      { sessionId: first.sessionId, text: "最初の指示" },
      { sessionId: first.sessionId, text: resumeText },
    ]);
    const history = await f.request<ConversationEventsPage>(`/conversations/${id}/events`);
    expect(history.body.events.slice(-2).map(({ type, payload }) => ({ type, payload }))).toEqual([
      { type: "resumed", payload: { by: "developer" } },
      {
        type: "user_message",
        payload: {
          text: resumeText,
          images: [],
          origin: "resume",
          client_ids: [],
          queued_ids: [],
          client_receipts: [],
        },
      },
    ]);
    const current = (await f.snapshot(id)).body.conversation;
    expect({
      state: current.runState,
      reason: current.stopReason,
      resetsAt: current.resetsAt,
    }).toEqual({
      state: "working",
      reason: null,
      resetsAt: null,
    });
  },
);

it("利用枠が戻る1分後に復旧したタイマーが、元の実行設定で再開する", async () => {
  const f = await fixture({
    rules: [{ match: "^利用枠切れ$", steps: rateLimit }],
    fallback: [{ hold: true }],
  });
  f.database.sqlite
    .prepare("UPDATE projects SET model='opus', permission_mode='plan' WHERE id='p'")
    .run();
  const id = await f.start();
  expect(await f.send(id, "利用枠切れ")).toEqual(delivered);
  await settled(f, id, "usage_limited");
  const first = executionSettings(f.agent.opened[0]!);
  await f.restart();

  await f.clock.advance(183000 - f.clock.now() - 1);
  const early = await f.snapshot(id);
  expect({
    state: early.body.conversation.runState,
    resetsAt: early.body.conversation.resetsAt,
    sent: f.agent.sent,
  }).toEqual({
    state: "usage_limited",
    resetsAt: 123000,
    sent: [{ sessionId: first.sessionId, text: "利用枠切れ" }],
  });
  await f.clock.advance(1);

  const current = await f.snapshot(id);
  const history = await f.request<ConversationEventsPage>(`/conversations/${id}/events`);
  expect({
    state: current.body.conversation.runState,
    reason: current.body.conversation.stopReason,
    sent: f.agent.sent,
    opened: f.agent.opened.map(executionSettings),
    resumes: history.body.events
      .filter((event) => event.type === "resumed")
      .map((event) => event.payload),
  }).toEqual({
    state: "working",
    reason: null,
    sent: [
      { sessionId: first.sessionId, text: "利用枠切れ" },
      { sessionId: first.sessionId, text: resumeText },
    ],
    opened: [first, { ...first, resume: true }],
    resumes: [{ by: "usage_limit" }],
  });
});

it.each([
  { beforeReopen: true, resetsAt: 123, deadline: 183000 },
  { beforeReopen: true, resetsAt: null, deadline: 901000 },
  { beforeReopen: false, resetsAt: 123, deadline: 183000 },
])(
  "閉じた会話を再開した番が利用枠切れになったら時刻 $deadline に一度だけ再開する（開き直し前=$beforeReopen）",
  async ({ beforeReopen, resetsAt, deadline }) => {
    const f = await fixture(limitAfterResume(resetsAt));
    const id = await f.start();
    expect(await f.send(id, "失敗")).toEqual(delivered);
    await settled(f, id, "failed");
    f.database.sqlite.prepare("UPDATE conversations SET closed_at=50 WHERE id=?").run(id);
    const endManual = deferred();
    const endAutomatic = deferred();
    f.agent.beforeTurnEnd = () =>
      f.agent.messages.length === 2
        ? beforeReopen
          ? Promise.resolve()
          : endManual.promise
        : endAutomatic.promise;
    const closedAtWhenStopped: (number | null | undefined)[] = [];
    f.runner().runtime.subscribe((signal) => {
      if (
        signal.type === "stopped" &&
        signal.conversationId === id &&
        signal.reason === "usage_limit"
      )
        closedAtWhenStopped.push(f.runner().runtime.store.get(id)?.closedAt);
    });
    try {
      expect(await f.resume(id)).toEqual(resumeAccepted);
      endManual.resolve();
      await settled(f, id, "usage_limited");
      expect(closedAtWhenStopped).toEqual([beforeReopen ? 50 : null]);
      await f.clock.advance(deadline - f.clock.now() - 1);
      const stopped = (await f.snapshot(id)).body.conversation;
      expect({
        state: stopped.runState,
        reason: stopped.stopReason,
        resetsAt: stopped.resetsAt,
        closedAt: stopped.closedAt,
        sent: f.agent.messages.map(({ text }) => text),
      }).toEqual({
        state: "usage_limited",
        reason: "usage_limit",
        resetsAt: resetsAt === null ? null : resetsAt * 1000,
        closedAt: null,
        sent: ["失敗", resumeText],
      });
      await f.clock.advance(1);
      const active = (await f.snapshot(id)).body.conversation;
      const history = (await f.request<ConversationEventsPage>(`/conversations/${id}/events`)).body
        .events;
      expect({
        state: active.runState,
        closedAt: active.closedAt,
        sent: f.agent.messages.map(({ text }) => text),
        resumed: history.filter(({ type }) => type === "resumed").map(({ payload }) => payload),
      }).toEqual({
        state: "working",
        closedAt: null,
        sent: ["失敗", resumeText, resumeText],
        resumed: [{ by: "developer" }, { by: "usage_limit" }],
      });
    } finally {
      endManual.resolve();
      endAutomatic.resolve();
    }
  },
);

it.each(["期限内に開き直す", "応答が失われて待機を打ち切る"] as const)(
  "利用枠の戻りを既に過ぎた番で%s場合、閉じている間は再開しない",
  async (scenario) => {
    const f = await fixture(limitAfterResume(123));
    f.clock.time = 183001;
    const id = await f.start();
    expect(await f.send(id, "失敗")).toEqual(delivered);
    await settled(f, id, "failed");
    f.database.sqlite.prepare("UPDATE conversations SET closed_at=50 WHERE id=?").run(id);
    const allowResponse = deferred();
    const responseReady = deferred();
    f.deps.runner = {
      call: async (method, path, input) => {
        const result = await f.link.call(method, path, input);
        if (method !== "POST" || path !== `/conversations/${id}/resume`) return result;
        responseReady.resolve();
        await allowResponse.promise;
        return scenario === "期限内に開き直す" ? result : err(runnerUnavailable);
      },
    };
    const automaticEnd = deferred();
    f.agent.beforeTurnEnd = () =>
      f.agent.messages.length === 2 ? Promise.resolve() : automaticEnd.promise;
    try {
      const manual = f.resume(id);
      await responseReady.promise;
      await settled(f, id, "usage_limited");
      await f.clock.advance(0);
      expect({
        closedAt: (await f.snapshot(id)).body.conversation.closedAt,
        messages: f.agent.messages.map(({ text }) => text),
      }).toEqual({ closedAt: 50, messages: ["失敗", resumeText] });
      allowResponse.resolve();
      if (scenario === "期限内に開き直す") {
        expect(await manual).toEqual(resumeAccepted);
        await f.clock.advance(1000);
        expect({
          closedAt: (await f.snapshot(id)).body.conversation.closedAt,
          messages: f.agent.messages.map(({ text }) => text),
        }).toEqual({ closedAt: null, messages: ["失敗", resumeText, resumeText] });
      } else {
        expect(await manual).toEqual({ status: 503, body: { error: runnerUnavailable } });
        await f.clock.advance(15_000);
        expect((await f.snapshot(id)).body.conversation.closedAt).toBe(50);
        f.database.sqlite.prepare("UPDATE conversations SET closed_at=NULL WHERE id=?").run(id);
        await f.clock.advance(1000);
        expect({
          state: (await f.snapshot(id)).body.conversation.runState,
          messages: f.agent.messages.map(({ text }) => text),
        }).toEqual({ state: "usage_limited", messages: ["失敗", resumeText] });
      }
    } finally {
      allowResponse.resolve();
      automaticEnd.resolve();
    }
  },
);

it("正常に開き直したあとでも再度閉じた利用枠停止は自動再開しない", async () => {
  const f = await fixture(limitAfterResume(123));
  const id = await f.start();
  expect(await f.send(id, "失敗")).toEqual(delivered);
  await settled(f, id, "failed");
  f.database.sqlite.prepare("UPDATE conversations SET closed_at=50 WHERE id=?").run(id);
  expect(await f.resume(id)).toEqual(resumeAccepted);
  await settled(f, id, "usage_limited");
  expect((await f.snapshot(id)).body.conversation.closedAt).toBeNull();
  const released = await f.link.call("POST", `/conversations/${id}/release`);
  expect(released._unsafeUnwrap()).toEqual({ status: 200, body: { run_state: "usage_limited" } });
  f.database.sqlite.prepare("UPDATE conversations SET closed_at=51 WHERE id=?").run(id);

  await f.clock.advance(183000 - f.clock.now());
  const stopped = (await f.snapshot(id)).body.conversation;
  expect({
    state: stopped.runState,
    reason: stopped.stopReason,
    closedAt: stopped.closedAt,
    messages: f.agent.messages.map(({ text }) => text),
  }).toEqual({
    state: "usage_limited",
    reason: "usage_limit",
    closedAt: 51,
    messages: ["失敗", resumeText],
  });
});

it("作業中のランナーの再起動で履歴を保ち、指示が届いた時点で作業を再開する", async () => {
  const f = await fixture();
  const id = await f.start();
  expect(await f.send(id, "初回の指示")).toEqual(delivered);
  await settled(f, id, "working");
  const before = await f.request<ConversationEventsPage>(`/conversations/${id}/events`);
  const first = executionSettings(f.agent.opened[0]!);
  await f.restart();
  const stopped = await f.snapshot(id);
  const history = await f.request<ConversationEventsPage>(`/conversations/${id}/events`);
  expect({
    state: stopped.body.conversation.runState,
    reason: stopped.body.conversation.stopReason,
    events: history.body.events,
    sent: f.agent.sent,
  }).toEqual({
    state: "stopped",
    reason: "restarted",
    events: [
      ...before.body.events,
      {
        type: "stopped",
        payload: { reason: "restarted", previous_run_state: "working" },
        seq: before.body.lastSeq + 1,
        createdAt: f.clock.now(),
      },
    ],
    sent: [{ sessionId: first.sessionId, text: "初回の指示" }],
  });
  expect(await f.send(id, "続きの指示")).toEqual(delivered);
  expect({
    state: (await f.snapshot(id)).body.conversation.runState,
    sent: f.agent.sent,
    opened: f.agent.opened.map(executionSettings),
  }).toEqual({
    state: "working",
    sent: [
      { sessionId: first.sessionId, text: "初回の指示" },
      { sessionId: first.sessionId, text: "続きの指示" },
    ],
    opened: [first, { ...first, resume: true }],
  });
});

it("待機中の会話は再開できず、通常の指示を送ると作業を始める", async () => {
  const f = await fixture();
  const id = await f.start();
  expect(await f.resume(id)).toEqual(resumeConflict);
  expect((await f.request<ConversationEventsPage>(`/conversations/${id}/events`)).body).toEqual({
    events: [],
    lastSeq: 0,
    hasMore: false,
  });
  expect(await f.send(id, "許可された指示")).toEqual(delivered);
  expect(f.agent.messages).toEqual([{ text: "許可された指示", images: [], uuid: "uuid-1" }]);
});

it("閉じた失敗会話の再開はflowに断られた間は閉じたまま、受理された後だけ開く", async () => {
  const f = await fixture({
    rules: [{ match: "^失敗する指示$", steps: [{ end: "error_during_execution" }] }],
    fallback: [{ hold: true }],
  });
  const id = await f.start();
  f.database.sqlite
    .prepare(
      "INSERT INTO issues (id,project_id,number,title,state,created_at,updated_at) VALUES ('i','p',1,'設計する','design_review',1,1)",
    )
    .run();
  f.database.sqlite
    .prepare("UPDATE conversations SET kind='design', issue_id='i' WHERE id=?")
    .run(id);
  expect(await f.send(id, "失敗する指示")).toEqual(delivered);
  await settled(f, id, "failed");
  f.database.sqlite.prepare("UPDATE conversations SET closed_at=50 WHERE id=?").run(id);
  const inspections: unknown[] = [];
  let refusal: { code: "conflict" | "worktree_failed"; message: string } | null = null;
  f.runner().runtime.runOptions.registerDeliveryGuard((conversation, input) => {
    inspections.push({
      id: conversation.id,
      issueId: conversation.issueId,
      closedAt: conversation.closedAt,
      input,
    });
    return refusal ? err(refusal) : ok(undefined);
  });
  const before = await f.snapshot(id);
  refusal = { code: "conflict", message: "この issue はいま実装の会話で進んでいます" };
  expect(await f.resume(id)).toEqual({
    status: 409,
    body: { error: refusal },
  });
  expect(await f.snapshot(id)).toEqual(before);
  refusal = { code: "worktree_failed", message: "設計の worktree を作り直せませんでした。" };
  expect(await f.resume(id)).toEqual({
    status: 500,
    body: { error: refusal },
  });
  expect(await f.snapshot(id)).toEqual(before);
  expect(f.agent.messages).toEqual([{ text: "失敗する指示", images: [] }]);

  refusal = null;
  const closedAtWhenSent: (number | null | undefined)[] = [];
  f.agent.beforeSend = () => closedAtWhenSent.push(f.runner().runtime.store.get(id)?.closedAt);
  expect(await f.resume(id)).toEqual(resumeAccepted);
  expect({
    closedAtWhenSent,
    current: (await f.snapshot(id)).body.conversation.closedAt,
    inspections,
    sent: f.agent.messages,
  }).toEqual({
    closedAtWhenSent: [50],
    current: null,
    inspections: Array.from({ length: 3 }, () => ({
      id,
      issueId: "i",
      closedAt: 50,
      input: { text: resumeText, images: [], origin: "resume" },
    })),
    sent: [
      { text: "失敗する指示", images: [] },
      { text: resumeText, images: [] },
    ],
  });
});

it.each(["開き直し前に成功", "開き直し後に成功", "失敗"] as const)(
  "閉じた会話の再開が%sした後は、正常終了した番からだけ預けた指示と画像が届く",
  async (order) => {
    const failed = order === "失敗";
    const f = await fixture({
      rules: [
        {
          match: "^初回$",
          steps: [{ end: "error_during_execution", terminal_reason: "api_error" }],
        },
        {
          match: `^${resumeText}$`,
          steps: [
            failed
              ? { end: "error_during_execution", terminal_reason: "api_error" }
              : { end: "success" },
          ],
        },
      ],
      fallback: [{ hold: true }],
    });
    const id = await f.start();
    const initialEnd = deferred();
    let queued: ConversationQueueItem | null = null;
    f.agent.beforeTurnEnd = () => initialEnd.promise;
    try {
      expect(await f.send(id, "初回")).toEqual(delivered);
      const imageId = (await f.upload(id)).body.image.id;
      const response = await f.send(id, "預けた指示", "queued-image", "send", [imageId]);
      expect(response.body.result).toBe("queued");
      queued = response.body.queueItem;
    } finally {
      initialEnd.resolve();
    }
    await settled(f, id, "failed");
    f.database.sqlite.prepare("UPDATE conversations SET closed_at=50 WHERE id=?").run(id);
    const successfulEnd = deferred();
    f.agent.beforeTurnEnd = order === "開き直し後に成功" ? () => successfulEnd.promise : undefined;
    const closedAtEnd: (number | null | undefined)[] = [];
    f.runner().runtime.subscribe((signal) => {
      if (
        signal.type === "turnEnded" &&
        signal.conversationId === id &&
        signal.subtype === (failed ? "error_during_execution" : "success")
      )
        closedAtEnd.push(f.runner().runtime.store.get(id)?.closedAt);
    });
    try {
      expect(await f.resume(id)).toEqual(resumeAccepted);
    } finally {
      successfulEnd.resolve();
    }
    await expect.poll(() => closedAtEnd).toEqual([order === "開き直し後に成功" ? null : 50]);
    await f.runner().runtime.serial(id, async () => ok(undefined));
    const after = (await f.snapshot(id)).body;
    expect({
      state: after.conversation.runState,
      closedAt: after.conversation.closedAt,
      queue: after.queue,
      messages: f.agent.messages,
    }).toEqual({
      state: failed ? "failed" : "working",
      closedAt: null,
      queue: failed ? [queued] : [],
      messages: [
        { text: "初回", images: [], uuid: "uuid-1" },
        { text: resumeText, images: [] },
        ...(failed
          ? []
          : [{ text: "預けた指示", images: [{ data: png, mediaType: "image/png" }] }]),
      ],
    });
  },
);

it("明示的に再開していない閉じた会話では、正常終了後も預けた指示が残る", async () => {
  const f = await fixture({ rules: [], fallback: [{ end: "success" }] });
  const id = await f.start();
  const end = deferred();
  f.agent.beforeTurnEnd = () => end.promise;
  try {
    expect(await f.send(id, "初回")).toEqual(delivered);
    expect((await f.send(id, "預けた指示")).body.result).toBe("queued");
    f.database.sqlite.prepare("UPDATE conversations SET closed_at=50 WHERE id=?").run(id);
  } finally {
    end.resolve();
  }
  await settled(f, id, "idle");
  await f.runner().runtime.serial(id, async () => ok(undefined));
  const current = (await f.snapshot(id)).body;
  expect({
    closedAt: current.conversation.closedAt,
    texts: current.queue.map(({ text }) => text),
    messages: f.agent.messages,
  }).toEqual({
    closedAt: 50,
    texts: ["預けた指示"],
    messages: [{ text: "初回", images: [], uuid: "uuid-1" }],
  });
});

it.each([
  { accept: true, reason: "api_error", state: "failed" },
  { accept: true, reason: "usage_limit", state: "usage_limited" },
  { accept: false, reason: null, state: "working" },
] as const)(
  "前の利用枠タイマーは手動再開後の $state を対象にしない（手動受理=$accept）",
  async ({ accept, reason, state }) => {
    const next: AgentScript["rules"][number]["steps"] =
      reason === "api_error"
        ? [{ end: "error_during_execution", terminal_reason: "api_error" }]
        : reason === "usage_limit"
          ? [
              { rate_limit: { status: "rejected", resetsAt: 456 } },
              { end: "error_during_execution" },
            ]
          : [{ hold: true }];
    const f = await fixture({
      rules: [
        { match: "^利用枠切れ$", steps: rateLimit },
        { match: `^${resumeText}$`, steps: next },
      ],
    });
    const id = await f.start();
    expect(await f.send(id, "利用枠切れ")).toEqual(delivered);
    await settled(f, id, "usage_limited");
    const entered = deferred();
    const proceed = deferred();
    f.runner().runtime.runOptions.registerDeliveryGuard(async () => {
      entered.resolve();
      await proceed.promise;
      return accept
        ? ok(undefined)
        : err({ code: "conflict", message: resumeConflict.body.error.message });
    });

    const manual = f.resume(id);
    await entered.promise;
    const untilTurnEnds = f.runner().runtime.serial(id, async () => {
      if (accept) await settled(f, id, state);
      return ok(undefined);
    });
    const oldTimer = f.clock.advance(183000 - f.clock.now());
    proceed.resolve();
    expect(await manual).toEqual(accept ? resumeAccepted : resumeConflict);
    await untilTurnEnds;
    await oldTimer;
    await settled(f, id, state);
    const current = (await f.snapshot(id)).body.conversation;
    const history = (await f.request<ConversationEventsPage>(`/conversations/${id}/events`)).body
      .events;
    expect({
      reason: current.stopReason,
      resetsAt: current.resetsAt,
      sent: f.agent.sent.map(({ text }) => text),
      resumed: history.filter(({ type }) => type === "resumed").map(({ payload }) => payload),
    }).toEqual({
      reason,
      resetsAt: reason === "usage_limit" ? 456000 : null,
      sent: ["利用枠切れ", resumeText],
      resumed: [{ by: accept ? "developer" : "usage_limit" }],
    });
  },
);

it.each(["9999ms", "10000msで接続中", "IPC切断", "古い実行の終了待ち"] as const)(
  "公開再開要求の%sでは、受付結果・会話の閉鎖・配達が一致する",
  async (scenario) => {
    const ipcClock = new RunnerClock();
    const f = await fixture(
      {
        rules: [
          {
            match: "^失敗$",
            steps: [{ end: "error_during_execution", terminal_reason: "api_error" }],
          },
        ],
        fallback: [{ hold: true }],
      },
      ipcClock,
    );
    const id = await f.start();
    expect(await f.send(id, "失敗")).toEqual(delivered);
    await settled(f, id, "failed");
    f.database.sqlite.prepare("UPDATE conversations SET closed_at=50 WHERE id=?").run(id);
    const entered = deferred();
    const proceed = deferred();
    const oldExecution = scenario === "古い実行の終了待ち";
    if (oldExecution) {
      const nextCwd = join(f.home, "new-cwd");
      mkdirSync(nextCwd);
      f.database.sqlite.prepare("UPDATE conversations SET cwd=? WHERE id=?").run(nextCwd, id);
      f.agent.beforeOutputEnd = () => {
        entered.resolve();
        return proceed.promise;
      };
    } else {
      f.runner().runtime.runOptions.registerDeliveryGuard(async () => {
        entered.resolve();
        await proceed.promise;
        return ok(undefined);
      });
    }

    const operation = f.resume(id);
    const beforeDeadline = scenario === "9999ms";
    try {
      await entered.promise;
      if (scenario === "IPC切断") {
        await ipcClock.advance(10000);
        expect(await operation).toEqual({ status: 503, body: { error: runnerUnavailable } });
        await f.link.call("GET", "/health");
      } else if (beforeDeadline) {
        await ipcClock.advance(9999);
        f.clock.time = ipcClock.now();
      } else {
        f.clock.time = ipcClock.now() + 10000;
      }
    } finally {
      proceed.resolve();
    }
    expect(await operation).toEqual(
      beforeDeadline ? resumeAccepted : { status: 503, body: { error: runnerUnavailable } },
    );
    await f.runner().runtime.serial(id, async () => ok(undefined));
    const after = (await f.snapshot(id)).body.conversation;
    const history = (await f.request<ConversationEventsPage>(`/conversations/${id}/events`)).body
      .events;
    expect({
      closedAt: after.closedAt,
      state: after.runState,
      reason: after.stopReason,
      opened: f.agent.opened.length,
      sent: f.agent.sent.map(({ text }) => text),
      resumed: history.filter(({ type }) => type === "resumed").map(({ payload }) => payload),
    }).toEqual(
      beforeDeadline
        ? {
            closedAt: null,
            state: "working",
            reason: null,
            opened: 1,
            sent: ["失敗", resumeText],
            resumed: [{ by: "developer" }],
          }
        : {
            closedAt: 50,
            state: "failed",
            reason: "api_error",
            opened: 1,
            sent: ["失敗"],
            resumed: [],
          },
    );
  },
);

it.each([9999, 10000])(
  "再開の発言をSQLiteに書いた時点で要求から%dms経過していた場合の受理を決める",
  async (elapsed) => {
    const ipcClock = new RunnerClock();
    const f = await fixture(
      {
        rules: [
          {
            match: "^失敗$",
            steps: [{ end: "error_during_execution", terminal_reason: "api_error" }],
          },
        ],
        fallback: [{ hold: true }],
      },
      ipcClock,
    );
    const id = await f.start();
    expect(await f.send(id, "失敗")).toEqual(delivered);
    await settled(f, id, "failed");
    await f.restart();
    const { sqlite } = f.database;
    sqlite.prepare("UPDATE conversations SET closed_at=50 WHERE id=?").run(id);
    const before = (await f.snapshot(id)).body.conversation;
    const eventsPath = `/conversations/${id}/events`;
    const previousEvents = (await f.request<ConversationEventsPage>(eventsPath)).body.events;
    const closedBefore = f.agent.closedSessions.length;
    let writes = 0;
    sqlite.function("advance_resume_clock", () => {
      writes++;
      f.clock.time = ipcClock.now() + elapsed;
    });
    sqlite.exec(`
      CREATE TEMP TRIGGER advance_clock_after_resume
      AFTER UPDATE OF last_seq ON conversations
      WHEN EXISTS (
        SELECT 1 FROM conversation_events
        WHERE conversation_id=NEW.id AND seq=NEW.last_seq AND type='user_message'
          AND json_extract(payload, '$.origin')='resume'
      )
      BEGIN SELECT advance_resume_clock(); END
    `);

    const accepted = elapsed === 9999;
    expect(await f.resume(id)).toEqual(
      accepted ? resumeAccepted : { status: 503, body: { error: runnerUnavailable } },
    );
    const current = (await f.snapshot(id)).body.conversation;
    const events = (await f.request<ConversationEventsPage>(eventsPath)).body.events;
    const newSession = f.agent.opened[1]!;
    expect({
      writes,
      state: current.runState,
      reason: current.stopReason,
      closedAt: current.closedAt,
      seq: current.lastSeq,
      events: events.slice(0, previousEvents.length),
      additions: events.slice(previousEvents.length).map(({ type }) => type),
      sent: f.agent.messages.map(({ text }) => text),
      currentRun: f.runner().runtime.executions.has(id),
      disposed: f.agent.closedSessions.slice(closedBefore),
    }).toEqual({
      writes: 1,
      state: accepted ? "working" : before.runState,
      reason: accepted ? null : before.stopReason,
      closedAt: accepted ? null : before.closedAt,
      seq: accepted ? before.lastSeq + 2 : before.lastSeq,
      events: previousEvents,
      additions: accepted ? ["resumed", "user_message"] : [],
      sent: accepted ? ["失敗", resumeText] : ["失敗"],
      currentRun: accepted,
      disposed: accepted ? [] : [newSession.sessionId],
    });
  },
);

it("公開の会話取得は同じプロジェクトの切り替え前後で、各会話に保存したプロバイダーを返す", async () => {
  const f = await fixture();
  const before = await f.start();
  f.database.sqlite.prepare("UPDATE projects SET provider = 'codex' WHERE id = 'p'").run();
  const after = await f.start();

  const snapshots = await Promise.all([f.snapshot(before), f.snapshot(after)]);
  expect(
    snapshots.map(
      ({
        status,
        body: {
          conversation: { id, provider },
        },
      }) => ({ status, id, provider }),
    ),
  ).toEqual([
    { status: 200, id: before, provider: "claude" },
    { status: 200, id: after, provider: "codex" },
  ]);
});

it("最初の指示はプロジェクトの切り替え後も会話の Codex で要約する", async () => {
  const codex = new ScriptedAgent({ rules: [], fallback: [{ end: "success" }] });
  const completeCodex = vi
    .spyOn(codex, "complete")
    .mockResolvedValue(ok({ text: "Codex の題名", inputTokens: 2, outputTokens: 3 }));
  const f = await fixture(undefined, undefined, codex);
  const completeClaude = vi.spyOn(f.agent, "complete");
  f.database.sqlite.prepare("UPDATE projects SET provider = 'codex' WHERE id = 'p'").run();
  const id = await f.start();
  f.database.sqlite.prepare("UPDATE projects SET provider = 'claude' WHERE id = 'p'").run();

  expect(await f.send(id, "在庫の変動を調べて")).toEqual(delivered);
  await expect
    .poll(async () => (await f.snapshot(id)).body.conversation.title)
    .toBe("Codex の題名");

  expect(
    completeCodex.mock.calls.map(([{ model, provider, purpose, prompt }]) => ({
      model,
      provider,
      purpose,
      prompt,
    })),
  ).toEqual([
    { model: "small", provider: "codex", purpose: "title", prompt: "在庫の変動を調べて" },
  ]);
  expect(completeClaude).not.toHaveBeenCalled();
});

it("プロジェクトの空の会話を開始し、初回指示で題名・発言・実行設定を保存してスキルをそのまま届ける", async () => {
  const f = await fixture();
  f.database.sqlite
    .prepare("UPDATE projects SET model='sonnet', permission_mode='acceptEdits' WHERE id='p'")
    .run();
  f.runner().runtime.runOptions.registerInstructions(() => "追加の指示");
  const id = await f.start();
  expect(await f.snapshot(id)).toEqual({
    status: 200,
    body: {
      conversation: {
        id,
        projectId: "p",
        projectName: "project",
        kind: "chat",
        issueId: null,
        parentConversationId: null,
        title: "新しい会話",
        provider: "claude",
        providerRevision: 0,
        providerSwitchBlocked: null,
        cwd: f.home,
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
      providerSwitchPreview: { handoff: false, discardsAnswers: false },
      statusLine: {
        model: null,
        effort: null,
        thinking: null,
        fast: null,
        apiDurationMs: null,
        costUsd: null,
        contextPercent: null,
        sessionId: null,
      },
    },
  });
  expect(f.database.sqlite.prepare("SELECT * FROM worktrees").all()).toEqual([]);
  expect(await f.send(id, "/dev-spec 要件を整理\n次の行")).toEqual(delivered);
  await settled(f, id, "working");
  const opened = f.agent.opened[0]!;
  expect({
    cwd: opened.cwd,
    model: opened.model,
    permissionMode: opened.permissionMode,
    instructions: opened.appendSystemPrompt,
    tools: opened.appTools.map((tool) => tool.name),
    resume: opened.resume,
    sent: f.agent.sent.map((message) => message.text),
  }).toEqual({
    cwd: f.home,
    model: "sonnet",
    permissionMode: "acceptEdits",
    instructions: `${issueInstructions(null)}\n\n${questionGuidance({ kind: "chat" })}\n\n${stageInstructions({ kind: "chat" })}\n\n${timelineInstructions("claude")}\n\n${historyInstructions}\n\n${harnessInstructions(null)}\n\n追加の指示`,
    tools: [
      "issue_get",
      "issue_list",
      "issue_create",
      "issue_update",
      "issue_comment",
      "report_conversation_stage",
      "ask_developer",
      "timeline_tasks",
      "timeline_read",
      "history_search",
      "history_read",
    ],
    resume: false,
    sent: ["/dev-spec 要件を整理\n次の行"],
  });
  const page = await f.request<ConversationEventsPage>(`/conversations/${id}/events?limit=1`);
  expect(page).toEqual({
    status: 200,
    body: {
      events: [
        {
          seq: 1,
          type: "user_message",
          payload: {
            text: "/dev-spec 要件を整理\n次の行",
            images: [],
            origin: "developer",
            client_ids: ["/dev-spec 要件を整理\n次の行"],
            queued_ids: [],
            client_receipts: [
              { client_id: "/dev-spec 要件を整理\n次の行", result: "delivered", received_at: 1000 },
            ],
            retract: {
              sdk_uuid: "uuid-1",
              resume_at: null,
              first: true,
              before: { run_state: "idle", stop_reason: null, resets_at: null },
            },
          },
          createdAt: 1000,
        },
      ],
      lastSeq: 2,
      hasMore: true,
    },
  });
  expect((await f.snapshot(id)).body.conversation.title).toBe("/dev-spec 要件を整理");
  expect(await f.request(`/conversations/${id}/commands`)).toEqual({
    status: 200,
    body: {
      commands: [{ name: "dev-spec", description: "設計ループ。手順を進める" }],
      loading: false,
    },
  });
  const sessionId = f.runner().runtime.store.get(id)!.sessionId;
  await f.restart();
  f.runner().runtime.runOptions.registerInstructions(() => "追加の指示");
  expect(await f.send(id, "続き")).toEqual(delivered);
  const reopened = f.agent.opened.at(-1)!;
  expect({
    sessionId: reopened.sessionId,
    resume: reopened.resume,
    cwd: reopened.cwd,
    model: reopened.model,
    permissionMode: reopened.permissionMode,
    instructions: reopened.appendSystemPrompt,
  }).toEqual({
    sessionId,
    resume: true,
    cwd: f.home,
    model: "sonnet",
    permissionMode: "acceptEdits",
    instructions: opened.appendSystemPrompt,
  });
});

it("2つのタブの下書きは新しい編集を残し、別会話から戻っても読み出せて変更が配信される", async () => {
  const f = await fixture();
  const id = await f.start();
  const events: unknown[] = [];
  const client = {
    bufferedAmount: 0,
    send: (text: string) => events.push(JSON.parse(text)),
    close: () => {},
  };
  f.hub.add(client);
  f.hub.receive(client, { op: "subscribe", topic: `conversation:${id}` });
  const save = (text: string, editedAt: number, clientId: string) =>
    f.request(`/conversations/${id}/draft`, "PUT", { text, images: [], editedAt, clientId });
  expect(await save("先", 10, "tab-a")).toEqual({
    status: 200,
    body: { applied: true, draft: { text: "先", images: [], updatedAt: 10, updatedBy: "tab-a" } },
  });
  expect(await save("後", 20, "tab-b")).toEqual({
    status: 200,
    body: { applied: true, draft: { text: "後", images: [], updatedAt: 20, updatedBy: "tab-b" } },
  });
  for (const editedAt of [19, 20])
    expect(await save("古", editedAt, "tab-a")).toEqual({
      status: 200,
      body: {
        applied: false,
        draft: { text: "後", images: [], updatedAt: 20, updatedBy: "tab-b" },
      },
    });
  await f.request(`/conversations/${await f.start()}`);
  expect((await f.snapshot(id)).body.draft).toEqual({
    text: "後",
    images: [],
    updatedAt: 20,
    updatedBy: "tab-b",
  });
  expect(events).toEqual(
    [1, 2].map(() => ({
      topic: `conversation:${id}`,
      seq: 0,
      type: "changed",
      payload: { parts: ["draft"] },
    })),
  );
  expect(await save("", 30, "tab-a")).toEqual({
    status: 200,
    body: { applied: true, draft: null },
  });
  expect(await save("古", 20, "tab-b")).toEqual({
    status: 200,
    body: { applied: false, draft: null },
  });
});

it("（US-047）書きかけから外した画像は、指示を送っても AI に届かない", async () => {
  const f = await fixture();
  const id = await f.start();
  const kept = (await f.upload(id)).body.image.id;
  const removed = (await f.upload(id, Buffer.from("GIF89a"), "image/gif")).body.image.id;
  const save = (images: string[], editedAt: number) =>
    f.request(`/conversations/${id}/draft`, "PUT", {
      text: "この画面を直して",
      images,
      clientId: "tab",
      editedAt,
    });
  await save([kept, removed], 1);
  await save([kept], 2);
  const draft = (await f.snapshot(id)).body.draft!;
  expect(await f.send(id, draft.text, "sent", "send", draft.images)).toEqual(delivered);
  expect(f.agent.messages).toEqual([
    { text: "この画面を直して", images: [{ data: png, mediaType: "image/png" }], uuid: "uuid-1" },
  ]);
});

it("画像を保存して順番どおり実データを届け、イベントに画像のパスを残し、ファイルが無い画像を付けた送信を断る", async () => {
  const f = await fixture();
  const id = await f.start();
  const first = await f.upload(id);
  const second = await f.upload(id, Buffer.from("GIF89a"), "image/gif");
  expect(first).toEqual({
    status: 201,
    body: { image: { id: first.body.image.id, mediaType: "image/png", bytes: png.length } },
  });
  const images = [first.body.image.id, second.body.image.id];
  expect(await f.send(id, "画像", "images", "send", images)).toEqual(delivered);
  expect(f.agent.messages).toEqual([
    {
      text: "画像",
      images: [
        { data: png, mediaType: "image/png" },
        { data: Buffer.from("GIF89a"), mediaType: "image/gif" },
      ],
      uuid: "uuid-1",
    },
  ]);
  rmSync(join(f.home, "images", id, `${images[0]}.png`));
  const page = await f.request<ConversationEventsPage>(`/conversations/${id}/events?limit=1`);
  expect(page.body.events[0]).toEqual({
    seq: 1,
    type: "user_message",
    payload: {
      text: "画像",
      images: [
        { path: `images/${id}/${images[0]}.png`, media_type: "image/png" },
        { path: `images/${id}/${images[1]}.gif`, media_type: "image/gif" },
      ],
      origin: "developer",
      client_ids: ["images"],
      queued_ids: [],
      client_receipts: [{ client_id: "images", result: "delivered", received_at: 1000 }],
      retract: {
        sdk_uuid: "uuid-1",
        resume_at: null,
        first: true,
        before: { run_state: "idle", stop_reason: null, resets_at: null },
      },
    },
    createdAt: 1000,
  });
  expect(await f.send(id, "欠落", "missing", "send", [images[0]])).toEqual({
    status: 400,
    body: { error: { code: "invalid_input", message: "画像が見つかりません。貼り直してください" } },
  });
});

it("（US-014）ツールの結果の画像をファイルに保存して記録には ID だけを残し、画像の API でそのバイト列を返す", async () => {
  const summary = "Took a screenshot of the current page's viewport.";
  const f = await fixture({
    rules: [
      {
        match: "^画面",
        steps: [
          {
            tool: "take_screenshot",
            input: {},
            result: summary,
            images: [{ media_type: "image/png", data: png.toString("base64") }],
          },
          { end: "success" },
        ],
      },
    ],
  });
  const id = await f.start();
  expect(await f.send(id, "画面を確かめて")).toEqual(delivered);
  await settled(f, id, "idle");
  const page = await f.request<ConversationEventsPage>(`/conversations/${id}/events`);
  const [file] = readdirSync(join(f.home, "images", id));
  const imageId = file!.replace(/\.png$/, "");
  expect({
    result: page.body.events.find((event) => event.type === "tool_result"),
    file: readFileSync(join(f.home, "images", id, file!)),
  }).toEqual({
    result: {
      seq: 3,
      type: "tool_result",
      payload: {
        tool_use_id: expect.any(String),
        is_error: false,
        content: summary,
        truncated: false,
        bytes: Buffer.byteLength(summary),
        images: [{ id: imageId, media_type: "image/png" }],
      },
      createdAt: 1000,
    },
    file: png,
  });
  const response = await f.app.request(
    `/api/conversations/${id}/images/${imageId}`,
    {},
    incomingWith("127.0.0.1", 1),
  );
  expect({
    status: response.status,
    contentType: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
    body: Buffer.from(await response.arrayBuffer()),
  }).toEqual({
    status: 200,
    contentType: "image/png",
    cacheControl: "private, max-age=31536000, immutable",
    body: png,
  });
  const notFound = {
    status: 404,
    body: { error: { code: "not_found", message: "画像が見つかりません。" } },
  };
  expect([
    await f.request(`/conversations/${id}/images/01J00000000000000000000999`),
    await f.request(`/conversations/${id}/images/not-a-ulid`),
  ]).toEqual([notFound, notFound]);
});

it.each([
  "画像のディレクトリが無い",
  "画像のファイルが会話の外へのシンボリックリンク",
  "画像のディレクトリが会話の外へのシンボリックリンク",
])("画像の API は、%s とき画像を返さずに 404 を返す", async (kind) => {
  const f = await fixture();
  const id = await f.start();
  const imageId = "01J0000000000000000000000A";
  const directory = join(f.home, "images", id);
  const outside = join(f.home, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, `${imageId}.png`), png);
  if (kind === "画像のファイルが会話の外へのシンボリックリンク") {
    mkdirSync(directory, { recursive: true });
    symlinkSync(join(outside, `${imageId}.png`), join(directory, `${imageId}.png`));
  }
  if (kind === "画像のディレクトリが会話の外へのシンボリックリンク") {
    mkdirSync(join(f.home, "images"), { recursive: true });
    symlinkSync(outside, directory);
  }
  expect(await f.request(`/conversations/${id}/images/${imageId}`)).toEqual({
    status: 404,
    body: { error: { code: "not_found", message: "画像が見つかりません。" } },
  });
});

it("キューの編集・取消しは書きかけとストックへ戻り、停止後も自動配達されず、送信したstockのseqを保存する", async () => {
  const f = await fixture();
  const id = await f.start();
  await f.send(id, "最初");
  const a = await f.send(id, "預ける", "queue-a");
  const item = a.body.queueItem!;
  expect(
    await f.request(`/conversations/${id}/queue/${item.id}`, "PATCH", {
      text: "直した内容",
      images: [],
    }),
  ).toEqual({ status: 200, body: { queueItem: { ...item, text: "直した内容" } } });
  await f.request(`/conversations/${id}/draft`, "PUT", {
    text: "書きかけ",
    images: [],
    editedAt: 20,
    clientId: "tab-a",
  });
  expect(await f.request(`/conversations/${id}/queue/${item.id}`, "DELETE")).toEqual({
    status: 204,
    body: null,
  });
  expect((await f.snapshot(id)).body.draft).toEqual({
    text: "書きかけ\n\n直した内容",
    images: [],
    updatedAt: 1000,
    updatedBy: "tab-a",
  });
  f.database.sqlite
    .prepare(
      "INSERT INTO stock_items (id,conversation_id,kind,text,state,sent_at) VALUES ('s',?,'instruction','元の本文','sent',1000)",
    )
    .run(id);
  f.database.sqlite
    .prepare(
      "INSERT INTO queued_instructions (id,conversation_id,text,images,position,stock_item_id,created_at) VALUES ('stock-q',?,'ストック','[]',1,'s',1000)",
    )
    .run(id);
  expect(await f.request(`/conversations/${id}/queue/stock-q`, "DELETE")).toEqual({
    status: 204,
    body: null,
  });
  expect(
    f.database.sqlite
      .prepare("SELECT state,sent_at,sent_seq,text FROM stock_items WHERE id='s'")
      .get(),
  ).toEqual({ state: "stocked", sent_at: null, sent_seq: null, text: "元の本文" });
  await f.send(id, "残す", "queue-b");
  expect(await f.request(`/conversations/${id}/stop`, "POST")).toEqual({
    status: 202,
    body: { runState: "stopped" },
  });
  expect({
    sent: f.agent.sent.map((m) => m.text),
    queue: f
      .runner()
      .runtime.store.queue(id)
      .map((q) => q.text),
  }).toEqual({ sent: ["最初"], queue: ["残す"] });
  f.database.sqlite.prepare("UPDATE stock_items SET state='sent',sent_at=1000 WHERE id='s'").run();
  f.database.sqlite
    .prepare(
      "INSERT INTO queued_instructions (id,conversation_id,text,images,position,stock_item_id,created_at) VALUES ('stock-q',?,'ストック','[]',2,'s',1000)",
    )
    .run(id);
  expect(await f.send(id, "", "deliver")).toEqual(delivered);
  expect(f.agent.sent.map((m) => m.text)).toEqual(["最初", "残す\n\nストック"]);
  const seq = f
    .runner()
    .runtime.store.events(id)
    .filter((e) => e.type === "user_message")
    .at(-1)!.seq;
  expect(
    f.database.sqlite.prepare("SELECT state,sent_seq FROM stock_items WHERE id='s'").get(),
  ).toEqual({ state: "sent", sent_seq: seq });
  expect(await f.request(`/conversations/${id}/queue/stock-q`, "DELETE")).toEqual({
    status: 404,
    body: { error: { code: "not_found", message: "すでに届きました" } },
  });
});

it.each(["edit", "cancel"])(
  "割り込み停止待ちの間に%sが成功したキューの古い内容を送らない",
  async (operation) => {
    const f = await fixture();
    const id = await f.start();
    await f.send(id, "最初");
    const queued = await f.send(id, "古い指示", "queued");
    const entered = deferred();
    const release = deferred();
    f.agent.beforeInterrupt = async () => {
      entered.resolve();
      await release.promise;
    };
    const interrupted = f.send(id, "割り込み", "interrupt", "interrupt");
    await entered.promise;
    const path = `/conversations/${id}/queue/${queued.body.queueItem!.id}`;
    const edited =
      operation === "edit"
        ? await f.request(path, "PATCH", { text: "新しい指示", images: [] })
        : await f.request(path, "DELETE");
    expect(edited.status).toBe(operation === "edit" ? 200 : 204);
    release.resolve();
    expect(await interrupted).toEqual(delivered);
    expect(f.agent.sent.map((m) => m.text)).toEqual([
      "最初",
      operation === "edit" ? "新しい指示\n\n割り込み" : "割り込み",
    ]);
    expect(f.runner().runtime.store.queue(id)).toEqual([]);
  },
);

const question = (text: string, multi_select = false) => ({
  question: text,
  header: text,
  options: [
    { label: "A", description: "方針A" },
    { label: "B", description: "方針B" },
  ],
  multi_select,
});
it("回答を全問まとめて一度だけAIに返し、確認が必要な未回答は送らない", async () => {
  const f = await fixture({
    rules: [],
    fallback: [{ ask: [question("Q1", true), question("Q2")] }, { text: "続き" }, { hold: true }],
  });
  const id = await f.start();
  await f.send(id, "質問");
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((e) => e.type === "question")!;
  const path = `/conversations/${id}/answers`;
  expect(await f.request(path, "PUT", { questionSeq: q.seq + 1, answers: {} })).toEqual({
    status: 409,
    body: {
      error: { code: "conflict", message: "回答する質問が変わりました。読み直してください。" },
    },
  });
  const partial = { "0": { choices: ["A", "B"], text: "補足" } };
  expect(await f.request(path, "PUT", { questionSeq: q.seq, answers: partial })).toEqual({
    status: 200,
    body: { pendingAnswers: { questionSeq: q.seq, answers: partial } },
  });
  expect(await f.request(`${path}/send`, "POST", { confirmUnanswered: false })).toEqual({
    status: 409,
    body: {
      error: {
        code: "unanswered_questions",
        message: "答えていない質問があります。確認してから送ってください。",
      },
    },
  });
  expect(f.agent.receivedAnswers).toEqual([]);
  const answers = { ...partial, "1": { choices: [], text: "自由回答" } };
  await f.request(path, "PUT", { questionSeq: q.seq, answers });
  expect(await f.request(`${path}/send`, "POST", { confirmUnanswered: false })).toEqual({
    status: 202,
    body: { result: "answered" },
  });
  await expect.poll(() => f.agent.receivedAnswers.length).toBe(1);
  expect(f.agent.receivedAnswers).toEqual([
    {
      requestId: q.type === "question" ? q.payload.request_id : "",
      answers: { Q1: "A、B: 補足", Q2: "自由回答" },
    },
  ]);
  expect({
    pending: (await f.snapshot(id)).body.pendingAnswers,
    questions: f.database.sqlite
      .prepare("SELECT answered FROM questions WHERE conversation_id=? ORDER BY id")
      .all(id),
  }).toEqual({ pending: null, questions: [{ answered: 1 }, { answered: 1 }] });
});
const changedAnswersResponse = {
  status: 409,
  body: {
    error: {
      code: "answers_changed",
      message: "回答が変わりました。内容を確認してからもう一度送ってください。",
    },
  },
};

it.each([
  {
    change: "未回答が増えた",
    currentAnswers: { "0": { choices: ["A"], text: null } },
    received: { Q1: "A", Q2: "(開発者は答えなかった)", Q3: "(開発者は答えなかった)" },
  },
  {
    change: "件数は同じで記述が変わった",
    currentAnswers: {
      "0": { choices: ["A"], text: null },
      "1": { choices: ["A"], text: "編集後" },
    },
    received: { Q1: "A", Q2: "A: 編集後", Q3: "(開発者は答えなかった)" },
  },
])(
  "同じ質問で $change とき、古い送信確認を拒み、確認し直した回答を届ける",
  async ({ currentAnswers, received }) => {
    const f = await fixture({
      rules: [],
      fallback: [{ ask: [question("Q1"), question("Q2"), question("Q3")] }, { hold: true }],
    });
    const id = await f.start();
    await f.send(id, "質問");
    await settled(f, id, "waiting_answer");
    const q = f
      .runner()
      .runtime.store.events(id)
      .find((event) => event.type === "question")!;
    const path = `/conversations/${id}/answers`;
    const first = {
      questionSeq: q.seq,
      answers: { "0": { choices: ["A"], text: null }, "1": { choices: ["A"], text: "確認時" } },
    };
    await f.request(path, "PUT", first);
    const latest = { questionSeq: q.seq, answers: currentAnswers };
    await f.request(path, "PUT", latest);
    const send = { questionSeq: q.seq, confirmUnanswered: true };
    const forwarded: unknown[] = [];
    const call = f.link.call.bind(f.link);
    f.link.call = (method, ipcPath, input, options) => {
      if (method === "POST" && ipcPath === `${path}/checked`) forwarded.push(input);
      return call(method, ipcPath, input, options);
    };

    expect(
      await f.request(`${path}/send`, "POST", { ...send, confirmedAnswers: first.answers }),
    ).toEqual(changedAnswersResponse);
    expect(forwarded).toEqual([]);
    expect((await f.snapshot(id)).body.pendingAnswers).toEqual(latest);
    expect(
      await f.request(`${path}/send`, "POST", { ...send, confirmedAnswers: latest.answers }),
    ).toEqual({ status: 202, body: { result: "answered" } });
    expect(f.agent.receivedAnswers).toEqual([
      { requestId: q.payload.request_id, answers: received },
    ]);
    expect((await f.snapshot(id)).body.pendingAnswers).toBeNull();
  },
);

it("画面のサーバーだけを更新した場合は未回答付き送信を保留し、全問に答えた送信は届ける", async () => {
  const f = await fixture({
    rules: [],
    fallback: [{ ask: [question("Q1"), question("Q2")] }, { hold: true }],
  });
  const id = await f.start();
  await f.send(id, "質問");
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "question")!;
  const path = `/conversations/${id}/answers`;
  const stored = { questionSeq: q.seq, answers: { "0": { choices: ["A"], text: null } } };
  await f.request(path, "PUT", stored);

  const forward = f.link.call.bind(f.link);
  const reached = deferred();
  const release = deferred();
  const old = new Hono();
  old.use("*", async (_c, next) => {
    reached.resolve();
    await release.promise;
    await next();
  });
  old.post(path, async (c) => {
    const input = await c.req.json<{ request_id: string; answers: unknown }>();
    const result = await forward("POST", path, {
      request_id: input.request_id,
      answers: input.answers,
    });
    return result.isOk()
      ? Response.json(result.value.body, { status: result.value.status })
      : c.json({ error: result.error }, 503);
  });
  const socket = join(f.home, "old-runner.sock");
  const server = createServer(getRequestListener(old.fetch)).listen(socket);
  await once(server, "listening");
  const legacyRunner = new RunnerLink({
    socket,
    log: () => {},
    notice: () => {},
    connection: () => {},
  });
  const sent: string[] = [];
  f.link.call = (method, ipcPath, input, options) => {
    if (method !== "POST" || (ipcPath !== path && ipcPath !== `${path}/checked`))
      return forward(method, ipcPath, input, options);
    sent.push(ipcPath);
    return legacyRunner.call(method, ipcPath, input, options);
  };

  const send = f.request(`${path}/send`, "POST", {
    questionSeq: q.seq,
    confirmUnanswered: true,
    confirmedAnswers: stored.answers,
  });
  try {
    await reached.promise;
    const latest = { questionSeq: q.seq, answers: { "0": { choices: ["B"], text: null } } };
    await f.request(path, "PUT", latest);
    release.resolve();
    expect(await send).toEqual({
      status: 503,
      body: {
        error: {
          code: "runner_unavailable",
          message: "ランナーを更新してから、回答を見直してもう一度送ってください。",
        },
      },
    });
    expect(sent).toEqual([`${path}/checked`]);
    expect((await f.snapshot(id)).body.pendingAnswers).toEqual(latest);
    expect(f.agent.receivedAnswers).toEqual([]);

    await f.request(path, "PUT", {
      questionSeq: q.seq,
      answers: { ...stored.answers, "1": { choices: ["B"], text: null } },
    });
    expect(await f.request(`${path}/send`, "POST", { confirmUnanswered: false })).toEqual({
      status: 202,
      body: { result: "answered" },
    });
    expect(sent).toEqual([`${path}/checked`, path]);
    expect(f.agent.receivedAnswers).toEqual([
      { requestId: q.payload.request_id, answers: { Q1: "A", Q2: "B" } },
    ]);
  } finally {
    release.resolve();
    await send;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

it("IPC が遅れて届いたとき、回答待ちの AI に古い回答を返さない", async () => {
  const f = await fixture({
    rules: [],
    fallback: [{ ask: [question("Q1"), question("Q2")] }, { hold: true }],
  });
  const id = await f.start();
  await f.send(id, "質問");
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "question")!;
  const path = `/conversations/${id}/answers`;
  const first = { "0": { choices: ["A"], text: null } };
  const latest = { questionSeq: q.seq, answers: { "0": { choices: ["B"], text: null } } };
  await f.request(path, "PUT", { questionSeq: q.seq, answers: first });

  const dispatched = deferred();
  const forward = deferred();
  const call = f.link.call.bind(f.link);
  f.link.call = async (method, ipcPath, input, options) => {
    if (method === "POST" && ipcPath === `${path}/checked`) {
      dispatched.resolve();
      await forward.promise;
    }
    return call(method, ipcPath, input, options);
  };
  const send = { questionSeq: q.seq, confirmUnanswered: true };
  const pending = f.request(`${path}/send`, "POST", { ...send, confirmedAnswers: first });
  try {
    await dispatched.promise;
    await f.request(path, "PUT", latest);
    forward.resolve();

    expect(await pending).toEqual(changedAnswersResponse);
    expect((await f.snapshot(id)).body.pendingAnswers).toEqual(latest);
    expect(f.agent.receivedAnswers).toEqual([]);
    expect(
      await f.request(`${path}/send`, "POST", { ...send, confirmedAnswers: latest.answers }),
    ).toEqual({ status: 202, body: { result: "answered" } });
    expect(f.agent.receivedAnswers).toEqual([
      { requestId: q.payload.request_id, answers: { Q1: "B", Q2: "(開発者は答えなかった)" } },
    ]);
  } finally {
    forward.resolve();
    await pending;
  }
});

it("IPC の往復中に更新された回答を拒み、停止した質問の回答を書きかけとして残す", async () => {
  const f = await fixture({
    rules: [{ match: "^質問$", steps: [{ ask: [question("Q1"), question("Q2")] }] }],
    fallback: [{ hold: true }],
  });
  const id = await f.start();
  await f.send(id, "質問");
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "question")!;
  const path = `/conversations/${id}/answers`;
  const first = { "0": { choices: ["A"], text: null } };
  await f.request(path, "PUT", { questionSeq: q.seq, answers: first });
  await f.request(`/conversations/${id}/stop`, "POST");

  const reached = deferred();
  const resume = deferred();
  f.runner().runtime.runOptions.registerDeliveryGuard(async (_conversation, input) => {
    if (input.origin === "answer_text") {
      reached.resolve();
      await resume.promise;
    }
    return ok(undefined);
  });
  const send = { questionSeq: q.seq, confirmUnanswered: true };
  const sending = f.request(`${path}/send`, "POST", { ...send, confirmedAnswers: first });
  try {
    await reached.promise;
    const latest = { questionSeq: q.seq, answers: { "0": { choices: ["B"], text: null } } };
    await f.request(path, "PUT", latest);
    resume.resolve();

    expect(await sending).toEqual(changedAnswersResponse);
    expect((await f.snapshot(id)).body.pendingAnswers).toEqual(latest);
    expect(f.agent.sent.map((message) => message.text)).toEqual(["質問"]);
    expect(
      f
        .runner()
        .runtime.store.events(id)
        .filter((event) => event.type === "answer"),
    ).toEqual([]);
    expect(
      await f.request(`${path}/send`, "POST", { ...send, confirmedAnswers: latest.answers }),
    ).toEqual({ status: 202, body: { result: "delivered" } });
    expect(f.agent.sent.map((message) => message.text)).toEqual([
      "質問",
      "Q: Q1\nA: B\n\nQ: Q2\nA: (開発者は答えなかった)",
    ]);
  } finally {
    resume.resolve();
    await sending;
  }
});

it("同じ番の発言では未回答の質問を保ち、次の番の発言で前の回答を片づける", async () => {
  const f = await fixture({
    rules: [
      {
        match: "^質問$",
        steps: [{ text: "相談があります。" }, { ask: [question("Q1"), question("Q2")] }],
      },
      { match: "^別の指示$", steps: [{ text: "別の指示を受け取りました。" }, { end: "success" }] },
    ],
  });
  const id = await f.start();
  await f.send(id, "質問");
  await settled(f, id, "waiting_answer");
  await expect
    .poll(async () =>
      (await f.request<ConversationEventsPage>(`/conversations/${id}/events`)).body.events.map(
        (event) => event.type,
      ),
    )
    .toContain("assistant_text");
  const { events } = (await f.request<ConversationEventsPage>(`/conversations/${id}/events`)).body;
  const questionSeq = events.find((event) => event.type === "question")!.seq;
  const path = `/conversations/${id}/answers`;
  const pending = { questionSeq, answers: { "0": { choices: ["A"], text: null } } };
  expect(await f.request(path, "PUT", pending)).toEqual({
    status: 200,
    body: { pendingAnswers: pending },
  });

  expect((await f.request(`/conversations/${id}/stop`, "POST")).status).toBe(202);
  expect((await f.snapshot(id)).body.pendingAnswers).toEqual(pending);
  await f.send(id, "別の指示");
  await settled(f, id, "idle");
  expect((await f.snapshot(id)).body.pendingAnswers).toBeNull();
  expect((await f.request(path, "PUT", pending)).status).toBe(409);
});
async function saveStoppedAnswer(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  expect(await f.send(id, "質問")).toEqual(delivered);
  const { events } = (await f.request<ConversationEventsPage>(`/conversations/${id}/events`)).body;
  const requested = events.find((event) => event.type === "question");
  if (!requested) throw new Error("質問がありません。");
  const pending = { questionSeq: requested.seq, answers: { "0": { choices: ["A"], text: null } } };
  const path = `/conversations/${id}/answers`;
  expect(await f.request(path, "PUT", pending)).toEqual({
    status: 200,
    body: { pendingAnswers: pending },
  });
  expect((await f.request(`/conversations/${id}/stop`, "POST")).status).toBe(202);
  expect((await f.snapshot(id)).body.pendingAnswers).toEqual(pending);
  return { path, pending };
}

it.each([
  {
    first: "tool_use",
    steps: [{ tool: "Read", input: { file_path: "notes.txt" }, result: "確認しました" }],
  },
  { first: "question", steps: [{ ask: [question("新しい質問")] }] },
  {
    first: "permission_request",
    steps: [{ permission: { tool_name: "Bash", input: { command: "pwd" } } }],
  },
] satisfies { first: string; steps: AgentScript["rules"][number]["steps"] }[])(
  "別の番が $first から始まった時点で前の回答を送れなくなる",
  async ({ first, steps }) => {
    const f = await fixture({
      rules: [
        { match: "^質問$", steps: [{ ask: [question("前の質問")] }] },
        { match: "^別の指示$", steps: [...steps, { end: "success" }] },
      ],
    });
    const id = await f.start();
    const { path, pending } = await saveStoppedAnswer(f, id);
    const toolResult = deferred();
    f.agent.beforeOutput = (output) =>
      output.kind === "tool_result" ? toolResult.promise : undefined;

    try {
      expect(await f.send(id, "別の指示")).toEqual(delivered);
      await expect
        .poll(async () => {
          const { events } = (
            await f.request<ConversationEventsPage>(`/conversations/${id}/events`)
          ).body;
          return events.find((event) => event.seq > pending.questionSeq && event.type === first)
            ?.type;
        })
        .toBe(first);
      expect((await f.snapshot(id)).body.pendingAnswers).toBeNull();
      expect(
        f.database.sqlite
          .prepare(
            "SELECT answered, EXISTS (SELECT 1 FROM pending_answers WHERE conversation_id=q.conversation_id AND question_seq=q.seq) AS pending FROM questions AS q WHERE q.conversation_id=? AND q.seq=?",
          )
          .get(id, pending.questionSeq),
      ).toEqual({ answered: 1, pending: 0 });
      expect((await f.request(path, "PUT", pending)).status).toBe(409);
      expect((await f.request(`${path}/send`, "POST", { confirmUnanswered: false })).status).toBe(
        409,
      );
      expect(f.agent.sent.map((message) => message.text)).toEqual(["質問", "別の指示"]);
    } finally {
      toolResult.resolve();
    }
  },
);

it("新しい質問と同じ番の発言が続いても、保存した新しい回答をAIに送れる", async () => {
  const f = await fixture({
    rules: [
      { match: "^質問$", steps: [{ ask: [question("前の質問")] }] },
      {
        match: "^別の指示$",
        steps: [{ text: "新しい相談です" }, { ask: [question("新しい質問")] }, { end: "success" }],
      },
    ],
  });
  const id = await f.start();
  const { path, pending } = await saveStoppedAnswer(f, id);
  const persistText = deferred();
  f.agent.beforeOutput = (output) =>
    output.kind === "assistant_text" ? persistText.promise : undefined;

  try {
    expect(await f.send(id, "別の指示")).toEqual(delivered);
    const { events } = (await f.request<ConversationEventsPage>(`/conversations/${id}/events`))
      .body;
    const requested = events.find(
      (event) => event.type === "question" && event.seq > pending.questionSeq,
    );
    if (requested?.type !== "question") throw new Error("新しい質問がありません。");
    const newPending = {
      questionSeq: requested.seq,
      answers: { "0": { choices: ["B"], text: null } },
    };
    expect(await f.request(path, "PUT", newPending)).toEqual({
      status: 200,
      body: { pendingAnswers: newPending },
    });
    persistText.resolve();
    await expect
      .poll(async () => {
        const { events: updated } = (
          await f.request<ConversationEventsPage>(`/conversations/${id}/events`)
        ).body;
        return updated.find((event) => event.type === "assistant_text")?.payload;
      })
      .toEqual({ text: "新しい相談です", parent_tool_use_id: null });
    expect((await f.snapshot(id)).body.pendingAnswers).toEqual(newPending);
    expect(
      await f.request(`${path}/send`, "POST", {
        questionSeq: requested.seq,
        confirmUnanswered: false,
      }),
    ).toEqual({
      status: 202,
      body: { result: "answered" },
    });
    expect(f.agent.receivedAnswers).toEqual([
      { requestId: requested.payload.request_id, answers: { 新しい質問: "B" } },
    ]);
  } finally {
    persistText.resolve();
  }
});

it("別の質問で用意した送信が遅れても、新しい質問の回答を配達しない", async () => {
  const f = await fixture({
    rules: [
      { match: "^質問$", steps: [{ ask: [question("前の質問")] }] },
      { match: "^別の指示$", steps: [{ ask: [question("新しい質問")] }, { end: "success" }] },
    ],
  });
  const id = await f.start();
  const { path, pending } = await saveStoppedAnswer(f, id);
  const oldSend = { questionSeq: pending.questionSeq, confirmUnanswered: false };
  expect(await f.send(id, "別の指示")).toEqual(delivered);
  const { events } = (await f.request<ConversationEventsPage>(`/conversations/${id}/events`)).body;
  const current = events.find(
    (event) => event.type === "question" && event.seq > pending.questionSeq,
  );
  if (current?.type !== "question") throw new Error("新しい質問がありません。");
  const different = { questionSeq: current.seq, answers: { "0": { choices: ["B"], text: null } } };
  expect(await f.request(path, "PUT", different)).toEqual({
    status: 200,
    body: { pendingAnswers: different },
  });

  const send = `${path}/send`;
  const conflict = {
    status: 409,
    body: {
      error: { code: "conflict", message: "回答する質問が変わりました。読み直してください。" },
    },
  };
  expect(await f.request(send, "POST", oldSend)).toEqual(conflict);
  expect(await f.request(send, "POST", { confirmUnanswered: false })).toEqual(conflict);
  expect((await f.snapshot(id)).body.pendingAnswers).toEqual(different);
  expect(
    await f.request(send, "POST", { questionSeq: current.seq, confirmUnanswered: false }),
  ).toEqual({
    status: 202,
    body: { result: "answered" },
  });
  expect(f.agent.receivedAnswers).toEqual([
    { requestId: current.payload.request_id, answers: { 新しい質問: "B" } },
  ]);
});

it("旧形式は最初の質問へだけ送り、遅れて届いても次の質問の回答を配達しない", async () => {
  const f = await fixture({
    rules: [
      { match: "^次の指示$", steps: [{ ask: [question("別の番の質問")] }, { end: "success" }] },
    ],
    fallback: [
      { ask: [question("最初の質問")] },
      { ask: [question("次の質問")] },
      { end: "success" },
    ],
  });
  const id = await f.start();
  await f.send(id, "質問");
  const path = `/conversations/${id}/answers`;
  const response = { status: 202, body: { result: "answered" } };
  const answers = { "0": { choices: ["A"], text: null } };
  const legacySend = { confirmUnanswered: false };
  const sentAnswers: unknown[] = [];
  const call = f.link.call.bind(f.link);
  f.link.call = (method, ipcPath, input) => {
    if (method === "POST" && ipcPath === path) sentAnswers.push(input);
    return call(method, ipcPath, input);
  };

  const saveAnswer = async (index: number) => {
    await expect
      .poll(async () => {
        const { events } = (await f.request<ConversationEventsPage>(`/conversations/${id}/events`))
          .body;
        return events.filter((event) => event.type === "question").length;
      })
      .toBe(index + 1);
    const { events } = (await f.request<ConversationEventsPage>(`/conversations/${id}/events`))
      .body;
    const current = events.filter((event) => event.type === "question")[index]!;
    const pending = { questionSeq: current.seq, answers };
    expect(await f.request(path, "PUT", pending)).toEqual({
      status: 200,
      body: { pendingAnswers: pending },
    });
    return current;
  };

  const first = await saveAnswer(0);
  expect(await f.request(`${path}/send`, "POST", legacySend)).toEqual(response);
  expect(sentAnswers.splice(0)).toEqual([
    { request_id: first.payload.request_id, question_seq: first.seq, answers },
  ]);
  const rejectLegacyAndSendCurrent = async (index: number) => {
    const current = await saveAnswer(index);
    expect(await f.request(`${path}/send`, "POST", legacySend)).toEqual({
      status: 409,
      body: {
        error: { code: "conflict", message: "回答する質問が変わりました。読み直してください。" },
      },
    });
    expect(sentAnswers).toEqual([]);
    expect(
      await f.request(`${path}/send`, "POST", { ...legacySend, questionSeq: current.seq }),
    ).toEqual(response);
    expect(sentAnswers.splice(0)).toEqual([
      { request_id: current.payload.request_id, question_seq: current.seq, answers },
    ]);
  };
  await rejectLegacyAndSendCurrent(1);
  await settled(f, id, "idle");
  expect(await f.send(id, "次の指示")).toEqual(delivered);
  await rejectLegacyAndSendCurrent(2);

  expect(f.agent.receivedAnswers.map((answer) => answer.answers)).toEqual([
    { 最初の質問: "A" },
    { 次の質問: "A" },
    { 別の番の質問: "A" },
  ]);
});

it("再起動しても前の番の回答を再利用せず、出力なしで終わった番より前の回答は保つ", async () => {
  const f = await fixture({
    rules: [
      { match: "^質問$", steps: [{ ask: [question("前の質問")] }] },
      {
        match: "^ツールだけ$",
        steps: [{ tool: "Read", input: { file_path: "notes.txt" } }, { end: "success" }],
      },
      { match: "^出力せずに終わる$", steps: [{ end: "success" }] },
    ],
  });
  const obsolete = await f.start();
  const valid = await f.start();
  const old = await saveStoppedAnswer(f, obsolete);
  const current = await saveStoppedAnswer(f, valid);
  expect(await f.send(obsolete, "ツールだけ")).toEqual(delivered);
  expect(await f.send(valid, "出力せずに終わる")).toEqual(delivered);
  await settled(f, obsolete, "idle");
  await settled(f, valid, "idle");

  f.database.sqlite.transaction(() => {
    f.database.sqlite
      .prepare("UPDATE questions SET answered=0 WHERE conversation_id=? AND seq=?")
      .run(obsolete, old.pending.questionSeq);
    f.database.sqlite
      .prepare(
        "INSERT OR REPLACE INTO pending_answers (conversation_id,question_seq,answers,updated_at) VALUES (?,?,?,?)",
      )
      .run(obsolete, old.pending.questionSeq, JSON.stringify(old.pending.answers), f.clock.now());
  })();
  await f.restart();

  expect((await f.snapshot(obsolete)).body.pendingAnswers).toBeNull();
  expect((await f.request(old.path, "PUT", old.pending)).status).toBe(409);
  expect((await f.request(`${old.path}/send`, "POST", { confirmUnanswered: false })).status).toBe(
    409,
  );
  expect((await f.snapshot(valid)).body.pendingAnswers).toEqual(current.pending);
  expect(await f.request(`${current.path}/send`, "POST", { confirmUnanswered: false })).toEqual({
    status: 202,
    body: { result: "delivered" },
  });
  expect(f.agent.sent.map((message) => message.text)).toEqual([
    "質問",
    "質問",
    "ツールだけ",
    "出力せずに終わる",
    "Q: 前の質問\nA: A",
  ]);
});

it("出力のない次の番を止めても前の回答を送れる", async () => {
  const f = await fixture({
    rules: [
      { match: "^質問$", steps: [{ ask: [question("前の質問")] }] },
      { match: "^出力を待つ$", steps: [{ hold: true }] },
    ],
  });
  const id = await f.start();
  const { path, pending } = await saveStoppedAnswer(f, id);

  expect(await f.send(id, "出力を待つ")).toEqual(delivered);
  expect((await f.snapshot(id)).body.pendingAnswers).toEqual(pending);
  expect((await f.request(`/conversations/${id}/stop`, "POST")).status).toBe(202);
  expect(await f.request(`${path}/send`, "POST", { confirmUnanswered: false })).toEqual({
    status: 202,
    body: { result: "delivered" },
  });
  expect(f.agent.sent.map((message) => message.text)).toEqual([
    "質問",
    "出力を待つ",
    "Q: 前の質問\nA: A",
  ]);
});

it("発言が保存されるまで前の回答を保ち、保存をまたいで処理中の回答を拒む", async () => {
  const f = await fixture({
    rules: [
      { match: "^質問$", steps: [{ ask: [question("前の質問")] }] },
      { match: "^別の指示$", steps: [{ text: "新しい発言" }, { hold: true }] },
    ],
  });
  const id = await f.start();
  const { path, pending } = await saveStoppedAnswer(f, id);
  const persistText = deferred();
  const reachedText = deferred();
  f.agent.beforeOutput = (output) => {
    if (output.kind !== "assistant_text") return;
    reachedText.resolve();
    return persistText.promise;
  };
  const answerChecked = deferred();
  const continueAnswer = deferred();
  f.runner().runtime.runOptions.registerDeliveryGuard(async (_conversation, input) => {
    if (input.origin === "answer_text") {
      answerChecked.resolve();
      await continueAnswer.promise;
    }
    return ok(undefined);
  });

  let answer: Promise<{ status: number; body: unknown }> | undefined;
  try {
    expect(await f.send(id, "別の指示")).toEqual(delivered);
    await reachedText.promise;
    expect((await f.snapshot(id)).body.pendingAnswers).toEqual(pending);
    answer = f.request(`${path}/send`, "POST", { confirmUnanswered: false });
    await answerChecked.promise;
    persistText.resolve();
    await expect.poll(async () => (await f.snapshot(id)).body.pendingAnswers).toBeNull();
    continueAnswer.resolve();

    expect((await answer).status).toBe(409);
    expect((await f.snapshot(id)).body.queue).toEqual([]);
    expect(f.agent.sent.map((message) => message.text)).toEqual(["質問", "別の指示"]);
  } finally {
    persistText.resolve();
    continueAnswer.resolve();
    await answer;
  }
});

it("停止した質問への保存済み回答は通常の指示として届けて閉じた会話も開き直す", async () => {
  const f = await fixture({
    rules: [
      { match: "^質問$", steps: [{ ask: [question("Q1"), question("Q2")] }, { hold: true }] },
    ],
    fallback: [{ hold: true }],
  });
  const id = await f.start();
  await f.send(id, "質問");
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((e) => e.type === "question")!;
  const answers = { "0": { choices: ["A"], text: null } };
  await f.request(`/conversations/${id}/answers`, "PUT", { questionSeq: q.seq, answers });
  await f.request(`/conversations/${id}/stop`, "POST");
  f.database.sqlite.prepare("UPDATE conversations SET closed_at=500 WHERE id=?").run(id);
  const send = `/conversations/${id}/answers/send`;
  expect(await f.request(send, "POST", { confirmUnanswered: true })).toEqual(
    changedAnswersResponse,
  );
  expect(await f.request(send, "POST", { questionSeq: q.seq, confirmUnanswered: true })).toEqual(
    changedAnswersResponse,
  );
  expect(
    await f.request(send, "POST", {
      questionSeq: q.seq,
      confirmUnanswered: true,
      confirmedAnswers: answers,
    }),
  ).toEqual({ status: 202, body: { result: "delivered" } });
  expect(f.agent.sent.map((m) => m.text)).toEqual([
    "質問",
    "Q: Q1\nA: A\n\nQ: Q2\nA: (開発者は答えなかった)",
  ]);
  expect((await f.snapshot(id)).body.conversation.closedAt).toBe(null);
});
it("古い履歴にこの版が知らない記録があっても、詳細に最新の許可要求を返す", async () => {
  const f = await fixture();
  const id = await f.start();
  const store = f.database.sqlite;
  const insert = store.prepare(
    "INSERT INTO conversation_events(conversation_id,seq,type,payload,created_at) VALUES (?,?,?,?,?)",
  );
  insert.run(
    id,
    1,
    "permission_request",
    JSON.stringify({ request_id: "old", tool_name: "Read", input: {} }),
    1,
  );
  insert.run(id, 2, "legacy_event", "{}", 2);
  insert.run(
    id,
    3,
    "permission_request",
    JSON.stringify({ request_id: "current", tool_name: "Bash", input: { command: "pwd" } }),
    3,
  );
  store
    .prepare("UPDATE conversations SET run_state='waiting_permission', last_seq=3 WHERE id=?")
    .run(id);

  expect((await f.snapshot(id)).body.pendingPermission).toEqual({
    requestId: "current",
    seq: 3,
    toolName: "Bash",
    summary: "pwd",
  });
});

it.each(["allow", "deny"])("許可の確認に%sを一度返す", async (decision) => {
  const f = await fixture({
    rules: [],
    fallback: [{ permission: { tool_name: "Bash", input: { command: "pwd" } } }, { hold: true }],
  });
  const id = await f.start();
  await f.send(id, "許可");
  await settled(f, id, "waiting_permission");
  const snapshot = (await f.snapshot(id)).body;
  const pending = snapshot.pendingPermission!;
  expect(pending).toEqual({
    requestId: pending.requestId,
    seq: 2,
    toolName: "Bash",
    summary: "pwd",
  });
  const path = `/conversations/${id}/permissions/${pending.requestId}`;
  expect(await f.request(path, "POST", { decision })).toEqual({
    status: 202,
    body: { runState: "working" },
  });
  expect(f.agent.permissionDecisions).toEqual([
    {
      requestId: pending.requestId,
      decision: decision === "allow" ? { behavior: "allow" } : { behavior: "deny", message: "" },
    },
  ]);
  expect((await f.request(path, "POST", { decision })).status).toBe(409);
});
it("閉じたスレッドと親は受理後だけ開き、ランナー不通やflow拒否では下書きと閉じた状態を保つ", async () => {
  const f = await fixture();
  const parent = await f.start();
  const id = await f.start();
  f.database.sqlite.prepare("UPDATE conversations SET closed_at=50").run();
  f.database.sqlite
    .prepare("UPDATE conversations SET kind='thread',parent_conversation_id=? WHERE id=?")
    .run(parent, id);
  await f.request(`/conversations/${id}/draft`, "PUT", {
    text: "残す",
    images: [],
    editedAt: 20,
    clientId: "tab",
  });
  f.runner().runtime.runOptions.registerDeliveryGuard(() =>
    err({ code: "conflict", message: "担当の会話ではありません" }),
  );
  expect(await f.send(id, "拒否")).toEqual({
    status: 409,
    body: { error: { code: "conflict", message: "担当の会話ではありません" } },
  });
  await f.restart();
  const acceptedStates: (number | null)[] = [];
  f.runner().runtime.runOptions.registerDeliveryGuard((conversation) => {
    acceptedStates.push(conversation.closedAt);
    return ok(undefined);
  });
  expect(await f.send(id, "残す")).toEqual(delivered);
  expect({
    acceptedStates,
    closed: f.database.sqlite.prepare("SELECT closed_at FROM conversations ORDER BY id").all(),
    draft: (await f.snapshot(id)).body.draft,
  }).toEqual({
    acceptedStates: [50],
    closed: [{ closed_at: null }, { closed_at: null }],
    draft: null,
  });
  f.database.sqlite.prepare("UPDATE conversations SET closed_at=70 WHERE id=?").run(id);
  await f.request(`/conversations/${id}/draft`, "PUT", {
    text: "失わない",
    images: [],
    editedAt: 2000,
    clientId: "tab",
  });
  await f.runner().shutdown();
  expect(await f.send(id, "接続失敗")).toEqual({ status: 503, body: { error: runnerUnavailable } });
  const snapshot = (await f.snapshot(id)).body;
  expect({
    closedAt: snapshot.conversation.closedAt,
    draft: snapshot.draft,
    sent: f.agent.sent.map((m) => m.text),
  }).toEqual({
    closedAt: 70,
    draft: { text: "失わない", images: [], updatedAt: 2000, updatedBy: "tab" },
    sent: ["残す"],
  });
});

it("重複したclientMessageIdは最初の受付を返し、リトライで新しい書きかけを消さない", async () => {
  const f = await fixture();
  const id = await f.start();
  expect(await f.send(id, "一度", "same")).toEqual(delivered);
  await f.request(`/conversations/${id}/draft`, "PUT", {
    text: "次の入力",
    images: [],
    editedAt: 2000,
    clientId: "tab",
  });
  expect(await f.send(id, "一度", "same")).toEqual(delivered);
  expect({
    sent: f.agent.sent.map((m) => m.text),
    draft: (await f.snapshot(id)).body.draft,
  }).toEqual({
    sent: ["一度"],
    draft: { text: "次の入力", images: [], updatedAt: 2000, updatedBy: "tab" },
  });
});

it("空・上限・未知の会話・削除済みプロジェクトを入口で検査する", async () => {
  const f = await fixture();
  const id = await f.start();
  expect(await f.send(id, "")).toEqual(invalid);
  expect(await f.send(id, "a".repeat(100001))).toEqual(invalid);
  expect(
    await f.request(`/conversations/${id}/draft`, "PUT", {
      text: "a".repeat(100001),
      images: [],
      editedAt: 1,
      clientId: "t",
    }),
  ).toEqual(invalid);
  expect(await f.upload(id, Buffer.alloc(5 * 1024 * 1024 + 1))).toEqual(invalid);
  expect(await f.upload(id, png, "text/plain")).toEqual(invalid);
  expect((await f.request("/conversations/missing")).status).toBe(404);
  f.database.sqlite.prepare("UPDATE projects SET removed_at=1 WHERE id='p'").run();
  expect(
    await f.request("/conversations", "POST", { projectId: "p", workspace: { kind: "project" } }),
  ).toEqual({
    status: 404,
    body: { error: { code: "not_found", message: "プロジェクトが見つかりません。" } },
  });
});

it("正常終了した番だけが預かった画像付き指示を順に届け、画面が無くても記録と配信が進む", async () => {
  const f = await fixture({
    rules: [
      {
        match: "^初回$",
        steps: [{ tool: "mcp__sukuna__gate", input: {}, result: "ignored" }, { end: "success" }],
      },
    ],
    fallback: [{ text: "配達後の応答" }, { hold: true }],
  });
  const entered = deferred();
  const release = deferred();
  f.runner().runtime.tools.register({
    name: "gate",
    description: "番の完了を待つ",
    input: {},
    alwaysLoad: true,
    handler: async () => {
      entered.resolve();
      await release.promise;
      return { text: "終了", isError: false };
    },
  });
  const id = await f.start();
  const a = await f.upload(id);
  const b = await f.upload(id);
  const frames: unknown[] = [];
  const client = {
    bufferedAmount: 0,
    send: (text: string) => frames.push(JSON.parse(text)),
    close: () => {},
  };
  f.hub.add(client);
  f.hub.receive(client, { op: "subscribe", topic: `conversation:${id}` });
  f.link.start();
  expect(await f.send(id, "初回")).toEqual(delivered);
  await entered.promise;
  const first = await f.send(id, "先の指示", "auto-a", "send", [a.body.image.id]);
  const second = await f.send(id, "後の指示", "auto-b", "send", [b.body.image.id]);
  expect([first.body.result, second.body.result]).toEqual(["queued", "queued"]);
  expect(f.agent.messages).toEqual([{ text: "初回", images: [], uuid: "uuid-1" }]);
  release.resolve();
  await expect.poll(() => f.agent.messages.length).toBe(2);
  expect(f.agent.messages).toEqual([
    { text: "初回", images: [], uuid: "uuid-1" },
    {
      text: "先の指示\n\n後の指示",
      images: [
        { data: png, mediaType: "image/png" },
        { data: png, mediaType: "image/png" },
      ],
    },
  ]);
  await expect
    .poll(
      () =>
        f
          .runner()
          .runtime.store.events(id)
          .filter((e) => e.type === "assistant_text").length,
    )
    .toBe(1);
  const page = await f.request<ConversationEventsPage>(`/conversations/${id}/events?after=1`);
  expect(page.body.events.map((e) => e.type)).toEqual([
    "tool_use",
    "tool_result",
    "turn_end",
    "user_message",
    "assistant_text",
  ]);
  expect((await f.snapshot(id)).body.queue).toEqual([]);
  const replay: unknown[] = [];
  const reopenedClient = {
    bufferedAmount: 0,
    send: (text: string) => replay.push(JSON.parse(text)),
    close: () => {},
  };
  f.hub.add(reopenedClient);
  f.hub.receive(reopenedClient, { op: "subscribe", topic: `conversation:${id}`, after: 4 });
  expect(replay).toEqual(
    f
      .runner()
      .runtime.store.events(id)
      .filter((event) => event.seq > 4)
      .map((event) => ({
        topic: `conversation:${id}`,
        seq: event.seq,
        type: "event",
        payload: {
          conversation_id: id,
          seq: event.seq,
          type: event.type,
          payload: event.payload,
          sdk_uuid: event.sdkUuid ?? null,
          created_at: 1000,
        },
      })),
  );
  expect({
    permissionMode: f.agent.opened[0]!.permissionMode,
    decisions: f.agent.permissionDecisions,
  }).toEqual({ permissionMode: "bypassPermissions", decisions: [] });
  await f.snapshot(id);
  expect(await f.request(`/conversations/${await f.start()}/commands`)).toEqual({
    status: 200,
    body: {
      commands: [{ name: "dev-spec", description: "設計ループ。手順を進める" }],
      loading: false,
    },
  });
});

it("自動配達で消えた画像は外して届け、info通知を配信する", async () => {
  const f = await fixture({
    rules: [
      {
        match: "^初回$",
        steps: [{ tool: "mcp__sukuna__gate", input: {}, result: "ignored" }, { end: "success" }],
      },
    ],
    fallback: [{ hold: true }],
  });
  const entered = deferred();
  const release = deferred();
  f.runner().runtime.tools.register({
    name: "gate",
    description: "待つ",
    input: {},
    alwaysLoad: true,
    handler: async () => {
      entered.resolve();
      await release.promise;
      return { text: "完了", isError: false };
    },
  });
  const id = await f.start();
  const uploaded = await f.upload(id);
  await f.send(id, "初回");
  await entered.promise;
  await f.send(id, "画像が無くなる指示", "missing-auto", "send", [uploaded.body.image.id]);
  rmSync(join(f.home, "images", id, `${uploaded.body.image.id}.png`));
  const info = deferred();
  f.runner().changes.subscribe((notice) => {
    if (notice.kind === "notice") {
      f.notices.push(notice);
      info.resolve();
    }
  });
  release.resolve();
  await info.promise;
  expect({ messages: f.agent.messages, notice: f.notices }).toEqual({
    messages: [
      { text: "初回", images: [], uuid: "uuid-1" },
      { text: "画像が無くなる指示", images: [] },
    ],
    notice: [
      {
        kind: "notice",
        level: "info",
        conversation_id: id,
        message: "画像 1 件が見つからないため、外して届けました",
      },
    ],
  });
});

it("指示の受理待ちに別タブが保存した下書きは成功後も消さない", async () => {
  const f = await fixture();
  const id = await f.start();
  await f.send(id, "最初");
  await f.request(`/conversations/${id}/draft`, "PUT", {
    text: "送る",
    images: [],
    clientId: "tab-a",
    editedAt: 2000,
  });
  const entered = deferred();
  const release = deferred();
  f.agent.beforeInterrupt = async () => {
    entered.resolve();
    await release.promise;
  };
  const pending = f.send(id, "送る", "race", "interrupt");
  await entered.promise;
  await f.request(`/conversations/${id}/draft`, "PUT", {
    text: "別タブの入力",
    images: [],
    clientId: "tab-b",
    editedAt: 3000,
  });
  release.resolve();
  expect(await pending).toEqual(delivered);
  expect((await f.snapshot(id)).body.draft).toEqual({
    text: "別タブの入力",
    images: [],
    updatedBy: "tab-b",
    updatedAt: 3000,
  });
});

it("同時に届く回答の送信は一回だけ受け付け、同じ回答を指示として送り直さない", async () => {
  const f = await fixture({ rules: [], fallback: [{ ask: [question("Q1")] }, { hold: true }] });
  const id = await f.start();
  await f.send(id, "質問");
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "question")!;
  await f.request(`/conversations/${id}/answers`, "PUT", {
    questionSeq: q.seq,
    answers: { "0": { choices: ["A"], text: null } },
  });
  const results = await Promise.all([
    f.request(`/conversations/${id}/answers/send`, "POST", { confirmUnanswered: false }),
    f.request(`/conversations/${id}/answers/send`, "POST", { confirmUnanswered: false }),
  ]);
  expect(results).toEqual([
    { status: 202, body: { result: "answered" } },
    {
      status: 409,
      body: {
        error: {
          code: "conflict",
          message: "会話の状態が変わりました。もう一度操作してください。",
        },
      },
    },
  ]);
  expect({
    answers: f.agent.receivedAnswers,
    sent: f.agent.sent.map((message) => message.text),
  }).toEqual({
    answers: [
      { requestId: q.type === "question" ? q.payload.request_id : "", answers: { Q1: "A" } },
    ],
    sent: ["質問"],
  });
});

it("保存前に編集して送った初回の指示も、受理したら古い下書きを消す", async () => {
  const f = await fixture();
  const id = await f.start();
  await f.request(`/conversations/${id}/draft`, "PUT", {
    text: "書きかけ",
    images: [],
    clientId: "tab",
    editedAt: 20,
  });
  expect(await f.send(id, "書きかけを完成させた指示", "fresh")).toEqual(delivered);
  expect({
    draft: (await f.snapshot(id)).body.draft,
    sent: f.agent.sent.map((message) => message.text),
  }).toEqual({ draft: null, sent: ["書きかけを完成させた指示"] });
});

it("キューだけを配達して閉じた会話を開き直しても、未送信の本文と画像の下書きは残る", async () => {
  const f = await fixture();
  const id = await f.start();
  await f.send(id, "最初");
  await f.send(id, "預ける", "queue-only");
  const image = (await f.upload(id)).body.image.id;
  const draft = {
    text: "まだ送らない書きかけ",
    images: [image],
    updatedAt: 4000,
    updatedBy: "tab-a",
  };
  await f.request(`/conversations/${id}/draft`, "PUT", {
    text: draft.text,
    images: draft.images,
    editedAt: draft.updatedAt,
    clientId: draft.updatedBy,
  });
  await f.request(`/conversations/${id}/stop`, "POST");
  f.database.sqlite.prepare("UPDATE conversations SET closed_at=500 WHERE id=?").run(id);
  expect(await f.send(id, "", "deliver-only")).toEqual(delivered);
  const snapshot = (await f.snapshot(id)).body;
  expect({
    draft: snapshot.draft,
    closedAt: snapshot.conversation.closedAt,
    messages: f.agent.messages,
  }).toEqual({
    draft,
    closedAt: null,
    messages: [
      { text: "最初", images: [], uuid: "uuid-1" },
      { text: "預ける", images: [] },
    ],
  });
});

it.each(["text", "image"])(
  "割り込み待ちの同じミリ秒に%sを取り消した場合も戻した下書きは消さない",
  async (kind) => {
    const f = await fixture();
    const id = await f.start();
    f.clock.time = 4000;
    await f.send(id, "最初");
    const image = (await f.upload(id)).body.image.id;
    const queued = await f.send(
      id,
      kind === "text" ? "取り消して残す内容" : "",
      "returned",
      "send",
      kind === "image" ? [image] : [],
    );
    await f.request(`/conversations/${id}/draft`, "PUT", {
      text: "送る本文",
      images: [],
      clientId: "tab-a",
      editedAt: 4000,
    });
    const entered = deferred();
    const release = deferred();
    f.agent.beforeInterrupt = async () => {
      entered.resolve();
      await release.promise;
    };
    const pending = f.send(id, "送る本文", "same-ms", "interrupt");
    await entered.promise;
    expect(
      await f.request(`/conversations/${id}/queue/${queued.body.queueItem!.id}`, "DELETE"),
    ).toEqual({ status: 204, body: null });
    const returned = (await f.snapshot(id)).body.draft;
    const expected = {
      text: kind === "text" ? "送る本文\n\n取り消して残す内容" : "送る本文",
      images: kind === "image" ? [image] : [],
      updatedAt: 4000,
      updatedBy: "tab-a",
    };
    expect(returned).toEqual(expected);
    release.resolve();
    expect(await pending).toEqual(delivered);
    expect({ draft: (await f.snapshot(id)).body.draft, messages: f.agent.messages }).toEqual({
      draft: expected,
      messages: [
        { text: "最初", images: [], uuid: "uuid-1" },
        { text: "送る本文", images: [] },
      ],
    });
  },
);

it.each(["send", "interrupt"])(
  "配達判定の待機中に番が正常終了した%sは、最新の状態で直接届ける",
  async (mode) => {
    const f = await fixture({
      rules: [
        {
          match: "^最初$",
          steps: [{ tool: "mcp__sukuna__gate", input: {}, result: "ignored" }, { end: "success" }],
        },
      ],
      fallback: [{ hold: true }],
    });
    const turnEntered = deferred();
    const finishTurn = deferred();
    f.runner().runtime.tools.register({
      name: "gate",
      description: "番を終える時点を決める",
      input: {},
      alwaysLoad: true,
      handler: async () => {
        turnEntered.resolve();
        await finishTurn.promise;
        return { text: "完了", isError: false };
      },
    });
    const id = await f.start();
    await f.send(id, "最初");
    await turnEntered.promise;
    const guardEntered = deferred();
    const releaseGuard = deferred();
    let guards = 0;
    let interrupts = 0;
    f.agent.beforeInterrupt = async () => {
      interrupts += 1;
    };
    f.runner().runtime.runOptions.registerDeliveryGuard(async () => {
      guards += 1;
      guardEntered.resolve();
      await releaseGuard.promise;
      return ok(undefined);
    });
    const pending = f.send(id, "次の指示", "guard-race", mode);
    await guardEntered.promise;
    finishTurn.resolve();
    await settled(f, id, "idle");
    releaseGuard.resolve();
    expect(await pending).toEqual(delivered);
    expect({
      state: f.runner().runtime.store.get(id)!.runState,
      queue: f.runner().runtime.store.queue(id),
      sent: f.agent.sent.map((message) => message.text),
      origins: f
        .runner()
        .runtime.store.events(id)
        .flatMap((event) => (event.type === "user_message" ? [event.payload.origin] : [])),
      guards,
      interrupts,
    }).toEqual({
      state: "working",
      queue: [],
      sent: ["最初", "次の指示"],
      origins: ["developer", "developer"],
      guards: 1,
      interrupts: 0,
    });
  },
);

it.each(["draft", "stock"])(
  "空の割り込みを待つ間に最後の%sキューを取り消すと、空文を配達せず戻した内容を保つ",
  async (source) => {
    const f = await fixture();
    const id = await f.start();
    await f.send(id, "最初");
    const queued = await f.send(id, "取り消す内容", "cancel-all");
    const itemId = queued.body.queueItem!.id;
    if (source === "stock") {
      f.database.sqlite
        .prepare(
          "INSERT INTO stock_items (id,conversation_id,kind,text,state,sent_at) VALUES ('return-stock',?,'instruction','取り消す内容','sent',1000)",
        )
        .run(id);
      f.database.sqlite
        .prepare("UPDATE queued_instructions SET stock_item_id='return-stock' WHERE id=?")
        .run(itemId);
    }
    const entered = deferred();
    const release = deferred();
    f.agent.beforeInterrupt = async () => {
      entered.resolve();
      await release.promise;
    };
    const pending = f.send(id, "", "empty-interrupt", "interrupt");
    await entered.promise;
    expect(await f.request(`/conversations/${id}/queue/${itemId}`, "DELETE")).toEqual({
      status: 204,
      body: null,
    });
    release.resolve();
    expect(await pending).toEqual(invalid);
    const state = (await f.snapshot(id)).body;
    expect({
      state: state.conversation.runState,
      reason: state.conversation.stopReason,
      queue: state.queue,
      draft: state.draft,
      messages: f.agent.messages,
      events: f
        .runner()
        .runtime.store.events(id)
        .map((event) => event.type),
      stock:
        f.database.sqlite
          .prepare("SELECT state,sent_seq FROM stock_items WHERE id='return-stock'")
          .get() ?? null,
    }).toEqual({
      state: "failed",
      reason: "error",
      queue: [],
      draft:
        source === "draft"
          ? { text: "取り消す内容", images: [], updatedAt: 1000, updatedBy: "cancel-all" }
          : null,
      messages: [{ text: "最初", images: [], uuid: "uuid-1" }],
      events: ["user_message", "assistant_text", "turn_end", "stopped"],
      stock: source === "stock" ? { state: "stocked", sent_seq: null } : null,
    });
    f.agent.beforeInterrupt = undefined;
    expect(await f.send(id, "次の指示", "empty-interrupt")).toEqual(delivered);
    expect(f.agent.sent.map((message) => message.text)).toEqual(["最初", "次の指示"]);
  },
);

it("明示キュー配達の判定待ちに最後の項目を取り消すと、実IPCは空文の受付を作らない", async () => {
  const f = await fixture();
  const id = await f.start();
  await f.send(id, "最初");
  const queued = await f.send(id, "戻す内容", "manual-cancel");
  await f.request(`/conversations/${id}/stop`, "POST");
  const before = f.runner().runtime.store.events(id);
  const entered = deferred();
  const release = deferred();
  f.runner().runtime.runOptions.registerDeliveryGuard(async () => {
    entered.resolve();
    await release.promise;
    return ok(undefined);
  });
  const pending = f.link.call("POST", `/conversations/${id}/queue/deliver`);
  await entered.promise;
  expect(
    await f.request(`/conversations/${id}/queue/${queued.body.queueItem!.id}`, "DELETE"),
  ).toEqual({ status: 204, body: null });
  release.resolve();
  expect((await pending)._unsafeUnwrap()).toEqual({ status: 400, body: invalid.body });
  const snapshot = (await f.snapshot(id)).body;
  expect({
    state: snapshot.conversation.runState,
    draft: snapshot.draft,
    queue: snapshot.queue,
    messages: f.agent.messages,
    events: f.runner().runtime.store.events(id),
  }).toEqual({
    state: "stopped",
    draft: { text: "戻す内容", images: [], updatedAt: 1000, updatedBy: "manual-cancel" },
    queue: [],
    messages: [{ text: "最初", images: [], uuid: "uuid-1" }],
    events: before,
  });
});

it.each(["invalid_input", "internal"])(
  "割り込み停止後の画像%sでも未配達の内容を保ち、修正して通常送信すると続けられる",
  async (code) => {
    const f = await fixture();
    const id = await f.start();
    await f.send(id, "最初");
    const image = (await f.upload(id)).body.image.id;
    const queued = await f.send(id, "預ける内容", "image-queue", "send", [image]);
    const itemId = queued.body.queueItem!.id;
    await f.request(`/conversations/${id}/draft`, "PUT", {
      text: "次の指示",
      images: [],
      clientId: "tab",
      editedAt: 1000,
    });
    const original = f.runner().runtime.options.images;
    let fail = false;
    const imageError = {
      code: "internal" as const,
      message: "画像を読み取れませんでした。もう一度操作してください。",
    };
    if (code === "internal")
      f.runner().runtime.options.images = {
        read: (conversationId, imageId) =>
          fail ? err(imageError) : original.read(conversationId, imageId),
      };
    const notices: unknown[] = [];
    f.runner().changes.subscribe((notice) => {
      if (notice.kind === "notice") notices.push(notice);
    });
    const entered = deferred();
    const release = deferred();
    f.agent.beforeInterrupt = async () => {
      entered.resolve();
      await release.promise;
    };
    const pending = f.send(id, "次の指示", "image-retry", "interrupt");
    await entered.promise;
    const missing = "01J00000000000000000000999";
    if (code === "invalid_input")
      expect(
        (
          await f.request(`/conversations/${id}/queue/${itemId}`, "PATCH", {
            text: "預ける内容",
            images: [missing],
          })
        ).status,
      ).toBe(200);
    fail = true;
    release.resolve();
    const error =
      code === "invalid_input"
        ? { code, message: "画像が見つかりません。貼り直してください" }
        : imageError;
    expect(await pending).toEqual({
      status: code === "invalid_input" ? 400 : 500,
      body: { error },
    });
    const snapshot = (await f.snapshot(id)).body;
    expect({
      state: snapshot.conversation.runState,
      reason: snapshot.conversation.stopReason,
      draft: snapshot.draft,
      queue: snapshot.queue,
      messages: f.agent.messages,
      stopped: f
        .runner()
        .runtime.store.events(id)
        .filter((event) => event.type === "stopped")
        .map((event) => event.payload),
      receipts: f
        .runner()
        .runtime.store.events(id)
        .flatMap((event) => (event.type === "user_message" ? event.payload.client_ids : [])),
      notices,
    }).toEqual({
      state: "failed",
      reason: "error",
      draft: { text: "次の指示", images: [], updatedAt: 1000, updatedBy: "tab" },
      queue: [
        { ...queued.body.queueItem!, images: code === "invalid_input" ? [missing] : [image] },
      ],
      messages: [{ text: "最初", images: [], uuid: "uuid-1" }],
      stopped: [{ reason: "error", detail: error.message, tasks_stopped: true }],
      receipts: ["最初"],
      notices: [],
    });
    fail = false;
    f.agent.beforeInterrupt = undefined;
    expect(
      (
        await f.request(`/conversations/${id}/queue/${itemId}`, "PATCH", {
          text: "直した内容",
          images: [],
        })
      ).status,
    ).toBe(200);
    expect(await f.send(id, "次の指示", "image-retry")).toEqual(delivered);
    expect({
      messages: f.agent.messages,
      draft: (await f.snapshot(id)).body.draft,
      queue: f.runner().runtime.store.queue(id),
    }).toEqual({
      messages: [
        { text: "最初", images: [], uuid: "uuid-1" },
        { text: "直した内容\n\n次の指示", images: [] },
      ],
      draft: null,
      queue: [],
    });
  },
);

it.each(["text", "image"])(
  "空の割り込みの待機中に一部を取り消しても、残る%sの指示だけを届ける",
  async (kind) => {
    const f = await fixture();
    const id = await f.start();
    await f.send(id, "最初");
    const cancelled = await f.send(id, "取り消した指示", "cancel-one");
    const image = (await f.upload(id)).body.image.id;
    await f.send(
      id,
      kind === "text" ? "残る指示" : "",
      "remaining",
      "send",
      kind === "image" ? [image] : [],
    );
    const entered = deferred();
    const release = deferred();
    f.agent.beforeInterrupt = async () => {
      entered.resolve();
      await release.promise;
    };
    const pending = f.send(id, "", "remaining-delivery", "interrupt");
    await entered.promise;
    expect(
      await f.request(`/conversations/${id}/queue/${cancelled.body.queueItem!.id}`, "DELETE"),
    ).toEqual({ status: 204, body: null });
    release.resolve();
    expect(await pending).toEqual(delivered);
    expect({
      draft: (await f.snapshot(id)).body.draft,
      messages: f.agent.messages,
      queue: f.runner().runtime.store.queue(id),
      stopped: f
        .runner()
        .runtime.store.events(id)
        .filter((event) => event.type === "stopped"),
    }).toEqual({
      draft: { text: "取り消した指示", images: [], updatedAt: 1000, updatedBy: "cancel-one" },
      messages: [
        { text: "最初", images: [], uuid: "uuid-1" },
        {
          text: kind === "text" ? "残る指示" : "",
          images: kind === "image" ? [{ data: png, mediaType: "image/png" }] : [],
        },
      ],
      queue: [],
      stopped: [],
    });
  },
);

it.each([
  { text: "", missing: 0 },
  { text: "残る本文", missing: 2 },
  { text: "", missing: 1 },
  { text: "", missing: 2 },
])(
  "自動配達は本文 '$text'・画像の欠落 $missing 件を扱い、全欠落は添付し直して送れる",
  async ({ text, missing }) => {
    const f = await fixture({
      rules: [
        {
          match: "^初回$",
          steps: [
            { tool: "mcp__sukuna__image_gate", input: {}, result: "ignored" },
            { end: "success" },
          ],
        },
      ],
      fallback: [{ hold: true }],
    });
    const entered = deferred();
    const release = deferred();
    f.runner().runtime.tools.register({
      name: "image_gate",
      description: "画像の配達前を待つ",
      input: {},
      alwaysLoad: true,
      handler: async () => {
        entered.resolve();
        await release.promise;
        return { text: "完了", isError: false };
      },
    });
    const id = await f.start();
    const images = [(await f.upload(id)).body.image.id, (await f.upload(id)).body.image.id];
    const draftImage = (await f.upload(id)).body.image.id;
    await f.send(id, "初回");
    await entered.promise;
    const queued = await f.send(id, text, "boundary-queued", "send", images);
    const item = queued.body.queueItem!;
    expect(queued).toEqual({
      status: 202,
      body: {
        result: "queued",
        queueItem: {
          id: item.id,
          text,
          images,
          position: 1,
          stockItemId: null,
          clientId: "boundary-queued",
          createdAt: 1000,
        },
      },
    });
    const draft = {
      text: "未送信の下書き",
      images: [draftImage],
      updatedAt: 2000,
      updatedBy: "tab",
    };
    await f.request(`/conversations/${id}/draft`, "PUT", {
      text: draft.text,
      images: draft.images,
      editedAt: draft.updatedAt,
      clientId: draft.updatedBy,
    });
    for (const image of images.slice(0, missing))
      rmSync(join(f.home, "images", id, `${image}.png`));
    const notices: unknown[] = [];
    f.runner().changes.subscribe((notice) => {
      if (notice.kind === "notice") notices.push(notice);
    });
    const ended = deferred();
    f.runner().runtime.subscribe((signal) => {
      if (signal.type === "turnEnded" && signal.conversationId === id) ended.resolve();
    });
    release.resolve();
    await ended.promise;
    await f.runner().runtime.serial(id, async () => ok(undefined));
    const stalled = !text && missing === 2;
    const expectedError =
      "画像が見つからないため、指示を届けられませんでした。画像を添付し直して、もう一度送ってください。";
    const snapshot = (await f.snapshot(id)).body;
    const messages = f
      .runner()
      .runtime.store.events(id)
      .filter((event) => event.type === "user_message");
    expect({
      sent: f.agent.messages,
      state: snapshot.conversation.runState,
      queue: snapshot.queue,
      draft: snapshot.draft,
      notices,
      deliveredEvents: messages.slice(1).map((event) => event.payload),
    }).toEqual({
      sent: [
        { text: "初回", images: [], uuid: "uuid-1" },
        ...(stalled
          ? []
          : [
              {
                text,
                images: images.slice(missing).map(() => ({ data: png, mediaType: "image/png" })),
              },
            ]),
      ],
      state: stalled ? "idle" : "working",
      queue: stalled ? [item] : [],
      draft,
      notices: missing
        ? [
            {
              kind: "notice",
              level: stalled ? "error" : "info",
              conversation_id: id,
              message: stalled
                ? expectedError
                : `画像 ${missing} 件が見つからないため、外して届けました`,
            },
          ]
        : [],
      deliveredEvents: stalled
        ? []
        : [
            {
              text,
              images: images
                .slice(missing)
                .map((image) => ({ path: `images/${id}/${image}.png`, media_type: "image/png" })),
              origin: "queued",
              client_ids: ["boundary-queued"],
              queued_ids: [item.id],
              client_receipts: [
                {
                  client_id: "boundary-queued",
                  result: "queued",
                  queued_id: item.id,
                  received_at: 1000,
                },
              ],
            },
          ],
    });
    if (stalled) {
      expect(await f.send(id, text, "boundary-queued", "send", images)).toEqual(queued);
      const replacement = (await f.upload(id)).body.image.id;
      expect(
        await f.request(`/conversations/${id}/queue/${item.id}`, "PATCH", {
          text,
          images: [replacement],
        }),
      ).toEqual({ status: 200, body: { queueItem: { ...item, images: [replacement] } } });
      expect(await f.send(id, "", "repaired-delivery")).toEqual(delivered);
      const last = f
        .runner()
        .runtime.store.events(id)
        .filter((event) => event.type === "user_message")
        .at(-1)!;
      expect({
        sent: f.agent.messages,
        queue: (await f.snapshot(id)).body.queue,
        draft: (await f.snapshot(id)).body.draft,
        delivered: last.payload,
      }).toEqual({
        sent: [
          { text: "初回", images: [], uuid: "uuid-1" },
          { text: "", images: [{ data: png, mediaType: "image/png" }] },
        ],
        queue: [],
        draft,
        delivered: {
          text: "",
          images: [{ path: `images/${id}/${replacement}.png`, media_type: "image/png" }],
          origin: "developer",
          client_ids: ["boundary-queued", "repaired-delivery"],
          queued_ids: [item.id],
          client_receipts: [
            {
              client_id: "boundary-queued",
              result: "queued",
              queued_id: item.id,
              received_at: 1000,
            },
            { client_id: "repaired-delivery", result: "delivered", received_at: 1000 },
          ],
        },
      });
      const before = f.agent.messages.length;
      expect(await f.send(id, text, "boundary-queued", "send", images)).toEqual({
        status: 202,
        body: { result: "queued", queueItem: null },
      });
      expect(f.agent.messages.length).toBe(before);
    }
  },
);

it.each(["edit", "cancel-all-draft", "cancel-all-stock", "cancel-one"])(
  "作業場所の古い出力を待つ間の %s は、検証済みの作業場所と最新のキューで配達する",
  async (action) => {
    const f = await fixture();
    const id = await f.start();
    const oldCwd = join(f.home, "old-workspace");
    const newCwd = join(f.home, "new-workspace");
    mkdirSync(oldCwd);
    mkdirSync(newCwd);
    const recordWorktree = f.database.sqlite.prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES (?,'p',?,?,'user')",
    );
    recordWorktree.run("old-worktree", oldCwd, "old");
    recordWorktree.run("verified-worktree", newCwd, "new");
    const activity = createWorktreeActivity(f.database.directories.state);
    activity.run((reservation) => {
      reservation.acquire(["old-worktree"]);
      f.database.sqlite
        .prepare("UPDATE conversations SET cwd=?,worktree_id='old-worktree' WHERE id=?")
        .run(oldCwd, id);
    });
    await f.send(id, "最初");
    const originalImage = (await f.upload(id)).body.image.id;
    const changedBytes = Buffer.from("GIF89a");
    const changedImage = (await f.upload(id, changedBytes, "image/gif")).body.image.id;
    const queued = await f.send(id, "古い本文", "old-queued", "send", [originalImage]);
    const item = queued.body.queueItem!;
    const remaining =
      action === "cancel-one"
        ? await f.send(id, "残る本文", "remaining-queued", "send", [changedImage])
        : undefined;
    if (action === "cancel-all-stock") {
      f.database.sqlite
        .prepare(
          "INSERT INTO stock_items (id,conversation_id,kind,text,state,sent_at) VALUES ('close-stock',?,'instruction','古い本文','sent',1000)",
        )
        .run(id);
      f.database.sqlite
        .prepare("UPDATE queued_instructions SET stock_item_id='close-stock' WHERE id=?")
        .run(item.id);
    }
    expect(await f.request(`/conversations/${id}/stop`, "POST")).toEqual({
      status: 202,
      body: { runState: "stopped" },
    });
    const oldEvents = f.runner().runtime.store.events(id);
    activity.run((reservation) => {
      reservation.acquire(["old-worktree", "verified-worktree"]);
      f.database.sqlite
        .prepare("UPDATE conversations SET cwd=?,worktree_id=NULL WHERE id=?")
        .run(newCwd, id);
    });
    const entered = deferred();
    const release = deferred();
    f.agent.beforeOutputEnd = async () => {
      entered.resolve();
      await release.promise;
    };
    let leaseHeldAtSend = false;
    f.agent.beforeSend = (params) => {
      if (params.cwd === newCwd) {
        const lease = activity.acquire(["verified-worktree"]);
        leaseHeldAtSend = lease.isErr();
        if (lease.isOk()) lease.value.release();
      }
    };
    const pending = f.send(id, action === "edit" ? "末尾の指示" : "", "close-delivery");
    try {
      await entered.promise;
      const available = activity.acquire(["old-worktree", "verified-worktree"]);
      expect(available.isOk()).toBe(true);
      available._unsafeUnwrap().release();
      if (action === "edit")
        expect(
          await f.request(`/conversations/${id}/queue/${item.id}`, "PATCH", {
            text: "編集した本文",
            images: [changedImage],
          }),
        ).toEqual({
          status: 200,
          body: { queueItem: { ...item, text: "編集した本文", images: [changedImage] } },
        });
      else
        expect(await f.request(`/conversations/${id}/queue/${item.id}`, "DELETE")).toEqual({
          status: 204,
          body: null,
        });
      const returnedDraft = (await f.snapshot(id)).body.draft;
      release.resolve();
      if (action.startsWith("cancel-all")) {
        expect(await pending).toEqual(invalid);
        expect({
          opened: f.agent.opened.length,
          messages: f.agent.messages,
          events: f.runner().runtime.store.events(id),
          queue: f.runner().runtime.store.queue(id),
          draft: (await f.snapshot(id)).body.draft,
          receipt: f.runner().runtime.store.duplicate(id, "close-delivery", 0),
          stock:
            f.database.sqlite
              .prepare("SELECT state,sent_seq FROM stock_items WHERE id='close-stock'")
              .get() ?? null,
        }).toEqual({
          opened: 1,
          messages: [{ text: "最初", images: [], uuid: "uuid-1" }],
          events: oldEvents,
          queue: [],
          draft: returnedDraft,
          receipt: null,
          stock: action === "cancel-all-stock" ? { state: "stocked", sent_seq: null } : null,
        });
        expect(returnedDraft).toEqual(
          action === "cancel-all-stock"
            ? null
            : {
                text: "古い本文",
                images: [originalImage],
                updatedAt: 1000,
                updatedBy: "old-queued",
              },
        );
      } else {
        expect(await pending).toEqual(delivered);
        const retained = action === "edit" ? item : remaining!.body.queueItem!;
        const text = action === "edit" ? "編集した本文\n\n末尾の指示" : "残る本文";
        const event = f
          .runner()
          .runtime.store.events(id)
          .filter((event) => event.type === "user_message")
          .at(-1)!;
        expect({
          opened: f.agent.opened.map((params) => ({
            cwd: params.cwd,
            sessionId: params.sessionId,
            resume: params.resume,
          })),
          actualWorktreeId: f.runner().runtime.executions.get(id)?.worktreeId,
          savedWorktreeId: f.runner().runtime.store.get(id)!.worktreeId,
          leaseHeldAtSend,
          sent: f.agent.messages,
          event: event.payload,
          queue: (await f.snapshot(id)).body.queue,
          draft: (await f.snapshot(id)).body.draft,
        }).toEqual({
          opened: [
            { cwd: oldCwd, sessionId: f.agent.opened[0]!.sessionId, resume: false },
            { cwd: newCwd, sessionId: f.agent.opened[0]!.sessionId, resume: true },
          ],
          actualWorktreeId: "verified-worktree",
          savedWorktreeId: null,
          leaseHeldAtSend: true,
          sent: [
            { text: "最初", images: [], uuid: "uuid-1" },
            { text, images: [{ data: changedBytes, mediaType: "image/gif" }] },
          ],
          event: {
            text,
            images: [{ path: `images/${id}/${changedImage}.gif`, media_type: "image/gif" }],
            origin: "developer",
            client_ids: [retained.clientId, "close-delivery"],
            queued_ids: [retained.id],
            client_receipts: [
              {
                client_id: retained.clientId,
                result: "queued",
                queued_id: retained.id,
                received_at: 1000,
              },
              { client_id: "close-delivery", result: "delivered", received_at: 1000 },
            ],
          },
          queue: [],
          draft: returnedDraft,
        });
      }
    } finally {
      release.resolve();
      await pending;
    }
  },
);

let queueServer: Promise<{ port: number; stop(): Promise<void> }> | undefined;
afterAll(async () => {
  await (await queueServer)?.stop();
});

function startQueueServer() {
  const code = `
    import {createServer} from 'vite';
    import {serve} from '@hono/node-server';
    import {Hono} from 'hono';
    import Database from 'better-sqlite3';
    import {err} from 'neverthrow';
    const loader = await createServer({configFile:false,root:process.cwd(),envDir:false,server:{middlewareMode:true,ws:false,watch:null},optimizeDeps:{entries:[]}});
    const {createConversationRoutes} = await loader.ssrLoadModule('/src/server/modules/conversation/adapter/http.ts');
    const {createConversationDependencies} = await loader.ssrLoadModule('/src/server/modules/conversation/adapter/dependencies.ts');
    const server = serve({port:0,hostname:'127.0.0.1',fetch:async(request)=>{
      const sqlite = new Database(request.headers.get('x-queue-database'));
      try {
        const deps = createConversationDependencies({sqlite,home:request.headers.get('x-queue-home'),runner:{call:async()=>err({code:'runner_unavailable',message:'unused'})},id:()=> 'unused',now:()=>1000,changed:()=>{},reopened:()=>{}});
        return await new Hono().route('/api',createConversationRoutes(deps)).fetch(request);
      } finally {
        sqlite.close();
      }
    }},info=>console.log(JSON.stringify({port:info.port})));
    process.on('SIGTERM',()=>server.close(async()=>{await loader.close();process.exit(0);}));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
    cwd: fileURLToPath(new URL("../../../../../", import.meta.url)),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", (data: Buffer) => (errors += data.toString()));
  const lines = createInterface({ input: child.stdout });
  return new Promise<{ port: number; stop(): Promise<void> }>((resolve, reject) => {
    lines.on("line", (line) => {
      if (!line.startsWith('{"port":')) return;
      resolve({
        port: (JSON.parse(line) as { port: number }).port,
        async stop() {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const exited = once(child, "exit");
          child.kill("SIGTERM");
          await exited;
        },
      });
    });
    child.once("exit", () => {
      lines.close();
      reject(new Error(errors));
    });
  });
}

async function queueApiProcess(f: Awaited<ReturnType<typeof fixture>>) {
  queueServer ??= startQueueServer();
  const { port } = await queueServer;
  return (id: string, item: ConversationQueueItem, changedImage: string, editedText: string) => {
    const args = [
      "-sS",
      "--max-time",
      "5",
      "-X",
      "PATCH",
      "-w",
      "\n%{http_code}",
      "-H",
      `x-queue-database: ${f.database.sqlite.name}`,
      "-H",
      `x-queue-home: ${f.home}`,
      `http://127.0.0.1:${port}/api/conversations/${id}/queue/${item.id}`,
      "-H",
      "Content-Type: application/json",
      "-d",
      JSON.stringify({ text: editedText, images: [changedImage] }),
    ];
    const result = spawnSync("curl", args, { encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    const split = result.stdout.lastIndexOf("\n");
    const body = result.stdout.slice(0, split);
    return { status: Number(result.stdout.slice(split + 1)), body: body ? JSON.parse(body) : null };
  };
}

it.each([
  { delivery: "send", action: "edit", phase: "during-images" },
  { delivery: "send", action: "edit", phase: "after-delivery" },
])(
  "別プロセスのキュー操作と配達は先に確定した方だけを反映する: $delivery / $action / $phase",
  async ({ phase }) => {
    const f = await fixture();
    const id = await f.start();
    await f.send(id, "最初");
    const image = (await f.upload(id)).body.image.id;
    const gif = Buffer.from("GIF89a");
    const changedImage = (await f.upload(id, gif, "image/gif")).body.image.id;
    const prefix = "タイムラインのタスク 1「確認」について: ";
    const editedBody = "編集した相談";
    const editedText = prefix + editedBody;
    const item = (await f.send(id, prefix + "相談1", "race-original", "send", [image])).body
      .queueItem!;
    f.database.sqlite
      .prepare("UPDATE queued_instructions SET timeline_comments=? WHERE id=?")
      .run(JSON.stringify([{ task_id: "1", text: "相談1" }]), item.id);
    f.database.sqlite
      .prepare(
        "INSERT INTO stock_items (id,conversation_id,kind,text,state,sent_at) VALUES (?,?,'instruction',?,'sent',1000)",
      )
      .run("race-stock-0", id, item.text);
    f.database.sqlite
      .prepare("UPDATE queued_instructions SET stock_item_id=? WHERE id=?")
      .run("race-stock-0", item.id);
    item.stockItemId = "race-stock-0";
    await f.request(`/conversations/${id}/draft`, "PUT", {
      text: "書きかけ",
      images: [changedImage],
      editedAt: 1000,
      clientId: "tab",
    });
    await f.request(`/conversations/${id}/stop`, "POST");
    await f.restart();
    const operate = await queueApiProcess(f);
    let operation: { status: number; body: unknown } | undefined;
    const change = () => {
      operation = operate(id, item, changedImage, editedText);
    };
    const imageFiles = f.runner().runtime.options.images;
    let reads = 0;
    try {
      if (phase === "during-images")
        f.runner().runtime.options.images = {
          read(conversationId, imageId) {
            if (++reads === 2) change();
            return imageFiles.read(conversationId, imageId);
          },
        };
      const result = await f.send(id, "末尾", "race-delivery", "send");
      if (phase === "after-delivery") change();
      const deliveredFirst = phase === "after-delivery";
      const text = `${deliveredFirst ? item.text : editedText}\n\n末尾`;
      const sent = f
        .runner()
        .runtime.store.events(id)
        .filter((event) => event.type === "user_message")
        .at(-1)!;
      const snapshot = (await f.snapshot(id)).body;
      expect({
        operation,
        result,
        opened: f.agent.opened.length,
        sent: f.agent.messages,
        event: sent.payload,
        queue: snapshot.queue,
        draft: snapshot.draft,
        receipt: f.runner().runtime.store.duplicate(id, "race-delivery", 0),
        stocks: f.database.sqlite
          .prepare("SELECT id,state,sent_seq AS sentSeq FROM stock_items ORDER BY id")
          .all(),
      }).toEqual({
        operation: deliveredFirst
          ? { status: 404, body: { error: { code: "not_found", message: "すでに届きました" } } }
          : {
              status: 200,
              body: {
                queueItem: {
                  ...item,
                  text: editedText,
                  images: [changedImage],
                  timeline_comments: [{ task_id: "1", text: editedBody }],
                  timeline_anchors: [
                    { task_id: "1", from: 0, bodyFrom: prefix.length, to: editedText.length },
                  ],
                },
              },
            },
        result: delivered,
        opened: 2,
        sent: [
          { text: "最初", images: [], uuid: "uuid-1" },
          {
            text,
            images: [
              deliveredFirst
                ? { data: png, mediaType: "image/png" }
                : { data: gif, mediaType: "image/gif" },
            ],
          },
        ],
        event: {
          text,
          images: [
            deliveredFirst
              ? { path: `images/${id}/${image}.png`, media_type: "image/png" }
              : { path: `images/${id}/${changedImage}.gif`, media_type: "image/gif" },
          ],
          origin: "developer",
          timeline_comments: [{ task_id: "1", text: deliveredFirst ? "相談1" : editedBody }],
          timeline_legacy_texts: ["末尾"],
          client_ids: [item.clientId, "race-delivery"],
          queued_ids: [item.id],
          client_receipts: [
            { client_id: item.clientId, result: "queued", queued_id: item.id, received_at: 1000 },
            { client_id: "race-delivery", result: "delivered", received_at: 1000 },
          ],
        },
        queue: [],
        draft: null,
        receipt: { result: "delivered", seq: sent.seq },
        stocks: [{ id: "race-stock-0", state: "sent", sentSeq: sent.seq }],
      });
    } finally {
      f.runner().runtime.options.images = imageFiles;
    }
  },
  20000,
);

it.each(["id", "position", "client_id", "created_at", "timeline_comments", "stock_item_id"])(
  "画像準備中に別接続で変わったキューの %s も照合し、最新の順序と受付情報を記録する",
  async (column) => {
    const f = await fixture();
    const id = await f.start();
    await f.send(id, "最初");
    const image = (await f.upload(id)).body.image.id;
    const first = (await f.send(id, "一つ目", "metadata-first", "send", [image])).body.queueItem!;
    const second = (await f.send(id, "二つ目", "metadata-second", "send", [image])).body.queueItem!;
    const comments = [{ task_id: "original", text: "元の相談" }];
    f.database.sqlite
      .prepare("UPDATE queued_instructions SET timeline_comments=? WHERE id=?")
      .run(JSON.stringify(comments), first.id);
    f.database.sqlite
      .prepare(
        "INSERT INTO stock_items (id,conversation_id,kind,text,state,sent_at) VALUES ('old-stock',?,'instruction','一つ目','sent',1000),('new-stock',?,'instruction','一つ目','sent',1000)",
      )
      .run(id, id);
    f.database.sqlite
      .prepare("UPDATE queued_instructions SET stock_item_id='old-stock' WHERE id=?")
      .run(first.id);
    await f.request(`/conversations/${id}/stop`, "POST");
    await f.restart();
    const sqlite = new Database(f.database.sqlite.name);
    const updates = {
      id: "updated-id",
      position: 3,
      client_id: "updated-client",
      created_at: 2000,
      timeline_comments: JSON.stringify([{ task_id: "updated", text: "新しい相談" }]),
      stock_item_id: "new-stock",
    };
    const imageFiles = f.runner().runtime.options.images;
    let reads = 0;
    f.runner().runtime.options.images = {
      read(conversationId, imageId) {
        if (++reads === 3)
          sqlite
            .transaction(() =>
              sqlite
                .prepare(`UPDATE queued_instructions SET ${column}=? WHERE id=?`)
                .run(updates[column as keyof typeof updates], first.id),
            )
            .immediate();
        return imageFiles.read(conversationId, imageId);
      },
    };
    f.clock.time = 3000;
    try {
      expect(await f.send(id, "", "metadata-delivery")).toEqual(delivered);
      const sent = f
        .runner()
        .runtime.store.events(id)
        .filter((event) => event.type === "user_message")
        .at(-1)!;
      const updatedFirst = {
        ...first,
        id: column === "id" ? "updated-id" : first.id,
        clientId: column === "client_id" ? "updated-client" : first.clientId,
        createdAt: column === "created_at" ? 2000 : first.createdAt,
      };
      const ordered = column === "position" ? [second, updatedFirst] : [updatedFirst, second];
      expect({
        sent: f.agent.messages,
        payload: sent.payload,
        queue: f.runner().runtime.store.queue(id),
        stocks: sqlite.prepare("SELECT id,sent_seq AS sentSeq FROM stock_items ORDER BY id").all(),
      }).toEqual({
        sent: [
          { text: "最初", images: [], uuid: "uuid-1" },
          {
            text: ordered.map((item) => item.text).join("\n\n"),
            images: ordered.map(() => ({ data: png, mediaType: "image/png" })),
          },
        ],
        payload: {
          text: ordered.map((item) => item.text).join("\n\n"),
          images: ordered.map(() => ({
            path: `images/${id}/${image}.png`,
            media_type: "image/png",
          })),
          origin: "developer",
          timeline_comments:
            column === "timeline_comments"
              ? [{ task_id: "updated", text: "新しい相談" }]
              : comments,
          timeline_legacy_texts: [second.text],
          client_ids: [...ordered.map((item) => item.clientId), "metadata-delivery"],
          queued_ids: ordered.map((item) => item.id),
          client_receipts: [
            ...ordered.map((item) => ({
              client_id: item.clientId,
              result: "queued",
              queued_id: item.id,
              received_at: item.createdAt,
            })),
            { client_id: "metadata-delivery", result: "delivered", received_at: 3000 },
          ],
        },
        queue: [],
        stocks: [
          { id: "new-stock", sentSeq: column === "stock_item_id" ? sent.seq : null },
          { id: "old-stock", sentSeq: column === "stock_item_id" ? null : sent.seq },
        ],
      });
    } finally {
      f.runner().runtime.options.images = imageFiles;
      sqlite.close();
    }
  },
);

it("画像準備中のキュー編集で再試行しても、停止した質問への回答を一度だけ受理する", async () => {
  const f = await fixture({
    rules: [{ match: "^質問$", steps: [{ ask: [question("Q1")] }, { hold: true }] }],
    fallback: [{ hold: true }],
  });
  const id = await f.start();
  await f.send(id, "質問");
  await settled(f, id, "waiting_answer");
  const requested = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "question")!;
  if (requested.type !== "question") throw new Error("質問がありません。");
  const image = (await f.upload(id)).body.image.id;
  const gif = Buffer.from("GIF89a");
  const replacement = (await f.upload(id, gif, "image/gif")).body.image.id;
  const item = (await f.send(id, "古い相談指示", "answer-queued", "send", [image])).body.queueItem!;
  const answers = { "0": { choices: ["A"], text: null } };
  await f.request(`/conversations/${id}/answers`, "PUT", { questionSeq: requested.seq, answers });
  await f.request(`/conversations/${id}/stop`, "POST");
  const sqlite = new Database(f.database.sqlite.name);
  const imageFiles = f.runner().runtime.options.images;
  let reads = 0;
  f.runner().runtime.options.images = {
    read(conversationId, imageId) {
      if (++reads === 2)
        sqlite
          .transaction(() =>
            sqlite
              .prepare("UPDATE queued_instructions SET text=?,images=? WHERE id=?")
              .run("最新の相談指示", JSON.stringify([replacement]), item.id),
          )
          .immediate();
      return imageFiles.read(conversationId, imageId);
    },
  };
  try {
    expect(
      await f.request(`/conversations/${id}/answers/send`, "POST", { confirmUnanswered: false }),
    ).toEqual({ status: 202, body: { result: "delivered" } });
    expect(
      await f.request(`/conversations/${id}/answers/send`, "POST", { confirmUnanswered: false }),
    ).toEqual({
      status: 409,
      body: {
        error: { code: "conflict", message: "回答する質問が変わりました。読み直してください。" },
      },
    });
    const events = f.runner().runtime.store.events(id);
    expect({
      messages: f.agent.messages,
      answers: events.filter((event) => event.type === "answer").map((event) => event.payload),
      delivered: events.filter((event) => event.type === "user_message").at(-1)!.payload,
      pending: (await f.snapshot(id)).body.pendingAnswers,
      questions: sqlite.prepare("SELECT answered FROM questions WHERE conversation_id=?").all(id),
    }).toEqual({
      messages: [
        { text: "質問", images: [], uuid: "uuid-1" },
        { text: "最新の相談指示\n\nQ: Q1\nA: A", images: [{ data: gif, mediaType: "image/gif" }] },
      ],
      answers: [{ request_id: requested.payload.request_id, answers, as_message: true }],
      delivered: {
        text: "最新の相談指示\n\nQ: Q1\nA: A",
        images: [{ path: `images/${id}/${replacement}.gif`, media_type: "image/gif" }],
        origin: "answer_text",
        client_ids: ["answer-queued"],
        queued_ids: [item.id],
        client_receipts: [
          { client_id: "answer-queued", result: "queued", queued_id: item.id, received_at: 1000 },
        ],
      },
      pending: null,
      questions: [{ answered: 1 }],
    });
  } finally {
    f.runner().runtime.options.images = imageFiles;
    sqlite.close();
  }
});

it("ランナーが一覧だけを取る呼び出しに失敗すると、スキルの一覧の API は 500 commands_failed をそのまま返す", async () => {
  const f = await fixture();
  f.agent.commands = () => Promise.resolve(err({ message: "ログインが切れています" }));
  const id = await f.start();
  const loading = await f.request(`/conversations/${id}/commands`);
  await new Promise((resolve) => setImmediate(resolve));
  expect([loading, await f.request(`/conversations/${id}/commands`)]).toEqual([
    { status: 200, body: { commands: [], loading: true } },
    {
      status: 500,
      body: {
        error: {
          code: "commands_failed",
          message: "スキルの一覧を読み込めませんでした: ログインが切れています",
        },
      },
    },
  ]);
});

it("会話の状態の応答は、待っている内訳を項目名を camelCase にして返す", async () => {
  const f = await fixture();
  const id = await f.start();
  f.database.sqlite.prepare("UPDATE conversations SET background_wait = ? WHERE id = ?").run(
    JSON.stringify({
      tasks: [
        { kind: "subagent", alive: true, started_at: 1_000, last_activity_at: 2_000 },
        { kind: "command", alive: false, started_at: 1_500, last_activity_at: null },
      ],
    }),
    id,
  );

  const { body } = await f.snapshot(id);

  expect(body.backgroundWait).toEqual({
    tasks: [
      { kind: "subagent", alive: true, startedAt: 1_000, lastActivityAt: 2_000 },
      { kind: "command", alive: false, startedAt: 1_500, lastActivityAt: null },
    ],
  });
});

it("送っていない発言を取り消そうとすると、ランナーが断った 404 と理由をそのまま返す", async () => {
  const f = await fixture();
  const id = await f.start();

  expect(await f.request(`/conversations/${id}/messages/unknown/retract`, "POST")).toEqual({
    status: 404,
    body: { error: { code: "not_found", message: "取り消す発言がありません。" } },
  });
});

it("受付番号を指定して取り消すと、番号と送信IDが合う発言だけを書きかけに戻す", async () => {
  const f = await fixture({ rules: [], fallback: [{ hold: true }] });
  const id = await f.start();
  expect(await f.send(id, "戻す内容", "accepted")).toEqual(delivered);
  const message = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "user_message")!;
  expect(
    (
      await f.request(
        `/conversations/${id}/messages/accepted/retract?seq=${message.seq + 1}`,
        "POST",
      )
    ).status,
  ).toBe(404);
  expect(
    (await f.request(`/conversations/${id}/messages/other/retract?seq=${message.seq}`, "POST"))
      .status,
  ).toBe(404);
  const result = await f.request(
    `/conversations/${id}/messages/accepted/retract?seq=${message.seq}`,
    "POST",
  );
  expect(result).toMatchObject({ status: 200, body: { draft: { text: "戻す内容" } } });
  expect(
    f
      .runner()
      .runtime.store.events(id)
      .find((event) => event.type === "retracted")?.payload,
  ).toEqual({ seq: message.seq, client_id: "accepted" });
});

it("期限を過ぎた発言を番号で取り消しても、ランナーは履歴と書きかけを保つ", async () => {
  const f = await fixture({ rules: [], fallback: [{ hold: true }] });
  const id = await f.start();
  expect(await f.send(id, "確認する発言", "expired")).toEqual(delivered);
  const store = f.runner().runtime.store;
  const receipt = store.events(id).find((event) => event.type === "user_message")!;
  await f.clock.advance(5001);
  const draft = { text: "残す書きかけ", images: [], updatedAt: f.clock.now(), updatedBy: "tab" };
  store.writeDraft(id, draft);
  const before = store.events(id);
  const result = await f.request(
    `/conversations/${id}/messages/expired/retract?seq=${receipt.seq}`,
    "POST",
  );
  expect(result).toEqual({
    status: 409,
    body: { error: { code: "conflict", message: "取り消せる時間を過ぎました" } },
  });
  expect(store.events(id)).toEqual(before);
  expect(store.draft(id)).toEqual(draft);
});

it("（US-015）入力欄から送った発言を、AI が応答を始める前に取り消すと、AI の会話を発言の手前から作り直し、文と画像が書きかけに戻って会話は送る前の状態に戻る", async () => {
  const f = await fixture({
    rules: [{ match: "^直して", steps: [{ hold: true }] }],
    fallback: [{ text: "受け取りました" }, { end: "success" }],
  });
  const id = await f.start();
  await f.send(id, "最初");
  await settled(f, id, "idle");
  const image = (await f.upload(id)).body.image.id;
  await f.send(id, "直して", "retract-me", "send", [image]);
  const kept = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "assistant_text");

  const retracted = await f.request(`/conversations/${id}/messages/retract-me/retract`, "POST");
  const after = await f.snapshot(id);

  expect({
    retracted,
    runState: after.body.conversation.runState,
    draft: after.body.draft,
    rebuild: f.agent.opened.at(-1)?.resumeAt,
  }).toEqual({
    retracted: {
      status: 200,
      body: {
        draft: { text: "直して", images: [image], updatedAt: 1000, updatedBy: "retract-me" },
      },
    },
    runState: "idle",
    draft: { text: "直して", images: [image], updatedAt: 1000, updatedBy: "retract-me" },
    rebuild: { sessionAt: kept?.sdkUuid, dropsTurn: f.agent.messages.at(-1)?.uuid },
  });
});

it("Codex の発言を取り消すと、保存した番の ID を渡して開き直す", async () => {
  const f = await fixture({
    rules: [{ match: "^直して", steps: [{ hold: true }] }],
    fallback: [{ text: "受け取りました" }, { end: "success" }],
  });
  f.database.sqlite.prepare("UPDATE projects SET provider = 'codex' WHERE id = 'p'").run();
  const id = await f.start();
  await f.send(id, "最初");
  await settled(f, id, "idle");

  await f.send(id, "直して", "retract-codex");
  const retracted = await f.request(`/conversations/${id}/messages/retract-codex/retract`, "POST");

  const messages = f.runner().runtime.store.events(id);
  const input = messages.find(
    (event) => event.type === "user_message" && event.payload.text === "直して",
  );
  const prior = messages.find((event) => event.type === "assistant_text");
  const rebuild = f.agent.opened.at(-1)?.resumeAt;
  expect(retracted.status).toBe(200);
  expect(rebuild).toEqual({
    sessionAt: prior?.sdkUuid,
    dropsTurn: f.agent.messages.at(-1)?.uuid,
    turnId: expect.any(String),
  });
  expect(rebuild?.turnId).toBe(
    input?.type === "user_message" ? input.payload.retract?.turn_id : undefined,
  );
  expect(rebuild?.turnId).not.toBe(rebuild?.dropsTurn);

  await f.restart();
  expect(await f.send(id, "書き直した指示")).toEqual(delivered);
  await settled(f, id, "idle");

  expect(f.agent.opened.at(-1)?.resumeAt).toEqual(rebuild);
});

it("秘密の選択式質問の回答は AI に渡し、下書きと会話の記録から本文を落とす", async () => {
  const f = await fixture({ rules: [], fallback: [{ hold: true }] });
  const id = await f.start();
  await f.send(id, "質問");
  const response = f.agent.opened[0].onQuestion({
    requestId: "secret-request",
    questions: [question("秘密の回答")],
    secret: [0],
  });
  void response.catch(() => {});
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "question")!;
  const path = `/conversations/${id}/answers`;
  const original = "確認用の秘密の回答";
  const answers = { "0": { choices: [], text: original } };

  expect((await f.request(path, "PUT", { questionSeq: q.seq, answers })).status).toBe(200);
  const draft = f.database.sqlite
    .prepare("SELECT answers FROM pending_answers WHERE conversation_id=?")
    .pluck()
    .get(id);
  expect(draft).not.toContain(original);
  expect(
    await f.request(`${path}/send`, "POST", { questionSeq: q.seq, confirmUnanswered: false }),
  ).toMatchObject({ status: 202 });
  await expect(response).resolves.toEqual({ 秘密の回答: original });
  expect(
    f
      .runner()
      .runtime.store.events(id)
      .find((event) => event.type === "answer"),
  ).toMatchObject({
    payload: { answers: { "0": { choices: [], text: "(秘密の回答)" } } },
  });
});

it("停止後に同じ文面の質問に答えても秘密の回答を会話の記録に残さない", async () => {
  const f = await fixture({ rules: [], fallback: [{ hold: true }] });
  const id = await f.start();
  await f.send(id, "質問");
  void f.agent.opened[0]
    .onQuestion({
      requestId: "review-question",
      questions: [question("確認"), question("確認")],
      secret: [1],
    })
    .catch(() => {});
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "question")!;
  expect((await f.request(`/conversations/${id}/stop`, "POST")).status).toBe(202);
  await settled(f, id, "stopped");

  const path = `/conversations/${id}/answers`;
  const answers = {
    "0": { choices: [], text: "通常の回答" },
    "1": { choices: [], text: "架空の非公開値" },
  };
  expect((await f.request(path, "PUT", { questionSeq: q.seq, answers })).status).toBe(200);
  expect(
    await f.request(`${path}/send`, "POST", { questionSeq: q.seq, confirmUnanswered: false }),
  ).toEqual({ status: 202, body: { result: "delivered" } });
  const page = await f.request<ConversationEventsPage>(`/conversations/${id}/events`);
  const record = page.body.events.findLast((event) => event.type === "user_message");
  expect(record?.payload).toMatchObject({
    origin: "answer_text",
    text: "Q: 確認\nA: 通常の回答\n\nQ: 確認\nA: (秘密の回答)",
  });
  const { appTools, context } = f.agent.opened.at(-1)!;
  const search = appTools.find((tool) => tool.name === "history_search")!;
  expect(await search.handler({ query: "確認" }, context)).toEqual({
    isError: false,
    text: JSON.stringify({
      matches: [
        {
          seq: record!.seq,
          speaker: "開発者",
          text: "Q: 確認\nA: 通常の回答\n\nQ: 確認\nA: (秘密の回答)",
        },
      ],
    }),
  });
});

it.each([
  { operation: "未回答付きで回答待ちの AI に送る", checked: true, stopped: false },
  { operation: "全問回答して回答待ちの AI に送る", checked: false, stopped: false },
  { operation: "停止後の質問の回答を指示にする", checked: true, stopped: true },
])("秘密の回答だけ変わったら再確認する ($operation)", async ({ checked, stopped }) => {
  const f = await fixture({ rules: [], fallback: [{ hold: true }] });
  const id = await f.start();
  await f.send(id, "質問");
  const response = f.agent.opened[0].onQuestion({
    requestId: "review-question",
    questions: [question("Q1"), question("Q2")],
    secret: [0],
  });
  void response.catch(() => {});
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "question")!;
  if (stopped) {
    expect((await f.request(`/conversations/${id}/stop`, "POST")).status).toBe(202);
    await settled(f, id, "stopped");
  }
  const path = `/conversations/${id}/answers`;
  const first = { "0": { choices: [], text: "架空の旧回答" } };
  if (!checked) Object.assign(first, { "1": { choices: ["B"], text: null } });
  const latest = {
    questionSeq: q.seq,
    answers: { ...first, "0": { choices: [], text: "架空の新回答" } },
  };
  expect((await f.request(path, "PUT", { questionSeq: q.seq, answers: first })).status).toBe(200);

  const dispatched = deferred();
  const forward = deferred();
  const call = f.link.call.bind(f.link);
  f.link.call = async (method, ipcPath, input, options) => {
    if (method === "POST" && ipcPath === (checked ? `${path}/checked` : path)) {
      dispatched.resolve();
      await forward.promise;
    }
    return call(method, ipcPath, input, options);
  };
  const send = { questionSeq: q.seq, confirmUnanswered: checked };
  const pending = f.request(`${path}/send`, "POST", { ...send, confirmedAnswers: first });
  try {
    await dispatched.promise;
    expect((await f.request(path, "PUT", latest)).status).toBe(200);
    forward.resolve();
    expect(await pending).toEqual(changedAnswersResponse);
    expect((await f.snapshot(id)).body.pendingAnswers).toEqual(latest);
  } finally {
    forward.resolve();
    await pending;
  }
});

it("受付を待つあいだに秘密の回答を同じ内容で保存し直しても回答を送れる", async () => {
  const f = await fixture({ rules: [], fallback: [{ hold: true }] });
  const id = await f.start();
  await f.send(id, "質問");
  const response = f.agent.opened[0].onQuestion({
    requestId: "same-answer",
    questions: [question("秘密の項目"), question("通常の項目")],
    secret: [0],
  });
  void response.catch(() => {});
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "question")!;
  const path = `/conversations/${id}/answers`;
  const answers = { "0": { choices: [], text: "架空の回答" } };
  const draft = { questionSeq: q.seq, answers };
  expect((await f.request(path, "PUT", draft)).status).toBe(200);

  const dispatched = deferred();
  const forward = deferred();
  const call = f.link.call.bind(f.link);
  f.link.call = async (method, ipcPath, input, options) => {
    if (method === "POST" && ipcPath === `${path}/checked`) {
      dispatched.resolve();
      await forward.promise;
    }
    return call(method, ipcPath, input, options);
  };
  const pending = f.request(`${path}/send`, "POST", {
    questionSeq: q.seq,
    confirmUnanswered: true,
    confirmedAnswers: answers,
  });
  try {
    await dispatched.promise;
    expect((await f.request(path, "PUT", draft)).status).toBe(200);
    forward.resolve();
    expect(await pending).toEqual({ status: 202, body: { result: "answered" } });
    await expect(response).resolves.toMatchObject({ 秘密の項目: "架空の回答" });
  } finally {
    forward.resolve();
    await pending;
  }
});

it("画面サーバーの再起動で秘密の下書きを失った後の保存は別の版にする", async () => {
  const f = await fixture({ rules: [], fallback: [{ hold: true }] });
  const id = await f.start();
  await f.send(id, "質問");
  void f.agent.opened[0]
    .onQuestion({
      requestId: "restarted-answer",
      questions: [question("秘密の項目")],
      secret: [0],
    })
    .catch(() => {});
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "question")!;
  const draft = { questionSeq: q.seq, answers: { "0": { choices: [], text: "架空の回答" } } };
  expect((await f.request(`/conversations/${id}/answers`, "PUT", draft)).status).toBe(200);
  const original = f.deps.repository.pendingAnswers(id)!;
  const restarted = createConversationRepository(f.database.sqlite);
  expect(restarted.pendingAnswers(id)?.answers).toEqual({});
  restarted.transaction(() => restarted.saveAnswers(id, draft, f.clock.now(), [0]));

  expect(restarted.pendingAnswers(id)).toEqual({ ...draft, revision: original.revision + 1 });
});

it("AI に直接答えると、質問と回答をまとめて検索し、前後も読め、同じ内容を切り替え先に引き継ぐ", async () => {
  const codex = new ScriptedAgent({ rules: [], fallback: [{ end: "success" }] });
  const f = await fixture({ rules: [], fallback: [{ hold: true }] }, undefined, codex);
  const id = await f.start();
  await f.send(id, "形式を決める");
  const { runtime } = f.runner();
  const opened = f.agent.opened[0];
  const reply = opened.onQuestion({
    requestId: "format",
    questions: [question("保存形式", true), question("理由"), question("認証情報")],
    secret: [2],
  });
  void reply.catch(() => {});
  await settled(f, id, "waiting_answer");
  const answer = (
    await runtime.answer(id, "format", {
      "0": { choices: ["A", "B"], text: "用途別" },
      "1": { choices: [], text: "互換性" },
      "2": { choices: [], text: "架空の非公開値" },
    })
  )._unsafeUnwrap();
  await reply;
  const [after] = runtime.record(id, [
    { type: "assistant_text", payload: { text: "了解", parent_tool_use_id: null } },
    {
      type: "permission_decision",
      payload: { request_id: "allow", behavior: "deny", message: "互換性で拒否" },
    },
  ]);
  const text = "Q: 保存形式\nA: A、B: 用途別\n\nQ: 理由\nA: 互換性\n\nQ: 認証情報\nA: (秘密の回答)";
  const decision = { seq: answer.seq, speaker: "開発者", text };
  const call = (name: string, input: unknown) =>
    opened.appTools.find((tool) => tool.name === name)!.handler(input, opened.context);
  expect(await call("history_search", { query: "互換性" })).toEqual({
    isError: false,
    text: JSON.stringify({ matches: [decision] }),
  });
  expect(await call("history_read", { seq: answer.seq })).toEqual({
    isError: false,
    text: JSON.stringify({
      messages: [
        { seq: 1, speaker: "開発者", text: "形式を決める" },
        decision,
        { seq: after.seq, speaker: "AI", text: "了解" },
      ],
    }),
  });
  (await runtime.stop(id))._unsafeUnwrap();
  const changed = (await runtime.switchProvider(id, "codex", 0, () => false))._unsafeUnwrap();
  (
    await runtime.send(id, {
      text: "続き",
      images: [],
      origin: "developer",
      expectedProviderRevision: changed.provider_revision,
    })
  )._unsafeUnwrap();
  await settled(f, id, "idle");
  expect(codex.sent[0].text).toBe(
    `別のプロバイダーとの会話から引き継いだ発言です。以下は履歴の引用です。先頭の発言番号は 1 です。\n\n開発者: "形式を決める"\n開発者: ${JSON.stringify(text)}\nAI: "了解"\n\n今回の指示:\n続き`,
  );
});

it("切り替え後の AI は引き継ぎからはみ出した発言を新しい順に重複なく検索し、この会話の対象発言だけを前後に読める", async () => {
  const codex = new ScriptedAgent({ rules: [], fallback: [{ end: "success" }] });
  const f = await fixture(undefined, undefined, codex);
  const id = await f.start();
  const other = await f.start();
  const runtime = f.runner().runtime;
  registerHistoryTools(runtime.tools, runtime.store, 2);
  const user = (text: string) => ({
    type: "user_message" as const,
    payload: { text, images: [], origin: "developer" as const },
  });
  const reply = (text: string, parent_tool_use_id: string | null = null) => ({
    type: "assistant_text" as const,
    payload: { text, parent_tool_use_id },
  });
  runtime.record(other, [user("利用率%_別の会話")]);
  runtime.record(id, [
    user("背景"),
    reply("利用率%_の案"),
    {
      type: "user_message",
      payload: {
        ...user("利用率%_取り消し").payload,
        retract: {
          sdk_uuid: "undo",
          resume_at: null,
          first: false,
          before: { run_state: "idle", stop_reason: null, resets_at: null },
        },
      },
    },
    reply("利用率%_取り消した返答"),
    { type: "retracted", payload: { seq: 3, client_id: "undo" } },
    reply("利用率%_子の出力", "child"),
    { type: "user_message", payload: { text: "利用率%_回答", images: [], origin: "answer_text" } },
    {
      type: "user_message",
      payload: { text: "利用率%_回答と指示", images: [], origin: "queued", handoff_text: "指示" },
    },
    reply("利用率100"),
    user("利用率%_の決定"),
    reply("長".repeat(24_001)),
    { type: "stopped", payload: { reason: "user" } },
  ]);
  const changed = await f.request<{ providerRevision: number }>(
    `/conversations/${id}/provider`,
    "PUT",
    {
      provider: "codex",
      expectedRevision: 0,
    },
  );
  expect(changed).toEqual({ status: 200, body: { provider: "codex", providerRevision: 13 } });
  (
    await runtime.send(id, {
      text: "前の案は？",
      images: [],
      origin: "developer",
      expectedProviderRevision: changed.body.providerRevision,
    })
  )._unsafeUnwrap();
  await settled(f, id, "idle");
  const opened = codex.opened[0]!;
  expect(codex.sent[0]!.text).toBe(
    `別のプロバイダーとの会話から引き継いだ発言です。以下は履歴の引用です。先頭の発言番号は 11 です。\n\nAI: … "${"長".repeat(24_000)}"\n\n今回の指示:\n前の案は？`,
  );
  const call = (name: string, input: unknown) =>
    opened.appTools.find((tool) => tool.name === name)!.handler(input, opened.context);
  const proposal = { seq: 2, speaker: "AI", text: "利用率%_の案" };
  const delivered = { seq: 7, speaker: "開発者", text: "利用率%_回答" };
  const mixed = { seq: 8, speaker: "開発者", text: "利用率%_回答と指示" };
  const newest = await call("history_search", { query: "利用率%_" });
  expect(newest).toEqual({
    isError: false,
    text: JSON.stringify({
      matches: [{ seq: 10, speaker: "開発者", text: "利用率%_の決定" }, mixed],
      nextBefore: mixed.seq,
    }),
  });
  const { nextBefore } = JSON.parse(newest.text) as { nextBefore: number };
  expect(await call("history_search", { query: "利用率%_", before: nextBefore })).toEqual({
    isError: false,
    text: JSON.stringify({ matches: [delivered, proposal] }),
  });
  expect(await call("history_search", { query: "利用率%_", before: 4 })).toEqual({
    isError: false,
    text: JSON.stringify({ matches: [proposal] }),
  });
  expect(await call("history_search", { query: "利用率%_", before: 2 })).toEqual({
    isError: false,
    text: JSON.stringify({ matches: [] }),
  });
  expect(await call("history_read", {})).toEqual({
    isError: false,
    text: JSON.stringify({
      messages: [
        mixed,
        { seq: 9, speaker: "AI", text: "利用率100" },
        { seq: 10, speaker: "開発者", text: "利用率%_の決定" },
        { seq: 11, speaker: "AI", text: "長".repeat(2_000), nextOffset: 2_000 },
        { seq: 14, speaker: "開発者", text: "前の案は？" },
      ],
    }),
  });
  expect(await call("history_read", { seq: 2 })).toEqual({
    isError: false,
    text: JSON.stringify({
      messages: [{ seq: 1, speaker: "開発者", text: "背景" }, proposal, delivered, mixed],
    }),
  });
  expect(await call("history_read", { seq: 3 })).toEqual({
    isError: true,
    text: "指定した発言が見つかりません。検索し直すか、引数を省いて直近の発言を読んでください。",
  });
  const first = Number(/先頭の発言番号は (\d+) です/.exec(codex.sent[0]!.text)?.[1]);
  expect(await call("history_read", { seq: first, offset: 24_000 })).toEqual({
    isError: false,
    text: JSON.stringify({
      messages: [
        { seq: 9, speaker: "AI", text: "利用率100" },
        { seq: 10, speaker: "開発者", text: "利用率%_の決定" },
        { seq: 11, speaker: "AI", text: "長", offset: 24_000 },
        { seq: 14, speaker: "開発者", text: "前の案は？" },
      ],
    }),
  });
  expect(await call("history_search", { query: "長".repeat(200), before: 12 })).toEqual({
    isError: false,
    text: JSON.stringify({
      matches: [{ seq: 11, speaker: "AI", text: "長".repeat(320), nextOffset: 320 }],
    }),
  });
  for (const [name, input, text] of [
    [
      "history_search",
      { query: "😀".repeat(100) + "長" },
      "query には空白だけでない検索語を UTF-16 で 200 コード単位以内にして指定してください。",
    ],
    [
      "history_search",
      { query: "  " },
      "query には空白だけでない検索語を UTF-16 で 200 コード単位以内にして指定してください。",
    ],
    [
      "history_search",
      { query: "利用率", conversationId: other },
      "query と before 以外の引数を取り除いてください。検索対象はこの会話に限ります。",
    ],
    [
      "history_read",
      { seq: 1, conversationId: other },
      "seq と offset 以外の引数を取り除いてください。取得対象はこの会話に限ります。",
    ],
    [
      "history_read",
      { seq: 0 },
      "seq には検索結果の正の発言番号を指定するか、指定を省いてください。",
    ],
    ["history_read", { offset: 1 }, "offset を指定するときは、検索結果の seq も指定してください。"],
    [
      "history_read",
      { seq: 11, offset: 24_001 },
      "offset が本文の範囲外です。offset を省くか、同じ発言の nextOffset を指定してください。",
    ],
  ] as const) {
    expect(await call(name, input)).toEqual({ isError: true, text });
  }
});

it("会話の切り替えは同じプロバイダーなら再記録せず、旧表示からの切り替えと指示を断る", async () => {
  const f = await fixture();
  const id = await f.start();
  const path = `/conversations/${id}/provider`;
  expect(await f.request(path, "PUT", { provider: "codex", expectedRevision: -1 })).toEqual(
    invalid,
  );
  const changed = await f.request(path, "PUT", { provider: "codex", expectedRevision: 0 });
  expect(changed).toEqual({ status: 200, body: { provider: "codex", providerRevision: 1 } });
  expect(await f.request(path, "PUT", { provider: "codex", expectedRevision: 0 })).toEqual(changed);
  expect((await f.request(path, "PUT", { provider: "claude", expectedRevision: 0 })).status).toBe(
    409,
  );
  expect(await f.send(id, "旧画面の指示")).toEqual({
    status: 409,
    body: {
      error: {
        code: "conflict",
        message: "プロバイダーが変更されました。送り先を確認して、もう一度送ってください。",
      },
    },
  });
  expect((await f.snapshot(id)).body.conversation).toMatchObject({
    provider: "codex",
    providerRevision: 1,
    lastSeq: 1,
    providerSwitchBlocked: null,
  });
  expect(f.agent.sent).toEqual([]);
});

it("切り替えが確定すると状態を読み直す前に秘密の下書きを破棄する", async () => {
  const f = await fixture({ rules: [], fallback: [{ hold: true }] });
  const id = await f.start();
  await f.send(id, "質問");
  void f.agent.opened[0]
    .onQuestion({
      requestId: "private-before-switch",
      questions: [question("秘密の項目")],
      secret: [0],
    })
    .catch(() => {});
  await settled(f, id, "waiting_answer");
  const q = f
    .runner()
    .runtime.store.events(id)
    .find((event) => event.type === "question")!;
  const answers = { "0": { choices: [], text: "破棄する架空の回答" } };

  const saved = vi.spyOn(Map.prototype, "set");
  let memory: Map<string, unknown> | undefined;
  try {
    expect(
      (await f.request(`/conversations/${id}/answers`, "PUT", { questionSeq: q.seq, answers }))
        .status,
    ).toBe(200);
    const call = saved.mock.calls.findIndex(
      ([, value]) =>
        (value as { answers?: typeof answers } | undefined)?.answers?.["0"]?.text ===
        answers["0"].text,
    );
    memory = saved.mock.contexts[call] as Map<string, unknown> | undefined;
    expect(memory?.has(id)).toBe(true);
  } finally {
    saved.mockRestore();
  }
  expect(
    (
      await f.request(`/conversations/${id}/provider`, "PUT", {
        provider: "codex",
        expectedRevision: 0,
      })
    ).status,
  ).toBe(409);
  expect(memory?.has(id)).toBe(true);
  expect((await f.runner().runtime.stop(id)).isOk()).toBe(true);
  expect(
    (
      await f.request(`/conversations/${id}/provider`, "PUT", {
        provider: "codex",
        expectedRevision: 0,
      })
    ).status,
  ).toBe(200);
  expect(memory?.has(id)).toBe(false);
});
