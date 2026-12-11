import { err, ok } from "neverthrow";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import type { Provider } from "../../../../shared/provider";
import type { AgentScript } from "../../../../shared/agent-script";
import type { UsageWindows } from "../../../../shared/status-line";
import { ConversationRuntime, type RuntimeSignal } from "../usecase/runtime";
import type { AgentPort } from "../domain/agent-port";
import type { Clock } from "../domain/clock";
import { CodexAppServer } from "./codex-app-server";
import type { CodexConnection, CodexRpcEvents } from "./codex-rpc";
import { CommandCache } from "./command-cache";
import { createIpcRoutes } from "./ipc-routes";
import { ProviderRouter } from "./provider-router";
import { createImageFiles } from "./image-files";
import { ScriptedAgent } from "./scripted-agent";
import { SqliteConversationStore } from "./sqlite-conversation-store";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const values = {
  apiDurationMs: 397_000,
  costUsd: 3.57,
  contextTokens: 152_000,
  contextWindow: 1_000_000,
  effort: "high",
};
const sevenDay = { percent: 78, resetsAt: 1_796_540_400_000 };

function fixture(script: AgentScript, previousWindows?: UsageWindows) {
  return runtimeFixture(new ScriptedAgent(script), previousWindows);
}

function runtimeFixture(
  agent: AgentPort,
  previousWindows?: UsageWindows,
  options?: Partial<
    Pick<ConstructorParameters<typeof ConversationRuntime>[0], "clock" | "harness">
  >,
) {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  const store = new SqliteConversationStore(database.sqlite, database.directories.state);
  if (previousWindows) store.saveUsageWindows(previousWindows, "claude");
  const setProvider = (provider: Provider, model: string | null = null) =>
    database.sqlite
      .prepare(
        "INSERT INTO projects (id,name,path,default_branch,provider,model) VALUES ('p','project','/tmp','main',?,?) ON CONFLICT(id) DO UPDATE SET provider=excluded.provider, model=excluded.model",
      )
      .run(provider, model);
  const signals: RuntimeSignal[] = [];
  const windows: UsageWindows[] = [];
  const warnings: string[] = [];
  let n = 0;
  const runtime = new ConversationRuntime({
    store,
    agent,
    commands: new CommandCache(),
    images: createImageFiles(home),
    clock: options?.clock ?? { now: () => 5_000, setTimeout: () => () => {} },
    harness: options?.harness,
    id: () => `id-${++n}`,
    uuid: () => `session-${++n}`,
    log: () => {},
    warn: (_context, message) => warnings.push(message),
    notice: () => {},
    usageWindowsChanged: (value) => windows.push(value),
  });
  runtime.subscribe((signal) => {
    signals.push(signal);
  });
  cleanups.push(async () => {
    await runtime.shutdown();
    database.close();
    removeTempHome(home);
  });
  const turnEnds = (id: string, count: number) =>
    new Promise<void>((resolve) => {
      const ended = () =>
        store.events(id).filter((event) => event.type === "turn_end").length >= count &&
        store.get(id)?.runState === "idle";
      if (ended()) {
        resolve();
        return;
      }
      const off = runtime.subscribe(() => {
        if (ended()) {
          off();
          resolve();
        }
      });
    });
  const start = async (message?: string) =>
    (
      await runtime.start({ projectId: "p", kind: "chat", cwd: "/tmp", title: "会話", message })
    )._unsafeUnwrap().conversationId;
  return { store, runtime, signals, windows, warnings, start, turnEnds, setProvider };
}

