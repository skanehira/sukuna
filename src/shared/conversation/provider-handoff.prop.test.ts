import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { capHandoff, draftHandoffRanges, type HandoffMessage } from "./provider-handoff";

const message = fc.record({
  speaker: fc.constantFrom<HandoffMessage["speaker"]>("開発者", "AI"),
  prefix: fc.string({ minLength: 1, maxLength: 8 }),
  point: fc.constantFrom("😀", "𠮷", "文"),
  size: fc.oneof(
    fc.constant(1),
    fc.constant(23_999),
    fc.constant(24_000),
    fc.constant(24_001),
    fc.integer({ min: 1, max: 25_000 }),
  ),
});

test.prop([fc.array(message, { minLength: 1, maxLength: 5 })])(
  "引き継ぎの本文は最新 24,000 コードポイント分を発言順に並べ、途中から使う発言に省略を付ける",
  (samples) => {
    const messages = samples.map(({ speaker, prefix, point, size }, index) => ({
      seq: index + 1,
      speaker,
      text: prefix + point.repeat(size),
    }));
    const flattened = messages.flatMap((entry, index) =>
      Array.from(entry.text, (point, offset) => ({ index, offset, point })),
    );
    const excerpt = flattened.slice(-24_000);
    const expected: (HandoffMessage & { truncated: boolean })[] = [];
    let previous = -1;
    for (const { index, offset, point } of excerpt) {
      if (previous !== index)
        expected.push({
          seq: index + 1,
          speaker: messages[index]!.speaker,
          text: "",
          truncated: offset > 0,
        });
      expected.at(-1)!.text += point;
      previous = index;
    }
    expect(capHandoff(messages.toReversed())).toEqual(expected);
  },
);

const sentence = fc
  .array(fc.constantFrom("文字", "𠮷", "😀", "\n", "Q: ", "A: "), { minLength: 1, maxLength: 8 })
  .map((parts) => parts.join(""));

test.prop([sentence, sentence, sentence, sentence])(
  "前置きを外して取り消すと、回答の前後の通常指示は書きかけの位置で切り出せる",
  (prefix, before, answer, after) => {
    const draft = [before, answer, after].join("\n\n");
    const text = prefix + "\n\n" + draft;
    const from = prefix.length + 2;
    const originalRanges = [
      { from, to: from + before.length },
      { from: text.length - after.length, to: text.length },
    ];
    const context = { handoffSource: "originalRanges" as const, originalRanges };
    expect(draftHandoffRanges(text, draft, context)).toEqual([
      { from: 0, to: before.length },
      { from: draft.length - after.length, to: draft.length },
    ]);
  },
);

test.prop([sentence, sentence])(
  "編集して通常指示だけが書きかけに戻る場合と、対応が不明な場合を区別する",
  (answer, normal) => {
    const text = normal + "\n\n" + answer;
    const originalRanges = [{ from: 0, to: normal.length }];
    const context = { handoffSource: "originalRanges" as const, originalRanges };
    expect(draftHandoffRanges(text, normal, context)).toEqual(originalRanges);
    expect(draftHandoffRanges(text, "?" + normal, context)).toEqual([]);
  },
);
