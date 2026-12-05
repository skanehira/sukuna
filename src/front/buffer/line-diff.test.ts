import { describe, expect, it } from "vite-plus/test";
import { diffLines } from "./line-diff";

const before = Array.from({ length: 2000 }, (_, index) => `行${index}`);
const rewritten = new Set(Array.from({ length: 500 }, (_, index) => index * 4 + 1));
const rewrite = (lines: string[]) =>
  lines.map((line, index) => (rewritten.has(index) ? `${line} 直した` : line));

describe("変わった行の上限", () => {
  it("変わった行がちょうど 1,000 行なら、行ごとの書き換えの範囲になる", () => {
    const after = rewrite(before);

    expect(diffLines(before, after)).toEqual(
      [...rewritten].map((index) => ({ from: index, to: index + 1, lines: [after[index]] })),
    );
  });

  it("変わった行が 1,001 行なら、前後の共通の行を除いた 1 つの範囲を組にせずに替える", () => {
    const after = rewrite(before).filter((_, index) => index !== 1998);

    expect(diffLines(before, after)).toEqual([{ from: 1, to: 1999, lines: after.slice(1, -1) }]);
  });
});
