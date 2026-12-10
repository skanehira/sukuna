import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import type { ConversationStatusLine } from "../../../../shared/status-line";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { turnEnd } from "./scripted-agent";
import { recordInitStatusLine, recordTurnStatusLine } from "../usecase/status-line";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const saved: ConversationStatusLine = {
  model: "Sonnet 5",
  effort: "low",
  thinking: false,
  fast: true,
  apiDurationMs: 1_000,
  costUsd: 0.5,
  contextPercent: 3,
};

function fixture(previous: ConversationStatusLine | null = saved) {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  cleanups.push(() => {
    database.close();
    removeTempHome(home);
  });
  const store = new SqliteConversationStore(database.sqlite, database.directories.state);
  store.create({
    id: "c",
    projectId: "p",
    kind: "chat",
    issueId: null,
    provider: "claude",
    parentConversationId: null,
    title: "会話",
    sessionId: null,
    cwd: "/tmp",
    worktreeId: null,
    runState: "idle",
    stopReason: null,
    resetsAt: null,
    lastSeq: 0,
    lastActivityAt: null,
    backgroundTasks: 0,
    closedAt: null,
  });
  if (previous) store.saveStatusLine("c", previous);
  const changed: string[] = [];
  return { store, changed, deps: { store, changed: (id: string) => changed.push(id) } };
}
const end = {
  ...turnEnd("success"),
  apiDurationMs: 397_000,
  costUsd: 3.57,
  contextWindows: { "claude-opus-5-5": 1_000_000 },
  fast: false,
};

describe("会話のステータスラインの値", () => {
  it("init では、モデル・思考・fast mode だけを書き、ほかの値を残して知らせる", () => {
    const f = fixture();
    recordInitStatusLine(
      f.deps,
      "c",
      { modelDisplayName: "Opus 5.5", thinking: true, fast: false },
      false,
    );
    expect({ value: f.store.statusLine("c"), changed: f.changed }).toEqual({
      value: { ...saved, model: "Opus 5.5", thinking: true, fast: false },
      changed: ["c"],
    });
  });

  it("番の終わりには、経過時間・料金・コンテキストの使用率・effort・fast mode を書き替える", () => {
    const f = fixture();
    recordTurnStatusLine(f.deps, "c", {
      end,
      context: { model: "claude-opus-5-5", tokens: 152_000 },
      effort: "high",
    });
    expect(f.store.statusLine("c")).toEqual({
      model: "Sonnet 5",
      effort: "high",
      thinking: false,
      fast: false,
      apiDurationMs: 397_000,
      costUsd: 3.57,
      contextPercent: 15.2,
    });
  });

  it.each([
    {
      name: "コンテキストの大きさが分からなければ、使用率は前の値を残す",
      context: { model: "claude-haiku-5", tokens: 1 },
      effort: "high",
      expected: { contextPercent: 3, effort: "high" },
    },
    {
      name: "番の中に会話の AI の発言が無ければ、使用率は前の値を残す",
      context: null,
      effort: "high",
      expected: { contextPercent: 3, effort: "high" },
    },
    {
      name: "フックの入力に effort が無ければ、effort を消す",
      context: null,
      effort: null,
      expected: { contextPercent: 3, effort: null },
    },
    {
      name: "フックが呼ばれなかった番では、effort を残す",
      context: null,
      effort: undefined,
      expected: { contextPercent: 3, effort: "low" },
    },
    {
      name: "モデルの大きさの名前に [ 以降の添え字があっても、発言のモデルの大きさとして使う",
      context: { model: "claude-opus-5-5", tokens: 500_000 },
      effort: "high",
      windows: { "claude-opus-5-5[1m]": 1_000_000 },
      expected: { contextPercent: 50, effort: "high" },
    },
  ])("$name", ({ context, effort, windows, expected }) => {
    const f = fixture();
    recordTurnStatusLine(f.deps, "c", {
      end: { ...end, ...(windows ? { contextWindows: windows } : {}) },
      context,
      effort,
    });
    const value = f.store.statusLine("c");
    expect({ contextPercent: value?.contextPercent, effort: value?.effort }).toEqual(expected);
  });

  it("まだ値の無い会話の init は、ほかの値を null にして書く", () => {
    const f = fixture(null);
    recordInitStatusLine(
      f.deps,
      "c",
      { modelDisplayName: null, thinking: null, fast: true },
      false,
    );
    expect(f.store.statusLine("c")).toEqual({
      model: null,
      effort: null,
      thinking: null,
      fast: true,
      apiDurationMs: null,
      costUsd: null,
      contextPercent: null,
    });
  });

  it("値が変わらなければ書かずに知らせず、セッションを保存した init では値が同じでも知らせる", () => {
    const f = fixture();
    const same = { modelDisplayName: "Sonnet 5", thinking: false, fast: true };
    recordInitStatusLine(f.deps, "c", same, false);
    const unchanged = [...f.changed];
    recordInitStatusLine(f.deps, "c", same, true);
    expect({ unchanged, changed: f.changed }).toEqual({ unchanged: [], changed: ["c"] });
  });
});
