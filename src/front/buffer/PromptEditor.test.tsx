import { StrictMode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { EditorView } from "@codemirror/view";
import { getCM } from "@replit/codemirror-vim";
import { Layout } from "./Layout";
import { Frame } from "./Frame";
import { Buffer } from "./Buffer";
import { BufferController, type PromptSpec } from "./controller";
import type { ClipboardPort } from "./clipboard";
import { createBrowserController } from "../lib/browser";
import type { KeymapEntry } from "./keymap/registry";
import type { CompletionAnswer, CompletionItem } from "./completion-window";
function mount(text: string, extra: Partial<PromptSpec> = {}) {
  const controller = new BufferController();
  const submit = vi.fn();
  const close = vi.fn();
  controller.openPrompt({
    label: "指示",
    target: "会話",
    verb: "送る",
    initialText: text,
    submit,
    close,
    ...extra,
  });
  const result = render(
    <StrictMode>
      <Layout controller={controller} main={<div>会話</div>} />
    </StrictMode>,
  );
  const editor = result.container.querySelector<HTMLElement>(".cm-editor")!;
  const view = EditorView.findFromDOM(editor)!;
  return { controller, submit, close, view };
}
function type(view: EditorView, text: string) {
  act(() => {
    const at = view.state.selection.main.head;
    view.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length } });
  });
}
async function loadKeys(controller: BufferController, entries: KeymapEntry[]) {
  controller.options.keymap = {
    load: async () => ({ version: 1, entries }),
    save: vi.fn(),
    subscribe: () => () => {},
  };
  await act(async () => {
    onTestFinished(controller.start());
  });
}
function commandCompletion(label: string): NonNullable<PromptSpec["completion"]> {
  return {
    sources: [
      {
        char: "/",
        anywhere: false,
        name: "スキル",
        query: () => ({ kind: "items", items: [{ insert: label, label, description: "" }] }),
      },
    ],
    subscribe: () => () => {},
  };
}
function key(view: EditorView, key: string, ctrlKey = false, extra = {}) {
  act(() => {
    fireEvent.keyDown(view.contentDOM, { key, ctrlKey, ...extra });
  });
}

describe("入力欄", () => {
  it.each([
    ["Escape", false],
    ["[", true],
  ])("Insert から %s で Normal、Normal の Esc で閉じて書きかけを渡す", (escape, ctrl) => {
    const { view, controller, close } = mount("書きかけ");
    expect(getCM(view)?.state.vim?.insertMode).toBe(true);
    expect(view.state.selection.main.head).toBe(4);
    key(view, escape, ctrl);
    expect(getCM(view)?.state.vim?.insertMode).toBe(false);
    key(view, escape, ctrl);
    expect(controller.snapshot().prompt).toBeNull();
    expect(close.mock.calls).toEqual([["書きかけ"]]);
  });
  it("Normal の Enter で送る処理を呼び、Insert の Enter では改行する", async () => {
    const { view, submit, controller } = mount("本文");
    key(view, "Enter");
    expect(view.state.doc.toString()).toBe("本文\n");
    expect(submit.mock.calls).toEqual([]);
    key(view, "Escape");
    key(view, "Enter");
    await act(async () => {});
    expect(submit.mock.calls).toEqual([["本文\n"]]);
    expect(controller.snapshot().prompt).toBeNull();
  });
  it("空白だけなら欄を保ち、エラーを知らせる", async () => {
    const { view, submit, controller } = mount("  ");
    key(view, "Escape");
    key(view, "Enter");
    await act(async () => {});
    expect(screen.getByRole("alert").textContent).toBe("! 内容が空です。書いてから送ってください");
    expect(controller.snapshot().prompt?.label).toBe("指示");
    expect(submit.mock.calls).toEqual([]);
  });
  it("送信に失敗しても本文を残し、IME の Enter では送らない", async () => {
    const submit = vi.fn(async () => {
      throw new Error("送信できません");
    });
    const { view, controller } = mount("残す本文", { submit });
    key(view, "Escape");
    key(view, "Enter", false, { isComposing: true });
    expect(submit.mock.calls).toEqual([]);
    key(view, "Enter");
    await act(async () => {});
    expect(view.state.doc.toString()).toBe("残す本文");
    expect(controller.snapshot().prompt?.label).toBe("指示");
    expect(screen.getByRole("alert").textContent).toBe("! 送信できません");
  });
});

describe("すぐ送るキー", () => {
  it.each([
    { name: "Insert の Ctrl+Enter", normal: false, alt: false, interrupt: true },
    { name: "Normal の Ctrl+Enter", normal: true, alt: false, interrupt: true },
    { name: "Insert の Alt+Enter", normal: false, alt: true, interrupt: true },
    { name: "すぐ送る処理が無い欄の Ctrl+Enter", normal: false, alt: false, interrupt: false },
  ])("$name で、すぐ送る処理か送る処理を呼び、欄を閉じる", async ({ normal, alt, interrupt }) => {
    const quick = vi.fn();
    const { view, submit, controller } = mount("本文", interrupt ? { interrupt: quick } : {});
    if (normal) key(view, "Escape");
    key(view, "Enter", !alt, { altKey: alt });
    await act(async () => {});
    expect({
      quick: quick.mock.calls,
      submit: submit.mock.calls,
      prompt: controller.snapshot().prompt,
      mode: controller.snapshot().mode,
    }).toEqual({
      quick: interrupt ? [["本文"]] : [],
      submit: interrupt ? [] : [["本文"]],
      prompt: null,
      mode: "NORMAL",
    });
  });
});

