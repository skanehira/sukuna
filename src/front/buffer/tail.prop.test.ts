import { fc, test } from "@fast-check/vitest";
import { ChangeSet, Text } from "@codemirror/state";
import { expect } from "vite-plus/test";
import type { LineInfo } from "./line";
import {
  BUFFER_LINE_SEPARATOR,
  contentText,
  createContent,
  replaceAllLines,
  setTailLines,
  TAIL_ORDER,
} from "./tail";

const line = fc
  .constantFrom("a", "b", "c", "")
  .map((value): LineInfo => ({ kind: "text", text: value }));
const lines = fc.oneof(fc.constant<LineInfo[]>([]), fc.array(line, { maxLength: 20 }));
const tail = fc.record({
  reply: fc.array(line, { maxLength: 2 }),
  question: fc.array(line, { maxLength: 2 }),
  queue: fc.array(line, { maxLength: 2 }),
  "issue-footer": fc.array(line, { maxLength: 2 }),
});

test.prop([lines, tail, lines])(
  "確定した行を置き換える変更を前の文字に当てると、置き換えた後の文字になる",
  (committed, parts, replaced) => {
    let before = createContent(committed);
    for (const part of TAIL_ORDER) before = setTailLines(before, part, parts[part]).content;
    const doc = contentText(before);

    const { content: after, specs } = replaceAllLines(before, replaced);

    const changes = ChangeSet.of(specs, doc.length, BUFFER_LINE_SEPARATOR);
    const applied = changes.apply(Text.of(doc.split(BUFFER_LINE_SEPARATOR))).toString();
    const expected = [...replaced, ...TAIL_ORDER.flatMap((part) => parts[part])]
      .map((value) => value.text)
      .join(BUFFER_LINE_SEPARATOR);
    expect(applied).toBe(expected);
    expect(applied).toBe(contentText(after));
    for (const [index, spec] of specs.entries()) {
      if (index > 0) expect(specs[index - 1].to).toBeLessThanOrEqual(spec.from);
    }
  },
);
