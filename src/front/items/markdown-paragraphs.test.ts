import { describe, expect, it } from "vite-plus/test";
import { markdownParagraphs, paragraphParts } from "./markdown-paragraphs";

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
    { line: "<details>", shown: ["<details>"] },
    { line: "</details>", shown: ["</details>"] },
    { line: "<summary>GET /api/inbox</summary>", shown: ["<summary>GET /api/inbox</summary>"] },
    {
      line: "<details open><summary>POST /api/inbox</summary>",
      shown: ["<details open><summary>POST /api/inbox</summary>"],
    },
  ])("組にならない「$line」は前後の段落に原文のまま残る", ({ line, shown }) => {
    expect(paragraphParts(["前", line, "後"].join("\n"), "body").map((part) => part.lines)).toEqual(
      [["前", ...shown, "後"]],
    );
  });

  it("コードの囲みの中の <details> と <summary> の行は、そのまま残る", () => {
    const fenced = ["```html", "<details>", "<summary>そのまま</summary>", "```"];
    expect(markdownParagraphs(fenced.join("\n"))).toEqual([fenced]);
  });
});

it("箇条書きの囲みでは中の空行だけを残し、閉じた後で段落を分ける", () => {
  const code = ["- ~~~ts", "  text", "", "  other", "  ~~~"];
  expect(markdownParagraphs([...code, "", "次"].join("\n"))).toEqual([code, ["次"]]);
});

it("囲みの中のリストが終了記号を含んでも、続く別の囲みの空行を残す", () => {
  const rows = ["-", "   ~~~", "- a", "~~", "   ~~~", "   ~~~", "", "~~"];
  expect(markdownParagraphs(rows.join("\n"))).toEqual([rows]);
});

it("リスト記号の次の行にある3字下げの囲みは、短い記号で閉じず中の空行を残す", () => {
  const rows = ["-", "   ```", "", "``", "   ```"];
  expect(markdownParagraphs(rows.join("\n"))).toEqual([rows]);
});