describe("前と次の項目", () => {
  // cross-product: src/front/buffer/PromptEditor.tsx:372 が矢印と行の位置を同じ条件で読む
  it.each([
    { name: "先頭の行の ↑", text: "一行目\n二行目", line: 1, arrow: "ArrowUp", called: "prev" },
    { name: "末尾の行の ↓", text: "一行目\n二行目", line: 2, arrow: "ArrowDown", called: "next" },
    { name: "2 行目の ↑", text: "一行目\n二行目", line: 2, arrow: "ArrowUp", called: null },
    { name: "1 行目の ↓", text: "一行目\n二行目", line: 1, arrow: "ArrowDown", called: null },
  ])("$name は、開いた機能の処理を呼ぶか、カーソルを動かす", ({ text, line, arrow, called }) => {
    const prev = vi.fn();
    const next = vi.fn();
    const { view } = mount(text, { prev, next });
    act(() => view.dispatch({ selection: { anchor: view.state.doc.line(line).from + 1 } }));
    key(view, arrow);
    expect({
      prev: prev.mock.calls.length,
      next: next.mock.calls.length,
      line: view.state.doc.lineAt(view.state.selection.main.head).number,
    }).toEqual({
      prev: called === "prev" ? 1 : 0,
      next: called === "next" ? 1 : 0,
      line: called ? line : line === 1 ? 2 : 1,
    });
  });
  it("ビジュアルモードの先頭の行の ↑ は、前の項目の処理を呼ばずに選択を保つ", () => {
    const prev = vi.fn();
    const { view } = mount("一行目", { prev });
    key(view, "Escape");
    key(view, "v");
    key(view, "ArrowUp");
    expect({
      prev: prev.mock.calls.length,
      visual: getCM(view)?.state.vim?.visualMode,
      text: view.state.doc.toString(),
    }).toEqual({ prev: 0, visual: true, text: "一行目" });
  });
  it("前の項目へ移れなかったときは、理由をエラーのお知らせに出す", async () => {
    const { view } = mount("本文", {
      prev: async () => {
        throw new Error("書きかけを保存できませんでした");
      },
    });
    key(view, "ArrowUp");
    expect((await screen.findByRole("alert")).textContent).toBe("! 書きかけを保存できませんでした");
  });
  it("項目を移ると、モードを変えずに本文と欄の名前を差し替え、カーソルを末尾に置く", () => {
    const controller = new BufferController();
    controller.openPrompt({
      label: "指示",
      target: "会話",
      verb: "送る",
      initialText: "書きかけ",
      submit: vi.fn(),
      close: vi.fn(),
      prev: () => controller.showPromptItem({ label: "前の項目", prev: undefined }, "前の本文"),
    });
    render(<Layout controller={controller} main={<div>会話</div>} />);
    const view = EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
    key(view, "Escape");
    key(view, "ArrowUp");
    expect({
      text: view.state.doc.toString(),
      head: view.state.selection.main.head,
      mode: controller.snapshot().mode,
      label: screen.getByRole("textbox", { name: "前の項目" }) === view.contentDOM,
      prev: controller.snapshot().prompt?.prev,
    }).toEqual({ text: "前の本文", head: 3, mode: "NORMAL", label: true, prev: undefined });
  });
});

describe("入力欄の名前", () => {
  it("本文を変えずに欄の名前だけが変わっても、入力欄の名前を新しい名前にする", async () => {
    const { view, controller } = mount("本文");
    act(() => controller.patchPrompt({ label: "預けた指示を直す (2 / 3 件目)" }));
    await act(async () => {});
    expect(screen.getByRole("textbox", { name: "預けた指示を直す (2 / 3 件目)" })).toBe(
      view.contentDOM,
    );
  });
});

describe("入力欄のヒント", () => {
  const hint = () => screen.getByText(/^(Esc Normal|Enter )/).textContent;
  it.each([
    {
      name: "Insert",
      normal: false,
      extra: { interrupt: vi.fn(), interruptVerb: "AI を止めてすぐ送る" },
      text: "Esc Normal へ　Ctrl+Enter AI を止めてすぐ送る",
    },
    {
      name: "Normal",
      normal: true,
      extra: { interrupt: vi.fn(), interruptVerb: "AI を止めてすぐ送る" },
      text: "Enter 送る　Ctrl+Enter AI を止めてすぐ送る　Esc 閉じる (書きかけは残る)",
    },
    {
      name: "Esc の説明と前の項目の説明を渡した Normal",
      normal: true,
      extra: { escHint: "閉じる (直した内容は残る)", prevHint: "前の指示へ" },
      text: "Enter 送る　Esc 閉じる (直した内容は残る)　↑ 前の指示へ",
    },
    {
      name: "前の項目の説明を渡した Insert",
      normal: false,
      extra: { prevHint: "届く前の指示を直す" },
      text: "Esc Normal へ　Ctrl+Enter 送る　↑ 届く前の指示を直す",
    },
    {
      name: "すぐ送る処理を渡した、改行を入れない欄の Insert",
      normal: false,
      extra: { singleLine: true, interrupt: vi.fn(), interruptVerb: "すぐ登録する" },
      text: "Esc Normal へ　Enter 送る　Ctrl+Enter すぐ登録する",
    },
    {
      name: "補完のウィンドウを渡した Insert",
      normal: false,
      extra: {
        completion: {
          sources: [
            {
              char: "/",
              anywhere: false,
              name: "スキル",
              query: () => ({ kind: "items", items: [] }),
            },
            {
              char: "@",
              anywhere: true,
              name: "ファイル",
              query: () => ({ kind: "items", items: [] }),
            },
          ],
          subscribe: () => () => {},
        } satisfies PromptSpec["completion"],
      },
      text: "Esc Normal へ　Ctrl+Enter 送る　/ スキル　@ ファイル",
    },
  ])("$name の下の段に、渡した動詞と説明を出す", ({ normal, extra, text }) => {
    const { view } = mount("本文", extra);
    if (normal) key(view, "Escape");
    expect(hint()).toBe(text);
  });
});

