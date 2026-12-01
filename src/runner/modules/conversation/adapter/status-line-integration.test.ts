import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import type { AgentScript } from "../../../../shared/agent-script";
import type { UsageWindows } from "../../../../shared/status-line";
import { ConversationRuntime, type RuntimeSignal } from "../usecase/runtime";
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
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  const store = new SqliteConversationStore(database.sqlite, database.directories.state);
  if (previousWindows) store.saveUsageWindows(previousWindows);
  const signals: RuntimeSignal[] = [];
  const windows: UsageWindows[] = [];
  const warnings: string[] = [];
  let n = 0;
  const runtime = new ConversationRuntime({
    store,
    agent: new ScriptedAgent(script),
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
  const start = async (message: string) =>
    (
      await runtime.start({ projectId: "p", kind: "chat", cwd: "/tmp", title: "会話", message })
    )._unsafeUnwrap().conversationId;
  return { store, runtime, signals, windows, warnings, start, turnEnds };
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
      saved: f.store.usageWindows(),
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
      saved: f.store.usageWindows(),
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
