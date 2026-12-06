import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { markdownParagraphs } from "./markdown-paragraphs";

type Segment = { lines: string[]; gap: boolean };

const plain = fc.stringMatching(/^[a-z#*-][a-z ]{0,7}$/);
const blank = fc.constantFrom("", "  ", "\t");
const gap = fc
  .array(blank, { minLength: 1, maxLength: 3 })
  .map((lines): Segment => ({ lines, gap: true }));
const text = fc
  .array(plain, { minLength: 1, maxLength: 3 })
  .map((lines) => ({ lines, gap: false }));

function fenced(closed: boolean) {
  return fc
    .record({
      mark: fc.constantFrom("`", "~"),
      size: fc.integer({ min: 3, max: 5 }),
      longer: fc.integer({ min: 0, max: 1 }),
      indent: fc.constantFrom("", " ", "   "),
      inner: fc.array(fc.oneof(plain, blank, fc.constantFrom("``", "~~", "```x")), {
        maxLength: 4,
      }),
    })
    .map(({ mark, size, longer, indent, inner }): Segment => ({
      lines: [
        `${indent}${mark.repeat(size)}`,
        ...inner,
        mark.repeat(size - 1),
        ...(closed ? [`${indent}${mark.repeat(size + longer)}`] : []),
      ],
      gap: false,
    }));
}

function expected(segments: Segment[]): string[][] {
  const blocks: string[][] = [];
  let open = false;
  for (const { lines, gap } of segments) {
    if (gap) open = false;
    else {
      if (!open) blocks.push([]);
      open = true;
      blocks[blocks.length - 1].push(...lines);
    }
  }
  return blocks;
}

test.prop([
  fc.array(fc.oneof(gap, text, fenced(true)), { maxLength: 8 }),
  fc.option(fenced(false), { nil: undefined }),
])(
  "かたまりの行をつなぐと囲みの外の空行を除いた入力の行に等しく、どのかたまりも 1 行以上で囲みの外の空行を含まず、かたまりは囲みの外の空行をはさむところでだけ分かれる",
  (segments, unclosed) => {
    const all = unclosed ? [...segments, unclosed] : segments;
    const blocks = markdownParagraphs(all.flatMap(({ lines }) => lines).join("\n"));

    expect(blocks.flat()).toEqual(all.flatMap(({ lines, gap }) => (gap ? [] : lines)));
    expect(blocks.every((block) => block.length > 0)).toBe(true);
    expect(blocks).toEqual(expected(all));
  },
);