describe("補完のウィンドウ", () => {
  const items = (...labels: string[]): CompletionItem[] =>
    labels.map((label) => ({ insert: label, label, description: `${label} の説明\n2 行目` }));
  const skills = (
    answer: (term: string) => CompletionAnswer,
  ): NonNullable<PromptSpec["completion"]> => ({
    sources: [
      { char: "/", anywhere: false, name: "スキル", query: answer },
      { char: "@", anywhere: true, name: "ファイル", query: () => ({ kind: "items", items: [] }) },
    ],
    subscribe: () => () => {},
  });
  const shown = () => {
    const window = screen.queryByLabelText("補完の候補");
    if (!window) return null;
    const list = within(window).queryByRole("listbox");
    if (!list) return window.textContent;
    return within(list)
      .getAllByRole("option")
      .map(
        (option) =>
          `${option.getAttribute("aria-selected") === "true" ? ">" : " "}${option.firstElementChild?.textContent}`,
      );
  };
  it("すぐ送るキーが / ならスキルを案内せず、複数行の送信キー @ は補完の開始文字として残す", async () => {
    const interrupt = vi.fn();
    const { controller, view } = mount("本文", {
      interrupt,
      interruptVerb: "すぐ送る",
      completion: skills(() => ({ kind: "items", items: [] })),
    });
    await loadKeys(controller, [
      { context: "prompt", keys: "<C-CR>", to: null },
      { context: "prompt", keys: "<A-CR>", to: null },
      { context: "prompt", keys: "/", to: { action: "prompt.interrupt" } },
      { context: "prompt", keys: "@", to: { action: "prompt.submit" } },
    ]);

    expect(screen.getByText(/^Esc Normal/).textContent).toBe(
      "Esc Normal へ　/ すぐ送る　@ ファイル",
    );
    await act(async () => key(view, "/"));
    expect(interrupt.mock.calls).toEqual([["本文"]]);
  });

  it("項目移動の @ は移動先があって末尾行にいる間だけ、補完の開始文字から外す", async () => {
    const next = vi.fn();
    const { controller, view } = mount("", {
      next,
      completion: skills(() => ({ kind: "items", items: [] })),
    });
    await loadKeys(controller, [
      { context: "prompt", keys: "/", to: { action: "prompt.prev" } },
      { context: "prompt", keys: "@", to: { action: "prompt.next" } },
    ]);
    type(view, "a\nb");
    const hint = () => screen.getByText(/^Esc Normal/).textContent;
    expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　/ スキル");
    key(view, "@");
    expect(next.mock.calls).toEqual([["a\nb"]]);
    act(() => view.dispatch({ selection: { anchor: 0 } }));
    expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　/ スキル　@ ファイル");
  });

  it("候補の決定に @ を使う間だけファイルの案内を外す", async () => {
    const { controller, view } = mount("", {
      completion: skills(() => ({ kind: "items", items: items("/dev") })),
    });
    await loadKeys(controller, [
      { context: "prompt-completion", keys: "@", to: { action: "prompt.completion.accept" } },
    ]);
    const hint = () => screen.getByText(/^Esc Normal/).textContent;
    type(view, "/");
    expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　/ スキル");
    key(view, "@");
    expect(view.state.doc.toString()).toBe("/dev ");
    expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　/ スキル　@ ファイル");
  });

  it.each(["Enter", "Tab"])(
    "書き出しの語を打つと先頭の行が選ばれ、Ctrl+n と ↓ で次、Ctrl+p と ↑ で前へ端を回って移り、%s で語を候補と空白 1 つに置き換える",
    (accept) => {
      const prev = vi.fn();
      const { view } = mount("", {
        prev,
        completion: skills((term) => ({
          kind: "items",
          items: items("/dev-a", "/dev-b", "/dev-c").filter(({ label }) =>
            label.startsWith(`/${term}`),
          ),
        })),
      });
      type(view, "/de");
      const steps = [shown()];
      for (const [name, ctrl] of [
        ["n", true],
        ["ArrowDown", false],
        ["n", true],
        ["p", true],
        ["ArrowUp", false],
      ] as const) {
        key(view, name, ctrl);
        steps.push(shown());
      }
      key(view, accept);
      expect({
        steps: steps.map((rows) =>
          Array.isArray(rows) ? rows.find((row) => row[0] === ">") : rows,
        ),
        text: view.state.doc.toString(),
        cursor: view.state.selection.main.head,
        insert: getCM(view)?.state.vim?.insertMode,
        prev: prev.mock.calls,
        after: shown(),
      }).toEqual({
        steps: [">/dev-a", ">/dev-b", ">/dev-c", ">/dev-a", ">/dev-c", ">/dev-b"],
        text: "/dev-b ",
        cursor: 7,
        insert: true,
        prev: [],
        after: null,
      });
    },
  );
  it("Ctrl+n で選んだ後に語を打ち足すと、並べ直した候補の先頭の行を選ぶ", () => {
    const { view } = mount("", {
      completion: skills((term) => ({
        kind: "items",
        items: items("/dev-a", "/dev-b").filter(({ label }) => label.startsWith(`/${term}`)),
      })),
    });
    type(view, "/d");
    key(view, "n", true);
    const moved = shown();
    type(view, "e");
    expect({ moved, typed: shown() }).toEqual({
      moved: [" /dev-a", ">/dev-b"],
      typed: [">/dev-a", " /dev-b"],
    });
  });
  it("Ctrl+n で選んだ後に、同じ絞る語の別の @ の語へカーソルを移すと、先頭の行を選ぶ", () => {
    const { view } = mount("", {
      completion: {
        sources: [
          {
            char: "@",
            anywhere: true,
            name: "ファイル",
            query: () => ({ kind: "items", items: items("@a.ts", "@b.ts") }),
          },
        ],
        subscribe: () => () => {},
      },
    });
    type(view, "@ @");
    key(view, "n", true);
    const moved = shown();
    act(() => view.dispatch({ selection: { anchor: 1 } }));
    expect({ moved, jumped: shown() }).toEqual({
      moved: [" @a.ts", ">@b.ts"],
      jumped: [">@a.ts", " @b.ts"],
    });
  });
  it.each([
    {
      name: "選んでいた候補が別の位置に移ると、その候補を選んだままにする",
      listed: ["/dev-a", "/dev-new", "/dev-b"],
      rows: [" /dev-a", " /dev-new", ">/dev-b"],
    },
    {
      name: "選んでいた候補が並びから消えると、先頭の行を選ぶ",
      listed: ["/dev-a"],
      rows: [">/dev-a"],
    },
  ])("Ctrl+n で選んだ後に候補の元が変わった知らせで並べ直すと、$name", ({ listed, rows }) => {
    let labels = ["/dev-a", "/dev-b"];
    let changed = () => {};
    const { view } = mount("", {
      completion: {
        sources: [
          {
            char: "/",
            anywhere: false,
            name: "スキル",
            query: () => ({ kind: "items", items: items(...labels) }),
          },
        ],
        subscribe: (listener) => {
          changed = listener;
          return () => {};
        },
      },
    });
    type(view, "/");
    key(view, "n", true);
    labels = listed;
    act(() => changed());
    expect(shown()).toEqual(rows);
  });
  it.each([
    {
      name: "Ctrl+e で閉じた後 (同じ語に打ち足しても出し直さない)",
      answer: { kind: "items", items: items("/dev-a") } as CompletionAnswer,
      close: true,
      before: [">/dev-a"],
      text: "/dev",
    },
    {
      name: "候補が 0 件のとき",
      answer: { kind: "items", items: [] } as CompletionAnswer,
      close: false,
      before: null,
      text: "/de",
    },
    {
      name: "読み込み中の案内だけのとき",
      answer: { kind: "message", text: "スキルを読み込んでいます…" } as CompletionAnswer,
      close: false,
      before: "スキルを読み込んでいます…",
      text: "/de",
    },
  ])(
    "$name は、↑ で開いた機能の前の項目を出し、Enter で改行する",
    ({ answer, close, before, text }) => {
      const prev = vi.fn();
      const { view } = mount("", { prev, completion: skills(() => answer) });
      type(view, "/de");
      const opened = shown();
      if (close) {
        key(view, "e", true);
        type(view, "v");
      }
      const closed = shown();
      key(view, "ArrowUp");
      key(view, "Enter");
      expect({
        opened,
        closed,
        prev: prev.mock.calls,
        text: view.state.doc.toString(),
      }).toEqual({
        opened: before,
        closed: close ? null : before,
        prev: [[text]],
        text: `${text}\n`,
      });
    },
  );
  it("Ctrl+e で閉じた後も、語を消して打ち直すとウィンドウを出し直す", () => {
    const { view } = mount("", {
      completion: skills(() => ({ kind: "items", items: items("/dev-a") })),
    });
    type(view, "/de");
    key(view, "e", true);
    const closed = shown();
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length } }));
    type(view, "/d");
    expect({ closed, reopened: shown() }).toEqual({ closed: null, reopened: [">/dev-a"] });
  });
  it.each([
    { count: 100, note: undefined, rows: 100, left: "100 件" },
    {
      count: 101,
      note: "ファイルが多いため、先頭の 20,000 件から探しています",
      rows: 100,
      left: "先頭 100 件 (全 101 件)　ファイルが多いため、先頭の 20,000 件から探しています",
    },
  ])(
    "$count 件の候補では $rows 行を並べ、下の段に件数と今の割り当てのキーの案内を出す",
    ({ count, note, rows, left }) => {
      const labels = Array.from({ length: count }, (_, index) => `/s${index}`);
      const { view } = mount("", {
        completion: skills(() => ({ kind: "items", items: items(...labels), note })),
      });
      type(view, "/");
      const footer = screen.getByLabelText("補完の候補").lastElementChild!;
      expect({
        rows: (shown() as string[]).length,
        footer: [...footer.children].map((child) => child.textContent),
      }).toEqual({
        rows,
        footer: [left, "Ctrl+n Ctrl+p 選ぶ　Enter 入れる　Ctrl+e 閉じる"],
      });
    },
  );
  it("候補の行をクリックすると、その候補を入れる", () => {
    const { view } = mount("", {
      completion: skills(() => ({ kind: "items", items: items("/dev-a", "/dev-b") })),
    });
    type(view, "/");
    act(() => {
      fireEvent.mouseDown(within(screen.getByLabelText("補完の候補")).getAllByRole("option")[1]);
    });
    expect({ text: view.state.doc.toString(), after: shown() }).toEqual({
      text: "/dev-b ",
      after: null,
    });
  });
});