describe("会話の実行からステータスラインの値を集める", () => {
  it("番が終わると、init と番の終わりの値を会話に保存して status_line を知らせ、利用量を問い合わせて利用枠を知らせる", async () => {
    const f = fixture({
      session: {
        model: "claude-opus-5-5",
        modelDisplayName: "Opus 5.5",
        thinking: true,
        fast: false,
      },
      usage_windows: { available: true, fiveHour: null, sevenDay },
      rules: [],
      fallback: [{ text: "了解しました。" }, { end: "success", values }],
    });
    const id = await f.start("こんにちは");
    await f.turnEnds(id, 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect({
      statusLine: f.store.statusLine(id),
      parts: f.signals.filter(
        (signal) => signal.type === "parts" && signal.parts.includes("status_line"),
      ).length,
      windows: f.windows,
      saved: f.store.usageWindows("claude"),
    }).toEqual({
      statusLine: {
        model: "Opus 5.5",
        effort: "high",
        thinking: true,
        fast: false,
        apiDurationMs: 397_000,
        costUsd: 3.57,
        contextPercent: 15.2,
      },
      parts: 2,
      windows: [{ fiveHour: null, sevenDay, observedAt: 5_000 }],
      saved: { fiveHour: null, sevenDay, observedAt: 5_000 },
    });
  });

  it("利用枠の問い合わせが失敗しても、会話は止まらずに次の指示を受け、利用枠は前の値のまま残る", async () => {
    const previous = { fiveHour: null, sevenDay: { percent: 50, resetsAt: null }, observedAt: 1 };
    const f = fixture(
      {
        usage_windows: "fail",
        rules: [],
        fallback: [{ text: "了解しました。" }, { end: "success", values }],
      },
      previous,
    );
    const id = await f.start("こんにちは");
    await f.turnEnds(id, 1);
    const sent = await f.runtime.send(id, {
      text: "続けて",
      images: [],
      origin: "developer",
      clientId: "next",
    });
    await f.turnEnds(id, 2);
    expect({
      sent: sent.isOk(),
      runState: f.store.get(id)?.runState,
      stopped: f.store.events(id).filter((event) => event.type === "stopped").length,
      saved: f.store.usageWindows("claude"),
      windows: f.windows,
      warnings: f.warnings,
    }).toEqual({
      sent: true,
      runState: "idle",
      stopped: 0,
      saved: previous,
      windows: [],
      warnings: ["利用量を問い合わせられませんでした。"],
    });
  });

  it("利用枠のイベントの使用率で利用枠を替えて知らせる", async () => {
    const f = fixture({
      rules: [],
      fallback: [
        {
          rate_limit: {
            status: "allowed_warning",
            rateLimitType: "seven_day",
            utilization: 0.82,
            resetsAt: 1_796_540_400,
          },
        },
        { end: "success" },
      ],
    });
    const id = await f.start("こんにちは");
    await f.turnEnds(id, 1);
    expect(f.windows).toEqual([
      { fiveHour: null, sevenDay: { percent: 82, resetsAt: 1_796_540_400_000 }, observedAt: 5_000 },
    ]);
  });
});

const noSteps = { rules: [], fallback: [] };
const requestStart = { project_id: "p", kind: "chat", cwd: "/tmp", title: "会話" };
const sendInput = {
  text: "指示",
  images: [],
  origin: "developer",
  interrupt: false,
  client_id: "first",
};

function post(f: ReturnType<typeof runtimeFixture>) {
  const app = createIpcRoutes(f.runtime, () => {});
  return async (path: string, body: object) => {
    const response = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
}

it("実行を開くときの予期しない例外は IPC に公開しない", async () => {
  const agent = new ScriptedAgent(noSteps);
  agent.open = () => {
    throw new Error("実行環境の内部情報");
  };
  const f = runtimeFixture(agent);

  const failed = await post(f)("/conversations", { ...requestStart, message: "指示" });

  expect(failed).toEqual({
    status: 500,
    body: {
      error: { code: "internal", message: "会話の操作に失敗しました。もう一度操作してください。" },
    },
  });
});

it("プロバイダーを変更したプロジェクトの会話を再開すると、保存済みのプロバイダーの既定で実行する", async () => {
  const claude = new ScriptedAgent({ rules: [], fallback: [{ end: "success" }] });
  const codex = new ScriptedAgent(noSteps);
  const f = runtimeFixture(new ProviderRouter(claude, codex));
  f.setProvider("claude", "sonnet");
  const id = await f.start();
  f.store.session(id, "original-session");
  f.runtime.record(id, [{ type: "stopped", payload: { reason: "restarted" } }]);
  f.setProvider("codex", "sol");

  const response = await post(f)(`/conversations/${id}/resume`, {});

  expect(response.status).toBe(200);
  expect(
    claude.opened.map(({ provider, model, resume, sessionId }) => ({
      provider,
      model,
      resume,
      sessionId,
    })),
  ).toEqual([{ provider: "claude", model: null, resume: true, sessionId: "original-session" }]);
  expect(codex.opened).toEqual([]);
});

it("プロジェクトを切り替えても元の Codex セッションを分岐し、子を Codex の既定で開く", async () => {
  const claude = new ScriptedAgent(noSteps);
  const codex = new ScriptedAgent(noSteps);
  const forkClaude = vi.spyOn(claude, "fork");
  const forkCodex = vi.spyOn(codex, "fork").mockResolvedValue(ok({ sessionId: "codex-child" }));
  const f = runtimeFixture(new ProviderRouter(claude, codex));
  f.setProvider("codex", "sol");
  const parent = await f.start();
  f.store.session(parent, "codex-parent");
  f.setProvider("claude", "sonnet");
  const request = post(f);

  const forked = await request(`/conversations/${parent}/fork`, { title: "分岐", kind: "thread" });
  expect(forked.status).toBe(200);
  const id = forked.body.conversation_id;
  const { provider, parentConversationId, sessionId } = f.store.get(id)!;
  expect({ provider, parentConversationId, sessionId }).toEqual({
    provider: "codex",
    parentConversationId: parent,
    sessionId: "codex-child",
  });
  expect((await request(`/conversations/${id}/messages`, sendInput)).status).toBe(200);

  expect(forkCodex.mock.calls).toEqual([["codex-parent", { dir: "/tmp", provider: "codex" }]]);
  expect(forkClaude).not.toHaveBeenCalled();
  expect(
    codex.opened.map(({ provider, sessionId, resume, model }) => ({
      provider,
      sessionId,
      resume,
      model,
    })),
  ).toEqual([{ provider: "codex", sessionId: "codex-child", resume: true, model: null }]);
  expect(claude.opened).toEqual([]);
});

const claudeCommands = [{ name: "claude-command", description: "Claude Code のスキル" }];
const codexCommands = [{ name: "codex-command", description: "Codex のスキル" }];
const flushCommands = () => new Promise((resolve) => setImmediate(resolve));

it("同じプロジェクトでもプロバイダー別にスキルを読み込み、同じ組の会話でその一覧を再利用する", async () => {
  const claude = new ScriptedAgent(noSteps);
  let answer!: () => void;
  const readClaude = vi.fn<AgentPort["commands"]>(
    () =>
      new Promise((resolve) => {
        answer = () => resolve(ok(claudeCommands));
      }),
  );
  claude.commands = readClaude;
  const codex = new ScriptedAgent({ ...noSteps, commands: codexCommands });
  const f = runtimeFixture(new ProviderRouter(claude, codex));
  f.setProvider("claude");
  const claudeFirst = await f.start();
  const claudeSecond = await f.start();
  f.setProvider("codex");
  const codexFirst = await f.start();
  const codexSecond = await f.start();
  const read = async (id: string) => (await f.runtime.commands(id))._unsafeUnwrap();

  for (const id of [claudeFirst, claudeSecond, codexFirst]) {
    expect(await read(id)).toEqual({ commands: [], loading: true });
  }
  await flushCommands();
  expect(await read(codexSecond)).toEqual({ commands: codexCommands, loading: false });
  expect(readClaude).toHaveBeenCalledTimes(1);

  answer();
  await flushCommands();
  expect(await read(claudeSecond)).toEqual({ commands: claudeCommands, loading: false });
  expect(await read(codexFirst)).toEqual({ commands: codexCommands, loading: false });
});

it("スキル一覧の読み込み失敗は同じプロジェクトの別プロバイダーに渡さない", async () => {
  const claude = new ScriptedAgent(noSteps);
  claude.commands = async () => err({ message: "Claude Code の失敗" });
  const codex = new ScriptedAgent({ ...noSteps, commands: codexCommands });
  const f = runtimeFixture(new ProviderRouter(claude, codex));
  f.setProvider("claude");
  const claudeId = await f.start();
  f.setProvider("codex");
  const codexId = await f.start();

  await f.runtime.commands(claudeId);
  await flushCommands();
  expect((await f.runtime.commands(codexId))._unsafeUnwrap()).toEqual({
    commands: [],
    loading: true,
  });
  expect((await f.runtime.commands(claudeId))._unsafeUnwrapErr()).toEqual({
    code: "commands_failed",
    message: "スキルの一覧を読み込めませんでした: Claude Code の失敗",
  });
  await flushCommands();
  expect((await f.runtime.commands(codexId))._unsafeUnwrap()).toEqual({
    commands: codexCommands,
    loading: false,
  });
});

function codexFixture(
  clock?: Clock,
  skillPath = "/tmp/fixture/SKILL.md",
  options?: { holdStart?: Promise<unknown>; previousUsageWindows?: () => UsageWindows | null },
) {
  const model = {
    id: "test-model",
    model: "test-model",
    displayName: "Test Model",
    isDefault: true,
    supportedReasoningEfforts: [],
  };
  let handlers!: CodexRpcEvents;
  const turns: string[] = [];
  const openings: { method: string; params: unknown }[] = [];
  const agent = new CodexAppServer({
    stateDir: "/tmp",
    clock,
    previousUsageWindows: options?.previousUsageWindows,
    spawn: (_cwd, _flags, events): CodexConnection => {
      handlers = events;
      return {
        request: async (method, params, schema) => {
          if (method === "thread/start" || method === "thread/resume")
            openings.push({ method, params });
          if (method === "turn/start") {
            const turn = { id: `turn-${turns.length + 1}` };
            turns.push(turn.id);
            events.notification("turn/started", { threadId: "thread", turn });
            await options?.holdStart;
            return schema.parse({ turn });
          }
          return schema.parse(
            {
              initialize: {},
              "thread/start": { thread: { id: "thread" }, model: model.id },
              "thread/resume": { thread: { id: "thread" }, model: model.id },
              "account/read": { account: { type: "chatgpt" }, requiresOpenaiAuth: true },
              "model/list": { data: [model], nextCursor: null },
              "skills/list": {
                data: [
                  {
                    skills: [
                      { name: "fixture", description: "skill", enabled: true, path: skillPath },
                    ],
                    errors: [],
                  },
                ],
              },
              "skills/extraRoots/set": {},
              "thread/backgroundTerminals/list": { data: [], nextCursor: null },
              "turn/interrupt": {},
              "account/rateLimits/read": { rateLimits: null },
            }[method],
          );
        },
        notify: () => {},
        close: () => {},
      };
    },
    tools: () => [],
    harnessIdentity: () => ({ name: "fixture", version: "1" }),
    warn: () => {},
  });
  const complete = (error?: string) =>
    handlers.notification("turn/completed", {
      threadId: "thread",
      turn: {
        id: turns.at(-1),
        status: error ? "failed" : "completed",
        ...(error ? { error: { message: "利用枠", codexErrorInfo: error } } : {}),
      },
    });
  const notifyLimits = (rateLimits: unknown) =>
    handlers.notification("account/rateLimits/updated", { rateLimits });
  return {
    agent,
    turns,
    openings,
    complete,
    notifyLimits,
    get events() {
      return handlers;
    },
  };
}

it("利用枠イベントの窓をプロバイダー別に保存し、利用量画面には Claude Code の状態を残す", async () => {
  const claude = new ScriptedAgent({
    rules: [],
    fallback: [
      {
        rate_limit: {
          status: "allowed_warning",
          rateLimitType: "seven_day",
          utilization: 0.75,
          resetsAt: 1_796_540_400,
        },
      },
      { end: "success" },
    ],
  });
  const codex = codexFixture();
  const f = runtimeFixture(new ProviderRouter(claude, codex.agent));
  f.setProvider("claude");
  await f.turnEnds(await f.start("Claude Code へ依頼"), 1);
  f.setProvider("codex");
  const id = await f.start("Codex へ依頼");
  await expect.poll(() => codex.turns.length).toBe(1);
  codex.notifyLimits({
    secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: 1_796_540_400 },
  });
  codex.complete();
  await f.turnEnds(id, 1);

  expect({
    claude: f.store.usageWindows("claude"),
    codex: f.store.usageWindows("codex"),
    rateLimit: f.store.rateLimit(),
    notifications: f.windows,
  }).toEqual({
    claude: { fiveHour: null, sevenDay: { ...sevenDay, percent: 75 }, observedAt: 5_000 },
    codex: { fiveHour: null, sevenDay: { ...sevenDay, percent: 50 }, observedAt: 5_000 },
    rateLimit: {
      status: "allowed_warning",
      resetsAt: sevenDay.resetsAt,
      observedAt: 5_000,
      overageStatus: null,
    },
    notifications: [
      { fiveHour: null, sevenDay: { ...sevenDay, percent: 75 }, observedAt: 5_000 },
      { fiveHour: null, sevenDay: { ...sevenDay, percent: 50 }, observedAt: 5_000 },
    ],
  });
});

it("開始の応答が来なくても、Codex が番の終了を知らせると停止が完了する", async () => {
  const codex = codexFixture(undefined, undefined, { holdStart: new Promise(() => {}) });
  const f = runtimeFixture(codex.agent);
  f.setProvider("codex");
  const id = await f.start("指示");
  await expect.poll(() => codex.turns.length).toBe(1);
  const stopped = f.runtime.stop(id);
  await expect.poll(() => f.runtime.executions.get(id)?.intent).toBe("user");
  codex.events.notification("turn/completed", {
    threadId: "thread",
    turn: { id: codex.turns[0], status: "interrupted" },
  });

  await expect(stopped).resolves.toMatchObject({ value: { runState: "stopped" } });
  expect(f.store.events(id).filter(({ type }) => type === "stopped")).toHaveLength(1);
});

it("互いに開いた Codex の実行で疎な知らせが交互に来ても、アカウントの窓が残る", async () => {
  const codex = codexFixture();
  const f = runtimeFixture(codex.agent);
  f.setProvider("codex");
  await f.start("最初の指示");
  await expect.poll(() => codex.turns.length).toBe(1);
  const first = codex.events;
  const secondId = await f.start("別の指示");
  await expect.poll(() => codex.turns.length).toBe(2);
  const next = codex.events;
  try {
    const reset = 1_796_540_400;
    first.notification("account/rateLimits/updated", {
      rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: reset } },
    });
    next.notification("account/rateLimits/updated", {
      rateLimits: { secondary: { usedPercent: 13, windowDurationMins: 10080 } },
    });
    first.notification("account/rateLimits/updated", {
      rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300 } },
    });
    codex.complete("usageLimitExceeded");

    await expect.poll(() => f.store.get(secondId)?.resetsAt).toBe(reset * 1000);
    expect(f.store.usageWindows("codex")).toMatchObject({
      fiveHour: { percent: 100, resetsAt: reset * 1000 },
      sevenDay: { percent: 13, resetsAt: null },
    });
  } finally {
    first.notification("turn/completed", {
      threadId: "thread",
      turn: { id: codex.turns[0], status: "completed" },
    });
  }
});

