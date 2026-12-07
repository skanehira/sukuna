import { afterEach, describe, expect, it } from "vite-plus/test";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdownPreview } from "./markdown-decorations";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

function open(lines: string[]): HTMLElement[] {
  const parent = document.createElement("div");
  document.body.append(parent);
  view = new EditorView({
    parent,
    state: EditorState.create({
      doc: ["カーソルの行", ...lines].join("\n"),
      extensions: [markdownPreview],
    }),
  });
  return [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-line")].slice(1);
}

const marker = (line: HTMLElement) => line.querySelector(".cm-file-marker")?.textContent ?? null;
const em = (line: HTMLElement, property: string) =>
  Number(
    new RegExp(`${property}:\\s*(?:calc\\(var\\(--line-pad, 0px\\) \\+ )?(-?[\\d.]+)em`).exec(
      line.getAttribute("style") ?? "",
    )?.[1] ?? 0,
  );

describe("リストの出し方", () => {
  it("行頭の記号を、入れ子の深さの印と、書いた番号と、タスクの印に置き換える", () => {
    const lines = open([
      "- 一",
      "  - 二",
      "    - 三",
      "      - 四",
      "1. 番号",
      "- [ ] 未",
      "- [x] 済",
    ]);

    expect(lines.map(marker)).toEqual(["•", "◦", "▪", "▪", "1.", "☐", "☑"]);
    expect(lines.map((line) => line.textContent)).toEqual([
      "•一",
      "◦二",
      "▪三",
      "▪四",
      "1.番号",
      "☐未",
      "☑済",
    ]);
  });

  it("折り返した行は印の後ろの文の頭に揃え、入れ子の項目は親の文の頭から始める", () => {
    const [parent, child] = open(["- 親", "  - 子"]);

    expect(em(parent, "padding-left")).toBeGreaterThan(0);
    expect(em(parent, "text-indent")).toBe(-em(parent, "padding-left"));
    expect(em(child, "padding-left") + em(child, "text-indent")).toBe(em(parent, "padding-left"));
    expect(em(child, "text-indent")).toBeLessThan(0);
  });

  it("項目の中の印の無い行は、行頭の空白を隠して項目の文の頭に揃える", () => {
    const [item, , paragraph] = open(["- 項目", "", "  続きの段落"]);

    expect(paragraph.textContent).toBe("続きの段落");
    expect(em(paragraph, "padding-left")).toBe(em(item, "padding-left"));
    expect(em(paragraph, "text-indent")).toBe(0);
  });

  it("カーソルの行は、記号を含めたソースのまま出す", () => {
    const parent = document.createElement("div");
    document.body.append(parent);
    view = new EditorView({
      parent,
      state: EditorState.create({ doc: "- 項目\n- 二", extensions: [markdownPreview] }),
    });
    const [cursor, other] = view.contentDOM.querySelectorAll<HTMLElement>(".cm-line");

    expect(cursor.textContent).toBe("- 項目");
    expect(cursor.getAttribute("style") ?? "").not.toContain("padding-left");
    expect(other.textContent).toBe("•二");
    expect(other.getAttribute("style") ?? "").toContain("padding-left");
  });
});

describe("引用と横線と取り消し線とエスケープの出し方", () => {
  it("引用の > を隠し、深さの数だけ縦の線を引いて、引用の中のリストは線の右に出す", () => {
    const [quote, nested, list] = open(["> 引用", "> > 二重", "> - 項目"]);

    expect([quote.textContent, nested.textContent, list.textContent]).toEqual([
      "引用",
      "二重",
      "•項目",
    ]);
    expect(quote.classList.contains("cm-file-quote")).toBe(true);
    expect((quote.getAttribute("style") ?? "").match(/linear-gradient/g)).toHaveLength(1);
    expect((nested.getAttribute("style") ?? "").match(/linear-gradient/g)).toHaveLength(2);
    expect(em(list, "padding-left") + em(list, "text-indent")).toBe(em(quote, "padding-left"));
  });

  it("横線は文字を隠して線にし、取り消し線とエスケープは記号を隠す", () => {
    const [, rule, , strike] = open(["", "---", "", "~~旧~~ と \\*印"]);

    expect(rule.textContent).toBe("");
    expect(rule.classList.contains("cm-file-rule")).toBe(true);
    expect(strike.textContent).toBe("旧 と *印");
    expect(strike.querySelector(".cm-file-strike")?.textContent).toBe("旧");
  });

  it("引用の中の横線は、引用の縦の線を残したまま、文の頭から行の幅の線を引く", () => {
    const [, , rule] = open(["> 引用", ">", "> ---"]);
    const declaration = (property: string) =>
      new RegExp(`${property}:\\s*([^;]+)`).exec(rule.getAttribute("style") ?? "")?.[1].trim();

    const line = "linear-gradient(var(--color-line), var(--color-line))";
    const start = "calc(var(--line-pad, 0px) + 1em)";

    expect(rule.textContent).toBe("");
    expect(
      ["background-image", "background-position", "background-size", "background-origin"].map(
        declaration,
      ),
    ).toEqual([
      `${line},${line}`,
      `calc(var(--line-pad, 0px) + 0.25em) 0,${start} center`,
      `3px 100%,calc(100% - ${start}) 1px`,
      "padding-box",
    ]);
  });
});
