import { fc, test } from "@fast-check/vitest";
import { GFM, parser } from "@lezer/markdown";
import { expect } from "vite-plus/test";
import { markdown } from "./markdown-syntax";

const commonMark = parser.configure(GFM);
const shape = (source: string, parse: typeof markdown) => {
  const nodes: string[] = [];
  parse
    .parse(source)
    .iterate({ enter: (node) => void nodes.push(`${node.name}@${node.from}-${node.to}`) });
  return nodes;
};
const latin = fc
  .array(fc.constantFrom("*", "_", "~", "a", "b", " ", ".", '"', "(", ")", "!", "\n"), {
    maxLength: 24,
  })
  .map((chars) => chars.join(""));
const cjk = fc.constantFrom("は", "漢", "カ", "한");
const cjkPunct = fc.constantFrom("「", "」", "。", "、", "（");
const word = fc.constantFrom("重要", "x", "注意");

test.prop([latin])("日本語などの文字を含まない文は、CommonMark と同じに読む", (source) => {
  expect(shape(source, markdown)).toEqual(shape(source, commonMark));
});

test.prop([cjk, cjkPunct, word, cjkPunct, cjk, fc.constantFrom("**", "*", "~~")])(
  "外側が日本語などの文字で内側が約物の記号の組は、強調か取り消し線になる",
  (before, open, inner, close, after, mark) => {
    const body = `${mark}${open}${inner}${close}${mark}`;
    const source = `${before}${body}${after}`;
    const name = mark === "**" ? "StrongEmphasis" : mark === "*" ? "Emphasis" : "Strikethrough";
    const found: string[] = [];
    markdown.parse(source).iterate({
      enter: (node) => {
        if (node.name === name) found.push(source.slice(node.from, node.to));
      },
    });

    expect(found).toEqual([body]);
  },
);
