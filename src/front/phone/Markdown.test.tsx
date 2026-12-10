import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { diagramImageUrl } from "../lib/files/markdown-mermaid";
import { DiagramRenderer, Markdown } from "./Markdown";

afterEach(() => cleanup());

it.each([
  {
    label: "地の文の URL",
    text: "PR: https://example.com/pull/1",
    shown: "PR: https://example.com/pull/1",
  },
  { label: "リンクの記法", text: "[PR](https://example.com/pull/1) を見る", shown: "PR を見る" },
])("$label は、記号を隠して読める文字だけを出す", ({ text, shown }) => {
  const { container } = render(
    <Markdown text={text} imageConversation={null} onOpenImages={() => {}} />,
  );

  expect(container.textContent).toBe(shown);
});

it("Markdown の画像を押すと、同じかたまりの別の行の画像も書いた順にビューアに並べ、押した画像から出す", () => {
  const open = vi.fn();
  render(
    <Markdown
      text={"前\n![前の画面](https://a.test/1.png)\n後\n![後の画面](https://a.test/2.png)"}
      imageConversation={null}
      onOpenImages={open}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "後の画面" }));

  expect(open.mock.calls).toEqual([
    [
      [
        { url: "https://a.test/1.png", alt: "前の画面" },
        { url: "https://a.test/2.png", alt: "後の画面" },
      ],
      1,
    ],
  ]);
});

it("並びで読み込めなかった Markdown の画像はビューアに入れず、その画像を押してもビューアを開かない", () => {
  const open = vi.fn();
  render(
    <Markdown
      text={"![無い](https://a.test/gone.png) ![有る](https://a.test/ok.png)"}
      imageConversation={null}
      onOpenImages={open}
    />,
  );
  fireEvent.error(screen.getByRole("img", { name: "無い" }));

  fireEvent.click(screen.getByRole("button", { name: "無い" }));
  fireEvent.click(screen.getByRole("button", { name: "有る" }));

  expect({
    missing: screen.getByRole("button", { name: "無い" }).textContent,
    calls: open.mock.calls,
  }).toEqual({
    missing: "画像が見つかりません",
    calls: [[[{ url: "https://a.test/ok.png", alt: "有る" }], 0]],
  });
});

it("表のセルに画像の記法があれば、セルに画像の文字を残し、画像は表のすぐ下の 1 つの並びに、上の行から行の中では左のセルから順に並べる", () => {
  const { container } = render(
    <Markdown
      text={[
        "| 画面 | 説明 |",
        "| --- | --- |",
        "| ![予約](https://a.test/1.png) | ![一覧](https://a.test/2.png) |",
        "| 取消 | ![取消](https://a.test/3.png) |",
      ].join("\n")}
      imageConversation={null}
      onOpenImages={() => {}}
    />,
  );

  expect({
    cells: screen.getAllByRole("cell").map((cell) => cell.textContent),
    strips: [...container.querySelectorAll('[aria-label="画像の並び"]')].map((strip) => ({
      afterTable: strip.previousElementSibling?.querySelector("table") != null,
      images: [...strip.querySelectorAll("img")].map((image) => image.getAttribute("src")),
    })),
  }).toEqual({
    cells: ["[画像: 予約] ", "[画像: 一覧] ", "取消", "[画像: 取消] "],
    strips: [
      {
        afterTable: true,
        images: ["https://a.test/1.png", "https://a.test/2.png", "https://a.test/3.png"],
      },
    ],
  });
});

const tableRows = (container: HTMLElement) =>
  [...container.querySelectorAll("tr")].map((row) =>
    [...row.cells].map((cell) => ({
      tag: cell.tagName,
      text: cell.textContent,
      align: cell.style.textAlign,
    })),
  );

