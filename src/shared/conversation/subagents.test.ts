import { describe, expect, it } from "vite-plus/test";
import type { ConversationEvent } from "../events";
import { collectSubagents, recordOwners, type RecordedEvent } from "./subagents";

function log(...events: ConversationEvent[]): RecordedEvent[] {
  return events.map((event, index) => ({ ...event, seq: index + 1, createdAt: 1000 + index }));
}
const launch = (id: string, input: Record<string, unknown> = {}, parent: string | null = null) =>
  ({
    type: "tool_use",
    payload: { tool_use_id: id, name: "Agent", input, parent_tool_use_id: parent },
  }) satisfies ConversationEvent;
const send = (id: string) =>
  ({
    type: "tool_use",
    payload: { tool_use_id: id, name: "SendMessage", input: {}, parent_tool_use_id: null },
  }) satisfies ConversationEvent;
const started = (
  agent: string | null,
  extra: Partial<Extract<ConversationEvent, { type: "subagent_started" }>["payload"]> = {},
) =>
  ({
    type: "subagent_started",
    payload: {
      task_id: "t1",
      run_id: null,
      agent_tool_use_id: agent,
      tool_use_id: agent,
      background: true,
      description: "",
      subagent_type: null,
      prompt: null,
      prompt_truncated: false,
      ...extra,
    },
  }) satisfies ConversationEvent;
const ended = (
  agent: string | null,
  status: "completed" | "failed" | "stopped",
  extra: Partial<Extract<ConversationEvent, { type: "subagent_ended" }>["payload"]> = {},
) =>
  ({
    type: "subagent_ended",
    payload: {
      task_id: "t1",
      run_id: null,
      agent_tool_use_id: agent,
      status,
      summary: "",
      truncated: false,
      usage: null,
      ...extra,
    },
  }) satisfies ConversationEvent;
const text = (value: string, parent: string | null = null) =>
  ({
    type: "assistant_text",
    payload: { text: value, parent_tool_use_id: parent },
  }) satisfies ConversationEvent;
const tool = (id: string, parent: string | null = null) =>
  ({
    type: "tool_use",
    payload: { tool_use_id: id, name: "Read", input: {}, parent_tool_use_id: parent },
  }) satisfies ConversationEvent;
const result = (id: string, isError = false, parent?: string) =>
  ({
    type: "tool_result",
    payload: {
      tool_use_id: id,
      is_error: isError,
      content: "",
      truncated: false,
      bytes: 0,
      ...(parent ? { parent_tool_use_id: parent } : {}),
    },
  }) satisfies ConversationEvent;
const diff = (id: string, parent?: string) =>
  ({
    type: "diff",
    payload: {
      tool_use_id: id,
      path: "a.ts",
      change: "edit",
      hunks: [],
      truncated: false,
      ...(parent ? { parent_tool_use_id: parent } : {}),
    },
  }) satisfies ConversationEvent;
const stopped = (reason: "user" | "restarted" | "error" | "usage_limit", tasksStopped = false) =>
  ({
    type: "stopped",
    payload: { reason, ...(tasksStopped ? { tasks_stopped: true as const } : {}) },
  }) satisfies ConversationEvent;
const interrupt = {
  type: "user_message",
  payload: { text: "止めて", images: [], origin: "interrupt" },
} satisfies ConversationEvent;

const statusOf = (events: RecordedEvent[]) => collectSubagents(events).map((s) => s.status);

describe("サブエージェントの束ね方", () => {
  it("parent_tool_use_id を持つ発言・ツールの実行・結果・差分は、それが指すサブエージェントに属し、会話の AI の記録はどれにも属さない", () => {
    const events = log(
      launch("a"),
      started("a"),
      text("調べます", "a"),
      tool("r1", "a"),
      result("r1", false, "a"),
      diff("r1", "a"),
      text("会話の AI の発言"),
      tool("m1"),
      result("m1"),
    );
    expect(recordOwners(events)).toEqual(
      new Map([
        [1, null],
        [2, "a"],
        [3, "a"],
        [4, "a"],
        [5, "a"],
        [6, "a"],
        [7, null],
        [8, null],
        [9, null],
      ]),
    );
  });
  it("parent_tool_use_id の無い結果と差分は、同じ tool_use_id の実行が属するサブエージェントに属し、実行が無ければどれにも属さない", () => {
    const events = log(launch("a"), tool("r1", "a"), result("r1"), diff("r1"), result("lost"));
    expect([...recordOwners(events).values()]).toEqual([null, "a", "a", "a", null]);
  });
  it("始まりと終わりの記録は agent_tool_use_id が指すサブエージェントに属し、空ならどれにも属さない", () => {
    const events = log(started("a"), ended("a", "completed"), started(null), ended(null, "failed"));
    expect([...recordOwners(events).values()]).toEqual(["a", "a", null, null]);
    expect(collectSubagents(events).map((s) => s.id)).toEqual(["a"]);
  });
  it("記録が 1 件も属さない起動の行は、サブエージェントとして並べない", () => {
    const events = log(launch("a"), result("a", true), launch("b"), started("b"));
    expect(collectSubagents(events).map((s) => s.id)).toEqual(["b"]);
  });
});

