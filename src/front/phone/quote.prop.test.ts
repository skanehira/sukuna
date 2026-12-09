import fc from "fast-check";
import { expect, it } from "vite-plus/test";
import { quoteBetween } from "./quote";

const lineText = fc
  .string({ unit: "grapheme-ascii", maxLength: 12 })
  .map((text) => text.replace(/\n/g, " "));
const selection = fc.array(lineText, { minLength: 1, maxLength: 6 }).chain((texts) =>
  fc
    .tuple(
      fc.integer({ min: 0, max: texts.length - 1 }),
      fc.integer({ min: 0, max: texts.length - 1 }),
    )
    .chain(([a, b]) => {
      const [startLine, endLine] = a <= b ? [a, b] : [b, a];
      return fc.record({
        texts: fc.constant(texts),
        start: fc.record({
          line: fc.constant(startLine),
          col: fc.integer({ min: 0, max: texts[startLine].length }),
        }),
        end: fc.record({
          line: fc.constant(endLine),
          col: fc.integer({ min: 0, max: texts[endLine].length }),
        }),
      });
    }),
);

it("文字の選択から作った引用は、元の行を選んだ両端で切り出した文字列と、その両端の桁を持つ", () => {
  fc.assert(
    fc.property(selection, ({ texts, start, end }) => {
      const last =
        end.col === 0 && end.line > start.line
          ? { line: end.line - 1, col: texts[end.line - 1].length }
          : end;
      const offset = (point: { line: number; col: number }) =>
        texts.slice(0, point.line).reduce((sum, text) => sum + text.length + 1, 0) + point.col;
      const quote = quoteBetween({
        lines: {
          source: {
            kind: "file",
            path: "a.ts",
            positions: texts.map((_, index) => ({ line: index + 1 })),
          },
          texts,
          mode: "char",
        },
        start,
        end,
      });

      if (offset(start) >= offset(last)) expect(quote).toBeNull();
      else
        expect(quote).toEqual({
          kind: "file",
          mode: "char",
          path: "a.ts",
          text: texts.join("\n").slice(offset(start), offset(last)),
          start: { line: start.line + 1, col: start.col },
          end: { line: last.line + 1, col: last.col },
        });
    }),
  );
});
