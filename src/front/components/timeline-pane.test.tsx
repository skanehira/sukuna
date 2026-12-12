import { expect, it } from "vite-plus/test";
import { columnWidth } from "../buffer/line";
import type { Timeline } from "../../shared/progress/schema";
import { replayTimeline, timelineJournal } from "../../shared/progress/timeline-replay";
import { nextTree, timelineColumns, timelineLines } from "./timeline-pane";

const data: Timeline = {
  defaultTreeId: "old",
  tasks: [
    {
      id: "old",
      parent: null,
      title: "会計",
      status: "in_progress",
      weight: 1,
      completed: 0.75,
      units: "1 / 2",
    },
    {
      id: "paid",
      parent: "old",
      title: "入金",
      status: "completed",
      weight: 3,
      completed: 1,
      units: "1 / 1",
    },
    {
      id: "bills",
      parent: "old",
      title: "請求",
      status: "pending",
      weight: 1,
      completed: 0,
      units: "0 / 1",
    },
    {
      id: "new",
      parent: null,
      title: "新しい木",
      status: "pending",
      weight: 1,
      completed: 0,
      units: "0 / 1",
    },
  ],
  trees: [
    {
      id: "old",
      title: "会計",
      status: "in_progress",
      completed: 0.75,
      parts: { completed: 0.75, in_progress: 0, pending: 0.25, blocked: 0 },
      leaves: { completed: 1, pending: 1, in_progress: 0, blocked: 0, total: 2 },
      startedAt: 1000,
    },
    {
      id: "new",
      title: "新しい木",
      status: "pending",
      completed: 0,
      parts: { completed: 0, in_progress: 0, pending: 1, blocked: 0 },
      leaves: { completed: 0, pending: 1, in_progress: 0, blocked: 0, total: 1 },
      startedAt: null,
    },
  ],
  reports: [
    { at: 4000, text: "新しい報告" },
    { at: 2000, text: "前の報告" },
  ],
  history: [],
  comments: [],
  unresolvedComments: [],
};
it("木の位置、状態、末端の内訳、深さと状態の印、報告、番号付き操作に使う行を作る", () => {
  const rows = timelineLines(data, null, false, new Date(61000));
  expect(rows.map((row) => row.text)).toEqual([
    "木  1 / 2  会計",
    "状態  進行中",
    "進み  75.00%  (末端のタスク 1 / 2)",
    "内訳  完了 1 · 未着手 1",
    "経過  1分",
    "",
    "タスク  状態  進み",
    "◐ 会計  進行中  75.00%",
    "    ● 入金  完了  100.00%",
    "    ○ 請求  未着手  0.00%",
    "報告 (3 分ごと)",
    expect.any(String),
    "新しい報告",
    expect.any(String),
    "前の報告",
    "続きを依頼する",
  ]);
  expect(rows[5].progress).toEqual([0.75, 0, 0, 0.25]);
  expect(rows[8]).toMatchObject({ id: "paid", action: "timeline.task" });
  expect(rows.at(-1)?.kind).toBe("menu");
});
it("同じ親の下に後から足した手順も含めて 5 件を並べ、2 件完了後に 3 件目を始めると全体の進みは 40.00% になる", () => {
  const plan = [
    { op: "add", id: "csv", title: "注文 CSV の準備" },
    { op: "add", id: "fields", parent: "csv", title: "項目を決める" },
    { op: "add", id: "encoding", parent: "csv", title: "文字コードを決める" },
    { op: "add", id: "export", parent: "csv", title: "書き出す" },
  ];
  const additions = [
    { op: "add", id: "verify", parent: "csv", title: "出力を検証する" },
    { op: "add", id: "share", parent: "csv", title: "共有する" },
  ];
  const update = [
    { op: "update", id: "fields", status: "completed" },
    { op: "update", id: "encoding", status: "completed" },
    { op: "update", id: "export", status: "in_progress" },
  ];
  const journal = timelineJournal(
    [plan, additions, update].flatMap((ops, index) => [
      {
        seq: index * 2 + 1,
        type: "tool_use",
        payload: {
          name: "mcp__sukuna__timeline_tasks",
          tool_use_id: String(index),
          input: { ops },
        },
        createdAt: 1000 + index,
      },
      {
        seq: index * 2 + 2,
        type: "tool_result",
        payload: { tool_use_id: String(index), is_error: false },
        createdAt: 1000 + index,
      },
    ]),
  );

  const rows = timelineLines(replayTimeline({ journal }), null, false, new Date(61000));
  expect(rows.map((row) => row.text)).toEqual([
    "木  1 / 1  注文 CSV の準備",
    "状態  進行中",
    "進み  40.00%  (末端のタスク 2 / 5)",
    "内訳  完了 2 · 進行中 1 · 未着手 2",
    "経過  1分",
    "",
    "タスク  状態  進み",
    "◐ 注文 CSV の準備  進行中  40.00%",
    "    ● 項目を決める  完了  100.00%",
    "    ● 文字コードを決める  完了  100.00%",
    "    ◐ 書き出す  進行中  0.00%",
    "    ○ 出力を検証する  未着手  0.00%",
    "    ○ 共有する  未着手  0.00%",
    "報告 (3 分ごと)",
    "報告はまだありません",
    "続きを依頼する",
  ]);
});
it("報告の本文の行にだけ Markdown の印を付け、見出しと時刻の行と報告の無い案内には付けない", () => {
  const now = new Date(61000);
  const reports = [
    { at: 4000, text: "## 新しい報告\n- 項目" },
    { at: 2000, text: "**前の報告**" },
  ];
  const time = { kind: "note", text: expect.any(String) };

  expect(timelineLines({ ...data, trees: [], tasks: [], reports }, null, false, now)).toEqual([
    { kind: "note", text: "タスクの木はまだありません。AI が計画を立てると、ここに出ます。" },
    { kind: "heading", text: "報告 (3 分ごと)" },
    time,
    { kind: "text", text: "## 新しい報告", markdown: true },
    { kind: "text", text: "- 項目", markdown: true },
    time,
    { kind: "text", text: "**前の報告**", markdown: true },
  ]);
  expect(timelineLines(null, null, false, now)).toEqual([
    { kind: "note", text: "タスクの木はまだありません。AI が計画を立てると、ここに出ます。" },
    { kind: "heading", text: "報告 (3 分ごと)" },
    { kind: "note", text: "報告はまだありません" },
  ]);
});
it("次と前を選び、木が消えたときだけ既定へ戻す", () => {
  expect(nextTree(data, null, 1)).toBe("new");
  expect(nextTree(data, "new", -1)).toBe("old");
  expect(nextTree(data, "old", -1)).toBe("old");
  expect(timelineLines(data, "removed", false, new Date(61000))[0].text).toBe("木  1 / 2  会計");
});
it("計画がなくても報告を表示し、既読のファイルを返すエラーと内容のないエラーを区別する", () => {
  const now = new Date(61000);
  const noPlan = timelineLines({ ...data, trees: [], tasks: [] }, null, false, now);
  expect(noPlan.map((row) => row.text)).toEqual([
    "タスクの木はまだありません。AI が計画を立てると、ここに出ます。",
    "報告 (3 分ごと)",
    expect.any(String),
    "新しい報告",
    expect.any(String),
    "前の報告",
  ]);
  expect(timelineLines(null, null, false, now).at(-1)?.text).toBe("報告はまだありません");
  const error = "タイムラインを読み込めませんでした。";
  expect(timelineLines(null, null, true, now).map((line) => line.text)).toEqual([error]);
  expect(
    timelineLines(data, "new", true, now)
      .slice(0, 2)
      .map((row) => row.text),
  ).toEqual([`${error}前に読めた内容を出しています。`, "木  2 / 2  新しい木"]);
});
it("右のウィンドウが 23rem のとき、タスクの行の桁は指定の幅に届いていて、広げても変わらない", () => {
  const contentRem = (23 * 16 - 16 - 1) / 16;
  const { widths } = timelineColumns.find((column) => column.name === "timeline-task")!;
  const shown = widths.map((_, index) => {
    const [, rem, cqw] = /^min\(([\d.]+)rem, ([\d.]+)cqw\)$/.exec(columnWidth(widths, index)!)!;
    return Math.min(Number(rem), (Number(cqw) / 100) * contentRem);
  });
  expect(shown).toEqual(widths);
});
