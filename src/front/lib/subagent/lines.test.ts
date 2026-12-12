import { describe, expect, it } from "vite-plus/test";
import type { ConversationEvent } from "../../../shared/events";
import { collectSubagents } from "../../../shared/conversation/subagents";
import type { Event } from "../conversation/types";
import {
  listStartLine,
  subagentListLines,
  subagentWindowLines,
  type SubagentDisplay,
} from "./lines";

const at = (hours: number, minutes: number) => new Date(2026, 11, 1, hours, minutes).getTime();
const now = at(15, 0);
function log(...events: ConversationEvent[]): Event[] {
  return events.map((event, index) => ({ ...event, seq: index + 1, createdAt: at(14, index) }));
}
const launch = (id: string, description: string, parent: string | null = null) =>
  ({
    type: "tool_use",
    payload: {
      tool_use_id: id,
      name: "Agent",
      input: { description, prompt: `${description}の依頼` },
      parent_tool_use_id: parent,
    },
  }) satisfies ConversationEvent;
const started = (agent: string, extra: Record<string, unknown> = {}) =>
  ({
    type: "subagent_started",
    payload: {
      task_id: agent,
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
  }) as ConversationEvent;
const ended = (
  agent: string,
  status: "completed" | "failed" | "stopped",
  summary: string,
  usage: { total_tokens: number; tool_uses: number; duration_ms: number } | null = null,
) =>
  ({
    type: "subagent_ended",
    payload: {
      task_id: agent,
      run_id: null,
      agent_tool_use_id: agent,
      status,
      summary,
      truncated: false,
      usage,
    },
  }) satisfies ConversationEvent;
const text = (value: string, parent: string) =>
  ({
    type: "assistant_text",
    payload: { text: value, parent_tool_use_id: parent },
  }) satisfies ConversationEvent;
const read = (id: string, parent: string) =>
  ({
    type: "tool_use",
    payload: {
      tool_use_id: id,
      name: "Read",
      input: { file_path: "/p/a.ts" },
      parent_tool_use_id: parent,
    },
  }) satisfies ConversationEvent;
const result = (id: string, content: string, isError = false, parent?: string) =>
  ({
    type: "tool_result",
    payload: {
      tool_use_id: id,
      is_error: isError,
      content,
      truncated: false,
      bytes: 0,
      ...(parent ? { parent_tool_use_id: parent } : {}),
    },
  }) satisfies ConversationEvent;
const stopped = { type: "stopped", payload: { reason: "user" } } satisfies ConversationEvent;

const display: SubagentDisplay = {
  conversationId: "c",
  cwd: "/p",
  now,
  openGroups: new Set(),
  openResults: new Set(),
  openDiffs: new Set(),
  toggleGroup: () => {},
  toggleResult: () => {},
  openDiff: () => {},
  openLaunch: () => {},
  openImages: () => {},
};
const windowTexts = (events: Event[]) =>
  subagentWindowLines(collectSubagents(events)[0], display).map((line) => line.text);

describe("サブエージェントの一覧の行", () => {
  it("（US-082）サブエージェントが起動したサブエージェントは親の下に字下げして並び、行には説明・状況・ツールの回数・開始の時刻が出て、カーソルは最初の動作中の行に置く", () => {
    const events = log(
      launch("a", "在庫を調べる"),
      started("a"),
      read("r1", "a"),
      launch("c", "設定を確かめる", "a"),
      started("c"),
      ended("c", "failed", "読めません"),
      ended("a", "completed", "済み"),
      launch("b", "期限を調べる"),
      started("b"),
    );
    const agents = collectSubagents(events);
    expect({
      rows: subagentListLines(
        agents,
        now,
        () => {},
        () => null,
      ).map((line) => line.text),
      start: listStartLine(agents),
    }).toEqual({
      rows: [
        "在庫を調べる  完了  ツール 2 回  14:01",
        "  設定を確かめる  失敗  ツール 0 回  14:04",
        "期限を調べる  動作中  ツール 0 回  14:08",
      ],
      start: 2,
    });
  });
  it("今日でない開始は月日も出し、動作中が無ければカーソルは最後の行に置く", () => {
    const events = log(launch("a", "調べる"), started("a"), ended("a", "completed", "済み")).map(
      (event) => ({ ...event, createdAt: new Date(2026, 10, 30, 9, 5).getTime() }),
    );
    const agents = collectSubagents(events);
    expect({
      rows: subagentListLines(
        agents,
        now,
        () => {},
        () => null,
      ).map((line) => line.text),
      start: listStartLine(agents),
    }).toEqual({ rows: ["調べる  完了  ツール 0 回  11/30 09:05"], start: 0 });
  });
  it("サブエージェントが 1 体も無ければ案内の 2 行を出す", () => {
    expect(
      subagentListLines(
        [],
        now,
        () => {},
        () => null,
      ).map((line) => line.text),
    ).toEqual([
      "この会話にサブエージェントはありません。",
      "AI が Agent ツールで作業を任せると、ここに並びます。",
    ]);
  });
});

describe("サブエージェントの表示", () => {
  it("（US-014）画像を含むツールの結果を開くと画像の行が並び、画像の行で Enter を押すと、その結果の画像の並びと行の位置で画像のモーダルを開く", () => {
    const shot = (id: string, images: string[]) =>
      ({
        type: "tool_result",
        payload: {
          tool_use_id: id,
          is_error: false,
          content: "",
          truncated: false,
          bytes: 0,
          parent_tool_use_id: "a",
          images: images.map((image) => ({ id: image, media_type: "image/png" })),
        },
      }) satisfies ConversationEvent;
    const events = log(
      launch("a", "画面を撮る"),
      started("a"),
      read("r1", "a"),
      shot("r1", ["01J0000000000000000000000A", "01J0000000000000000000000B"]),
      read("r2", "a"),
      shot("r2", ["01J0000000000000000000000C"]),
    );
    const opened: [readonly string[], number][] = [];
    const seqs = new Set(events.map((event) => event.seq));
    const lines = subagentWindowLines(collectSubagents(events)[0], {
      ...display,
      openGroups: seqs,
      openResults: seqs,
      openImages: (urls, index) => opened.push([urls, index]),
    }).filter((line) => line.kind === "image");
    for (const line of lines) void line.open?.();
    const url = (id: string) => `/api/conversations/c/images/01J000000000000000000000${id}`;
    expect({ texts: lines.map((line) => line.text), opened }).toEqual({
      texts: ["  ⎿  画像 1 / 2", "     画像 2 / 2", "  ⎿  画像 1 / 1"],
      opened: [
        [[url("0A"), url("0B")], 0],
        [[url("0A"), url("0B")], 1],
        [[url("0C")], 0],
      ],
    });
  });
  it("（US-082）発言の無い回が終わると、依頼・ツールの実行・報告・所要時間と回数の区切りが順に並ぶ", () => {
    expect(
      windowTexts(
        log(
          launch("a", "在庫を調べる"),
          started("a", { subagent_type: "Explore", prompt: "在庫を調べて" }),
          read("r1", "a"),
          result("r1", "x", false, "a"),
          ended("a", "completed", "引き当ては **予約時** です", {
            total_tokens: 10,
            tool_uses: 1,
            duration_ms: 72_000,
          }),
        ),
      ),
    ).toEqual([
      "種類  Explore",
      "状況  完了",
      "開始  14:01",
      "ツール  1 回",
      "依頼",
      "在庫を調べて",
      "AI",
      "▸ ツールの実行を表示 (1 件)",
      "報告",
      "引き当ては **予約時** です",
      "完了しました (1分12秒 · ツール 1 回)",
    ]);
  });
  it("完了で発言があれば最後の発言を報告とし、失敗と止まったでは発言があっても報告の文を出す", () => {
    const run = (status: "completed" | "failed" | "stopped") =>
      windowTexts(
        log(
          launch("a", "調べる"),
          started("a"),
          text("30 日です", "a"),
          ended("a", status, "理由"),
        ),
      ).slice(4);
    expect({
      completed: run("completed"),
      failed: run("failed"),
      stopped: run("stopped"),
    }).toEqual({
      completed: ["依頼", "調べるの依頼", "AI", "30 日です", "完了しました"],
      failed: ["依頼", "調べるの依頼", "AI", "30 日です", "報告", "理由", "失敗しました"],
      stopped: ["依頼", "調べるの依頼", "AI", "30 日です", "報告", "理由", "止まりました"],
    });
  });
  it("（US-082）依頼と続きの依頼の文の行にだけ Markdown の印と回の始まりの seq を付け、札の行と切れたことを出す行には付けない", () => {
    const lines = subagentWindowLines(
      collectSubagents(
        log(
          launch("a", "調べる"),
          started("a", { prompt: "## 依頼\n```ts\nconst a", prompt_truncated: true }),
          ended("a", "completed", "済み"),
          {
            type: "tool_use",
            payload: { tool_use_id: "s", name: "SendMessage", input: {}, parent_tool_use_id: null },
          },
          started("a", { tool_use_id: "s", prompt: "- **60 日** の場合も" }),
        ),
      )[0],
      display,
    );
    const request = (text: string, seq: number, seqLine: number) => ({
      kind: "text",
      text,
      seq,
      seqLine,
      markdown: true,
    });

    expect(lines.slice(4)).toEqual([
      { kind: "separator", text: "依頼", seq: 2 },
      request("## 依頼", 2, 0),
      request("```ts", 2, 1),
      request("const a", 2, 2),
      { kind: "note", text: "(長いため途中までを出しています)" },
      { kind: "separator", text: "報告", seq: 3 },
      { kind: "text", text: "済み", seq: 3, seqLine: 0, markdown: true },
      { kind: "separator", text: "完了しました", seq: 3 },
      { kind: "separator", text: "続きの依頼", seq: 5 },
      request("- **60 日** の場合も", 5, 0),
      { kind: "note", text: "動作中…" },
    ]);
  });
  it("切れた依頼の文と報告には、切れたことを出す", () => {
    const events = log(
      launch("a", "調べる"),
      started("a", { prompt: "長い依頼", prompt_truncated: true }),
      ended("a", "completed", "長い報告"),
    );
    const last = events.at(-1)!;
    if (last.type === "subagent_ended") last.payload.truncated = true;
    expect(windowTexts(events).slice(4)).toEqual([
      "依頼",
      "長い依頼",
      "(長いため途中までを出しています)",
      "報告",
      "長い報告",
      "(長いため途中までを出しています)",
      "完了しました",
    ]);
  });
  it("（US-082）会話の AI が続きを頼むと、同じ表示に「続きの依頼」と続きの作業と報告が並ぶ", () => {
    expect(
      windowTexts(
        log(
          launch("a", "調べる"),
          started("a", { prompt: "最初" }),
          ended("a", "completed", "最初の報告"),
          {
            type: "tool_use",
            payload: { tool_use_id: "s", name: "SendMessage", input: {}, parent_tool_use_id: null },
          },
          started("a", { tool_use_id: "s", prompt: "60 日の場合も" }),
          text("同じです", "a"),
          ended("a", "completed", "同じです"),
        ),
      ).slice(4),
    ).toEqual([
      "依頼",
      "最初",
      "報告",
      "最初の報告",
      "完了しました",
      "続きの依頼",
      "60 日の場合も",
      "AI",
      "同じです",
      "完了しました",
    ]);
  });
  it.each([
    {
      state: "動作中の回は、末尾に「動作中…」を出す",
      events: () => log(launch("a", "調べる"), started("a"), text("読みます", "a")),
      tail: ["AI", "読みます", "動作中…"],
    },
    {
      state: "会話の AI とともに止まった回は、止まった理由の区切りを出す",
      events: () => log(launch("a", "調べる"), started("a"), stopped),
      tail: ["止まりました (会話の AI とともに止まったため)"],
    },
    {
      state: "終わりの知らせの無い前景の回は、起動の結果を報告にする",
      events: () =>
        log(launch("a", "調べる"), started("a", { background: false }), result("a", "結果の本文")),
      tail: ["報告", "結果の本文", "完了しました"],
    },
    {
      state: "終わりの知らせの無い前景の回で、切れた起動の結果を報告にすると、切れたことを出す",
      events: () =>
        log(launch("a", "調べる"), started("a", { background: false }), {
          type: "tool_result",
          payload: {
            tool_use_id: "a",
            is_error: false,
            content: "結果の本文",
            truncated: true,
            bytes: 0,
          },
        }),
      tail: ["報告", "結果の本文", "(長いため途中までを出しています)", "完了しました"],
    },
    {
      state: "報告の文が空の回は、札の行だけを出す",
      events: () => log(launch("a", "調べる"), started("a"), ended("a", "completed", "")),
      tail: ["報告", "完了しました"],
    },
    {
      state: "状況が不明のサブエージェントは、終わりの行を出さない",
      events: () => log(launch("a", "調べる"), read("r1", "a")),
      tail: ["AI", "▸ ツールの実行を表示 (1 件)"],
    },
  ])("$state", ({ events, tail }) => {
    const texts = windowTexts(events());
    expect(texts.slice(texts.indexOf("調べるの依頼") + 1)).toEqual(tail);
  });
});
