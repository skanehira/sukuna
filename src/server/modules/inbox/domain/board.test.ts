import { describe, expect, it } from "vite-plus/test";
import { boardPlacement, urgentStage } from "./board";

describe("ボードのカラムと記号", () => {
  it.each([
    ["issue", "design_review", "decision", "design_review", "urgent", "decision"],
    ["conversation", null, "instruction", "turn_ended", "urgent", "instruction"],
    ["conversation", null, "working", "working", "chat", "working"],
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
  it("一覧に載らない会話はカードにしない", () => {
    expect(boardPlacement("conversation", null, null)).toBeNull();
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
  it("会話のカードは「会話」と出す", () => {
    expect(urgentStage(null)).toBe("会話");
  });
});