describe("本文の全体の語と改行を入れない欄", () => {
  const repository: CompletionItem = {
    insert: "~/src/shop-api/",
    label: "~/src/shop-api/",
    description: "Git リポジトリ",
  };
  const notes: CompletionItem = {
    insert: "~/src/shop-notes/",
    label: "~/src/shop-notes/",
    description: "",
    continues: true,
  };
  const paths = (
    answer: (term: string) => CompletionAnswer = () => ({
      kind: "items",
      items: [repository, notes],
    }),
  ): NonNullable<PromptSpec["completion"]> => ({
    sources: [{ whole: true, name: "パス", query: answer }],
    subscribe: () => () => {},
  });
  const shown = () => {
    const window = screen.queryByLabelText("補完の候補");
    if (!window) return null;
    const list = within(window).queryByRole("listbox");
    if (!list) return window.textContent;
    return within(list)
      .getAllByRole("option")
      .map(
        (option) =>
          `${option.getAttribute("aria-selected") === "true" ? ">" : " "}${option.firstElementChild?.textContent}`,
      );
  };
  const hint = () => screen.getByText(/^Esc Normal/).textContent;
  it("開いた直後の空の本文で候補のウィンドウが出て、語を終える候補を Enter で入れると本文の全体がその候補に替わって空白は入らずにウィンドウが閉じ、続けて 1 文字打つとまた出る", () => {
    const { view, submit } = mount("", { completion: paths() });
    const opened = shown();
    act(() =>
      view.dispatch({
        changes: { from: 0, insert: "~/src/shop-x" },
        selection: { anchor: "~/src/sh".length },
      }),
    );
    key(view, "Enter");
    const accepted = { text: view.state.doc.toString(), cursor: view.state.selection.main.head };
    const closed = shown();
    type(view, "d");
    expect({ opened, accepted, closed, typed: shown(), submit: submit.mock.calls }).toEqual({
      opened: [">~/src/shop-api/", " ~/src/shop-notes/"],
      accepted: { text: "~/src/shop-api/", cursor: "~/src/shop-api/".length },
      closed: null,
      typed: [">~/src/shop-api/", " ~/src/shop-notes/"],
      submit: [],
    });
  });
  it("Ctrl+e で閉じると、カーソルを動かしても出さず、次に 1 文字打つと出す", () => {
    const { view } = mount("~/src/sh", { completion: paths() });
    key(view, "e", true);
    const closed = shown();
    act(() => view.dispatch({ selection: { anchor: 3 } }));
    const moved = shown();
    type(view, "x");
    expect({ closed, moved, typed: shown() }).toEqual({
      closed: null,
      moved: null,
      typed: [">~/src/shop-api/", " ~/src/shop-notes/"],
    });
  });
  it("改行を入れない欄に末尾に改行の付いた文字を貼ると、改行を除いた文字が入る", async () => {
    const { view, controller } = mount("", { singleLine: true });
    controller.options.clipboard = {
      secure: true,
      mac: true,
      write: vi.fn(),
      fallback: vi.fn(() => true),
      notify: vi.fn(),
      read: async () => ({ images: [], text: "~/src/b\r\n" }),
    };
    key(view, "v", true);
    await act(async () => {});
    expect({ text: view.state.doc.toString(), cursor: view.state.selection.main.head }).toEqual({
      text: "~/src/b",
      cursor: "~/src/b".length,
    });
  });
  it("改行を入れない欄の Insert の案内に「Enter <動詞>」を出し、候補が並んでいるあいだは出さない", () => {
    const { view } = mount("", {
      verb: "登録する",
      singleLine: true,
      completion: paths((term) =>
        term === ""
          ? { kind: "message", text: "ディレクトリを読み込んでいます…" }
          : { kind: "items", items: [repository] },
      ),
    });
    const loading = hint();
    type(view, "~");
    const listed = hint();
    key(view, "e", true);
    expect([loading, listed, hint()]).toEqual([
      "Esc Normal へ　Enter 登録する",
      "Esc Normal へ",
      "Esc Normal へ　Enter 登録する",
    ]);
  });
});

