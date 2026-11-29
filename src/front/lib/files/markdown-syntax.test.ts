import { describe, expect, it } from "vite-plus/test";
import { markdown } from "./markdown-syntax";

function spans(source: string, name: string): string[] {
  const found: string[] = [];
  markdown.parse(source).iterate({
    enter(node) {
      if (node.name === name) found.push(source.slice(node.from, node.to));
    },
  });
  return found;
}

describe("日本語の中の強調の読み方", () => {
  it("約物に接した ** の外側が日本語の文字でも、太字として読む", () => {
    expect(spans("これは**「重要」**です", "StrongEmphasis")).toEqual(["**「重要」**"]);
    expect(spans("**注意。**次の文", "StrongEmphasis")).toEqual(["**注意。**"]);
  });

  it("約物に接した * と ~~ も、外側が日本語の文字なら斜体と取り消し線として読む", () => {
    expect(spans("これは*「仮」*です", "Emphasis")).toEqual(["*「仮」*"]);
    expect(spans("これは~~「旧案」~~です", "Strikethrough")).toEqual(["~~「旧案」~~"]);
  });

  it("外側が英字のときは CommonMark のとおり読み、約物に接した ** は外側が空白のときだけ強調にする", () => {
    expect(spans('a**"b"**c', "StrongEmphasis")).toEqual([]);
    expect(spans('a **"b"** c', "StrongEmphasis")).toEqual(['**"b"**']);
  });
});
