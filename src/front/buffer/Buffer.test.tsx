import { conversationDisplay } from "../pages/conversation/tool-images";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { act, fireEvent, render } from "@testing-library/react";
import { ChangeSet, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { getCM } from "@replit/codemirror-vim";
import { Buffer, type BufferHandle, type BufferProps } from "./Buffer";
import { bufferField } from "./state";
import { mermaidRenderer } from "../lib/files/markdown-mermaid";
import type { ColumnDef, LineInfo } from "./line";

function text(value: string, extra: Partial<LineInfo> = {}): LineInfo {
  return { kind: "text", text: value, ...extra };
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

type Mounted = { handle: BufferHandle; view: EditorView };

function mount(props: Partial<BufferProps> & { lines: LineInfo[] }): Mounted {
  const holder: { handle: BufferHandle | null } = { handle: null };
  const { container } = render(
    <Buffer
      side="main"
      {...props}
      onReady={(value) => {
        holder.handle = value;
      }}
    />,
  );
  const editor = container.querySelector<HTMLElement>(".cm-editor");
  if (editor === null) throw new Error("エディターが描画されていない");
  const view = EditorView.findFromDOM(editor);
  if (view === null) throw new Error("EditorView が見つからない");
  if (holder.handle === null) throw new Error("操作が受け取れていない");
  return { handle: holder.handle, view };
}

function decorations(state: EditorState): { from: number; to: number; class: string }[] {
  const found: { from: number; to: number; class: string }[] = [];
  const cursor = state.field(bufferField).decorations.iter();
  while (cursor.value !== null) {
    found.push({ from: cursor.from, to: cursor.to, class: cursor.value.spec.class ?? "" });
    cursor.next();
  }
  return found;
}

function lineClasses(state: EditorState, index: number): string[] {
  const from = state.doc.line(index + 1).from;
  return decorations(state)
    .filter((item) => item.from === from && item.to === from)
    .flatMap((item) => item.class.split(" "))
    .filter((name) => name !== "");
}

function speakerTags(state: EditorState): string[] {
  return decorations(state)
    .filter((item) => item.from !== item.to && item.class.includes("cm-speaker-tag"))
    .map((item) => item.class);
}

function cursorLine(view: EditorView): number {
  return view.state.doc.lineAt(view.state.selection.main.head).number - 1;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("回数の入力・ビジュアルモード・検索の入力の途中で追記しても、カーソルとその状態が保たれる", () => {
  it("行の書き換えの直後のジャンプは、新しい行の末尾へ移る", () => {
    const { handle, view } = mount({ lines: [text("読み込み中")] });
    handle.replaceAll([text("最初"), text("途中"), text("末尾")]);
    handle.jumpTo(Number.MAX_SAFE_INTEGER);
    expect(view.state.doc.toString()).toBe("最初\n途中\n末尾");
    expect(cursorLine(view)).toBe(2);
  });
  it("回数を打ちかけのまま追記しても、カーソルと回数が残る", async () => {
    const { handle, view } = mount({ lines: [text("一"), text("二")], followTail: true });
    handle.jumpTo(1);
    view.focus();
    fireEvent.keyDown(view.contentDOM, { key: "3" });
    expect(getCM(view)?.state.vim?.status).toBe("3");
    const head = view.state.selection.main.head;

    handle.append([text("追記")]);
    await nextFrame();

    expect(getCM(view)?.state.vim?.status).toBe("3");
    expect(view.state.selection.main.head).toBe(head);
    expect(view.state.doc.line(view.state.doc.lines).text).toBe("追記");
  });

  it("ビジュアルモードのまま追記しても、選んだ範囲が残る", async () => {
    const { handle, view } = mount({
      lines: [text("あいうえお"), text("かきくけこ")],
      followTail: true,
    });
    handle.jumpTo(1);
    view.focus();
    fireEvent.keyDown(view.contentDOM, { key: "v" });
    fireEvent.keyDown(view.contentDOM, { key: "w" });
    const selection = view.state.selection;
    expect(getCM(view)?.state.vim?.visualMode).toBe(true);
    expect(selection.main.empty).toBe(false);

    handle.append([text("追記")]);
    await nextFrame();

    expect(getCM(view)?.state.vim?.visualMode).toBe(true);
    expect(view.state.selection.main.anchor).toBe(selection.main.anchor);
    expect(view.state.selection.main.head).toBe(selection.main.head);
  });

  it("Ctrl+v の矩形で回数を打ちかけのまま追記しても、矩形と回数が残る", async () => {
    const { handle, view } = mount({
      lines: [text("あいうえお"), text("かきくけこ")],
      followTail: true,
    });
    handle.jumpTo(0);
    view.focus();
    fireEvent.keyDown(view.contentDOM, { key: "v", ctrlKey: true });
    for (const key of ["G", "l", "3"]) fireEvent.keyDown(view.contentDOM, { key });
    const ranges = view.state.selection.ranges;
    expect(ranges).toHaveLength(2);

    handle.append([text("追記")]);
    await nextFrame();

    expect(getCM(view)?.state.vim?.status).toBe("3");
    expect(view.state.selection.ranges).toEqual(ranges);
  });

  it("Ctrl+v の矩形のまま行が全部置き換わっても、表示をカーソルへ寄せず、続く移動では寄せて矩形も残す", async () => {
    const lines = [text("あいうえお"), text("かきくけこ")];
    const { handle, view } = mount({ lines });
    handle.jumpTo(0);
    view.focus();
    fireEvent.keyDown(view.contentDOM, { key: "v", ctrlKey: true });
    for (const key of ["G", "l"]) fireEvent.keyDown(view.contentDOM, { key });
    const update = vi.spyOn(view, "update");
    const scrolls = () => {
      const count = update.mock.calls
        .flatMap(([transactions]) => transactions)
        .filter((transaction) => transaction.scrollIntoView).length;
      update.mockClear();
      return count;
    };

    handle.replaceAll(lines);
    await nextFrame();
    const byReplace = scrolls();
    fireEvent.keyDown(view.contentDOM, { key: "h" });
    const byMove = scrolls();

    expect({ byReplace, byMove }).toEqual({ byReplace: 0, byMove: 1 });
    expect(view.state.selection.ranges).toHaveLength(2);
  });

  it("検索の入力をしている途中に追記しても、検索の語とカーソルが残る", async () => {
    const { handle, view } = mount({
      lines: [text("テストの行"), text("ほかの行")],
      followTail: true,
    });
    handle.jumpTo(1);
    view.focus();
    fireEvent.keyDown(view.contentDOM, { key: "/" });
    const input = view.dom.querySelector<HTMLInputElement>(".cm-vim-panel input");
    if (input === null) throw new Error("検索の入力欄が開いていない");
    input.value = "テスト";
    fireEvent.keyUp(input, { key: "ト" });
    expect(getCM(view)?.state.vim?.status).toBe("/");
    const head = view.state.selection.main.head;

    handle.append([text("追記")]);
    await nextFrame();

    expect(getCM(view)?.state.vim?.status).toBe("/");
    expect(view.dom.querySelector(".cm-vim-panel input")).toBe(input);
    expect(input.value).toBe("テスト");
    expect(view.state.selection.main.head).toBe(head);
  });
});

describe("読み取り専用のバッファ", () => {
  it("編集のキーを押しても文字は変わらない", () => {
    const { view } = mount({ lines: [text("そのまま"), text("残る")] });
    view.focus();
    const before = view.state.doc.toString();

    for (const key of ["x", "d", "d", "i", "o", "p"]) {
      fireEvent.keyDown(view.contentDOM, { key });
    }

    expect(view.state.doc.toString()).toBe(before);
  });
});

describe("途中の行の書き換え", () => {
  it("範囲の中のカーソルは同じ行番号に残る", async () => {
    const lines = Array.from({ length: 8 }, (_, index) => text(`行${index}`));
    const { handle, view } = mount({ lines });
    handle.jumpTo(5);

    handle.replace(4, 7, [text("差し替え1"), text("差し替え2")]);
    await nextFrame();

    expect(cursorLine(view)).toBe(5);
  });

  it("範囲の新しい最後の行までに詰める", async () => {
    const lines = Array.from({ length: 8 }, (_, index) => text(`行${index}`));
    const { handle, view } = mount({ lines });
    handle.jumpTo(6);

    handle.replace(4, 7, [text("差し替え")]);
    await nextFrame();

    expect(cursorLine(view)).toBe(4);
  });

  it("範囲の後のカーソルは変更に合わせて動く", async () => {
    const lines = Array.from({ length: 8 }, (_, index) => text(`行${index}`));
    const { handle, view } = mount({ lines });
    handle.jumpTo(7);

    handle.replace(4, 6, [text("差し替え")]);
    await nextFrame();

    expect(cursorLine(view)).toBe(6);
    expect(view.state.doc.line(7).text).toBe("行7");
  });
});

describe("並べ替え", () => {
  it("同じ識別子の行へ移る", async () => {
    const lines = [text("A", { id: "a" }), text("B", { id: "b" }), text("C", { id: "c" })];
    const { handle, view } = mount({ lines });
    handle.jumpTo(1);

    handle.replaceAll([text("B", { id: "b" }), text("C", { id: "c" }), text("A", { id: "a" })]);
    await nextFrame();

    expect(cursorLine(view)).toBe(0);
    expect(view.state.doc.line(1).text).toBe("B");
  });

  it("同じ識別子が無ければ同じ行番号に詰めて置く", async () => {
    const lines = [text("A", { id: "a" }), text("B", { id: "b" }), text("C", { id: "c" })];
    const { handle, view } = mount({ lines });
    handle.jumpTo(2);

    handle.replaceAll([text("X"), text("Y")]);
    await nextFrame();

    expect(cursorLine(view)).toBe(1);
  });
});

describe("全体の置き換えの文字の変更", () => {
  it("番号の変わらないメニューの行は変更に含めず、書き換えた行と足した行を別の変更にする", async () => {
    const menu: LineInfo = { kind: "menu", text: "開く  ファイルを開く" };
    const { handle, view } = mount({ lines: [text("見出し"), menu, text("本文"), text("末尾")] });
    const dispatch = vi.spyOn(view, "dispatch");

    handle.replaceAll([
      text("見出し"),
      menu,
      text("本文改"),
      text("追記1"),
      text("追記2"),
      text("末尾"),
    ]);
    await nextFrame();

    const changes = dispatch.mock.calls.flatMap(([spec]) => {
      if (!("changes" in spec) || !(spec.changes instanceof ChangeSet)) return [];
      const found: { from: number; to: number; insert: string }[] = [];
      spec.changes.iterChanges((from, to, _fromB, _toB, inserted) =>
        found.push({ from, to, insert: inserted.toString() }),
      );
      return found;
    });
    expect(changes).toEqual([
      { from: 19, to: 21, insert: "本文改" },
      { from: 22, to: 22, insert: "追記1\n追記2\n" },
    ]);
    expect(view.state.doc.toString()).toBe(
      "見出し\n1  開く  ファイルを開く\n本文改\n追記1\n追記2\n末尾",
    );
  });
});

describe("末尾について行く", () => {
  it("最後の行にいるときだけ、追記で新しい最後の行へ移る", async () => {
    const { handle, view } = mount({ lines: [text("一"), text("二")], followTail: true });
    handle.jumpTo(1);

    handle.append([text("追記1"), text("追記2")]);
    await nextFrame();

    expect(cursorLine(view)).toBe(3);
  });

  it("最後の行にいないときは動かない", async () => {
    const { handle, view } = mount({ lines: [text("一"), text("二")], followTail: true });
    handle.jumpTo(0);
    const head = view.state.selection.main.head;

    handle.append([text("追記")]);
    await nextFrame();

    expect(view.state.selection.main.head).toBe(head);
  });

  it("ビジュアルモードのあいだは、末尾について行かない", async () => {
    const { handle, view } = mount({ lines: [text("一"), text("二")], followTail: true });
    handle.jumpTo(1);
    view.focus();
    fireEvent.keyDown(view.contentDOM, { key: "v" });
    expect(getCM(view)?.state.vim?.visualMode).toBe(true);
    const head = view.state.selection.main.head;

    handle.append([text("追記")]);
    await nextFrame();

    expect(view.state.selection.main.head).toBe(head);
  });

  it("末尾について行く指定が無ければ動かない", async () => {
    const { handle, view } = mount({ lines: [text("一"), text("二")] });
    handle.jumpTo(1);
    const head = view.state.selection.main.head;

    handle.append([text("追記")]);
    await nextFrame();

    expect(view.state.selection.main.head).toBe(head);
  });
});

describe("印の桁と行番号", () => {
  it.each(["main", "list", "table"] as const)(
    "主のウィンドウのバッファ (%s) は印の桁だけを出し、行番号の桁を出さない",
    (side) => {
      const { view } = mount({ side, lines: [text("一", { mark: "!" }), text("二")] });

      expect(
        [...view.dom.querySelectorAll(".cm-gutter")].map((gutter) =>
          [...gutter.classList].filter((name) => name !== "cm-gutter"),
        ),
      ).toEqual([["cm-mark-gutter"]]);
    },
  );
});

describe("ツールの行", () => {
  it("結果の行の ⎿ だけを 1 マス幅の印で囲み、続きの行と字の頭を揃える", () => {
    const { view } = mount({
      lines: [
        { kind: "tool", text: "● Bash(rg ⎿)" },
        { kind: "tool", text: "  ⎿  一" },
        { kind: "tool", text: "     二" },
      ],
    });
    const from = view.state.doc.line(2).from;

    expect(decorations(view.state).filter((item) => item.from !== item.to)).toEqual([
      { from: from + 2, to: from + 3, class: "cm-tool-elbow" },
    ]);
  });
});

describe("発言の帯と札", () => {
  it("追記で発言が続いても、前の最終行から作り直されて途切れない", async () => {
    const { handle, view } = mount({
      lines: [{ kind: "speaker", text: "あなた" }, text("一"), text("二")],
    });

    handle.append([text("三"), text("四")]);
    await nextFrame();

    expect(lineClasses(view.state, 2)).toContain("cm-band-you");
    expect(lineClasses(view.state, 2)).not.toContain("cm-band-last");
    expect(lineClasses(view.state, 3)).toContain("cm-band-you");
    expect(lineClasses(view.state, 3)).not.toContain("cm-band-last");
    expect(lineClasses(view.state, 4)).toContain("cm-band-you");
    expect(lineClasses(view.state, 4)).toContain("cm-band-last");
    expect(speakerTags(view.state)).toHaveLength(1);
    expect(speakerTags(view.state)[0]).toContain("cm-speaker-you");
  });

  it.each(["separator", "heading", "section", "row", "note", "queued"] as const)(
    "%s の後の行には、前の発言の帯を付けない",
    (kind) => {
      const boundary: LineInfo = {
        kind,
        text: "境目",
        ...(kind === "heading" ? { target: { url: "/x" } } : {}),
      };
      const { view } = mount({
        lines: [{ kind: "speaker", text: "あなた" }, text("一"), boundary, text("二")],
      });

      expect(lineClasses(view.state, 1)).toContain("cm-band-you");
      expect(lineClasses(view.state, 3)).not.toContain("cm-band-you");
      expect(lineClasses(view.state, 3)).not.toContain("cm-band-ai");
    },
  );

  it("区切りのすぐ後から書き換えても、前の発言の帯を付けない", async () => {
    const { handle, view } = mount({
      lines: [
        { kind: "speaker", text: "あなた" },
        { kind: "separator", text: "ここから" },
        text("一"),
        text("二"),
      ],
    });

    handle.replace(3, 4, [text("差し替え")]);
    await nextFrame();

    expect(lineClasses(view.state, 2)).not.toContain("cm-band-you");
    expect(lineClasses(view.state, 3)).not.toContain("cm-band-you");
  });
});

describe("カーソルを置けない行の飛ばし", () => {
  it("区切りの行に乗ると、同じ向きの次の置ける行へ移る", () => {
    const { view } = mount({
      lines: [text("一"), { kind: "separator", text: "ここから" }, text("二")],
    });
    view.focus();

    fireEvent.keyDown(view.contentDOM, { key: "j" });

    expect(cursorLine(view)).toBe(2);
  });

  it("端では逆の向きの置ける行に置かれる", () => {
    const { view } = mount({
      lines: [text("一"), { kind: "separator", text: "ここから" }],
    });
    view.focus();

    fireEvent.keyDown(view.contentDOM, { key: "j" });

    expect(cursorLine(view)).toBe(0);
  });
});

describe("末尾の区画", () => {
  it("保存した発言が届くと、書きかけが消えて 1 回だけ出て、届く前の指示が最後に残る", async () => {
    const { handle, view } = mount({ lines: [text("一"), text("二")] });
    handle.setTail("reply", [text("書きかけ")]);
    handle.setTail("queue", [{ kind: "queued", text: "届く前の指示" }]);
    await nextFrame();
    expect(view.state.doc.toString()).toBe("一\n二\n書きかけ\n届く前の指示");

    handle.append([text("保存した発言")], ["reply"]);
    await nextFrame();

    expect(view.state.doc.toString()).toBe("一\n二\n保存した発言\n届く前の指示");
    expect(view.state.doc.toString().split("保存した発言")).toHaveLength(2);
    expect(view.state.doc.line(view.state.doc.lines).text).toBe("届く前の指示");
  });
});

describe("追記のまとめ", () => {
  it("1 回の描画の間に届いた 100 件の追記を 1 つの transaction にまとめる", async () => {
    const { handle, view } = mount({ lines: [text("最初")] });
    const dispatch = vi.spyOn(view, "dispatch");

    for (let index = 0; index < 100; index += 1) {
      handle.append([text(`追記${index}`)]);
    }
    await nextFrame();

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(view.state.doc.lines).toBe(101);
  });

  it("1 万行のバッファに追記しても、状態を作り直さない", async () => {
    const create = vi.spyOn(EditorState, "create");
    const lines = Array.from({ length: 10_000 }, (_, index) => text(`行${index}`));
    const { handle, view } = mount({ lines });
    expect(create).toHaveBeenCalledTimes(1);
    const setState = vi.spyOn(view, "setState");

    handle.append([text("追記")]);
    await nextFrame();

    expect(create).toHaveBeenCalledTimes(1);
    expect(setState).toHaveBeenCalledTimes(0);
    expect(view.state.doc.lines).toBe(10_001);
  });
});

describe("同じ描画までに追記と操作が重なったとき", () => {
  it("CR を含む行とメニューをまとめて差し替えた後に末尾へ移れる", () => {
    const { handle, view } = mount({ lines: [text("保存済み\r"), text("続き")] });

    handle.replaceAll([text("途中\r完了\r"), { kind: "menu", text: "詳細\r表示" }]);
    handle.setTail("queue", [text("次の指示")]);
    handle.jumpTo(2);

    expect(view.state.doc.toString()).toBe("途中\r完了\r\n1  詳細\r表示  \n次の指示");
    expect(cursorLine(view)).toBe(2);
  });

  it("複数の追記をまとめても、新しい最後の行について行く", async () => {
    const { handle, view } = mount({ lines: [text("一"), text("二")], followTail: true });
    handle.jumpTo(1);

    handle.append([text("三")]);
    handle.append([text("四")]);
    handle.append([text("五")]);
    await nextFrame();

    expect(view.state.doc.toString()).toBe("一\n二\n三\n四\n五");
    expect(cursorLine(view)).toBe(4);
  });

  it("追記を予約した後に前の行へ移ったら、その位置を保つ", async () => {
    const { handle, view } = mount({ lines: [text("一"), text("二")], followTail: true });
    handle.jumpTo(1);
    view.focus();

    handle.append([text("三")]);
    fireEvent.keyDown(view.contentDOM, { key: "k" });
    await nextFrame();

    expect(cursorLine(view)).toBe(0);
    expect(view.state.doc.toString()).toBe("一\n二\n三");
  });

  it("追記を予約した後に回数を打ちかけたら、位置と入力を保つ", async () => {
    const { handle, view } = mount({ lines: [text("一"), text("二")], followTail: true });
    handle.jumpTo(1);
    view.focus();

    handle.append([text("三")]);
    fireEvent.keyDown(view.contentDOM, { key: "3" });
    await nextFrame();

    expect(cursorLine(view)).toBe(1);
    expect(getCM(view)?.state.vim?.status).toBe("3");
    expect(view.state.doc.toString()).toBe("一\n二\n三");
  });

  it("追記の後の書き換えでも、範囲の中の行番号と桁を保つ", async () => {
    const { handle, view } = mount({ lines: [text("一番"), text("二番"), text("三番")] });
    view.dispatch({ selection: { anchor: view.state.doc.line(2).from + 1 } });

    handle.append([text("四番")]);
    handle.replace(0, 3, [text("変更一"), text("変更二"), text("変更三")]);
    await nextFrame();

    expect(cursorLine(view)).toBe(1);
    expect(view.state.selection.main.head - view.state.doc.line(2).from).toBe(1);
    expect(view.state.doc.toString()).toBe("変更一\n変更二\n変更三\n四番");
  });
});

describe("末尾の区画のカーソル", () => {
  it("区画を縮めても、範囲の中のカーソルを新しい最後の行と桁に詰める", async () => {
    const { handle, view } = mount({ lines: [text("確定")] });
    handle.setTail("reply", [text("途中一"), text("途中二"), text("途中三")]);
    await nextFrame();
    view.dispatch({ selection: { anchor: view.state.doc.line(3).from + 1 } });

    handle.setTail("reply", [text("新しい本文")]);
    await nextFrame();

    expect(cursorLine(view)).toBe(1);
    expect(view.state.selection.main.head - view.state.doc.line(2).from).toBe(1);
    expect(view.state.doc.toString()).toBe("確定\n新しい本文");
  });
});

describe("桁の装飾", () => {
  it.each([
    ["", "本文", "最後"],
    ["番号", "", "最後"],
    ["番号", "本文", ""],
  ])("空欄を含む桁 %s/%s/%s は、描画と更新で文字と列の対応を保つ", async (...cols) => {
    const classes = ["first-column", "second-column", "third-column"];
    const columns: ColumnDef[] = [
      {
        name: "empty-columns",
        widths: [3, 5, 7],
        align: ["left", "right", "left"],
        classes,
      },
    ];
    const row: LineInfo = { kind: "row", text: cols.join("  "), cols, colDef: "empty-columns" };
    const { handle, view } = mount({ lines: [row], columns });
    const readColumns = () =>
      [...view.dom.querySelectorAll<HTMLElement>(".cm-column")].map((element) => ({
        text: element.textContent,
        class: element.className,
        align: element.style.textAlign,
      }));
    const expected = cols.map((value, index) => ({
      text: value,
      class: `cm-column ${classes[index]}`,
      align: index === 1 ? "right" : "",
    }));

    expect(view.state.doc.toString()).toBe(row.text);
    expect(readColumns()).toEqual(expected);

    handle.append([row]);
    await nextFrame();
    expect(view.state.doc.toString()).toBe(`${row.text}\n${row.text}`);
    expect(readColumns()).toEqual([...expected, ...expected]);

    handle.replace(0, 1, [row]);
    handle.setTail("reply", [row]);
    await nextFrame();
    expect(view.state.doc.toString()).toBe([row.text, row.text, row.text].join("\n"));
    expect(readColumns()).toEqual([...expected, ...expected, ...expected]);
  });

  it("メニューの番号と名前に、桁をつなぐ空白を混ぜない", () => {
    const { view } = mount({
      lines: [{ kind: "menu", text: "1  続ける  実行する", cols: ["1", "続ける", "実行する"] }],
    });

    expect(
      [...view.dom.querySelectorAll(".cm-menu-number, .cm-menu-name")].map((el) => el.textContent),
    ).toEqual(["1", "続ける"]);
    expect(view.state.doc.toString()).toBe("1  続ける  実行する");
  });

  it("途中を書き換えても、範囲の外の行の装飾は残る", async () => {
    const { handle, view } = mount({
      lines: [text("一"), text("二"), text("三"), { kind: "tool", text: "残すコマンド" }],
    });
    handle.replace(1, 2, [text("変更")]);
    await nextFrame();

    expect(lineClasses(view.state, 3)).toEqual(["cm-kind-tool"]);
    expect(view.state.doc.line(4).text).toBe("残すコマンド");
  });
});

describe("バッファのウィンドウのメニューの行", () => {
  it("続く 3 つのメニューの行が 1 つの並びのボタンとして描かれ、カーソルのあるボタンにだけ選んだ印が付き、並びの下にそのボタンの名前と説明が出る。並びの外へ出ると説明の行が消える", () => {
    const { view } = mount({
      lines: [
        text("上の行"),
        { kind: "menu", text: "送る  1 通にまとめて届く", main: true },
        { kind: "menu", text: "下書き  AI は動かない" },
        { kind: "menu", text: "止める  このスレッドだけ", danger: true },
        text("下の行"),
      ],
    });
    const read = () => ({
      rows: [...view.contentDOM.querySelectorAll(".cm-line")].map((line) =>
        [...line.querySelectorAll(".cm-menu-button")].map((button) => button.textContent),
      ),
      cursor: [...view.contentDOM.querySelectorAll(".cm-menu-cursor")].map(
        (button) => button.textContent,
      ),
      description: view.contentDOM.querySelector(".cm-menu-description")?.textContent ?? null,
      selected: [...view.contentDOM.querySelectorAll(".cm-menu-selected")].map(
        (button) => button.textContent,
      ),
      blockCursorHidden: view.scrollDOM.classList.contains("cm-menu-on-cursor"),
    });

    view.dispatch({ selection: { anchor: view.state.doc.line(3).from + 4 } });
    const onSecond = read();
    view.dispatch({
      selection: { anchor: view.state.doc.line(1).from, head: view.state.doc.line(2).to },
    });
    const selecting = read().selected;
    view.dispatch({
      selection: { anchor: view.state.doc.line(1).from, head: view.state.doc.line(2).from },
    });
    const beforeButtons = read().selected;
    view.dispatch({ selection: { anchor: view.state.doc.line(5).from } });

    expect(onSecond).toEqual({
      rows: [[], ["1  送る", "2  下書き", "3  止める"], []],
      cursor: ["2  下書き"],
      description: "下書き: AI は動かない",
      selected: [],
      blockCursorHidden: true,
    });
    expect([selecting, beforeButtons]).toEqual([["1  送る"], []]);
    expect(read()).toEqual({
      rows: [[], ["1  送る", "2  下書き", "3  止める"], []],
      cursor: [],
      description: null,
      selected: [],
      blockCursorHidden: false,
    });
  });

  it("選んだ選択肢のボタンにだけ、選んだ印の枠と名前が付く", () => {
    const { view } = mount({
      lines: [
        text("Q1. どれにしますか"),
        { kind: "menu", text: "A  この選択肢を選ぶ" },
        { kind: "menu", text: "B  ✓ 選んだ (まだ送っていない)", done: true },
      ],
    });

    expect(
      [...view.contentDOM.querySelectorAll(".cm-menu-button")].map((button) => ({
        button: button.className,
        name: button.querySelector(".cm-menu-name")?.className,
      })),
    ).toEqual([
      { button: "cm-menu-button", name: "cm-menu-name" },
      { button: "cm-menu-button cm-menu-button-done", name: "cm-menu-name cm-menu-done" },
    ]);
  });

  it("選んだ印が止める操作と重なると、名前は止める操作の色で枠は選んだ色にならず、主の操作と重なると主の操作の見た目のまま、どれも「✓」の印が付く", () => {
    // cross-product: src/front/buffer/theme.ts:142 (止める操作の名前) と :163 (主の操作の名前) の 2 つの規則の順で、主の操作と止める操作が重なった名前の色が決まる
    const { view } = mount({
      lines: [
        text("上の行"),
        { kind: "menu", text: "選んだ", done: true },
        { kind: "menu", text: "止める", danger: true, done: true },
        { kind: "menu", text: "送る", main: true, done: true },
        { kind: "menu", text: "止めて送る", main: true, danger: true, done: true },
      ],
    });

    expect(
      [...view.contentDOM.querySelectorAll(".cm-menu-button")].map((button) => {
        const name = button.querySelector(".cm-menu-name")!;
        return {
          color: getComputedStyle(name).color,
          buttonDone: button.classList.contains("cm-menu-button-done"),
          nameDone: name.classList.contains("cm-menu-done"),
        };
      }),
    ).toEqual([
      { color: "var(--color-accent)", buttonDone: true, nameDone: true },
      { color: "var(--color-wait)", buttonDone: false, nameDone: true },
      { color: "var(--color-surface)", buttonDone: true, nameDone: true },
      { color: "var(--color-surface)", buttonDone: false, nameDone: true },
    ]);
  });
});

describe("AI の発言の Markdown の表示", () => {
  const ai = (value: string, seq: number, extra: Partial<LineInfo> = {}): LineInfo =>
    text(value, { seq, markdown: true, ...extra });
  const texts = (view: EditorView, selector: string): string[] =>
    [...view.contentDOM.querySelectorAll(selector)].map((el) => el.textContent ?? "");

  it("印の付いた行だけ、記号を隠して強調とコードと見出しを整える", () => {
    const { view } = mount({
      lines: [
        { kind: "speaker", text: "AI" },
        ai("前置き", 1),
        ai("## なぜ止めたか", 1),
        ai("**太字** と `origin/main`", 1),
        text("**あなたの発言** はそのまま"),
      ],
    });

    expect(texts(view, ".cm-file-strong")).toEqual(["太字"]);
    expect(texts(view, ".cm-file-inline-code")).toEqual(["origin/main"]);
    expect(view.contentDOM.querySelector(".cm-file-heading-2")?.textContent).toBe("なぜ止めたか");
    expect(view.contentDOM.textContent).toContain("**あなたの発言** はそのまま");
    expect(view.contentDOM.textContent).not.toContain("**太字**");
    expect(view.state.doc.line(4).text).toBe("**太字** と `origin/main`");
  });

  it("カーソルの行では記号を出す", () => {
    const { view } = mount({ lines: [ai("**太字**", 1), ai("次の行", 1)] });

    expect(view.contentDOM.textContent).toContain("**太字**");
    expect(texts(view, ".cm-file-strong")).toEqual(["**太字**"]);
  });

  it("発言ごとに分けて読み、閉じていないコードの囲みが次の発言へ及ばない", () => {
    const { view } = mount({
      lines: [ai("前置き", 1), ai("```ts", 1), ai("const a = 1;", 1), ai("**次の発言**", 2)],
    });

    expect(texts(view, ".cm-file-code-line")).toEqual(["const a = 1;"]);
    expect(texts(view, ".cm-file-strong")).toEqual(["次の発言"]);
  });

  it("リストは印に置き換え、左の帯の余白を保ったまま字下げする", () => {
    const { view } = mount({
      lines: [{ kind: "speaker", text: "AI" }, ai("前置き", 1), ai("- 項目", 1)],
    });
    const line = view.contentDOM.querySelector<HTMLElement>(".cm-file-block")!;
    const plain = line.previousElementSibling as HTMLElement;

    expect(line.textContent).toBe("•項目");
    expect(line.style.paddingLeft).toContain("var(--line-pad, 0px)");
    expect(getComputedStyle(line).getPropertyValue("--line-pad").trim()).toBe(
      getComputedStyle(plain).paddingLeft,
    );
  });

  describe("表", () => {
    const table = [
      ai("前置き", 1),
      ai("| 列 | 値 |", 1),
      ai("| --- | ---: |", 1),
      ai("| とても長いセル | **1** |", 1),
      ai("| | 空のあと |", 1),
    ];
    const rows = (view: EditorView) =>
      [...view.contentDOM.querySelectorAll(".cm-line")]
        .map((line) => [...line.querySelectorAll<HTMLElement>(".cm-file-table-cell")])
        .filter((cells) => cells.length > 0);
    const styleOf = (cell: HTMLElement) => cell.getAttribute("style") ?? "";
    const widthEm = (cell: HTMLElement) =>
      Number(/--cell-width: *([\d.]+)em/.exec(styleOf(cell))?.[1] ?? Number.NaN);

    it("縦棒と区切りの行を隠し、セルだけを出す", () => {
      const { view } = mount({ lines: table });

      expect(rows(view).map((cells) => cells.map((cell) => cell.textContent))).toEqual([
        ["列", "値"],
        ["とても長いセル", "1"],
        ["", "空のあと"],
      ]);
      expect(view.contentDOM.textContent).not.toContain("|");
      expect(view.contentDOM.textContent).not.toContain("---");
      expect(view.state.doc.line(4).text).toBe("| とても長いセル | **1** |");
    });

    it("同じ列のセルは、いちばん長いセルに合わせた同じ幅で出す", () => {
      const { view } = mount({ lines: table });
      const widths = rows(view).map((cells) => cells.map(widthEm));

      expect(new Set(widths.map((row) => row[0])).size).toBe(1);
      expect(new Set(widths.map((row) => row[1])).size).toBe(1);
      expect(widths[0][0]).toBeGreaterThan(widths[0][1]);
    });

    it("URL のセルは、画面に出る URL の文字の幅で測る", () => {
      const url = "https://example.com/bbbbbbbb";
      const { view } = mount({
        lines: [
          ai("前置き", 1),
          ai("| a | b |", 1),
          ai("| --- | --- |", 1),
          ai(`| <${url}> | x |`, 1),
          ai("| 短 | y |", 1),
        ],
      });
      const [, autolink, short] = rows(view);

      expect(autolink[0].textContent).toBe(url);
      expect(widthEm(short[0])).toBeGreaterThanOrEqual(url.length * 0.6);
    });

    it("ウィンドウより広い表は、短い列の幅を保って、長い列だけを発言の行の内側に収まるまで縮める", async () => {
      const { view } = mount({
        lines: [
          { kind: "speaker", text: "AI" },
          ai("前置き", 1),
          ai("| a | b |", 1),
          ai("| --- | --- |", 1),
          ai(`| 短 | ${"長".repeat(80)} |`, 1),
        ],
      });
      Object.defineProperty(view.contentDOM, "clientWidth", { value: 300, configurable: true });
      await nextFrame();
      await nextFrame();
      const [, body] = rows(view);
      const line = body[0].closest<HTMLElement>(".cm-line") ?? view.contentDOM;
      const style = getComputedStyle(line);
      const size = Number.parseFloat(style.fontSize) || 16;
      const sides = ["marginLeft", "marginRight", "paddingLeft", "paddingRight"] as const;
      const inner = 300 - sides.reduce((sum, side) => sum + Number.parseFloat(style[side]), 0);
      const table = (widthEm(body[0]) + widthEm(body[1])) * size;

      expect(300 - inner).toBeGreaterThan(2 * size);
      expect(widthEm(body[0])).toBeCloseTo(1 + 1.1, 6);
      expect(table).toBeLessThanOrEqual(inner);
      expect(table).toBeGreaterThan(inner - size);
    });

    it("画像だけのセルと、端に画像のあるセルも、枠の中に画像の印を出して列を保つ", () => {
      const { view } = mount({
        lines: [
          ai("前置き", 1),
          ai("| a | b |", 1),
          ai("| --- | --- |", 1),
          ai("| ![図](a.png) | x |", 1),
          ai("| 説明 ![図](a.png) | y |", 1),
        ],
      });
      const [, only, edge] = rows(view);

      expect(only.map((cell) => cell.textContent)).toEqual(["[画像: 図]", "x"]);
      expect(edge.map((cell) => cell.textContent)).toEqual(["説明 [画像: 図]", "y"]);
    });

    it("（US-077）表のセルの画像は、読み込むまで代わりの文を出し、読み込めたらセルの中に出して、高さ 16rem に縮めた幅で列を測り直す", async () => {
      const { view } = mount({
        lines: [
          ai("前置き", 1),
          ai("| 画面 | 説明 |", 1),
          ai("| --- | --- |", 1),
          ai("| ![設定](/tmp/settings.png) | 設定の画面 |", 1),
          ai("| 短 | ![外](https://example.com/x.png) |", 1),
        ],
      });
      const [, before] = rows(view);
      const textWidth = widthEm(before[0]);

      expect(before[0].textContent).toBe("[画像: 設定]");
      expect(
        [...view.contentDOM.querySelectorAll(".cm-md-cell-image > img")].map((cell) =>
          cell.getAttribute("referrerpolicy"),
        ),
      ).toEqual([null, "no-referrer"]);
      expect(view.contentDOM.querySelector(".cm-md-images")).toBeNull();

      const image = before[0].querySelector<HTMLImageElement>("img[src]")!;
      expect(image.getAttribute("src")).toBe(
        `/api/local-images?path=${encodeURIComponent("/tmp/settings.png")}`,
      );
      Object.defineProperty(image, "naturalWidth", { value: 1024 });
      Object.defineProperty(image, "naturalHeight", { value: 512 });
      act(() => {
        fireEvent.load(image);
      });
      await nextFrame();
      const [, loaded, short] = rows(view);

      expect(loaded[0].textContent).toBe("");
      expect(loaded[0].querySelector("img[src]")?.getAttribute("alt")).toBe("設定");
      const lineSize = Number.parseFloat(getComputedStyle(loaded[0].closest(".cm-line")!).fontSize);
      expect(widthEm(loaded[0])).toBeCloseTo(512 / lineSize + 1.1, 6);
      expect(widthEm(short[0])).toBe(widthEm(loaded[0]));
      expect(textWidth).toBeLessThan(widthEm(loaded[0]));
    });

    it("見出しの行のセルは太字にし、区切りの行の寄せを列に当てる", () => {
      const { view } = mount({ lines: table });
      const [head, body] = rows(view);

      expect(head.map((cell) => cell.classList.contains("cm-file-table-head"))).toEqual([
        true,
        true,
      ]);
      expect(body.map((cell) => cell.classList.contains("cm-file-table-head"))).toEqual([
        false,
        false,
      ]);
      expect(body.map((cell) => cell.style.textAlign)).toEqual(["", "right"]);
    });

    it("カーソルの行は、記号を含めたソースのまま出す", () => {
      const { view } = mount({ lines: table, startLine: 3 });

      expect(rows(view)).toHaveLength(2);
      expect(view.contentDOM.textContent).toContain("| とても長いセル | **1** |");
    });
  });

  describe("Mermaid", () => {
    const diagram = ["```mermaid", "graph TD", "A-->B", "```"];

    it("同じテキストをAIの発言に切り替えると図を表示する", async () => {
      const { handle, view } = mount({
        lines: diagram.map((line) => text(line)),
        display: mermaidRenderer.of(async () => "<svg></svg>"),
      });
      expect(view.dom.querySelector(".cm-mermaid")).toBeNull();

      handle.replaceAll(diagram.map((line) => ai(line, 1)));
      await nextFrame();

      expect(view.state.doc.toString()).toBe(diagram.join("\n"));
      expect(view.dom.querySelector(".cm-mermaid svg")).not.toBeNull();
    });

    it("発言の中の閉じた mermaid のブロックの次に図を描き、ほかの発言のフェンスとはつなげない", async () => {
      const codes: string[] = [];
      const { view } = mount({
        lines: [
          ...diagram.map((line) => ai(line, 1)),
          ai("```mermaid", 2),
          ai("graph LR", 2),
          ai("```", 3),
          text("```mermaid"),
          text("graph TD"),
          text("```"),
        ],
        display: mermaidRenderer.of(async (code) => {
          codes.push(code);
          return "<svg></svg>";
        }),
      });
      await nextFrame();

      expect(codes).toEqual(["graph TD\nA-->B"]);
      expect(view.dom.querySelectorAll(".cm-mermaid svg")).toHaveLength(1);
      expect(view.state.doc.lines).toBe(10);
    });

    it("書きかけの発言でフェンスが閉じると図を描く", async () => {
      const codes: string[] = [];
      const { handle, view } = mount({
        lines: [text("先頭")],
        display: mermaidRenderer.of(async (code) => {
          codes.push(code);
          return "<svg></svg>";
        }),
      });
      handle.setTail(
        "reply",
        diagram.slice(0, 3).map((line) => text(line, { markdown: true })),
      );
      await nextFrame();
      expect(view.dom.querySelector(".cm-mermaid")).toBeNull();

      handle.setTail(
        "reply",
        diagram.map((line) => text(line, { markdown: true })),
      );
      await nextFrame();
      expect(codes).toEqual(["graph TD\nA-->B"]);
    });
  });

  it("追記した発言の行も整える", async () => {
    const { handle, view } = mount({ lines: [text("先頭")] });
    handle.append([ai("**届いた**", 3)]);
    await nextFrame();

    expect(texts(view, ".cm-file-strong")).toEqual(["届いた"]);
  });
});

it("発言の追記で成立した節の開閉は、書きかけの確定でも残り、次の発言とは共有しない", async () => {
  const { handle, view } = mount({ lines: [text("最初")] });
  const partial = ["<details>", "<summary>更新</summary>", "内側"];
  const lines = (values: string[], seq?: number) =>
    values.map((value) => text(value, { markdown: true, seq }));
  const shown = () =>
    [...view.contentDOM.querySelectorAll(".cm-line")].map((line) => line.textContent);
  handle.setTail("reply", lines(partial));
  await nextFrame();
  expect(shown()).toEqual(["最初", ...partial]);
  const complete = [...partial, "</details>"];
  handle.setTail("reply", lines(complete));
  await nextFrame();
  expect(shown()).toEqual(["最初", "更新"]);
  fireEvent.click(view.contentDOM.querySelector("button")!);
  handle.setTail("reply", lines([...complete, "追記"]));
  await nextFrame();
  expect(shown()).toEqual(["最初", "更新", "内側", "追記"]);
  handle.append([...lines([...complete, "追記"], 1), ...lines(complete, 2)], ["reply"]);
  await nextFrame();
  expect(shown()).toEqual(["最初", "更新", "内側", "追記", "更新"]);
});

it("選択式の質問は自動番号の後から折りたたみ、選択肢と次の発言を隠さない", () => {
  const { view } = mount({
    lines: [
      { kind: "ask", text: "Q1. <details>", markdown: true, seq: 4 },
      text("<summary>質問</summary>", { markdown: true, seq: 4 }),
      text("中身", { markdown: true, seq: 4 }),
      text("</details>", { markdown: true, seq: 4 }),
      { kind: "menu", text: "はい", seq: 4 },
      text("<details>", { seq: 5, markdown: true }),
      text("</details>", { seq: 6, markdown: true }),
    ],
  });
  expect([...view.contentDOM.querySelectorAll(".cm-line")].map((line) => line.textContent)).toEqual(
    ["Q1. 質問", "1  はい", "<details>", "</details>"],
  );
});

it("読んでいる行が追記で閉じた節の中に入ると見出しへ戻り、行の指定で開き直せる", async () => {
  const source = ["<details>", "<summary>場所</summary>", "読む行"];
  const { view, handle } = mount({
    lines: source.map((value) => text(value, { markdown: true, seq: 1 })),
  });
  handle.jumpTo(2);
  handle.append([text("</details>", { markdown: true, seq: 1 })]);
  await nextFrame();
  expect([cursorLine(view), view.contentDOM.textContent]).toEqual([1, "場所"]);
  handle.jumpTo(2);
  expect([cursorLine(view), view.contentDOM.textContent]).toEqual([2, "場所読む行"]);
});

describe("折りたたみを含む発言の操作", () => {
  const message = (values: string[], seq?: number) =>
    values.map((value) => text(value, { markdown: true, seq }));
  const folded = ["<details>", "<summary>Results</summary>", "one", "</details>"];
  const move = (view: EditorView, ...keys: string[]) => {
    for (const key of keys)
      fireEvent.keyDown(view.contentDOM, key === "Ctrl-v" ? { key: "v", ctrlKey: true } : { key });
  };

  it.each([
    ["v", "2j", "abc\n<details>\n<summary>Results</summary>\none\n</details>\nd"],
    ["V", "2k", "abc\n<details>\n<summary>Results</summary>\none\n</details>\ndef"],
    ["Ctrl-v", "2j", "a\n<\n<\no\n<\nd"],
  ])("%s で %s を押すと見出しを1行に数え、閉じた範囲の原文も選ぶ", (mode, keys, expected) => {
    const { view, handle } = mount({ lines: message(["abc", ...folded, "def", "end"]) });
    view.focus();
    handle.jumpTo(keys === "2k" ? 5 : 0);
    move(view, mode, keys[0], keys[1]);
    const cm = getCM(view)!;
    expect([cm.state.vim?.visualMode, cm.getSelection()]).toEqual([true, expected]);
  });

  it("選択中の上下移動では隠れた行だけを飛ばし、発言者や空行にも止まる", () => {
    const { view, handle } = mount({
      lines: [
        text("前"),
        ...message(folded, 1),
        { kind: "speaker", text: "AI" },
        text(""),
        text("後"),
      ],
    });
    view.focus();
    move(view, "2", "j");
    expect(cursorLine(view)).toBe(7);
    move(view, "v", "ArrowUp");
    expect(cursorLine(view)).toBe(6);
    move(view, "Escape");
    handle.jumpTo(0);
    move(view, "V", "2", "j");
    expect(cursorLine(view)).toBe(5);
    move(view, "Escape");
    handle.jumpTo(7);
    move(view, "Ctrl-v", "2", "k");
    expect(cursorLine(view)).toBe(5);
  });

  it("矩形の選択端が空行のときも、前の行の選択を保つ", () => {
    const { view } = mount({ lines: [text("前"), text(""), text("次"), ...message(folded, 1)] });
    view.focus();
    move(view, "Ctrl-v", "j");
    expect([cursorLine(view), getCM(view)?.getSelection()]).toEqual([1, "前\n"]);
  });

  it("文字選択では短い行を経ても、選択端の元の桁を保つ", () => {
    const { view } = mount({ lines: message(["abcde", "a", "abcde", ...folded]) });
    view.focus();
    move(view, "l", "l", "v", "j", "j");
    expect(getCM(view)?.getSelection()).toBe("cde\na\nabc");
  });

  it.each(["menu", "image"] as const)(
    "閉じた節に隣り合う %s の段を上下移動では1行に数える",
    (kind) => {
      const row = ["A", "B"].map((value) =>
        kind === "menu"
          ? { kind, text: value, group: "actions" }
          : { kind, text: value, seq: 1, image: { url: "/" + value + ".png", alt: value } },
      );
      const { view, handle } = mount({
        lines: [text("前"), ...row, ...message(folded, 2), text("後")],
        display: conversationDisplay("c"),
      });
      view.focus();
      handle.jumpTo(1);
      move(view, "ArrowDown");
      expect(cursorLine(view)).toBe(4);
      move(view, "k");
      expect(cursorLine(view)).toBe(1);
      handle.jumpTo(2);
      move(view, "k");
      expect(cursorLine(view)).toBe(0);
    },
  );

  const searchDetails = (view: EditorView, query = "details") => {
    view.focus();
    move(view, "/");
    const input = view.dom.querySelector<HTMLInputElement>(".cm-vim-panel input")!;
    fireEvent.input(input, { target: { value: query } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
  };

  it("追記で最終行が伸びて同じ語の行も増えたら、検索した行が見え、n で新しい行へ進む", async () => {
    const { view, handle } = mount({ lines: [text("前")], followTail: true });
    handle.setTail("reply", message(folded.slice(0, 3)));
    await nextFrame();
    handle.jumpTo(0);
    searchDetails(view, "one");
    handle.setTail(
      "reply",
      message([...folded.slice(0, 2), "one plus", "</details>", "one", "next one"]),
    );
    await nextFrame();
    const cm = getCM(view)!;
    expect(cm.getCursor()).toEqual({ line: 3, ch: 0 });
    expect(view.contentDOM.querySelector("button")).toHaveAttribute("aria-expanded", "true");
    move(view, "n");
    expect(cm.getCursor()).toEqual({ line: 5, ch: 0 });
  });

  it("補われた行の中に同じ語があっても元の行を選び、解除すると元の桁へ戻る", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message([...folded, "後"]));
    await nextFrame();
    searchDetails(view, "one");
    move(view, "l", "V");
    handle.append(
      message([...folded.slice(0, 2), "someone else", "one", "one more", "</details>", "後"], 2),
      ["reply"],
    );
    await nextFrame();
    const cm = getCM(view)!;
    expect(cm.getSelection()).toBe("one");
    move(view, "Escape");
    expect(cm.getCursor()).toEqual({ line: 4, ch: 1 });
  });

  it("同じ開始タグの別の節を前に補っても開閉は元の見出しに残る", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message(["start", ...folded]));
    await nextFrame();
    fireEvent.click(view.contentDOM.querySelector("button")!);
    const other = ["<details>", "<summary>Other</summary>", "two", "</details>"];
    handle.append(message(["start", ...other, ...folded, "後"], 1), ["reply"]);
    await nextFrame();
    expect(
      [...view.contentDOM.querySelectorAll(".cm-line")].map((line) => line.textContent),
    ).toEqual(["前", "start", "Other", "Results", "one", "後"]);
  });

  it("末尾で検索した本文に閉じタグが追記されたら親だけを開き、次の一致へ進める", async () => {
    const { view, handle } = mount({ lines: [text("前")], followTail: true });
    const prefix = ["<details><summary>Outer</summary>", ...folded.slice(0, 3)];
    handle.setTail("reply", message(prefix));
    await nextFrame();
    handle.jumpTo(0);
    searchDetails(view, "one");
    const complete = [
      ...prefix,
      "</details>",
      "</details>",
      "<details>",
      "hidden",
      "</details>",
      "next one",
      "last",
    ];
    handle.setTail("reply", message(complete));
    await nextFrame();
    const cm = getCM(view)!;
    expect(
      [...view.contentDOM.querySelectorAll(".cm-line")].map((line) => line.textContent),
    ).toEqual(["前", "Outer", "Results", "one", "詳細", "next one", "last"]);
    expect(cm.getCursor()).toEqual({ line: 4, ch: 0 });
    move(view, "n");
    expect(cm.getCursor()).toEqual({ line: 10, ch: 5 });
    move(view, "N");
    expect(cm.getCursor()).toEqual({ line: 4, ch: 0 });
  });

  it("書きかけの見出しの終了タグに一致して節が成立した後も原文の桁から検索する", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message(folded.slice(0, 3)));
    await nextFrame();
    searchDetails(view, "summary");
    move(view, "n");
    handle.append(message(["補完", ...folded, "next summary"], 2), ["reply"]);
    await nextFrame();
    const cm = getCM(view)!;
    expect(cm.getCursor()).toEqual({ line: 3, ch: 9 });
    expect(view.contentDOM.querySelector("button")).toHaveAttribute("aria-expanded", "false");
    move(view, "n");
    expect(cm.getCursor()).toEqual({ line: 6, ch: 5 });
  });

  it("確定時に閉じタグが届くと検索していない逆向きの選択も同じ文字と色で残る", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message(folded.slice(0, 3)));
    await nextFrame();
    handle.jumpTo(3, { column: 2 });
    view.focus();
    move(view, "v", "h");
    handle.append(message(["補完", ...folded.slice(0, 2), "oneplus", "one", "</details>"], 2), [
      "reply",
    ]);
    await nextFrame();
    expect(view.contentDOM.querySelector(".cm-buffer-visual-selection")?.textContent).toBe("ne");
    move(view, "h");
    expect(getCM(view)?.getSelection()).toBe("one");
  });

  it("検索後に別の行へ移った場合は閉じタグが届くと通常どおり見出しに戻る", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    const body = [...folded.slice(0, 3), "one more"];
    handle.setTail("reply", message(body));
    await nextFrame();
    searchDetails(view, "one");
    move(view, "j");
    handle.setTail("reply", message([...body, "</details>"]));
    await nextFrame();
    expect([cursorLine(view), view.contentDOM.textContent]).toEqual([2, "前Results"]);
  });

  it("補完で同じ見出しの節が前に増えても開始タグの検索は元の節から続く", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    const introduction = "前置き".repeat(25);
    handle.setTail("reply", message([introduction, ...folded, "next details"]));
    await nextFrame();
    searchDetails(view);
    const other = [...folded.slice(0, 2), "other", "</details>"];
    handle.append(message([introduction, ...other, ...folded, "next details", "補完"], 1), [
      "reply",
    ]);
    await nextFrame();
    const cm = getCM(view)!;
    expect(cm.getCursor()).toEqual({ line: 7, ch: 9 });
    move(view, "n", "n");
    expect(cm.getCursor()).toEqual({ line: 10, ch: 5 });
  });

  it("補完で行頭に文字も増えたときは、続く行とつながる一致を矩形の両端にする", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    const prefix = ["<details open><summary>Results</summary>"];
    handle.setTail("reply", message([...prefix, "one", "two", "</details>"]));
    await nextFrame();
    handle.jumpTo(3);
    view.focus();
    move(view, "Ctrl-v", "l", "k");
    const cm = getCM(view)!;
    expect(cm.getSelection()).toBe("on\ntw");
    handle.append(message([...prefix, "someone else", "xxone", "xxtwo", "</details>", "後"], 2), [
      "reply",
    ]);
    await nextFrame();
    expect(cm.getSelection()).toBe("on\ntw");
    move(view, "l");
    expect(cm.getSelection()).toBe("one\ntwo");
  });

  it("節を明示的に閉じてから外側の閉じタグが届いても内側を開き直さない", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    const body = ["<details open><summary>Outer</summary>", ...folded];
    handle.setTail("reply", message(body));
    await nextFrame();
    searchDetails(view, "one");
    fireEvent.click(view.contentDOM.querySelector("button")!);
    handle.append(message(["先頭", ...body, "</details>", "後"], 1), ["reply"]);
    await nextFrame();
    expect(view.contentDOM.textContent).toBe("前先頭OuterResults後");
  });

  it("選択の途中で成立した節だけを開き、前から閉じていた内側の節は閉じたままにする", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    const body = [
      "start",
      "<details><summary>Outer</summary>",
      "選んだ行",
      ...folded,
      "</detail",
      "last",
    ];
    handle.setTail("reply", message(body));
    await nextFrame();
    const heading = () => view.contentDOM.querySelector("button")!;
    fireEvent.click(heading());
    fireEvent.click(heading());
    handle.jumpTo(1);
    view.focus();
    move(view, "V", "5", "j");
    expect(getCM(view)?.getSelection()).toBe(body.join("\n"));
    const complete = [...body.slice(0, -2), "</details>", "last"];
    handle.append(message(complete, 1), ["reply"]);
    await nextFrame();
    expect(
      [...view.contentDOM.querySelectorAll("button")].map((button) => [
        button.textContent,
        button.getAttribute("aria-expanded"),
      ]),
    ).toEqual([
      ["Outer", "true"],
      ["Results", "false"],
    ]);
    expect(getCM(view)?.getSelection()).toBe(complete.join("\n"));
    expect(view.contentDOM.textContent).toBe("前startOuter選んだ行Resultslast");
  });

  it("タグ内の一致は見出しを指し、n と N で後続の一致との間を往復できる", () => {
    const { view } = mount({ lines: message(["before", ...folded, "next details"]) });
    searchDetails(view);
    const positions = [cursorLine(view)];
    for (const key of ["n", "n", "N", "N", "N"]) {
      move(view, key);
      positions.push(cursorLine(view));
    }
    expect(positions).toEqual([2, 2, 5, 2, 2, 5]);
  });

  it("更新を挟んでも同じ見出しにあるタグの検索位置から次と前の一致へ進む", async () => {
    const lines = message(["before", ...folded, "next details"], 1);
    const { view, handle } = mount({ lines });
    searchDetails(view);
    const positions = [cursorLine(view)];
    handle.setTail("reply", message(["続き"]));
    await nextFrame();
    move(view, "n");
    positions.push(cursorLine(view));
    handle.replace(0, 0, [text("前の発言")]);
    await nextFrame();
    move(view, "n");
    positions.push(cursorLine(view));
    move(view, "N");
    handle.replaceAll([text("前の発言"), ...lines]);
    await nextFrame();
    move(view, "N");
    positions.push(cursorLine(view));
    handle.append(message(["新着"], 2));
    await nextFrame();
    move(view, "N");
    positions.push(cursorLine(view));
    expect(positions).toEqual([2, 2, 6, 3, 6]);
  });

  it("タグの次の本文で再取得を挟んでも同じ桁の一致を繰り返さない", async () => {
    const lines = message(["前", ...folded, "next details", "last details"], 1);
    const { view, handle } = mount({ lines });
    searchDetails(view);
    move(view, "n", "n");
    expect(cursorLine(view)).toBe(5);
    handle.replaceAll([...lines]);
    await nextFrame();
    move(view, "n");
    expect(cursorLine(view)).toBe(6);
  });

  it("書きかけの終了タグに一致した後で発言が確定しても、nで次の本文に進める", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    const reply = (seq?: number): LineInfo[] => [
      { kind: "speaker", text: "AI", seq },
      ...message([...folded, "next details"], seq),
    ];
    handle.setTail("reply", reply());
    await nextFrame();
    searchDetails(view);
    move(view, "n");
    expect(cursorLine(view)).toBe(3);
    handle.append(reply(1), ["reply"]);
    handle.setTail("reply", reply());
    await nextFrame();
    move(view, "n");
    expect(cursorLine(view)).toBe(6);
  });

  it("発言の先頭と末尾近くに行が補われても、検索した終了タグから次の一致に進む", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    const body = [...folded, "続き", "next details"];
    handle.setTail("reply", message(body));
    await nextFrame();
    searchDetails(view);
    move(view, "n");
    handle.append(message(["補完", ...folded, "続き", "追加", "next details"], 2), ["reply"]);
    await nextFrame();
    const cm = getCM(view)!;
    expect(cm.getCursor()).toEqual({ line: 3, ch: 9 });
    move(view, "n");
    expect(cm.getCursor()).toEqual({ line: 8, ch: 5 });
  });

  it("見出しの途中に文字が補われても検索した summary の終了タグを繰り返さない", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    const body = [...folded, "next summary"];
    handle.setTail("reply", message(body));
    await nextFrame();
    searchDetails(view, "summary");
    move(view, "n");
    handle.append(
      message(
        body.map((row) => row.replace("Results", "New Results")),
        2,
      ),
      ["reply"],
    );
    await nextFrame();
    move(view, "n");
    expect(getCM(view)?.getCursor()).toEqual({ line: 5, ch: 5 });
  });

  it("検索した本文より前の行と文字が補われても同じ発言の同じ一致を指す", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message([...folded, "next one"]));
    await nextFrame();
    searchDetails(view, "one");
    const [start, heading, body, end] = folded;
    handle.append(message(["one", start, heading, "追記" + body, end, "next one"], 2), ["reply"]);
    await nextFrame();
    const cm = getCM(view)!;
    expect(cm.getCursor()).toEqual({ line: 4, ch: 2 });
    expect(view.contentDOM.querySelector("button")).toHaveAttribute("aria-expanded", "true");
    move(view, "n");
    expect(cm.getCursor()).toEqual({ line: 6, ch: 5 });
  });

  it("同じ語が繰り返されても確定した見出しの逆向きの選択を同じ文字に置く", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    const reply = (title: string, seq?: number) =>
      message(["<details>", `<summary>${title}</summary>`, "one", "</details>"], seq);
    handle.setTail("reply", reply("one two one"));
    await nextFrame();
    searchDetails(view, "one");
    move(view, "n", "l", "l", "v", "h");
    handle.append(reply("one two extra one", 2), ["reply"]);
    await nextFrame();
    const cm = getCM(view)!;
    expect([cm.getCursor(), cm.getSelection()]).toEqual([{ line: 2, ch: 24 }, "ne"]);
    expect(view.contentDOM.querySelector(".cm-buffer-visual-selection")?.textContent).toBe("ne");
    move(view, "h");
    expect(cm.getSelection()).toBe("one");
  });

  it("確定時に選んだ文字の間に別の文字が入ると、その文字を含めず選択を解く", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message(["abc", "def"]));
    await nextFrame();
    handle.jumpTo(1);
    view.focus();
    move(view, "v", "j");
    const cm = getCM(view)!;
    expect(cm.getSelection()).toBe("abc\nd");
    handle.append(message(["abc追加", "def"], 2), ["reply"]);
    await nextFrame();
    expect([cm.state.vim?.visualMode, cm.getSelection()]).toEqual([false, ""]);
  });

  it("矩形より前の桁と行が補われても同じ文字を保ち、上端から伸ばせる", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message([...folded, "abc", "def", "ghi"]));
    await nextFrame();
    handle.jumpTo(7);
    view.focus();
    move(view, "Ctrl-v", "l", "k");
    const cm = getCM(view)!;
    expect(cm.getSelection()).toBe("de\ngh");
    handle.append(message([...folded, "補完", "00abc", "00def", "00ghi"], 2), ["reply"]);
    await nextFrame();
    expect(cm.getSelection()).toBe("de\ngh");
    move(view, "k");
    expect(cm.getSelection()).toBe("ab\nde\ngh");
  });

  it("行選択の手前で本文を補っても、解除すると選んでいた文字に戻る", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message(["abc", "def"]));
    await nextFrame();
    handle.jumpTo(1, { column: 1 });
    view.focus();
    move(view, "V");
    handle.append(message(["補完", "追加abc", "def"], 2), ["reply"]);
    await nextFrame();
    const cm = getCM(view)!;
    expect(cm.getSelection()).toBe("追加abc");
    move(view, "Escape");
    expect(cm.getCursor()).toEqual({ line: 2, ch: 3 });
  });

  it("書きかけの見出しの検索位置は札が消えても同じ発言に残り、次と前の一致に進める", async () => {
    const { view, handle } = mount({ lines: [text("前")], followTail: true });
    const body = [...folded, "next Results", "end"];
    handle.setTail("reply", [{ kind: "speaker", text: "AI" }, ...message(body)]);
    await nextFrame();
    handle.jumpTo(0);
    searchDetails(view, "sult");
    const cm = getCM(view)!;
    expect(cm.getCursor()).toEqual({ line: 3, ch: 11 });
    handle.replace(0, 0, [text("追加1"), text("追加2")]);
    handle.append(message(body, 2), ["reply"]);
    handle.setTail("reply", message(body));
    handle.append(message(body, 3), ["reply"]);
    await nextFrame();
    expect(cm.getCursor()).toEqual({ line: 4, ch: 11 });
    move(view, "n");
    expect(cm.getCursor()).toEqual({ line: 7, ch: 7 });
    move(view, "N");
    expect(cm.getCursor()).toEqual({ line: 4, ch: 11 });
  });

  it("本文の逆向きの文字選択と選択色は追記と確定をまたいで残り、別の行も選び直せる", async () => {
    const { view, handle } = mount({ lines: [text("依頼")], followTail: true });
    const body = [...folded, "続き"];
    handle.setTail("reply", [{ kind: "speaker", text: "AI" }, ...message(body)]);
    await nextFrame();
    handle.jumpTo(0);
    searchDetails(view, "one");
    const cm = getCM(view)!;
    const selected = () => [
      cm.getSelection(),
      view.contentDOM.querySelector(".cm-buffer-visual-selection")?.textContent,
    ];
    move(view, "l", "l", "v", "h");
    handle.setTail("reply", [{ kind: "speaker", text: "AI" }, ...message([...body, "追加"])]);
    await nextFrame();
    expect(selected()).toEqual(["ne", "ne"]);
    handle.append(message([...body, "追加"], 2), ["reply"]);
    await nextFrame();
    expect(selected()).toEqual(["ne", "ne"]);
    move(view, "h");
    expect(selected()).toEqual(["one", "one"]);
    move(view, "Escape", "g", "g", "v", "l");
    expect(selected()).toEqual(["依頼", "依頼"]);
  });

  it("書きかけの末尾で選んだ行は同じ行への追記も含めて確定後まで残る", async () => {
    const { view, handle } = mount({ lines: [text("前")], followTail: true });
    handle.setTail("reply", message([...folded, "続き"]));
    await nextFrame();
    view.focus();
    move(view, "V");
    const body = [...folded, "続きです", "最後"];
    handle.setTail("reply", message(body));
    await nextFrame();
    expect(getCM(view)?.getSelection()).toBe("続きです");
    handle.append(message(body, 2), ["reply"]);
    await nextFrame();
    move(view, "j");
    expect(getCM(view)?.getSelection()).toBe("続きです\n最後");
  });

  it("確定前に選んだ矩形は全行が移り、そのまま選択を伸ばせる", async () => {
    const { view, handle } = mount({ lines: [text("前")], followTail: true });
    const body = [...folded, "abc", "def", "ghi"];
    handle.setTail("reply", message(body));
    await nextFrame();
    view.focus();
    move(view, "Ctrl-v", "l", "k");
    handle.append([{ kind: "speaker", text: "AI" }, ...message(body, 2)], ["reply"]);
    await nextFrame();
    expect(getCM(view)?.getSelection()).toBe("de\ngh");
    move(view, "k");
    expect(getCM(view)?.getSelection()).toBe("ab\nde\ngh");
  });

  it("見出しの行を逆向きに選んで確定しても、選択を解くと元の桁に戻る", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    const body = [...folded, "after"];
    handle.setTail("reply", message(body));
    await nextFrame();
    handle.jumpTo(5, { column: 2 });
    view.focus();
    move(view, "V", "k");
    handle.append(message(body, 2), ["reply"]);
    await nextFrame();
    move(view, "Escape");
    expect(getCM(view)?.getCursor()).toEqual({ line: 2, ch: 11 });
  });

  it("書きかけが取り消されると、同じ内容の次の発言には選択を移さない", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message(folded));
    await nextFrame();
    handle.jumpTo(1);
    view.focus();
    move(view, "v", "l");
    expect(getCM(view)?.getSelection()).toBe("Re");
    handle.append([], ["reply"]);
    handle.setTail("reply", message(folded));
    await nextFrame();
    expect([getCM(view)?.state.vim?.visualMode, getCM(view)?.getSelection()]).toEqual([false, ""]);
  });

  it("単語はタグを飛ばし、見出しの右端で行頭に戻らない", () => {
    const { view } = mount({ lines: message(["before", ...folded, "after"]) });
    view.focus();
    const pos = () => getCM(view)!.getCursor();
    move(view, "w", "$", "l");
    expect(pos()).toEqual({ line: 2, ch: 15 });
    move(view, "w");
    expect(pos()).toEqual({ line: 5, ch: 0 });
    move(view, "b");
    expect(pos()).toEqual({ line: 2, ch: 9 });
  });

  it("見出しの先頭で左へ移動しても文字選択に開始タグが入らない", () => {
    const { view, handle } = mount({ lines: message(["before", ...folded, "after"]) });
    view.focus();
    handle.jumpTo(1);
    move(view, "v");
    const selections = ["h", "ArrowLeft", "0", "^"].map((key) => {
      move(view, key);
      return getCM(view)?.getSelection();
    });
    expect(selections).toEqual(["R", "R", "R", "R"]);
  });

  it.each(["c", "😀"])(
    "通常の行末の %s から改行へ伸ばした選択は左へ1文字戻っても末尾の文字を含む",
    (last) => {
      const { view } = mount({ lines: [text("ab" + last), text("次")] });
      view.focus();
      move(view, "$", "v", "h", "o", "l", "h");
      expect(getCM(view)?.getSelection()).toBe("b" + last);
    },
  );

  it("e で見出しの絵文字に進み、もう一度押すと閉じた本文を飛ばして次の単語末に進む", () => {
    const { view } = mount({
      lines: message(["<details><summary>ab😀</summary>", "hidden", "</details>", "next"]),
    });
    view.focus();
    const cm = getCM(view)!;
    move(view, "e", "e");
    expect(cm.getCursor()).toEqual({ line: 0, ch: 20 });
    move(view, "e");
    expect(cm.getCursor()).toEqual({ line: 3, ch: 3 });
    move(view, "g", "g", "0", "3", "e");
    expect(cm.getCursor()).toEqual({ line: 3, ch: 3 });
  });

  it("w は結合濁点に止まらず、記号の先頭と次の単語の先頭に順に進む", () => {
    const { view } = mount({ lines: [text("abが! next")] });
    view.focus();
    const cm = getCM(view)!;
    move(view, "l", "l", "w");
    expect(cm.getCursor()).toEqual({ line: 0, ch: 4 });
    move(view, "w");
    expect(cm.getCursor()).toEqual({ line: 0, ch: 6 });
  });

  it("絵文字で終わる単語まで選んでも、続く空白は含めない", () => {
    const { view } = mount({ lines: [text("ab😀 more")] });
    view.focus();
    move(view, "v", "E");
    expect(getCM(view)?.getSelection()).toBe("ab😀");
  });

  it("通常行で単語の末尾の絵文字まで選んでから Esc と v で同じ文字を選べる", () => {
    const { view } = mount({ lines: [text("ab😀"), text("次")] });
    view.focus();
    move(view, "l", "v", "e", "Escape", "v");
    expect(getCM(view)?.getSelection()).toBe("😀");
  });

  it("通常行の末尾の結合文字に移り、左へ1文字戻ると直前の文字を選べる", () => {
    const { view } = mount({ lines: [text("abが"), text("次")] });
    view.focus();
    move(view, "$", "h", "v");
    expect(getCM(view)?.getSelection()).toBe("b");
  });

  it("同じ行の見出しで最後の絵文字に止まり、選択には絵文字の両方の単位が入る", () => {
    const { view } = mount({
      lines: message(["<details><summary>a😀b🧸</summary>", "中", "</details>"]),
    });
    view.focus();
    const cm = getCM(view)!;
    move(view, "$");
    expect(cm.getCursor()).toEqual({ line: 0, ch: 22 });
    move(view, "l", "v", "0");
    expect(cm.getSelection()).toBe("a😀b🧸");
    move(view, "Escape", "0", "v", "l");
    expect(cm.getSelection()).toBe("a😀");
    move(view, "E");
    expect(cm.getSelection()).toBe("a😀b🧸");
  });

  it("同じ行の見出しで E を使うと、末尾の結合文字の先頭に止まる", () => {
    const { view } = mount({
      lines: message(["<details><summary>abが</summary>", "中", "</details>"]),
    });
    view.focus();
    move(view, "E");
    expect(getCM(view)?.getCursor()).toEqual({ line: 0, ch: 20 });
  });

  it("長い行から上下に選択を伸ばすと、見出し末尾の絵文字を含み両端の間の原文を保つ", () => {
    const { view, handle } = mount({
      lines: message([
        "abcdef",
        "<details>",
        "<summary>ab😀</summary>",
        "本文",
        "</details>",
        "abcdef",
      ]),
    });
    view.focus();
    move(view, "4", "l", "v", "j");
    expect(getCM(view)?.getSelection()).toBe("ef\n<details>\n<summary>ab😀");
    move(view, "Escape");
    handle.jumpTo(5, { column: 4 });
    move(view, "v", "k");
    expect(getCM(view)?.getSelection()).toBe("😀</summary>\n本文\n</details>\nabcde");
  });

  it("回数付きの $ は閉じた節の見出しを1行と数えて次の表示行の末尾に進む", () => {
    const { view } = mount({ lines: message(["前", ...folded, "after"]) });
    view.focus();
    move(view, "2", "$");
    expect(getCM(view)?.getCursor()).toEqual({ line: 2, ch: 15 });
    move(view, "0", "v", "2", "$");
    expect(getCM(view)?.getSelection()).toBe("Results</summary>\none\n</details>\nafter");
  });

  it("別行の見出しに付けた印は開閉後も残り、閉じた本文の印だけが隠れる", () => {
    const { view } = mount({
      lines: message(["前", ...folded, "後"]),
      marks: {
        read: () =>
          new Map([
            [2, "?"],
            [3, "!"],
          ]),
        subscribe: () => () => {},
      },
    });
    const marks = () =>
      [...view.dom.querySelectorAll(".cm-gutters .cm-gutterElement span")].map(
        (el) => el.textContent,
      );
    expect(marks()).toEqual(["?"]);
    fireEvent.click(view.contentDOM.querySelector("button")!);
    expect(marks()).toEqual(["?", "!"]);
  });

  it.each([
    ["append", false, 2],
    ["setTail", true, 3],
  ] as const)("%s は末尾の節の最後の表示行から次の追記に追従する", async (kind, open, last) => {
    const { view, handle } = mount({ lines: [text("前")], followTail: true });
    const body = message([open ? "<details open>" : "<details>", ...folded.slice(1)], 2);
    if (kind === "append") handle.append(body);
    else handle.setTail("reply", body);
    await nextFrame();
    expect(cursorLine(view)).toBe(last);
    if (kind === "append") handle.append([text("次")]);
    else handle.setTail("reply", [...body, text("次")]);
    await nextFrame();
    expect(cursorLine(view)).toBe(5);
  });

  it("開いた節の末尾で空行と終了タグを飛ばし、次の書きかけにも追従する", async () => {
    const { view, handle } = mount({ lines: [text("前")], followTail: true });
    handle.append(message(["<details open>", "本文", "", "</details>", "  "], 1));
    await nextFrame();
    expect(cursorLine(view)).toBe(2);
    handle.setTail("reply", message([...folded, ""]));
    await nextFrame();
    expect(cursorLine(view)).toBe(7);
    handle.setTail("reply", message([...folded, "", "続き"]));
    await nextFrame();
    expect(cursorLine(view)).toBe(11);
  });

  it("同じ発言の再取得と追記が重なっても、閉じた節の後の空行で追従が止まらない", async () => {
    const rows = message([...folded, ""], 1);
    const { view, handle } = mount({ lines: [text("前")], followTail: true });
    handle.append(rows);
    await nextFrame();
    handle.replaceAll([text("前"), ...rows]);
    handle.append([text("次")]);
    await nextFrame();
    expect(cursorLine(view)).toBe(6);
  });

  it("前方の行の置換と新着が同じ描画に入っても、閉じた末尾から追従する", async () => {
    const { view, handle } = mount({ lines: [text("前")], followTail: true });
    handle.append(message(folded, 1));
    await nextFrame();
    handle.replace(0, 1, [text("変更")]);
    handle.append([text("続き")]);
    await nextFrame();
    expect(cursorLine(view)).toBe(5);
  });

  it("書きかけを別の本文で置き換えたときは、同じ見出しでも初期値に戻す", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message(folded));
    await nextFrame();
    fireEvent.click(view.contentDOM.querySelector("button")!);
    handle.append(
      message(
        folded.map((line) => (line === "one" ? "別の回答" : line)),
        1,
      ),
      ["reply"],
    );
    await nextFrame();
    expect(view.contentDOM.querySelector("button")).toHaveAttribute("aria-expanded", "false");
  });

  it("同じ描画までに連続して確定しても開閉は操作した発言だけに残る", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message(folded));
    await nextFrame();
    fireEvent.click(view.contentDOM.querySelector("button")!);
    handle.append(message(folded, 2), ["reply"]);
    handle.setTail("reply", message(folded));
    handle.append(message(folded, 3), ["reply"]);
    await nextFrame();
    expect(
      [...view.contentDOM.querySelectorAll("button")].map((el) => el.getAttribute("aria-expanded")),
    ).toEqual(["true", "false"]);
  });

  it("確定と前方の行の追加と次の発言が重なっても、開いた節は確定した発言だけに残る", async () => {
    const { view, handle } = mount({ lines: [text("前")] });
    handle.setTail("reply", message(folded));
    await nextFrame();
    fireEvent.click(view.contentDOM.querySelector("button")!);
    handle.replace(0, 0, [text("追加")]);
    handle.append(message(folded, 2), ["reply"]);
    handle.setTail("reply", message(folded));
    await nextFrame();
    expect(
      [...view.contentDOM.querySelectorAll("button")].map((el) => el.getAttribute("aria-expanded")),
    ).toEqual(["true", "false"]);
  });
});