describe("回と状況", () => {
  it.each([
    {
      row: "1: subagent_started が無ければ不明",
      events: () => log(launch("a"), tool("r1", "a"), result("a")),
      status: "unknown",
    },
    {
      row: "2: 終わりの status が completed なら完了",
      events: () => log(launch("a"), started("a"), ended("a", "completed"), stopped("user")),
      status: "completed",
    },
    {
      row: "3: 終わりの status が failed なら失敗",
      events: () => log(launch("a"), started("a"), ended("a", "failed")),
      status: "failed",
    },
    {
      row: "4: 終わりの status が stopped なら止まった",
      events: () => log(launch("a"), started("a"), ended("a", "stopped")),
      status: "stopped",
    },
    {
      row: "5: 前景の回の起動の結果が失敗で、会話の AI の記録を挟まずにタスクも止まる点があれば止まった",
      events: () =>
        log(launch("a"), started("a", { background: false }), result("a", true), stopped("user")),
      status: "stopped",
    },
    {
      row: "6: 前景の回の起動の結果が成功なら、後に止まる点があっても完了",
      events: () =>
        log(launch("a"), started("a", { background: false }), result("a"), stopped("user")),
      status: "completed",
    },
    {
      row: "7: 前景の回の起動の結果が失敗で、止まる点の前に会話の AI の発言があれば失敗",
      events: () =>
        log(
          launch("a"),
          started("a", { background: false }),
          result("a", true),
          text("失敗しました"),
          stopped("user"),
        ),
      status: "failed",
    },
    {
      row: "8: 終わりが無く、回の始まりの後にタスクも止まる点があれば止まった",
      events: () => log(launch("a"), started("a"), result("a"), stopped("error", true)),
      status: "stopped",
    },
    {
      row: "9: 終わりが無ければ動作中",
      events: () => log(launch("a"), started("a"), result("a"), tool("r1", "a")),
      status: "running",
    },
  ])("$row", ({ events, status }) => {
    expect(statusOf(events())).toEqual([status]);
  });

  it.each([
    { stop: "開発者の停止", event: stopped("user") },
    { stop: "アプリの再起動", event: stopped("restarted") },
    { stop: "割り込み", event: interrupt },
  ])("$stop は、裏で動くサブエージェントを止まった扱いにする", ({ event }) => {
    expect(statusOf(log(launch("a"), started("a"), event))).toEqual(["stopped"]);
  });
  it.each([
    { stop: "失敗", event: stopped("error") },
    { stop: "利用枠切れ", event: stopped("usage_limit") },
  ])(
    "タスクを止めない $stop で会話が止まっても、裏で動くサブエージェントは動作中のまま",
    ({ event }) => {
      expect(statusOf(log(launch("a"), started("a"), event))).toEqual(["running"]);
    },
  );

  it.each([
    {
      when: "裏の回の始まりの後に開発者の指示 (割り込みでない user_message) が届いても",
      events: () =>
        log(launch("a"), started("a"), {
          type: "user_message",
          payload: { text: "続けて", images: [], origin: "developer" },
        }),
      status: "running",
    },
    {
      when: "タスクも止まる点が回の始まりより前にしか無いとき",
      events: () => log(stopped("user"), launch("a"), started("a")),
      status: "running",
    },
    {
      when: "前景の回の起動の結果が失敗で、止まる点の前に会話の AI のツールの実行があるとき",
      events: () =>
        log(
          launch("a"),
          started("a", { background: false }),
          result("a", true),
          tool("r1"),
          stopped("user"),
        ),
      status: "failed",
    },
  ])("$when、状況は $status", ({ events, status }) => {
    expect(statusOf(events())).toEqual([status]);
  });

  it("続きの依頼は新しい回になり、回の記録はその回の始まりから次の回の始まりの前までに分かれる", () => {
    const events = log(
      launch("a", { prompt: "最初の依頼" }),
      started("a", { prompt: "最初の依頼" }),
      tool("r1", "a"),
      ended("a", "completed"),
      send("s1"),
      started("a", { tool_use_id: "s1", prompt: "続き" }),
      text("続けます", "a"),
    );
    const [agent] = collectSubagents(events);
    expect(
      agent.runs.map((run) => ({
        start: run.start.seq,
        records: run.records.map((e) => e.seq),
        end: run.end?.seq ?? null,
        status: run.status,
      })),
    ).toEqual([
      { start: 2, records: [3], end: 4, status: "completed" },
      { start: 6, records: [7], end: null, status: "running" },
    ]);
    expect(agent.status).toBe("running");
  });
  it("run_id がどちらかに無ければ、回の範囲にある最初の終わりを回の終わりにする", () => {
    const events = log(
      launch("a"),
      started("a", { run_id: "a-1" }),
      ended("a", "failed"),
      started("a", { run_id: null }),
      ended("a", "completed", { run_id: "a-2" }),
    );
    expect(
      collectSubagents(events)[0].runs.map((run) => [run.status, run.end?.seq ?? null]),
    ).toEqual([
      ["failed", 3],
      ["completed", 5],
    ]);
  });
  it("run_id があれば、同じ run_id の終わりを回の終わりにする", () => {
    const events = log(
      launch("a"),
      started("a", { run_id: "a-1" }),
      started("a", { run_id: "a-2" }),
      ended("a", "failed", { run_id: "a-1" }),
    );
    expect(
      collectSubagents(events)[0].runs.map((run) => [run.status, run.end?.seq ?? null]),
    ).toEqual([
      ["failed", 4],
      ["running", null],
    ]);
  });
});

