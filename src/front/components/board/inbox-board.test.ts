import { describe, expect, it } from "vite-plus/test";
import type { ColumnName, InboxCard } from "../../../shared/inbox/schema";
import { card } from "../../lib/inbox.test-support";
import { cardStatus, cardUrl } from "./inbox-board";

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