it("まだ通知を受けていない Codex の実行も、保存済みの窓の戻り時刻を使う", async () => {
  const reset = 1_796_540_400_000;
  const windows = { fiveHour: { percent: 100, resetsAt: reset }, sevenDay: null, observedAt: 1 };
  const codex = codexFixture(undefined, undefined, {
    previousUsageWindows: () => f.store.usageWindows("codex"),
  });
  const f: ReturnType<typeof runtimeFixture> = runtimeFixture(codex.agent);
  f.setProvider("codex");
  f.store.saveUsageWindows(windows, "codex");
  const id = await f.start("指示");
  await expect.poll(() => codex.turns.length).toBe(1);
  codex.complete("usageLimitExceeded");

  await expect.poll(() => f.store.get(id)?.resetsAt).toBe(reset);
});

it("停止した Codex の実行は版を返し、次のスキル一覧を取り直す", async () => {
  const codex = codexFixture(undefined, "/synthetic/harness/SKILL.md");
  const release = vi.fn();
  const f = runtimeFixture(codex.agent, undefined, {
    harness: {
      borrow: () => ({
        current: {
          name: "fixture",
          version: "1",
          commit: "a".repeat(40),
          path: "/synthetic/harness",
          preparedAt: 0,
        },
        release,
      }),
      samePath: (left, right) => left === right,
    },
  });
  f.setProvider("codex");
  const id = await f.start("指示");
  await expect.poll(() => codex.turns.length).toBe(1);
  const consuming = f.runtime.executions.get(id)?.consuming;
  await expect.poll(() => f.runtime.executions.get(id)?.initialized).toBe(true);
  expect((await f.runtime.commands(id))._unsafeUnwrap().loading).toBe(false);
  expect(release).not.toHaveBeenCalled();
  codex.events.closed(new Error("合成の切断"));
  await consuming;
  expect(f.store.get(id)?.runState).toBe("failed");
  expect(f.store.events(id).filter(({ type }) => type === "stopped")).toHaveLength(1);
  expect(release).toHaveBeenCalledTimes(1);
  expect(f.runtime.executions.has(id)).toBe(false);
  f.runtime.harnessChanged();
  expect((await f.runtime.commands(id))._unsafeUnwrap()).toEqual({ commands: [], loading: true });
  await flushCommands();
  expect((await f.runtime.commands(id))._unsafeUnwrap()).toEqual({
    commands: [{ name: "fixture", description: "skill" }],
    loading: false,
  });
});