describe("補完のウィンドウの置き場所", () => {
  type Span = { top: number; bottom: number };
  const nextFrame = () =>
    act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  const observed: [Element, ResizeObserverCallback][] = [];
  function observeResizes() {
    observed.length = 0;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(target: Element) {
          observed.push([target, this.callback]);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
  }
  function mountWithSkill() {
    return mount("", {
      completion: {
        sources: [
          {
            char: "/",
            anywhere: false,
            name: "スキル",
            query: () => ({
              kind: "items",
              items: [{ insert: "/dev", label: "/dev", description: "" }],
            }),
          },
        ],
        subscribe: () => () => {},
      },
    });
  }
  function stubPromptLayout(
    view: EditorView,
    layout: { frame: DOMRect; scroller: DOMRect; start: Span; end: Span },
  ) {
    const frame = view.dom.parentElement!.parentElement!;
    const border = (element: HTMLElement) => (element === frame ? 1 : 0);
    vi.stubGlobal("innerHeight", 768);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const spies = [
      vi.spyOn(EditorView.prototype, "coordsAtPos").mockImplementation((_pos, side) => ({
        left: 130,
        right: 138,
        ...(side === -1 ? layout.end : layout.start),
      })),
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
        this: Element,
      ) {
        if (this === frame) return layout.frame;
        if (this === view.scrollDOM) return layout.scroller;
        return new DOMRect(0, 0, 0, 0);
      }),
      vi.spyOn(HTMLElement.prototype, "clientTop", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return border(this);
      }),
      vi.spyOn(HTMLElement.prototype, "clientLeft", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return border(this);
      }),
    ];
    onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
    return frame;
  }
  const placed = () => {
    const { top, bottom, left, width, visibility } = screen.getByLabelText("補完の候補").style;
    return { top, bottom, left, width, visibility };
  };
  const nearBottom = {
    frame: new DOMRect(100, 600, 800, 200),
    scroller: new DOMRect(100, 640, 800, 140),
  };
  it.each([
    { name: "本文をスクロールした", move: (view: EditorView) => fireEvent.scroll(view.scrollDOM) },
    {
      name: "ブラウザの窓の大きさが変わった",
      move: () => fireEvent(window, new Event("resize")),
    },
    {
      name: "入力欄の枠の大きさが変わった",
      move: (_view: EditorView, frame: HTMLElement) =>
        act(() =>
          observed
            .filter(([target]) => target === frame)
            .forEach(([, callback]) => callback([], {} as ResizeObserver)),
        ),
    },
  ])(
    "ウィンドウは語の行のすぐ上に枠線の幅を引いた位置で出て、$name ときは動いた行に合わせて置き直す",
    async ({ move }) => {
      observeResizes();
      const { view } = mountWithSkill();
      const line = { top: 700, bottom: 718 };
      const frame = stubPromptLayout(view, { ...nearBottom, start: line, end: line });
      type(view, "/de");
      await nextFrame();
      const first = placed();
      Object.assign(line, { top: 660, bottom: 678 });
      move(view, frame);
      await nextFrame();
      expect({ first, moved: placed() }).toEqual({
        first: { top: "", bottom: "99px", left: "29px", width: "640px", visibility: "visible" },
        moved: { top: "", bottom: "139px", left: "29px", width: "640px", visibility: "visible" },
      });
    },
  );
  const middle = {
    frame: new DOMRect(100, 400, 800, 200),
    scroller: new DOMRect(100, 440, 800, 140),
  };
  it.each([
    {
      name: "ちょうど収まる",
      start: { top: 460, bottom: 478 },
      end: { top: 484, bottom: 502 },
      vertical: { top: "101px", bottom: "" },
    },
    {
      name: "1px 収まらない",
      start: { top: 461, bottom: 479 },
      end: { top: 485, bottom: 503 },
      vertical: { top: "", bottom: "138px" },
    },
  ])(
    "語が折り返して 2 行にまたがるときは 2 行を語の行とみなし、候補 10 行と下の段の高さが行の下から画面の下端までに$nameときは、そのすぐ下か上に出す",
    async ({ start, end, vertical }) => {
      const { view } = mountWithSkill();
      stubPromptLayout(view, { ...middle, start, end });
      type(view, "/de");
      await nextFrame();
      expect(placed()).toEqual({
        ...vertical,
        left: "29px",
        width: "640px",
        visibility: "visible",
      });
    },
  );
  it("閉じたウィンドウを別の語で出し直すと、新しい語の行を測るまでは前の語の置き場所で見せない", async () => {
    const { view } = mountWithSkill();
    const line = { top: 700, bottom: 718 };
    stubPromptLayout(view, { ...nearBottom, start: line, end: line });
    type(view, "/de");
    await nextFrame();
    act(() => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "" } });
    });
    Object.assign(line, { top: 660, bottom: 678 });
    type(view, "/d");
    const reopened = placed();
    await nextFrame();
    expect({ reopened, measured: placed() }).toEqual({
      reopened: { top: "", bottom: "", left: "", width: "", visibility: "" },
      measured: { top: "", bottom: "139px", left: "29px", width: "640px", visibility: "visible" },
    });
  });
});

describe("入力欄の置き換え", () => {
  it("Normal で R を押すと REPLACE を表示し、Esc で Normal に戻る", () => {
    const { view, controller } = mount("本文");
    key(view, "Escape");
    key(view, "R");
    expect(controller.snapshot().mode).toBe("REPLACE");
    key(view, "Escape");
    expect(controller.snapshot().mode).toBe("NORMAL");
  });
});

describe("画面移動で入力欄を閉じる", () => {
  it.each(["navigate", "back", "jump"])("%s は最新の本文を元の機能へ一度返す", async (path) => {
    window.history.replaceState({ sukunaDepth: 0 }, "", "/conversations/c1");
    window.sessionStorage.clear();
    const opened = vi.fn();
    const { controller, dispose } = createBrowserController(window, opened);
    const close = vi.fn();
    controller.openPrompt({
      label: "指示",
      target: "会話 c1",
      verb: "送る",
      initialText: "古い本文",
      submit: vi.fn(),
      close,
    });
    const result = render(
      <StrictMode>
        <Layout controller={controller} main={<div>会話</div>} />
      </StrictMode>,
    );
    const view = EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
    act(() =>
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "最新の本文" } }),
    );
    await act(async () => {
      if (path === "navigate") await controller.navigate("/issues/i1");
      else if (path === "jump") {
        controller.jumps.push({ url: "/issues/i1", window: "main", line: 0 });
        await controller.jumpBack();
      } else {
        window.history.replaceState({ sukunaDepth: 0 }, "", "/issues/i1");
        window.dispatchEvent(new PopStateEvent("popstate"));
      }
    });
    expect({
      prompt: controller.snapshot().prompt,
      closed: close.mock.calls,
      route: opened.mock.calls.at(-1),
    }).toEqual({ prompt: null, closed: [["最新の本文"]], route: [{ kind: "issue", id: "i1" }] });
    result.unmount();
    expect(close.mock.calls).toEqual([["最新の本文"]]);
    dispose();
    window.history.replaceState(null, "", "/");
    window.sessionStorage.clear();
  });
  it("同じ画面のジャンプでは閉じず、送信成功後の破棄で書きかけを返さない", async () => {
    const { view, controller, close, submit } = mount("送る本文");
    controller.jumps.push({ url: "/", window: "main", line: 0 });
    await act(async () => controller.jumpBack());
    expect(controller.snapshot().prompt?.label).toBe("指示");
    expect(close.mock.calls).toEqual([]);
    key(view, "Escape");
    key(view, "Enter");
    await act(async () => {});
    expect(submit.mock.calls).toEqual([["送る本文"]]);
    expect(close.mock.calls).toEqual([]);
  });
});