it("表は区切りの行と縦棒を出さずに、区切りの行の寄せ方で列を揃え、足りないセルを空のセルで埋め、多いセルは列を足して出す", () => {
  const { container } = render(
    <Markdown
      text={[
        "| 名前 | 数 | 備考 |",
        "| :-- | --: | :-: |",
        "| **在庫** | 3 |",
        "| 予約 | | 済 | 余り |",
      ].join("\n")}
      imageConversation={null}
      onOpenImages={() => {}}
    />,
  );

  const head = (text: string, align: string) => ({ tag: "TH", text, align });
  const cell = (text: string, align: string) => ({ tag: "TD", text, align });
  expect(tableRows(container)).toEqual([
    [head("名前", "left"), head("数", "right"), head("備考", "center"), head("", "left")],
    [cell("在庫", "left"), cell("3", "right"), cell("", "center"), cell("", "left")],
    [cell("予約", "left"), cell("", "right"), cell("済", "center"), cell("余り", "left")],
  ]);
});

it("引用の中の表は、引用の印の後ろから縦棒で列を数える", () => {
  const { container } = render(
    <Markdown
      text={"> | 名前 | 数 |\n> | --- | --: |\n> | 在庫 | 3 |"}
      imageConversation={null}
      onOpenImages={() => {}}
    />,
  );

  expect(tableRows(container)).toEqual([
    [
      { tag: "TH", text: "名前", align: "left" },
      { tag: "TH", text: "数", align: "right" },
    ],
    [
      { tag: "TD", text: "在庫", align: "left" },
      { tag: "TD", text: "3", align: "right" },
    ],
  ]);
});

it("リストの中の表は、リストの字下げを表の左に残し、縦棒を出さない", () => {
  const { container } = render(
    <Markdown
      text={"- 手順\n\n  | 名前 | 数 |\n  | --- | --- |\n  | 在庫 | 3 |"}
      imageConversation={null}
      onOpenImages={() => {}}
    />,
  );

  expect(container.textContent).toBe("• 手順  名前数在庫3");
});

it.each([
  {
    label: "見出しの行と区切りの行の両方に印があれば、優先の順で上の印を見出しの行に出す",
    marks: { 0: "→", 1: "!", 3: "?" } as Record<number, string>,
    rows: ["!名前数", "在庫3", "?予約1"],
  },
  {
    label: "区切りの行だけに印があれば、見出しの行に出す",
    marks: { 1: "?" } as Record<number, string>,
    rows: ["?名前数", "在庫3", "予約1"],
  },
])("表の行の引用の印: $label", ({ marks, rows }) => {
  const { container } = render(
    <Markdown
      text={"| 名前 | 数 |\n| --- | --- |\n| 在庫 | 3 |\n| 予約 | 1 |"}
      imageConversation={null}
      onOpenImages={() => {}}
      markOf={(line) => marks[line]}
    />,
  );

  expect([...container.querySelectorAll("tr")].map((row) => row.textContent)).toEqual(rows);
});

const scroller = (container: HTMLElement) => container.querySelector("table")!.parentElement!;
const shadows = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-shadow]")].map((shadow) =>
    shadow.getAttribute("data-shadow"),
  );
function setScroll(
  element: HTMLElement,
  { left, content, view }: { left: number; content: number; view: number },
) {
  Object.defineProperties(element, {
    scrollLeft: { configurable: true, value: left },
    scrollWidth: { configurable: true, value: content },
    clientWidth: { configurable: true, value: view },
  });
}
const wideTable = "| 名前 | 数 | 備考 |\n| --- | --- | --- |\n| 在庫 | 3 | 引き当て済み |";

it.each([
  { label: "左端にあり、右に続きがある", left: 0, content: 600, shown: ["right"] },
  { label: "途中まで送った", left: 100, content: 600, shown: ["left", "right"] },
  { label: "右端まで送った", left: 300, content: 600, shown: ["left"] },
])("表を横に送ると、$label ときの影を付ける", ({ left, content, shown }) => {
  const { container } = render(
    <Markdown text={wideTable} imageConversation={null} onOpenImages={() => {}} />,
  );

  setScroll(scroller(container), { left, content, view: 300 });
  fireEvent.scroll(scroller(container));

  expect(shadows(container)).toEqual(shown);
});

