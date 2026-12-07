import { describe, expect, it } from "vite-plus/test";
import { boardPlacement, urgentStage } from "./board";

describe("ボードのカラムと記号", () => {
  it.each([
    ["issue", "design_review", "decision", "design_review", "urgent", "decision"],
    ["conversation", null, "instruction", "turn_ended", "urgent", "instruction"],
    ["issue", "triage", "working", "flow_waiting", "prepare", "waiting"],
    ["issue", "design", "working", "working", "prepare", "working"],
    ["issue", "implementing", "working", "flow_waiting", "implementing", "waiting"],
    ["issue", "implementing", "working", "summarizing", "implementing", "working"],
    ["issue", "ready", null, null, "waiting", "waiting"],
    ["issue", "done", null, null, "done", "done"],
    ["issue", "withdrawn", null, null, "done", "withdrawn"],
    ["issue", "draft", null, null, "draft", "draft"],
  ] as const)(
    "%s %s のセクション %s (理由 %s) のカードは %s のカラムに記号 %s で出る",
    (kind, state, section, reason, column, sign) => {
      expect(
        boardPlacement(kind, state, section === null ? null : { section, reason: reason! }),
      ).toEqual({ column, sign });
    },
  );
  it.each([
    ["応答", "reply", "reply"],
    ["設計", "design", "prepare"],
    ["実装", "implement", "implementing"],
  ] as const)(
    "工程の分類が%sの作業中の会話のカードは、%s の工程のカラム %s に作業中として出る",
    (_label, category, column) => {
      expect(
        boardPlacement(
          "conversation",
          null,
          { section: "working", reason: "background_waiting" },
          { category, closed: false },
        ),
      ).toEqual({ column, sign: "working" });
    },
  );
  it("一覧に載らない開いた会話は、工程が実装でもカードにしない", () => {
    expect(
      boardPlacement("conversation", null, null, { category: "implement", closed: false }),
    ).toBeNull();
  });
});

describe("要対応のカードの止まっている段階", () => {
  it.each([
    ["triage", "triage", "精査"],
    ["design", "design", "設計"],
    ["design_review", "design_review", "設計レビュー"],
    ["implementing", "implementing", "実装中"],
    ["stopped", "implementing", "実装中で停止"],
    ["done", "done", "完了"],
    ["withdrawn", "withdrawn", "取り下げ"],
  ] as const)("issue の状態 %s (停止前 %s) は %s と出す", (state, active, expected) => {
    expect(urgentStage({ state, activeState: active })).toBe(expected);
  });
  it.each([
    ["reply", "応答"],
    ["design", "設計"],
  ] as const)("工程の分類が %s の会話のカードは %s と出す", (category, expected) => {
    expect(urgentStage(null, category)).toBe(expected);
  });
});