describe("入力欄へ戻る操作", () => {
  it.each([
    { side: "main", mode: "INSERT", via: "mouse" },
    { side: "main", mode: "INSERT", via: "keyboard" },
    { side: "main", mode: "NORMAL", via: "keyboard" },
    { side: "main", mode: "VISUAL", via: "keyboard" },
  ])(
    "$side から $via で戻っても $mode を保ち、選択表示と復帰先を同期する",
    ({ side, mode, via }) => {
      const controller = new BufferController();
      const panel = (id: "tree" | "main" | "right") => (
        <Frame title={id} side={id}>
          <Buffer side={id} lines={[{ kind: "text", text: "本文" }]} onReady={() => {}} />
        </Frame>
      );
      render(
        <Layout
          controller={controller}
          tree={panel("tree")}
          main={panel("main")}
          right={panel("right")}
        />,
      );
      act(() =>
        controller.openPrompt({
          label: "指示",
          target: "会話",
          verb: "送る",
          initialText: "入力する本文",
          submit: vi.fn(),
          close: vi.fn(),
        }),
      );
      const view = EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
      if (mode !== "INSERT") key(view, "Escape");
      if (mode === "VISUAL") key(view, "v");
      const frame = view.dom.closest(".rounded-lg")!;
      expect(frame.classList.contains("border-accent")).toBe(true);
      act(() => controller.focus(side));
      expect(frame.classList.contains("border-line")).toBe(true);
      act(() => {
        if (via === "mouse") view.focus();
        else controller.focus("prompt");
      });
      expect({
        focus: view.hasFocus,
        active: controller.snapshot().active,
        saved: controller.positions.active(),
        mode: controller.snapshot().mode,
      }).toEqual({ focus: true, active: "prompt", saved: "prompt", mode });
      expect(frame.classList.contains("border-accent")).toBe(true);
      if (mode === "INSERT" || mode === "VISUAL") key(view, "Escape");
      key(view, ":");
      fireEvent.keyDown(screen.getByRole("textbox", { name: "コマンド" }), { key: "Escape" });
      expect({
        focus: view.hasFocus,
        active: controller.snapshot().active,
        mode: controller.snapshot().mode,
      }).toEqual({ focus: true, active: "prompt", mode: "NORMAL" });
      expect(EditorView.findFromDOM(view.dom)).toBe(view);
    },
  );
});

describe("入力欄の所有と StrictMode", () => {
  function panels(controller: BufferController) {
    return (
      <StrictMode>
        <Layout
          controller={controller}
          main={
            <Frame title="会話" side="main">
              <Buffer side="main" lines={[{ kind: "text", text: "会話" }]} onReady={() => {}} />
            </Frame>
          }
          right={
            <Frame title="目次" side="right">
              <Buffer side="right" lines={[{ kind: "text", text: "目次" }]} onReady={() => {}} />
            </Frame>
          }
        />
      </StrictMode>
    );
  }
  it.each(["submit", "close"])("開いた欄を保持し、編集後に %s できる", async (finish) => {
    const controller = new BufferController();
    const submit = vi.fn();
    const close = vi.fn();
    const result = render(panels(controller));
    act(() => {
      controller.focus("main");
      controller.openPrompt({
        label: "指示",
        target: "会話",
        verb: "送る",
        initialText: "本文",
        submit,
        close,
      });
    });
    const view = EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
    expect({
      text: view.state.doc.toString(),
      cursor: view.state.selection.main.head,
      insert: getCM(view)?.state.vim?.insertMode,
      closed: close.mock.calls,
    }).toEqual({ text: "本文", cursor: 2, insert: true, closed: [] });
    act(() =>
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "編集した本文" } }),
    );
    key(view, "Escape");
    key(view, finish === "submit" ? "Enter" : "Escape");
    await act(async () => {});
    expect({
      submitted: submit.mock.calls,
      closed: close.mock.calls,
      prompt: controller.snapshot().prompt,
      active: controller.snapshot().active,
      focus: screen.getByRole("region", { name: "会話" }).contains(document.activeElement),
    }).toEqual({
      submitted: finish === "submit" ? [["編集した本文"]] : [],
      closed: finish === "close" ? [["編集した本文"]] : [],
      prompt: null,
      active: "main",
      focus: true,
    });
    result.unmount();
    expect(close.mock.calls).toEqual(finish === "close" ? [["編集した本文"]] : []);
  });
  it("差し替え前に最新の本文を返し、新しい欄の本文・候補・モード・復帰先を初期化する", () => {
    const controller = new BufferController();
    const oldClose = vi.fn();
    const newClose = vi.fn();
    render(panels(controller));
    act(() => {
      controller.focus("main");
      controller.openPrompt({
        label: "旧欄",
        target: "会話",
        verb: "送る",
        initialText: "/old",
        completion: commandCompletion("/old-command"),
        submit: vi.fn(),
        close: oldClose,
      });
    });
    const oldView = EditorView.findFromDOM(screen.getByRole("textbox", { name: "旧欄" }))!;
    key(oldView, "Tab");
    act(() =>
      oldView.dispatch({
        changes: { from: 0, to: oldView.state.doc.length, insert: "最新の旧欄" },
      }),
    );
    key(oldView, "Escape");
    act(() => {
      controller.focus("right");
      controller.openPrompt({
        label: "新欄",
        target: "目次",
        verb: "決める",
        initialText: "/new",
        completion: commandCompletion("/new-command"),
        submit: vi.fn(),
        close: newClose,
      });
    });
    const newView = EditorView.findFromDOM(screen.getByRole("textbox", { name: "新欄" }))!;
    expect({
      oldClosed: oldClose.mock.calls,
      newClosed: newClose.mock.calls,
      text: newView.state.doc.toString(),
      cursor: newView.state.selection.main.head,
      insert: getCM(newView)?.state.vim?.insertMode,
      candidates: within(screen.getByLabelText("補完の候補"))
        .getAllByRole("option")
        .map((option) => option.firstElementChild?.textContent),
    }).toEqual({
      oldClosed: [["最新の旧欄"]],
      newClosed: [],
      text: "/new",
      cursor: 4,
      insert: true,
      candidates: ["/new-command"],
    });
    key(newView, "Escape");
    key(newView, "Escape");
    expect({
      oldClosed: oldClose.mock.calls,
      newClosed: newClose.mock.calls,
      active: controller.snapshot().active,
      focus: screen.getByRole("region", { name: "目次" }).contains(document.activeElement),
    }).toEqual({
      oldClosed: [["最新の旧欄"]],
      newClosed: [["/new"]],
      active: "right",
      focus: true,
    });
  });
  it("入力欄から別の欄へ差し替えても元のウィンドウに戻る", () => {
    const controller = new BufferController();
    const oldClose = vi.fn();
    const newClose = vi.fn();
    render(panels(controller));
    act(() => {
      controller.focus("right");
      controller.openPrompt({
        label: "旧欄",
        target: "目次",
        verb: "送る",
        initialText: "旧本文",
        submit: vi.fn(),
        close: oldClose,
      });
    });
    act(() =>
      controller.openPrompt({
        label: "新欄",
        target: "目次",
        verb: "送る",
        initialText: "新本文",
        submit: vi.fn(),
        close: newClose,
      }),
    );
    const view = EditorView.findFromDOM(screen.getByRole("textbox", { name: "新欄" }))!;
    key(view, "Escape");
    key(view, "Escape");
    expect({
      oldClosed: oldClose.mock.calls,
      newClosed: newClose.mock.calls,
      active: controller.snapshot().active,
      focus: screen.getByRole("region", { name: "目次" }).contains(document.activeElement),
    }).toEqual({ oldClosed: [["旧本文"]], newClosed: [["新本文"]], active: "right", focus: true });
  });
  it("エディターを再生成しても欄の最新本文を維持する", () => {
    const controller = new BufferController();
    const close = vi.fn();
    const result = render(panels(controller));
    act(() => {
      controller.focus("main");
      controller.openPrompt({
        label: "指示",
        target: "会話",
        verb: "送る",
        initialText: "古い本文",
        submit: vi.fn(),
        close,
      });
    });
    const view = EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
    act(() =>
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "最新の本文" } }),
    );
    result.unmount();
    render(panels(controller));
    const restored = EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
    expect({ text: restored.state.doc.toString(), closed: close.mock.calls }).toEqual({
      text: "最新の本文",
      closed: [],
    });
    key(restored, "Escape");
    key(restored, "Escape");
    expect(close.mock.calls).toEqual([["最新の本文"]]);
  });
  it.each([false, true])(
    "旧欄の送信完了は差し替え後の欄を閉じない (同じspecの再利用: %s)",
    async (reuse) => {
      const controller = new BufferController();
      let resolve = () => {};
      const pending = new Promise<void>((done) => {
        resolve = done;
      });
      const submit = vi.fn(() => pending);
      const close = vi.fn();
      const spec = {
        label: "指示",
        target: "会話",
        verb: "送る",
        initialText: "送る本文",
        submit,
        close,
      };
      render(panels(controller));
      act(() => {
        controller.focus("main");
        controller.openPrompt(spec);
      });
      const oldView = EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
      key(oldView, "Escape");
      key(oldView, "Enter");
      act(() => controller.openPrompt(reuse ? spec : { ...spec, initialText: "次の本文" }));
      const view = EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
      act(() =>
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: "新しく編集した本文" },
        }),
      );
      await act(async () => resolve());
      expect({
        submitted: submit.mock.calls,
        closed: close.mock.calls,
        label: controller.snapshot().prompt?.label,
        text: screen.getByRole("textbox", { name: "指示" }).textContent,
      }).toEqual({
        submitted: [["送る本文"]],
        closed: [["送る本文"]],
        label: "指示",
        text: "新しく編集した本文",
      });
      key(view, "Escape");
      key(view, "Escape");
      expect(close.mock.calls).toEqual([["送る本文"], ["新しく編集した本文"]]);
    },
  );
});

