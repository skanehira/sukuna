import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { summaryTitle } from "./title";

const quotes = ["「」", "『』", '""', "''", "“”", "‘’", "``"].map((pair) => Array.from(pair));
const wrapped = (text: string) =>
  quotes.some(
    ([open, close]) => text.length >= 2 && text.startsWith(open!) && text.endsWith(close!),
  );
const newline = /[\r\n\u2028\u2029]/;
const inline = ["a", "在", "😀", " ", "\t", "。", ".", "「", "」", "'", '"', "`"];
const text = (characters: string[], maxLength: number) =>
  fc.array(fc.constantFrom(...characters), { maxLength }).map((picked) => picked.join(""));

test.prop([
  text(inline, 40).filter(
    (title) =>
      title !== "" &&
      title.trim() === title &&
      !newline.test(title) &&
      !/[。.]$/.test(title) &&
      !wrapped(title),
  ),
])("1 行で整った 40 文字以下の返りは、そのまま題名になる", (title) => {
  expect(summaryTitle(title)).toBe(title);
});

test.prop([
  fc.oneof(
    text([...inline, "\n", "\r", "\u2028"], 120),
    fc.string({ unit: "binary", maxLength: 120 }),
  ),
])("整えた題名は 40 文字以下で、改行を含まない", (reply) => {
  const title = summaryTitle(reply);
  if (title === null) return;
  expect({ short: Array.from(title).length <= 40, newline: newline.test(title) }).toEqual({
    short: true,
    newline: false,
  });
});
