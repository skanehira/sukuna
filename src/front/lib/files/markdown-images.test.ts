import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { fireEvent } from "@testing-library/react";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { imageResized } from "../../buffer/image-item";
import { markdownPreview } from "./markdown-decorations";
import { findImages, type ImageBase } from "./markdown-images";

const fileView: ImageBase = { conversation: "c1", file: "docs/guide/README.md" };
const conversation: ImageBase = { conversation: "c1" };
const local = (path: string) => `/api/local-images?path=${encodeURIComponent(path)}`;
const inside = (path: string) =>
  `/api/conversations/c1/files/image?path=${encodeURIComponent(path)}`;

describe("Markdown の画像の場所の解き方", () => {
  it.each([
    {
      name: "https の URL",
      base: null,
      location: "https://example.com/a.png",
      url: "https://example.com/a.png",
    },
    {
      name: "http の URL",
      base: null,
      location: "http://example.com/a.png",
      url: "http://example.com/a.png",
    },
    {
      name: "URL の %20 は書いたまま",
      base: null,
      location: "https://example.com/a%20b.png",
      url: "https://example.com/a%20b.png",
    },
    {
      name: "絶対パス (ファイルの表示でも根からは解かない)",
      base: fileView,
      location: "/Users/me/.cache/shot.png",
      url: local("/Users/me/.cache/shot.png"),
    },
    {
      name: "会話に属さない表示の絶対パス",
      base: null,
      location: "/Users/me/shot.png",
      url: local("/Users/me/shot.png"),
    },
    {
      name: "~/ のパス",
      base: null,
      location: "~/.cache/shot.png",
      url: local("~/.cache/shot.png"),
    },
    {
      name: "ローカルのパスの %20 は 1 回だけ戻す",
      base: null,
      location: "/tmp/a%2520b%20c.png",
      url: local("/tmp/a%20b c.png"),
    },
    {
      name: "戻せない書き方はそのまま",
      base: null,
      location: "/tmp/100%.png",
      url: local("/tmp/100%.png"),
    },
    {
      name: "ファイルの表示の相対パス",
      base: fileView,
      location: "images/a.png",
      url: inside("docs/guide/images/a.png"),
    },
    {
      name: "ファイルの表示の ./ のパス",
      base: fileView,
      location: "./a.png",
      url: inside("docs/guide/a.png"),
    },
    {
      name: "ファイルの表示の ../ のパス",
      base: fileView,
      location: "../a.png",
      url: inside("docs/a.png"),
    },
    {
      name: "会話に属する表示の相対パス",
      base: conversation,
      location: "docs/images/flow.png",
      url: inside("docs/images/flow.png"),
    },
    {
      name: "会話に属する表示の ./ のパス",
      base: conversation,
      location: "./shot.png",
      url: inside("shot.png"),
    },
    { name: "会話に属さない表示の相対パス", base: null, location: "a.png", url: null },
    { name: "空の場所", base: conversation, location: "", url: null },
    { name: "data: の場所", base: conversation, location: "data:image/png;base64,AAAA", url: null },
    { name: "file: の場所", base: conversation, location: "file:///tmp/a.png", url: null },
  ])("$name を読む先", ({ base, location, url }) => {
    expect(findImages(`前 ![図](${location}) 後`, base)).toEqual([
      { alt: "図", url, from: 2, to: 8 + location.length, cell: false },
    ]);
  });

  it("参照の形の画像は読み込まない", () => {
    expect(findImages("![図][id]\n\n[id]: a.png", conversation)).toEqual([
      { alt: "図", url: null, from: 0, to: 8, cell: false },
    ]);
  });

  it("1 行の画像は書いた順に並び、表のセルの中の画像も見つける", () => {
    const source =
      "![a](https://e/a.png)![b](https://e/b.png)\n\n| x |\n| - |\n| ![c](https://e/c.png) |";

    expect(findImages(source, null).map(({ alt, cell }) => ({ alt, cell }))).toEqual([
      { alt: "a", cell: false },
      { alt: "b", cell: false },
      { alt: "c", cell: true },
    ]);
  });
});

describe("プレビューの Markdown の画像", () => {
  const views: EditorView[] = [];
  afterEach(() => views.splice(0).forEach((view) => view.destroy()));
  const open = (doc: string, extensions: Extension[] = []) => {
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({
      parent,
      state: EditorState.create({ doc, extensions: [markdownPreview, ...extensions] }),
    });
    views.push(view);
    return view;
  };
  const sources = (view: EditorView) =>
    Array.from(view.contentDOM.querySelectorAll("img[src]"), (image) => image.getAttribute("src"));

  it("表のセルの画像を読み込めたら、列を測り直した後で、画像の大きさが変わったことを知らせる", () => {
    const cellWidth = () =>
      /--cell-width: *([\d.]+)em/.exec(
        view.contentDOM.querySelector(".cm-file-table-cell")?.getAttribute("style") ?? "",
      )?.[1];
    const widthsWhenResized: (string | undefined)[] = [];
    const resized = vi.fn(() => widthsWhenResized.push(cellWidth()));
    const view = open("前置き\n\n| 表 |\n| --- |\n| ![セル](/tmp/resized-cell.png) |", [
      imageResized.of(resized),
    ]);
    const before = cellWidth();
    const image = view.contentDOM.querySelector<HTMLImageElement>(".cm-md-cell-image img")!;
    Object.defineProperty(image, "naturalWidth", { value: 1024 });
    Object.defineProperty(image, "naturalHeight", { value: 512 });

    fireEvent.load(image);

    expect(resized.mock.calls).toEqual([[view]]);
    expect(widthsWhenResized).toEqual([cellWidth()]);
    expect(widthsWhenResized[0]).not.toBe(before);
  });

  it("読み込めなかった画像は、開いたままの画面で描き直しても読み込み直さず、開き直すと読み込む", () => {
    const doc =
      "![行](/tmp/gone-row.png)\n次の行\n\n| 表 |\n| --- |\n| ![セル](/tmp/gone-cell.png) |";
    const row = `/api/local-images?path=${encodeURIComponent("/tmp/gone-row.png")}`;
    const cell = `/api/local-images?path=${encodeURIComponent("/tmp/gone-cell.png")}`;
    const added = "https://example.com/added.png";
    const view = open(doc);
    const shown = sources(view);
    for (const image of view.contentDOM.querySelectorAll("img")) fireEvent.error(image);

    const moveTo = (line: number) =>
      view.dispatch({ selection: EditorSelection.single(view.state.doc.line(line).from) });
    moveTo(6);
    moveTo(2);
    view.dispatch({ changes: { from: view.state.doc.line(1).to, insert: ` ![足](${added})` } });

    expect(shown).toEqual([row, cell]);
    expect({
      sources: sources(view),
      row: view.contentDOM.querySelector(".cm-md-images")?.textContent,
      cell: view.contentDOM.querySelector(".cm-md-cell-image")?.textContent,
    }).toEqual({ sources: [added], row: "画像が見つかりません", cell: "[画像: セル]" });
    expect(sources(open(doc))).toEqual([row, cell]);
  });
});
