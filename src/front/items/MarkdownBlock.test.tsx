import { act, fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { diagramImageUrl } from "../lib/files/markdown-mermaid";
import { DiagramRenderer, MarkdownBlock } from "./MarkdownBlock";

function failureRecord() {
  const failed = new Set<string>();
  return {
    failed: (url: string) => failed.has(url),
    markFailed: (url: string) => {
      failed.add(url);
    },
  };
}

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
        "[画像: 図]",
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

  it("（US-077）定期レポートや直近の質問のように部品のウィンドウで描く Markdown でも、画像を含む段落の下に画像が表示される", () => {
    const shownWhenSettled: (string | null)[] = [];
    const settled = vi.fn(() =>
      shownWhenSettled.push(document.querySelector("p + div")?.textContent ?? null),
    );
    const opened = vi.fn();
    const { container } = render(
      <MarkdownBlock
        source={
          "前置きの段落\n\n変更前 ![前](/tmp/before.png) 変更後 ![後](https://example.com/after.png)\n\n" +
          "| 画面 |\n| --- |\n| ![表](/tmp/cell.png) |"
        }
        images={{ base: null, onSettled: settled, onOpen: opened, ...failureRecord() }}
      />,
    );
    const paragraph = [...container.querySelectorAll("p")].find((p) =>
      p.textContent?.startsWith("変更前"),
    )!;
    const row = paragraph.nextElementSibling!;
    const frames = [...row.querySelectorAll("img")];

    expect(paragraph.textContent).toBe("変更前 [画像: 前] 変更後 [画像: 後]");
    expect(
      frames.map((image) => [
        image.alt,
        image.getAttribute("src"),
        image.getAttribute("referrerpolicy"),
      ]),
    ).toEqual([
      ["前", `/api/local-images?path=${encodeURIComponent("/tmp/before.png")}`, null],
      ["後", "https://example.com/after.png", "no-referrer"],
    ]);
    expect(container.querySelector("td")?.textContent).toBe("[画像: 表]");

    act(() => {
      fireEvent.error(frames[0]);
    });
    expect(row.textContent).toBe("画像が見つかりません");
    expect(shownWhenSettled).toEqual(["画像が見つかりません"]);

    const cell = container.querySelector<HTMLImageElement>("td img")!;
    act(() => {
      fireEvent.load(cell);
    });
    expect(container.querySelector("td")?.textContent).toBe("");

    act(() => {
      fireEvent.doubleClick(row.querySelector("img")!);
    });
    expect(opened).toHaveBeenCalledWith(
      [
        "https://example.com/after.png",
        `/api/local-images?path=${encodeURIComponent("/tmp/cell.png")}`,
      ],
      0,
    );

    act(() => {
      fireEvent.doubleClick(container.querySelector("td img")!);
    });
    expect(opened).toHaveBeenLastCalledWith(
      [
        "https://example.com/after.png",
        `/api/local-images?path=${encodeURIComponent("/tmp/cell.png")}`,
      ],
      1,
    );
  });

  it("読み込めなかった画像は、同じウィンドウで描き直しても読み込み直さず、別のウィンドウでは読み込む", () => {
    const source =
      "図 ![前](/tmp/gone-block.png)\n\n| 表 |\n| --- |\n| ![セル](/tmp/gone-block-cell.png) |";
    const images = { base: null, onSettled: () => {}, onOpen: () => {}, ...failureRecord() };
    const sources = (container: HTMLElement) =>
      Array.from(container.querySelectorAll("img[src]"), (image) => image.getAttribute("src"));
    const first = render(<MarkdownBlock source={source} images={images} />);
    const shown = sources(first.container);
    act(() => {
      for (const image of first.container.querySelectorAll("img")) fireEvent.error(image);
    });
    first.unmount();

    const again = render(<MarkdownBlock source={source} images={images} />);

    expect(shown).toEqual([
      `/api/local-images?path=${encodeURIComponent("/tmp/gone-block.png")}`,
      `/api/local-images?path=${encodeURIComponent("/tmp/gone-block-cell.png")}`,
    ]);
    expect({
      sources: sources(again.container),
      row: again.container.querySelector("p + div")?.textContent,
      cell: again.container.querySelector("td")?.textContent,
    }).toEqual({ sources: [], row: "画像が見つかりません", cell: "[画像: セル]" });
    again.unmount();
    const other = render(
      <MarkdownBlock source={source} images={{ ...images, ...failureRecord() }} />,
    );
    expect(sources(other.container)).toEqual(shown);
  });

  describe("Mermaid の図", () => {
    const svgs: Record<string, string> = {
      "graph TD": '<svg width="100%" viewBox="0 0 200 1000"><text>TD</text></svg>',
      "graph LR": '<svg width="100%" viewBox="0 0 300 100"><text>LR</text></svg>',
      "graph TB\n  A-->B": '<svg width="100%" viewBox="0 0 100 100"><text>TB</text></svg>',
      "graph BT\nA-->B": '<svg width="100%" viewBox="0 0 100 200"><text>BT</text></svg>',
    };
    const renderDiagram = async (code: string) => {
      const svg = svgs[code];
      if (svg === undefined) throw new Error("Parse error");
      return svg;
    };
    const show = async (source: string, opened = vi.fn(), settled = vi.fn()) => {
      const view = render(
        <DiagramRenderer value={renderDiagram}>
          <MarkdownBlock
            source={source}
            images={{
              base: null,
              onSettled: settled,
              onOpen: opened,
              windowHeight: 800,
              ...failureRecord(),
            }}
          />
        </DiagramRenderer>,
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      return view;
    };

    it("閉じたブロックはコードを出さずに図だけを出し、閉じていないブロックは図にせずにコードのまま出す", async () => {
      const { container } = await show("```mermaid\ngraph TD\n```\n\n```mermaid\ngraph LR");

      expect({
        diagrams: [...container.querySelectorAll("svg")].map((svg) => svg.textContent),
        code: [...container.querySelectorAll("pre")].map((pre) => pre.textContent),
      }).toEqual({ diagrams: ["TD"], code: ["graph LR"] });
    });

    it("図はウィンドウの高さの半分に収まるように縮めて行の高さを測り直させ、ダブルクリックするとかたまりの描き終えた図をその図からモーダルに出す", async () => {
      const opened = vi.fn();
      const settled = vi.fn();
      const { container } = await show(
        "```mermaid\ngraph TD\n```\n\n```mermaid\ngraph ??\n```\n\n```mermaid\ngraph LR\n```",
        opened,
        settled,
      );
      const [tall, wide] = container.querySelectorAll("svg");
      act(() => {
        fireEvent.doubleClick(wide);
      });

      expect({
        maxWidth: tall.style.maxWidth,
        remeasured: settled.mock.calls.length > 0,
        opened: opened.mock.calls,
      }).toEqual({
        maxWidth: "80px",
        remeasured: true,
        opened: [
          [[diagramImageUrl(svgs["graph TD"]), diagramImageUrl(svgs["graph LR"])], 1, "diagram"],
        ],
      });
    });

    it("引用の中の図とリストの項目の中の図も、ダブルクリックするとかたまりの描き終えた図をその図からモーダルに出す", async () => {
      const opened = vi.fn();
      const { container } = await show(
        "```mermaid\ngraph TD\n```\n\n> ```mermaid\n> graph TB\n>   A-->B\n> ```\n\n- item\n\n  ```mermaid\n  graph BT\n  A-->B\n  ```",
        opened,
      );
      const [, quoted, listed] = container.querySelectorAll("svg");
      act(() => {
        fireEvent.doubleClick(quoted);
      });
      act(() => {
        fireEvent.doubleClick(listed);
      });

      const urls = [svgs["graph TD"], svgs["graph TB\n  A-->B"], svgs["graph BT\nA-->B"]].map(
        diagramImageUrl,
      );
      expect(opened.mock.calls).toEqual([
        [urls, 1, "diagram"],
        [urls, 2, "diagram"],
      ]);
    });
  });
});