describe("一覧の行", () => {
  it("サブエージェントが起動したサブエージェントは、親のすぐ下に 1 段深く並び、並びは最初の回の始まりの順", () => {
    const events = log(
      launch("a", { description: "外側" }),
      started("a"),
      launch("b", { description: "2 つ目" }),
      started("b"),
      launch("c", { description: "内側" }, "a"),
      started("c"),
    );
    expect(
      collectSubagents(events).map((s) => ({ id: s.id, parent: s.parent, depth: s.depth })),
    ).toEqual([
      { id: "a", parent: null, depth: 0 },
      { id: "c", parent: "a", depth: 1 },
      { id: "b", parent: null, depth: 0 },
    ]);
  });
  it("ツールの回数は全部の回の tool_use の合計で、開始の時刻は最初の回の始まりの記録の時刻", () => {
    const events = log(
      launch("a"),
      started("a"),
      tool("r1", "a"),
      ended("a", "completed"),
      send("s1"),
      started("a", { tool_use_id: "s1" }),
      tool("r2", "a"),
      tool("r3", "a"),
    );
    const [agent] = collectSubagents(events);
    expect({ toolUses: agent.toolUses, startedAt: agent.startedAt }).toEqual({
      toolUses: 3,
      startedAt: 1001,
    });
  });
  it.each([
    {
      source: "起動の行の input.description",
      events: () =>
        log(
          launch("a", { description: "起動の説明" }),
          started("a", { description: "始まりの説明" }),
        ),
      description: "起動の説明",
    },
    {
      source: "起動の行が無ければ最初の始まりの description",
      events: () => log(started("a", { description: "始まりの説明" })),
      description: "始まりの説明",
    },
    {
      source: "依頼より、起動時の設定行と空行の後にある最初の説明を優先する",
      events: () =>
        log(
          launch("a", { description: "  export _A2=/work\r\n\t\r\n  設定 A=B を確認  \n補足" }),
          started("a", { description: "ほかの説明", prompt: "依頼" }),
        ),
      description: "設定 A=B を確認",
    },
    {
      source: "起動の説明が設定だけなら、依頼より最初の始まりの説明を優先する",
      events: () =>
        log(
          launch("a", { description: "ROOT=/work" }),
          started("a", { description: "見積もる", prompt: "依頼" }),
        ),
      description: "見積もる",
    },
    {
      source: "保存済みの説明が設定値の途中で切れていたら、起動の入力より最初の回の依頼を優先する",
      events: () =>
        log(
          launch("a", { prompt: "起動の依頼" }),
          started("a", {
            description: "HARNESS_ROOT=/work/long/path/to/a/harnes",
            prompt: "HARNESS_ROOT=/work/long/path/to/a/harness\n決済の期限を調べる\n補足",
          }),
          started("a", { description: "続きの説明", prompt: "続きの依頼" }),
        ),
      description: "決済の期限を調べる",
    },
    {
      source: "最初の回の依頼が設定だけなら、起動の依頼の小文字を含む行も使う",
      events: () =>
        log(
          launch("a", { prompt: "  export KEY=\nKey=value を確認\n補足" }),
          started("a", { prompt: "A=1" }),
        ),
      description: "Key=value を確認",
    },
    {
      source: "候補がすべて空白か設定行なら、続きの依頼は使わず (説明なし)",
      events: () =>
        log(
          launch("a", { description: " ", prompt: "X=" }),
          started("a", { description: "export A=B", prompt: "\t" }),
          started("a", { description: "続きの説明", prompt: "続きの依頼" }),
        ),
      description: "(説明なし)",
    },
    {
      source: "どちらも無ければ (説明なし)",
      events: () => log(launch("a"), started("a")),
      description: "(説明なし)",
    },
  ])("説明は $source", ({ events, description }) => {
    expect(collectSubagents(events())[0].description).toBe(description);
  });
});