describe("Ctrl+v の貼り付け", () => {
  function clipboard(
    port: Partial<ClipboardPort> & Pick<ClipboardPort, "secure" | "mac">,
  ): ClipboardPort {
    return { write: vi.fn(), fallback: vi.fn(() => true), notify: vi.fn(), ...port };
  }
  it("（US-047）安全なオリジンでないページの Insert の Ctrl+v は、macOS なら Cmd+V を案内し、ほかの端末ではブラウザに渡す", () => {
    const read = vi.fn<NonNullable<ClipboardPort["read"]>>();
    const { view, controller } = mount("本文", { paste: vi.fn() });
    controller.options.clipboard = clipboard({ secure: false, mac: false, read });
    let passed = false;
    act(() => {
      passed = fireEvent.keyDown(view.contentDOM, { key: "v", ctrlKey: true });
    });
    expect({ passed, notice: controller.snapshot().notice }).toEqual({
      passed: true,
      notice: null,
    });
    controller.options.clipboard = clipboard({ secure: false, mac: true, read });
    act(() => {
      passed = fireEvent.keyDown(view.contentDOM, { key: "v", ctrlKey: true });
    });
    expect({
      passed,
      text: view.state.doc.toString(),
      alert: screen.getByRole("alert").textContent,
      notice: controller.snapshot().notice?.kind,
      read: read.mock.calls.length,
    }).toEqual({
      passed: false,
      text: "本文",
      alert: "! このページではクリップボードを読めません。Cmd+V で貼り付けてください",
      notice: "error",
      read: 0,
    });
    key(view, "Escape");
    key(view, "v", true);
    expect(controller.snapshot().mode).toBe("VISUAL BLOCK");
  });
  it.each([
    { secure: false, mac: true, expected: "Esc Normal へ　Ctrl+Enter 送る　Cmd+V 貼り付け" },
    { secure: true, mac: true, expected: "Esc Normal へ　Ctrl+Enter 送る　Ctrl+v 貼り付け" },
    {
      secure: false,
      mac: false,
      expected: "Esc Normal へ　Ctrl+Enter 送る　Ctrl+v 貼り付け",
    },
  ])(
    "画像を受け付ける欄の Insert のヒントに貼り付けのキーを出す (安全なオリジン: $secure、macOS: $mac)",
    ({ secure, mac, expected }) => {
      const controller = new BufferController({ clipboard: clipboard({ secure, mac }) });
      controller.openPrompt({
        label: "指示",
        target: "会話",
        verb: "送る",
        submit: vi.fn(),
        close: vi.fn(),
        paste: vi.fn(),
      });
      render(<Layout controller={controller} main={<div>会話</div>} />);
      expect(screen.getByText(/^Esc Normal へ/).textContent).toBe(expected);
    },
  );
  it.each([
    {
      name: "画像があれば画像だけを貼り付けの処理に渡す",
      content: { images: ["shot.png"], text: "文字" },
      acceptsImages: true,
      expected: { text: "本文", pasted: [["shot.png"]], notice: null },
    },
    {
      name: "画像が無く文字があればカーソルの位置に文字を入れる",
      content: { images: [], text: "追加" },
      acceptsImages: true,
      expected: { text: "本追加文", pasted: [], notice: null },
    },
    {
      name: "画像を受け付けない欄では画像だけのとき案内する",
      content: { images: ["shot.png"], text: "" },
      acceptsImages: false,
      expected: {
        text: "本文",
        pasted: [],
        notice: { message: "この入力欄には画像を添えられません", kind: "info" },
      },
    },
    {
      name: "画像も文字も無ければ案内する",
      content: { images: [], text: "" },
      acceptsImages: true,
      expected: {
        text: "本文",
        pasted: [],
        notice: { message: "クリップボードに貼り付けられるものがありません", kind: "info" },
      },
    },
    {
      name: "読み取りを許可されなければ許可を案内する",
      content: null,
      acceptsImages: true,
      expected: {
        text: "本文",
        pasted: [],
        notice: {
          message:
            "クリップボードを読めませんでした。ブラウザで、このページにクリップボードの読み取りを許可してください",
          kind: "error",
        },
      },
    },
  ])(
    "安全なオリジンの macOS で Ctrl+v を押すと、$name",
    async ({ content, acceptsImages, expected }) => {
      const paste = vi.fn<(images: File[]) => void>();
      const { view, controller } = mount("本文", acceptsImages ? { paste } : {});
      controller.options.clipboard = clipboard({
        secure: true,
        mac: true,
        read: async () => {
          if (!content) throw new DOMException("denied", "NotAllowedError");
          return {
            images: content.images.map((name) => new File(["png"], name, { type: "image/png" })),
            text: content.text,
          };
        },
      });
      act(() => view.dispatch({ selection: { anchor: 1 } }));
      key(view, "v", true);
      await act(async () => {});
      expect({
        text: view.state.doc.toString(),
        pasted: paste.mock.calls.map(([files]) => files.map((file) => file.name)),
        notice: controller.snapshot().notice,
      }).toEqual(expected);
    },
  );
});

