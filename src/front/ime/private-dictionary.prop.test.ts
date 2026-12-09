import { fc, test } from "@fast-check/vitest";
import { addPrivateWord } from "./private-dictionary";

const text = fc
  .array(fc.constantFrom("あ", "す", "ま", "ほ", "ー", "ん", "！", "𠀀", "a"), {
    minLength: 1,
    maxLength: 4,
  })
  .map((chars) => chars.join(""));
const pairs = fc.array(fc.tuple(text, text), { maxLength: 12 });
const encoder = new TextEncoder();
const bytes = (line: string) => Array.from(encoder.encode(line.split(" ", 1)[0]));
const ordered = (a: number[], b: number[]) => {
  for (let index = 0; index < Math.min(a.length, b.length); index++)
    if (a[index] !== b[index]) return a[index] < b[index];
  return a.length <= b.length;
};

test.prop([pairs])(
  "空のファイルにどんな順で組を足しても、すべての組が読みの UTF-8 のバイト列の順に並ぶ",
  (added) => {
    const lines = added
      .reduce((content, [reading, word]) => addPrivateWord(content, reading, word), "")
      .split("\n")
      .slice(0, -1);
    const expected = new Set(added.map(([reading, word]) => `${reading} #T35*1000 ${word}`));
    return (
      lines.length === expected.size &&
      lines.every((line) => expected.has(line)) &&
      lines.every((line, index) => index === 0 || ordered(bytes(lines[index - 1]), bytes(line)))
    );
  },
);

test.prop([pairs, text, text])(
  "同じ組を 2 度足しても、1 度足したときと中身が変わらない",
  (added, reading, word) => {
    const content = added.reduce((current, [r, w]) => addPrivateWord(current, r, w), "");
    const once = addPrivateWord(content, reading, word);
    return addPrivateWord(once, reading, word) === once;
  },
);
