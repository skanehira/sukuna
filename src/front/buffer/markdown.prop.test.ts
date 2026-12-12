import "../../test/fast-check";
import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { wordColumns } from "./markdown";

const letters = fc.array(fc.constantFrom("a", "_", "9", "が", "é"), { minLength: 1 });
const symbols = fc.array(fc.constantFrom(".", "😀", "👩🏽‍🚀", "🇯🇵"), { minLength: 1 });

test.prop([letters, symbols, letters])(
  "単語の先頭と末尾は表示文字の先頭の桁になり、大文字の移動だけが記号を同じ語に含める",
  (first, marks, last) => {
    const a = first.join("");
    const b = marks.join("");
    const c = last.join("");
    const line = a + b + " " + c;
    const starts = [0, a.length, a.length + b.length + 1];
    const ends = [
      a.length - first.at(-1)!.length,
      a.length + b.length - marks.at(-1)!.length,
      line.length - last.at(-1)!.length,
    ];
    expect(wordColumns(line, false, false)).toEqual(starts);
    expect(wordColumns(line, false, true)).toEqual(ends);
    expect(wordColumns(line, true, false)).toEqual([starts[0], starts[2]]);
    expect(wordColumns(line, true, true)).toEqual(ends.slice(1));
  },
);
