import { afterEach, describe, expect, it } from "vite-plus/test";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdownPreview } from "./markdown-decorations";
import { diagramImageUrl, findMermaid, mermaidRenderer } from "./markdown-mermaid";

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Mermaid のコードブロックを探す", () => {
  it("閉じた mermaid のブロックだけを、コードと開きのフェンスの位置と閉じの行の末尾の位置で返す", () => {
    const lines = [
      "前置き",
      "```mermaid",
      "graph TD",
      "  A-->B",
      "```",
      "~~~~ Mermaid",
      "sequenceDiagram",
      "~~~~",
      "```ts",
      "const a = 1;",
      "```",
      "```mermaid",
      "graph LR",
    ];
    const doc = Text.of(lines);

    expect(findMermaid(doc, 1, doc.lines)).toEqual([
      { code: "graph TD\n  A-->B", from: doc.line(2).from, end: doc.line(5).to },
      { code: "sequenceDiagram", from: doc.line(6).from, end: doc.line(8).to },
    ]);
  });

  it("引用の中と、字下げの深いリストの中のブロックも、印と字下げを除いたコードで返す", () => {
    const doc = Text.of([
      "> ```mermaid",
      "> graph LR",
      "> A-->B",
      "> ```",
      "",
      "1. x",
      "",
      "    ```mermaid",
      "    graph TB",
      "    ```",
    ]);

    expect(findMermaid(doc, 1, doc.lines)).toEqual([
      { code: "graph LR\nA-->B", from: doc.line(1).from + 2, end: doc.line(4).to },
      { code: "graph TB", from: doc.line(8).from + 4, end: doc.line(10).to },
    ]);
  });

  it("ほかの言語のコードブロックの中にある mermaid のフェンスは、図にしない", () => {
    const doc = Text.of(["````md", "```mermaid", "graph TD", "```", "````"]);

    expect(findMermaid(doc, 1, doc.lines)).toEqual([]);
  });

  it("指定した行の範囲の外へ閉じがはみ出すブロックは返さない", () => {
    const doc = Text.of(["```mermaid", "graph TD", "```"]);

    expect(findMermaid(doc, 1, 2)).toEqual([]);
  });
});

describe("図を画像として読み込ませる URL", () => {
  it("SVG の幅と高さを viewBox の値に書き換え、ほかの中身は変えない", () => {
    const url = diagramImageUrl(
      '<svg xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="-8 -8 216 1016" style="max-width: 216px;"><text>A &amp; B&nbsp;C</text></svg>',
    );
    const prefix = "data:image/svg+xml;charset=utf-8,";
    const svg = new DOMParser().parseFromString(
      decodeURIComponent(url.slice(prefix.length)),
      "image/svg+xml",
    ).documentElement;

    expect({
      prefix: url.startsWith(prefix),
      name: svg.nodeName,
      width: svg.getAttribute("width"),
      height: svg.getAttribute("height"),
      text: svg.textContent,
    }).toEqual({
      prefix: true,
      name: "svg",
      width: "216",
      height: "1016",
      text: "A & B C",
    });
  });
});

describe("Markdown のファイルのプレビューの Mermaid", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
  });
  const open = (doc: string, render: (code: string) => Promise<string>) => {
    const parent = document.createElement("div");
    document.body.append(parent);
    view = new EditorView({
      parent,
      state: EditorState.create({
        doc,
        extensions: [markdownPreview, mermaidRenderer.of(render)],
      }),
    });
    return view;
  };

  it("閉じのフェンスの次に図を描き、ソースの行はそのまま残す", async () => {
    const codes: string[] = [];
    const editor = open("# 図\n```mermaid\ngraph TD\nA-->B\n```\n後", async (code) => {
      codes.push(code);
      return '<svg data-diagram="1"></svg>';
    });
    await flush();

    expect(codes).toEqual(["graph TD\nA-->B"]);
    expect(editor.dom.querySelector(".cm-mermaid svg[data-diagram='1']")).not.toBeNull();
    expect(editor.state.doc.lines).toBe(6);
  });

  it("（US-077）縦に長い Mermaid の図を含む Markdown を開くと、図は行の幅とウィンドウの高さの半分に収まるように縮めて表示される", async () => {
    const editor = open(
      "```mermaid\ngraph TD\n```",
      async () => '<svg width="100%" viewBox="0 0 200 1000" style="max-width: 200px;"></svg>',
    );
    Object.defineProperty(editor.scrollDOM, "clientHeight", { value: 800 });
    await flush();

    const svg = editor.dom.querySelector<SVGSVGElement>(".cm-mermaid svg")!;
    expect({ width: svg.style.width, maxWidth: svg.style.maxWidth }).toEqual({
      width: "100%",
      maxWidth: "80px",
    });
  });

  it("ウィンドウの高さをまだ測れないうちに描いた図は、元の大きさを上限にして出す", async () => {
    const editor = open(
      "```mermaid\ngraph TD\n```",
      async () => '<svg width="100%" viewBox="0 0 200 1000" style="max-width: 200px;"></svg>',
    );
    await flush();

    expect(editor.dom.querySelector<SVGSVGElement>(".cm-mermaid svg")!.style.maxWidth).toBe(
      "200px",
    );
  });

  it("描けなかった図は、理由を図の場所に出す", async () => {
    const editor = open("```mermaid\ngraph ??\n```", async () => {
      throw new Error("Parse error on line 1");
    });
    await flush();

    expect(editor.dom.querySelector(".cm-mermaid")?.textContent).toBe(
      "Mermaid の図を描けませんでした: Parse error on line 1",
    );
  });
});