it("Codex が同じスレッドを利用枠から再開するとき、更新した版で実行を開き直す", async () => {
  let now = 5_000;
  const timers = new Map<symbol, { callback: () => void | Promise<void>; at: number }>();
  const clock: Clock = {
    now: () => now,
    setTimeout: (callback, duration) => {
      const key = Symbol();
      timers.set(key, { callback, at: now + duration });
      return () => {
        timers.delete(key);
      };
    },
  };
  const codex = codexFixture(clock);
  let version = "a";
  const open = vi.spyOn(codex.agent, "open");
  const released = vi.fn();
  const f = runtimeFixture(codex.agent, undefined, {
    clock,
    harness: {
      borrow: () => {
        const borrowed = version;
        return {
          current: {
            name: "fixture",
            version: borrowed,
            commit: borrowed.repeat(40),
            path: "/synthetic/" + borrowed,
            preparedAt: now,
          },
          release: () => released(borrowed),
        };
      },
      samePath: (left, right) => left === right,
    },
  });
  f.setProvider("codex");
  const id = await f.start("指示");
  await expect.poll(() => codex.turns.length).toBe(1);
  codex.notifyLimits({ primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 100 } });
  codex.complete("usageLimitExceeded");
  await expect.poll(() => f.store.get(id)?.runState).toBe("usage_limited");
  const next = [...timers.values()].find(({ at }) => at === 160_000);
  expect(next?.at).toBe(160_000);
  version = "b";
  f.runtime.harnessChanged();
  now = 160_000;
  await next?.callback();
  await expect.poll(() => codex.turns.length).toBe(2);
  expect(open.mock.calls.map(([params]) => params.harness?.path)).toEqual([
    "/synthetic/a",
    "/synthetic/b",
  ]);
  expect(codex.openings.at(-1)).toMatchObject({
    method: "thread/resume",
    params: { threadId: "thread" },
  });
  expect(released.mock.calls).toEqual([["a"]]);
  codex.complete();
  await f.turnEnds(id, 2);
});

