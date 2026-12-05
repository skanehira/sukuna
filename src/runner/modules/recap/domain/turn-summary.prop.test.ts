import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { applySummary, turnLines } from "./turn-summary";

const characters = fc.array(fc.constantFrom("A", "あ", "𠮷", "🎋"), {
  minLength: 201,
  maxLength: 250,
});
test.prop([characters, fc.integer({ min: 1, max: 50_000 }), fc.constantFrom("\n", "\r\n")])(
  "質問は行の番号で選ばれ、その発言の位置と原文のまま保たれる",
  (characters, seq, newline) => {
    const first = characters.slice(0, 100).join("");
    const question = "  " + characters.slice(100).join("") + "？";
    const turn = turnLines(
      [{ seq, type: "assistant_text", payload: { text: first + newline + question } }],
      "/project",
    );
    const output = { questions: [2], answered: [] };
    expect(applySummary(output, { questions: [], entries: turn.entries }, turn)).toEqual({
      questions: [{ seq, text: question }],
      answered: [],
    });
  },
);
