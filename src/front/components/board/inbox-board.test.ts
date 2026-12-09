import { describe, expect, it } from "vite-plus/test";
import type { ColumnName, InboxCard } from "../../../shared/inbox/schema";
import { card } from "../../lib/inbox.test-support";
import { cardItem, cardStatus, cardUrl, implementingWell } from "./inbox-board";
import { fullMotion } from "../working-line";

const now = 3_600_000;
const issue = (patch: Partial<InboxCard>) =>
  card({
    key: "issue:i",
    kind: "issue",
    id: "i",
    title: "#7 通知",
    section: null,
    reason: null,
    status: "",
    issue: { number: 7, state: "done", stopReason: null },
    ...patch,
  });
const working = {
  sign: "working" as const,
  reason: "working" as const,
  activity: {
    stage: "implement" as const,
    stageLabel: "実装",
    stageStartedAt: now - 660_000,
    lastAction: "Bash(npm test)",
    lastActionAt: now,
  },
};

describe("カードの状況の欄の文", () => {
  it.each<[string, ColumnName, Partial<InboxCard>, string]>([
    ["完了は閉じてからの経過", "done", { sign: "done", closedAt: now - 7_200_000 }, "完了 2時間前"],
    [
      "取り下げは閉じてからの経過",
      "done",
      { sign: "withdrawn", closedAt: now - 60_000 },
      "取り下げ 1分前",
    ],
    [
      "下書きは最後の更新からの経過",
      "draft",
      { sign: "draft", lastActivityAt: now - 1_000 },
      "下書き · 1秒前",
    ],
    ["進捗の無い実装中は工程と経過だけ", "implementing", working, "実装 11分"],
    [
      "作業中でない実装中は状況の文",
      "implementing",
      { sign: "waiting", status: "開始を待っています" },
      "開始を待っています",
    ],
    [
      "スレッドの回答は前置きを付ける",
      "waiting",
      { status: "実装の空きを待つ", threadAnswers: 2 },
      "スレッドの回答 2 件 · 実装の空きを待つ",
    ],
  ])("%s", (_, column, patch, expected) => {
    expect(cardStatus(issue(patch), column, now)).toBe(expected);
  });
});

describe("カードの開く先", () => {
  it.each<[string, ColumnName, Partial<InboxCard>, string]>([
    ["下書きは作成・編集の画面", "draft", { sign: "draft" }, "/issues/i/edit"],
    ["待ちの issue は issue の画面", "prepare", { sign: "waiting" }, "/issues/i"],
  ])("%s", (_, column, patch, expected) => {
    expect(cardUrl(issue(patch), column)).toBe(expected);
  });
  it("完了のカラムの閉じた会話は、末尾を付けずに会話を開く", () => {
    expect(
      cardUrl(card({ sign: "done", section: null, reason: null, closedAt: now }), "done"),
    ).toBe("/conversations/c");
  });
});

describe("（US-078）実装中のカードの状況の欄", () => {
  const later = 10 * 3_600_000;
  const implementing = (patch: Partial<InboxCard>) =>
    issue({
      sign: "working",
      section: "working",
      reason: "working",
      activity: { ...working.activity, stageStartedAt: later - 660_000 },
      progress: 53.846,
      tree: { task: "レビューと修正", startedAt: later - 111 * 60_000 },
      issue: { number: 7, state: "implementing", stopReason: null },
      ...patch,
    });
  const waiting = (alive: boolean): Partial<InboxCard> => ({
    reason: "background_waiting",
    status: alive
      ? "裏の作業を待っています: サブエージェント 1 体"
      : "裏の作業が反応しません: サブエージェント 1 体",
    waitingAlive: alive,
  });

  it.each<[string, Partial<InboxCard>, ReturnType<typeof implementingWell>]>([
    [
      "作業中で進行中のタスクが無ければ、文を工程と工程の経過にする",
      { tree: { task: null, startedAt: later - 111 * 60_000 } },
      {
        sentence: "実装 11分",
        progress: "53.85% · 1時間51分",
        foot: "Bash(npm test)",
        footTone: "tool",
      },
    ],
    [
      "反応しない裏の作業だけが残る issue は、補足を wait の色で出す",
      waiting(false),
      {
        sentence: "レビューと修正",
        progress: "53.85% · 1時間51分",
        foot: "裏の作業が反応しません: サブエージェント 1 体",
        footTone: "wait",
      },
    ],
    [
      "裏の作業を待つカードで木が無ければ、文を工程と工程の経過にし、進捗の行を出さない",
      { ...waiting(true), progress: null, tree: null },
      {
        sentence: "実装 11分",
        progress: null,
        foot: "裏の作業を待っています: サブエージェント 1 体",
        footTone: "muted",
      },
    ],
    [
      "開始を待つカードは、木に進行中のタスクがあっても文を状況の文にし、進捗の行は出し、補足は出さない",
      { sign: "waiting", reason: "flow_waiting", activity: null, status: "開始を待っています" },
      {
        sentence: "開始を待っています",
        progress: "53.85% · 1時間51分",
        foot: "",
        footTone: "muted",
      },
    ],
    [
      "木を足した時刻が分からなければ、進捗の行は割合だけにする",
      { tree: { task: "レビューと修正", startedAt: null } },
      { sentence: "レビューと修正", progress: "53.85%", foot: "Bash(npm test)", footTone: "tool" },
    ],
  ])("%s", (_, patch, expected) => {
    expect(implementingWell(implementing(patch), later)).toEqual(expected);
  });

  it("yy で写す文は、題名・文・進捗の行・補足を改行でつなぐ", () => {
    const item = cardItem(implementing({}), "implementing", {
      now: later,
      showProject: true,
      colorOf: () => "",
      motion: fullMotion,
      schedule: () => () => {},
    });

    expect(item.copy).toBe("#7 通知\nレビューと修正\n53.85% · 1時間51分\nBash(npm test)");
  });
});
