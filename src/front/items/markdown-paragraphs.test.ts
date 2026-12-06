import { describe, expect, it } from "vite-plus/test";
import { markdownParagraphs } from "./markdown-paragraphs";

describe("文を段落のかたまりに分ける", () => {
  it("コードの囲みの外の空行でだけかたまりが変わり、囲みの中の空行は囲みの行として残る", () => {
    expect(
      markdownParagraphs(
        [
          "",
          "## 方針",
          "- 期限は 30 分",
          "",
          "",
          "```ts",
          "a",
          "",
          "b",
          "```",
          "後ろ",
          "",
          "",
        ].join("\n"),
      ),
    ).toEqual([
      ["## 方針", "- 期限は 30 分"],
      ["```ts", "a", "", "b", "```", "後ろ"],
    ]);
  });

  it("閉じていないコードの囲みは、文の終わりまでを 1 つのかたまりにする", () => {
    expect(markdownParagraphs(["前", "", "~~~~", "a", "~~~", "", "b"].join("\r\n"))).toEqual([
      ["前"],
      ["~~~~", "a", "~~~", "", "b"],
    ]);
  });

  it("空行だけの文は、かたまりを作らない", () => {
    expect(markdownParagraphs("\n  \n")).toEqual([]);
  });

  it.each([
    { line: "<details>", shown: [] },
    { line: "</details>", shown: [] },
    { line: "<summary>GET /api/inbox</summary>", shown: ["**GET /api/inbox**"] },
    { line: "<details open><summary>POST /api/inbox</summary>", shown: ["**POST /api/inbox**"] },
  ])("囲みの外の「$line」の行は $shown になる", ({ line, shown }) => {
    expect(markdownParagraphs(["前", line, "後"].join("\n"))).toEqual([["前", ...shown, "後"]]);
  });

  it("コードの囲みの中の <details> と <summary> の行は、そのまま残る", () => {
    const fenced = ["```html", "<details>", "<summary>そのまま</summary>", "```"];
    expect(markdownParagraphs(fenced.join("\n"))).toEqual([fenced]);
  });
});
