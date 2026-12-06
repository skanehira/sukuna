import { render } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import { MarkdownBlock } from "./MarkdownBlock";

describe("部品のウィンドウの Markdown のかたまり", () => {
  it("HTML のタグは文字のまま出て、要素として作られない", () => {
    const { container } = render(
      <MarkdownBlock
        source={'前 <img src="x" onerror="alert(1)"> 後\n\n<script>alert(2)</script>'}
      />,
    );

    expect(container.querySelectorAll("img, script")).toHaveLength(0);
    expect(container.textContent).toBe(
      '前 <img src="x" onerror="alert(1)"> 後<script>alert(2)</script>',
    );
  });

  it("見出し・箇条書き・強調・インラインコード・表は、記号を出さずにそれぞれの要素で出る", () => {
    const { container } = render(
      <MarkdownBlock
        source={"# 要約\n\n- **太字** と `code`\n\n| 列 | 値 |\n| --- | --- |\n| a | b |"}
      />,
    );

    expect(container.querySelector("h1")?.textContent).toBe("要約");
    expect(container.querySelector("li strong")?.textContent).toBe("太字");
    expect(container.querySelector("li code")?.textContent).toBe("code");
    expect([...container.querySelectorAll("th, td")].map((cell) => cell.textContent)).toEqual([
      "列",
      "値",
      "a",
      "b",
    ]);
    expect(container.textContent).toBe("要約太字 と code列値ab");
  });

  it("画像の記法は画像を読み込まずに「[画像: <代わりの文>]」と出し、`3.` から始まる番号付きのリストは「3.」から数える", () => {
    const { container } = render(
      <MarkdownBlock
        source={"![設計の  画面](docs/screen.png)\n\n3. 承認する\n4. 反映する"}
        query="画面"
      />,
    );

    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector("p")?.textContent).toBe("[画像: 設計の 画面]");
    expect(container.querySelector("p mark")?.textContent).toBe("画面");
    expect(container.querySelector("ol")?.start).toBe(3);
    expect([...container.querySelectorAll("ol > li")].map((item) => item.textContent)).toEqual([
      "承認する",
      "反映する",
    ]);
  });

  it("リンクの外の URL・<URL>・メールのアドレス・www. のアドレスは文字のまま強調色で出し、リンク・画像・参照の定義の URL は出さない", () => {
    const { container } = render(
      <MarkdownBlock
        source={
          "PR は https://example.com/a に、詳細は <https://example.com/b> に、" +
          "連絡は a@example.com へ、www.example.com も見る。[説明](https://example.com/c) と " +
          "![図](https://example.com/d.png) です\n\n[参照]: https://example.com/e"
        }
      />,
    );

    expect(container.textContent).toBe(
      "PR は https://example.com/a に、詳細は https://example.com/b に、" +
        "連絡は a@example.com へ、www.example.com も見る。説明 と [画像: 図] です",
    );
    expect([...container.querySelectorAll(".text-accent")].map((link) => link.textContent)).toEqual(
      [
        "https://example.com/a",
        "https://example.com/b",
        "a@example.com",
        "www.example.com",
        "説明",
      ],
    );
  });

  it("検索の語は、リンクの外の URL・コードの囲み・かたまり直下の HTML のブロックの文字でも sel の地で示され、HTML のタグは要素にならない", () => {
    const { container } = render(
      <MarkdownBlock
        source={"https://shop.example.com/a\n\n```\nshop code\n```\n\n<section>html shop</section>"}
        query="shop"
      />,
    );

    expect(
      [...container.querySelectorAll("mark")].map((mark) => [
        mark.parentElement?.tagName,
        mark.textContent,
      ]),
    ).toEqual([
      ["SPAN", "shop"],
      ["CODE", "shop"],
      ["DIV", "shop"],
    ]);
    expect(container.querySelectorAll("section")).toHaveLength(0);
    expect(container.textContent).toBe(
      "https://shop.example.com/ashop code<section>html shop</section>",
    );
  });
});