async function mountWindowBinding(binding: string) {
  const { view, controller } = mount("本文");
  const run = vi.fn();
  act(() => {
    controller.actions.register({ ...controller.actions.get("win.up")!, run });
  });
  controller.options.keymap = {
    load: async () => ({
      version: 1,
      entries: [{ context: "prompt", keys: binding, to: { action: "win.up" } }],
    }),
    save: vi.fn(),
    subscribe: () => () => {},
  };
  let stop!: () => void;
  await act(async () => {
    stop = controller.start();
  });
  key(view, "Escape");
  onTestFinished(stop);
  return { view, run };
}

it.each([
  ["<Tab>", ["Tab"]],
  ["x<Tab>", ["x", "Tab"]],
  [":x", [":", "x"]],
  ["2k", ["2", "k"]],
] as const)("Normal の %s を入力欄からの移動に割り当てられる", async (binding, keys) => {
  const { view, run } = await mountWindowBinding(binding);
  for (const token of keys) key(view, token);
  expect(run).toHaveBeenCalledTimes(1);
});

it("Normal で移動キーの途中の Tab が一致しなければ直前の x で一文字消して打ちかけを終える", async () => {
  const { view, run } = await mountWindowBinding("xx");
  key(view, "0");
  key(view, "x");
  expect(fireEvent.keyDown(view.contentDOM, { key: "Tab" })).toBe(false);
  expect(view.state.doc.toString()).toBe("文");
  key(view, "x");
  expect(run).toHaveBeenCalledTimes(0);
  key(view, "x");
  expect(run).toHaveBeenCalledTimes(1);
});

it("Ctrl+v をすぐ送るキーに変えたら貼り付けの案内を外し、送信だけを実行する", async () => {
  const interrupt = vi.fn();
  const { view, controller } = mount("本文", {
    paste: vi.fn(),
    interrupt,
    interruptVerb: "すぐ送る",
  });
  controller.options.keymap = {
    load: async () => ({
      version: 1,
      entries: [
        { context: "prompt", keys: "<C-CR>", to: null },
        { context: "prompt", keys: "<A-CR>", to: null },
        { context: "prompt", keys: "<C-v>", to: { action: "prompt.interrupt" } },
      ],
    }),
    save: vi.fn(),
    subscribe: () => () => {},
  };
  await act(async () => {
    onTestFinished(controller.start());
  });
  expect(screen.getByText(/^Esc Normal へ/).textContent).toBe("Esc Normal へ　Ctrl+v すぐ送る");
  await act(async () => key(view, "v", true));
  expect(interrupt.mock.calls).toEqual([["本文"]]);
});

it("候補の操作と重なるすぐ送るキーや前の項目は次の割り当てを案内し、単一行の別の送信キーは残す", async () => {
  const { controller, view, submit } = mount("", {
    singleLine: true,
    completion: commandCompletion("案内"),
    interrupt: vi.fn(),
    interruptVerb: "すぐ送る",
    prevHint: "前へ",
    prev: vi.fn(),
  });
  controller.options.keymap = {
    load: async () => ({
      version: 1,
      entries: [
        {
          context: "prompt-completion",
          keys: "<C-CR>",
          to: { action: "prompt.completion.accept" },
        },
        { context: "prompt", keys: "<C-s>", to: { action: "prompt.submit" } },
        { context: "prompt", keys: "<C-z>", to: { action: "prompt.prev" } },
      ],
    }),
    save: vi.fn(),
    subscribe: () => () => {},
  };
  await act(async () => {
    onTestFinished(controller.start());
  });
  type(view, "/");
  expect(screen.getByText(/^Esc Normal へ/).textContent).toBe(
    "Esc Normal へ　Ctrl+s 送る　Alt+Enter すぐ送る　/ スキル　Ctrl+z 前へ",
  );
  await act(async () => key(view, "s", true));
  expect(submit.mock.calls).toEqual([["/"]]);
});

it("範囲選択の間は送信と項目移動を案内せず、Esc で Normal に戻る", () => {
  const { view } = mount("本文", {
    prev: vi.fn(),
    prevHint: "前へ",
    interrupt: vi.fn(),
    interruptVerb: "すぐ送る",
  });
  key(view, "Escape");
  key(view, "v");
  expect(screen.getByText(/^Esc Normal へ/).textContent).toBe("Esc Normal へ");
  key(view, "Escape");
  expect(screen.getByText(/^Enter 送る/).textContent).toBe(
    "Enter 送る　Ctrl+Enter すぐ送る　Esc 閉じる (書きかけは残る)　↑ 前へ",
  );
});

it("Ctrl+v を前の項目に使うときは先頭行でだけ移動を案内し、ほかの行では貼り付けを案内する", async () => {
  const { view, controller } = mount("", { paste: vi.fn(), prev: vi.fn(), prevHint: "前へ" });
  controller.options.keymap = {
    load: async () => ({
      version: 1,
      entries: [
        { context: "prompt", keys: "<Up>", to: null },
        { context: "prompt", keys: "<C-v>", to: { action: "prompt.prev" } },
      ],
    }),
    save: vi.fn(),
    subscribe: () => () => {},
  };
  await act(async () => {
    onTestFinished(controller.start());
  });
  const hint = () => screen.getByText(/^Esc Normal へ/).textContent;
  type(view, "a\nb");
  expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　Ctrl+v 貼り付け");
  act(() => view.dispatch({ selection: { anchor: 0 } }));
  expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　Ctrl+v 前へ");
});