it("同じ文面の Codex の質問に対する秘密の回答を、対応する ID にだけ返す", async () => {
  const codex = codexFixture();
  const f = runtimeFixture(codex.agent);
  f.setProvider("codex");
  const id = await f.start("指示");
  await expect.poll(() => codex.turns.length).toBe(1);
  const response = codex.events.request(19, "item/tool/requestUserInput", {
    threadId: "thread",
    turnId: "turn-1",
    itemId: "item",
    questions: [
      { id: "public", question: "確認", header: "Public", options: null },
      { id: "secret", question: "確認", header: "Secret", options: null, isSecret: true },
    ],
  });
  void response.catch(() => {});
  await expect.poll(() => f.store.get(id)?.runState).toBe("waiting_answer");
  (
    await f.runtime.answer(id, "19", {
      0: { choices: [], text: "通常の回答" },
      1: { choices: [], text: "架空の非公開値" },
    })
  )._unsafeUnwrap();
  expect(await response).toEqual({
    answers: { public: { answers: ["通常の回答"] }, secret: { answers: ["架空の非公開値"] } },
  });
  const answer = f.store.events(id).find((event) => event.type === "answer");
  expect(answer?.payload).toMatchObject({
    answers: {
      "0": { text: "通常の回答" },
      "1": { choices: [], text: "(秘密の回答)" },
    },
  });
  codex.complete();
  await f.turnEnds(id, 1);
});
