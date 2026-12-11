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

function runtimeFixture(agent: AgentPort, previousWindows?: UsageWindows) {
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
    clock: { now: () => 5_000, setTimeout: () => () => {} },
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

it("Codex が未提供なら、会話の作成は許し、実行を求めた IPC に失敗理由を返す", async () => {
  const claude = new ScriptedAgent(noSteps);
  const f = runtimeFixture(new ProviderRouter(claude));
  f.setProvider("codex");
  const request = post(f);

  const inline = await request("/conversations", { ...requestStart, message: "指示" });
  const created = await request("/conversations", requestStart);
  expect(created.status).toBe(200);
  const id = created.body.conversation_id;
  expect(f.store.get(id)).toMatchObject({ runState: "idle", provider: "codex" });
  const sent = await request(`/conversations/${id}/messages`, sendInput);
  const resumed = await request(`/conversations/${id}/resume`, {});

  const failure = {
    status: 500,
    body: { error: { code: "internal", message: "Codex の実行はまだ使えません" } },
  };
  expect({ inline, sent, resumed }).toEqual({ inline: failure, sent: failure, resumed: failure });
  expect(f.store.events(id).map(({ type }) => type)).toEqual(["stopped", "stopped"]);
  expect(claude.opened).toEqual([]);
});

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

it("利用枠イベントの窓をプロバイダー別に保存し、利用量画面には Claude Code の状態を残す", async () => {
  const agent = (status: "allowed_warning" | "allowed", utilization: number) =>
    new ScriptedAgent({
      rules: [],
      fallback: [
        {
          rate_limit: { status, rateLimitType: "seven_day", utilization, resetsAt: 1_796_540_400 },
        },
        { end: "success" },
      ],
    });
  const f = runtimeFixture(
    new ProviderRouter(agent("allowed_warning", 0.75), agent("allowed", 0.5)),
  );
  f.setProvider("claude");
  await f.turnEnds(await f.start("Claude Code へ依頼"), 1);
  f.setProvider("codex");
  await f.turnEnds(await f.start("Codex へ依頼"), 1);

  expect({
    claude: f.store.usageWindows("claude"),
    codex: f.store.usageWindows("codex"),
    rateLimit: f.store.rateLimit(),
  }).toEqual({
    claude: { fiveHour: null, sevenDay: { ...sevenDay, percent: 75 }, observedAt: 5_000 },
    codex: { fiveHour: null, sevenDay: { ...sevenDay, percent: 50 }, observedAt: 5_000 },
    rateLimit: {
      status: "allowed_warning",
      resetsAt: sevenDay.resetsAt,
      observedAt: 5_000,
      overageStatus: null,
    },
  });
});
