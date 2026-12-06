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
    const output = { questions: [{ start: 2, end: 2, sufficient: true }], answered: [] };
    expect(applySummary(output, { questions: [], entries: turn.entries }, turn)).toEqual({
      questions: [{ seq, text: question, sufficient: true }],
      answered: [],
    });
  },
);

const blank = fc.constantFrom("", "  ");
const filled = fc.constantFrom(
  "Q1. 表の書式をどれにしますか?",
  "- A (推奨): Markdown の表",
  "  字下げ 𠮷🎋",
);
const anyLine = fc.oneof(blank, filled);
const core = fc.oneof(
  filled.map((line) => [line]),
  fc
    .tuple(filled, fc.array(anyLine, { maxLength: 2 }), filled)
    .map(([first, middle, last]) => [first, ...middle, last]),
);
const block = fc
  .tuple(fc.array(blank, { maxLength: 2 }), core, fc.array(blank, { maxLength: 2 }), fc.boolean())
  .map(([before, lines, after, sufficient]) => ({
    lines: [...before, ...lines, ...after],
    expected: lines.join("\n"),
    sufficient,
  }));
const gap = fc.array(anyLine, { maxLength: 2 });

test.prop([
  fc.array(fc.tuple(gap, block), { minLength: 1, maxLength: 4 }),
  gap,
  fc.integer({ min: 2, max: 50_000 }),
  fc.constantFrom("\n", "\r\n"),
  fc.boolean(),
])(
  "最後の発言の中で重ならない範囲を、返された順によらず受け入れ、範囲の行を改行でつなぎ前後の空の行を除いた文を出てきた順に写す",
  (pieces, tail, seq, newline, reversed) => {
    const utterance: string[] = [];
    const ranges: { start: number; end: number; sufficient: boolean }[] = [];
    const firstNumber = 2;
    for (const [before, { lines, sufficient }] of pieces) {
      utterance.push(...before);
      const start = firstNumber + utterance.length;
      utterance.push(...lines);
      ranges.push({ start, end: start + lines.length - 1, sufficient });
    }
    utterance.push(...tail);
    const turn = turnLines(
      [
        {
          seq: seq - 1,
          type: "user_message",
          payload: { text: "表の書式を決めたい", origin: "developer" },
        },
        { seq, type: "assistant_text", payload: { text: utterance.join(newline) } },
      ],
      "/project",
    );

    expect(
      applySummary(
        { questions: reversed ? ranges.toReversed() : ranges, answered: [] },
        { questions: [], entries: turn.entries },
        turn,
      ),
    ).toEqual({
      questions: pieces.map(([, { expected, sufficient }]) => ({
        seq,
        text: expected,
        sufficient,
      })),
      answered: [],
    });
  },
);