type Observed = { callback: ResizeObserverCallback; targets: Element[]; active: boolean };

it.each([
  { label: "表の大きさ", target: (element: HTMLElement) => element.querySelector("table")! },
  { label: "置き場所の幅", target: (element: HTMLElement) => element },
])(
  "書きかけに表の行が届き、$label が変わると、横に送った位置を保ったまま影を付け直す",
  ({ target }) => {
    const observed: Observed[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private readonly entry: Observed;
        constructor(callback: ResizeObserverCallback) {
          this.entry = { callback, targets: [], active: true };
          observed.push(this.entry);
        }
        observe(element: Element) {
          this.entry.targets.push(element);
        }
        unobserve() {}
        disconnect() {
          this.entry.active = false;
        }
      },
    );
    try {
      const props = { imageConversation: null, onOpenImages: () => {} };
      const { container, rerender } = render(<Markdown text={wideTable} {...props} />);
      const before = scroller(container);
      setScroll(before, { left: 100, content: 600, view: 300 });
      fireEvent.scroll(before);

      rerender(<Markdown text={`${wideTable}\n| 予約 | 1 |`} {...props} />);
      setScroll(scroller(container), { left: 100, content: 400, view: 300 });
      const resized = target(scroller(container));
      act(() => {
        for (const entry of observed)
          if (entry.active && entry.targets.includes(resized)) entry.callback([], {} as never);
      });

      expect({ same: scroller(container) === before, shown: shadows(container) }).toEqual({
        same: true,
        shown: ["left"],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

describe("Mermaid の図", () => {
  const svgs: Record<string, string> = {
    "graph TD": '<svg viewBox="0 0 200 100"><text>TD</text></svg>',
    "graph LR": '<svg viewBox="0 0 300 100"><text>LR</text></svg>',
  };
  const drawing = () => {
    const waiting = new Map<string, () => void>();
    const draw = (code: string) =>
      new Promise<string>((resolve, reject) => {
        waiting.set(code, () =>
          svgs[code] === undefined ? reject(new Error("Parse error")) : resolve(svgs[code]),
        );
      });
    const finish = async (code: string) => {
      await act(async () => waiting.get(code)!());
    };
    return { draw, finish };
  };
  const show = (
    text: string,
    draw: (code: string) => Promise<string>,
    props: Partial<Parameters<typeof Markdown>[0]> = {},
  ) =>
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <DiagramRenderer value={draw}>
          <Markdown text={text} imageConversation={null} onOpenImages={() => {}} {...props} />
        </DiagramRenderer>
      </SWRConfig>,
    );
  const shown = (container: HTMLElement) =>
    [...container.firstElementChild!.children].map((child) =>
      child.querySelector("img")
        ? `[${child.querySelector("button")?.getAttribute("aria-label")}: ${child.querySelector("img")!.getAttribute("src")}]`
        : child.textContent,
    );

  it("描いているあいだは枠に「Mermaid の図を描いています」を出し、押せるボタンにしない", () => {
    const { draw } = drawing();
    const { container } = show("```mermaid\ngraph TD\n```", draw);

    expect({
      shown: shown(container),
      buttons: screen.queryAllByRole("button").length,
    }).toEqual({ shown: ["Mermaid の図を描いています"], buttons: 0 });
  });

  it("描けない図は枠に理由を出してボタンにせず、図を押すと、同じかたまりの描き終えた図だけをソースの順にビューアに並べて押した図から出す", async () => {
    const { draw, finish } = drawing();
    const open = vi.fn();
    const { container } = show(
      "```mermaid\ngraph TD\n```\n```mermaid\ngraph ??\n```\n```mermaid\ngraph LR\n```",
      draw,
      { onOpenImages: open },
    );
    await finish("graph TD");
    await finish("graph ??");
    await finish("graph LR");

    fireEvent.click(screen.getByRole("button", { name: "図 2 / 2" }));

    const urls = [diagramImageUrl(svgs["graph TD"]), diagramImageUrl(svgs["graph LR"])];
    expect({ shown: shown(container), opened: open.mock.calls }).toEqual({
      shown: [
        `[図 1 / 2: ${urls[0]}]`,
        "Mermaid の図を描けませんでした: Parse error",
        `[図 2 / 2: ${urls[1]}]`,
      ],
      opened: [
        [
          [
            { url: urls[0], alt: "図 1 / 2" },
            { url: urls[1], alt: "図 2 / 2" },
          ],
          1,
          "diagram",
        ],
      ],
    });
  });

  it("同じかたまりの図の一部だけを描き終えたら、残りの図を待たずに、その図だけを描き終えた図の数で名付けたボタンにし、押すとその図だけをビューアに出す", async () => {
    const { draw, finish } = drawing();
    const open = vi.fn();
    const { container } = show("```mermaid\ngraph TD\n```\n```mermaid\ngraph LR\n```", draw, {
      onOpenImages: open,
    });
    await finish("graph TD");

    fireEvent.click(screen.getByRole("button", { name: "図 1 / 1" }));

    const url = diagramImageUrl(svgs["graph TD"]);
    expect({ shown: shown(container), opened: open.mock.calls }).toEqual({
      shown: [`[図 1 / 1: ${url}]`, "Mermaid の図を描いています"],
      opened: [[[{ url, alt: "図 1 / 1" }], 0, "diagram"]],
    });
  });

  it("同じかたまりの図の一部だけを描き終えたら、書きかけで図が増えても、その図だけを描き終えた図の数で名付けたボタンにし、押すとその図だけをビューアに出す", async () => {
    const { draw, finish } = drawing();
    const open = vi.fn();
    const twoBlocks = "```mermaid\ngraph TD\n```\n```mermaid\ngraph LR\n```";
    const { container, rerender } = show(twoBlocks, draw, { onOpenImages: open });
    await finish("graph TD");
    rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <DiagramRenderer value={draw}>
          <Markdown
            text={`${twoBlocks}\n\`\`\`mermaid\ngraph ZZ\n\`\`\``}
            imageConversation={null}
            onOpenImages={open}
          />
        </DiagramRenderer>
      </SWRConfig>,
    );

    fireEvent.click(screen.getByRole("button", { name: "図 1 / 1" }));

    const url = diagramImageUrl(svgs["graph TD"]);
    expect({ shown: shown(container), opened: open.mock.calls }).toEqual({
      shown: [`[図 1 / 1: ${url}]`, "Mermaid の図を描いています", "Mermaid の図を描いています"],
      opened: [[[{ url, alt: "図 1 / 1" }], 0, "diagram"]],
    });
  });

  it("閉じたブロックは開きから閉じのフェンスまでの行を図の枠に替え、替えた行も行の数え方に残して、後ろの行と閉じていないブロックのコードの行を元の行の位置で引用に使い、替えた行の最初の印を枠の左に出す", async () => {
    const { draw, finish } = drawing();
    const marks: Record<number, string> = { 2: "?", 3: "!" };
    const { container } = show("前\n```mermaid\ngraph TD\n```\n後\n~~~mermaid\ngraph LR", draw, {
      quoteLine: (line) => line + 10,
      markOf: (line) => marks[line],
    });
    await finish("graph TD");

    expect({
      lines: [...container.querySelectorAll("[data-quote-line]")].map((line) => [
        line.getAttribute("data-quote-line"),
        line.textContent,
      ]),
      frame: screen.getByRole("button", { name: "図 1 / 1" }).parentElement!.textContent,
    }).toEqual({
      lines: [
        ["10", "前"],
        ["14", "後"],
        ["15", ""],
        ["16", "graph LR"],
      ],
      frame: "?",
    });
  });
});
