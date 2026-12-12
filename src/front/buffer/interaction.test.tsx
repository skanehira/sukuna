import { StrictMode } from "react";
import { deferred } from "../deferred.test-support";
import userEvent from "@testing-library/user-event";
import { SWRConfig } from "swr";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { getCM, Vim } from "@replit/codemirror-vim";
import { EditorView } from "@codemirror/view";
import { Buffer, type BufferHandle } from "./Buffer";
import { App } from "../App";
import { Tree } from "../components/tree";
import { createConversationApi } from "../lib/conversation/api";
import { createBrowserController } from "../lib/browser";
import { inboxFixture, pageOptions } from "../lib/inbox.test-support";
import { InboxPage } from "../pages/inbox";
import { ProjectPage } from "../pages/project";
import { createNavigation } from "../shell/navigation";
import { Layout } from "./Layout";
import { Frame } from "./Frame";
import { Skeleton } from "../shell/loading";
import { BufferController } from "./controller";
import { PositionStore } from "./position-store";
import type { KeymapConfig, KeymapEntry } from "./keymap/registry";
import type { LineInfo } from "./line";
import { lineView } from "../items/item-window.test-support";
import { ConversationLinks, linksTitle, linksView } from "./right-links.test-support";
import { fullMotion } from "../components/working-line";

const lines: LineInfo[] = [
  { kind: "text", text: "本文" },
  { kind: "menu", text: "保存  内容を保存する", action: "save" },
  { kind: "menu", text: "削除  内容を削除する", action: "delete" },
];
function mount(
  controller: BufferController,
  value = lines,
  props: {
    right?: boolean;
    view?: string;
    side?: "main" | "list" | "table";
    treeLines?: LineInfo[];
  } = {},
) {
  const handles: BufferHandle[] = [];
  const result = render(
    <Layout
      controller={controller}
      renderRight={() => (
        <Frame title="目次" side="right">
          <Buffer
            side="right"
            lines={[{ kind: "text", text: "章" }]}
            onReady={(h) => handles.push(h)}
          />
        </Frame>
      )}
      tree={
        <Frame title="ツリー" side="tree">
          <Buffer
            side="tree"
            lines={props.treeLines ?? [{ kind: "text", text: "一覧" }]}
            onReady={(h) => handles.push(h)}
          />
        </Frame>
      }
      main={
        <Frame title="会話" side={props.side ?? "main"}>
          <Buffer
            side={props.side ?? "main"}
            viewName={props.view}
            lines={value}
            onReady={(h) => handles.push(h)}
          />
        </Frame>
      }
      right={
        props.right ? (
          <Frame title="目次" side="right">
            <Buffer
              side="right"
              lines={[{ kind: "text", text: "章" }]}
              onReady={(h) => handles.push(h)}
            />
          </Frame>
        ) : undefined
      }
    />,
  );
  const views = [...result.container.querySelectorAll<HTMLElement>(".cm-editor")].map((node) =>
    EditorView.findFromDOM(node)!,
  );
  act(() => lineView(screen.getByRole("region", { name: "会話" })).focus());
  return { ...result, views, handles };
}
function key(view: EditorView, value: string, ctrlKey = false, extra = {}) {
  act(() => {
    fireEvent.keyDown(view.contentDOM, { key: value, ctrlKey, ...extra });
  });
}
function register(controller: BufferController, name: string, run = vi.fn(), extra = {}) {
  controller.actions.register({
    name,
    label: name,
    group: "そのほか",
    where: "会話",
    run,
    ...extra,
  });
  return run;
}

it("Vim検索の入力欄はフォーカスを保ち、検索のEnterでは行を開かない", () => {
  const navigate = vi.fn();
  const controller = new BufferController({ navigate });
  const { views } = mount(controller, [
    { kind: "text", text: "先頭", target: { url: "/first" } },
    { kind: "text", text: "予約A", target: { url: "/a" } },
    { kind: "text", text: "予約B", target: { url: "/b" } },
  ]);
  const view = views[1];
  key(view, "/");
  const input = view.dom.querySelector<HTMLInputElement>(".cm-vim-panel input")!;
  expect(input).toHaveFocus();
  fireEvent.input(input, { target: { value: "予約" } });
  fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
  key(view, "n");
  expect(controller.currentLine()?.text).toBe("予約B");
  expect(navigate.mock.calls).toEqual([]);
  key(view, "Enter");
  expect(navigate.mock.calls).toEqual([["/b"]]);
});

it("所属を確認中に右が消え、主へフォーカスを移せなくても確認後に主へ戻る", () => {
  const controller = new BufferController();
  const { views } = mount(controller, lines, { right: true });
  act(() => controller.focus("right"));
  const blocked = vi.spyOn(views[1], "focus").mockImplementation(() => {});
  const release = controller.subscribe(() => controller.focusMainFromRight());
  try {
    act(() => controller.focusMainFromRight());
  } finally {
    release();
    blocked.mockRestore();
  }
  act(() => controller.restoreWindowFocus());
  expect(views[1].contentDOM).toHaveFocus();
});

it("表示できなくなった右から開いたコマンド行は、文と入力フォーカスを保ってから主へ戻る", () => {
  const controller = new BufferController();
  const { views } = mount(controller, lines, { right: true });
  act(() => controller.focus("right"));
  key(views[2], ":");
  const command = screen.getByRole("textbox", { name: "コマンド" });
  fireEvent.change(command, { target: { value: "保つコマンド" } });

  act(() => controller.focusMainFromRight());
  expect(command).toHaveFocus();
  expect(command).toHaveValue("保つコマンド");
  expect(controller.snapshot().active).toBe("main");
  fireEvent.keyDown(command, { key: "Escape" });

  expect(views[1].contentDOM).toHaveFocus();
});

it("右が表示できなくなった相談を送信中にツリーを選ぶと、送信後もツリーを操作できる", async () => {
  const controller = new BufferController();
  const { views } = mount(controller, lines, { right: true });
  let finish = () => {};
  const sending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  act(() => {
    controller.focus("right");
    controller.openPrompt({
      label: "指示",
      target: "会話",
      verb: "送る",
      initialText: "選んだ相談",
      submit: () => sending,
      close: () => {},
    });
    controller.focusMainFromRight();
  });
  const prompt = screen.getByRole("textbox", { name: "指示" });
  expect(prompt).toHaveFocus();
  expect(prompt).toHaveTextContent("選んだ相談");
  let submission: Promise<boolean>;
  act(() => {
    submission = controller.submitPrompt("選んだ相談");
    controller.focus("tree");
  });
  await act(async () => {
    finish();
    await submission;
  });

  expect(views[0].contentDOM).toHaveFocus();
  expect(prompt).not.toBeInTheDocument();
});

it("表示できなくなった右で始めた確認をやめると、主に戻る", () => {
  const controller = new BufferController();
  const { views } = mount(controller, lines, { right: true });
  const run = vi.fn();
  act(() => {
    controller.focus("right");
    controller.confirm("実行しますか?", controller.context(), run);
    controller.focusMainFromRight();
  });
  key(views[1], "n");

  expect(views[1].contentDOM).toHaveFocus();
  expect(run).not.toHaveBeenCalled();
});

describe("メニューと確認", () => {
  it("カーソルの行と番号で選んだ行を実行し、無い番号は知らせる", async () => {
    const controller = new BufferController();
    const save = register(controller, "save");
    const remove = register(controller, "delete");
    const { views, handles } = mount(controller);
    const view = views[1];
    act(() => handles[1].jumpTo(1));
    key(view, "Enter");
    await act(async () => {});
    expect(save).toHaveBeenCalledTimes(1);
    key(view, "2");
    key(view, "Enter");
    await act(async () => {});
    expect(remove).toHaveBeenCalledTimes(1);
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(3);
    key(view, "9");
    key(view, "Enter");
    expect(screen.getByRole("alert").textContent).toBe("! 9 番の操作は、この画面にありません");
    expect(remove).toHaveBeenCalledTimes(1);
  });
  it.each(["n", "Escape", "変換中"])(
    "確認の %s は中止して確認を消し、メッセージを出さず、y だけ実行する",
    async (cancel) => {
      const controller = new BufferController();
      const remove = register(controller, "delete", vi.fn(), { confirm: "削除しますか?" });
      const { views } = mount(controller);
      const view = views[1];
      key(view, "2");
      key(view, "Enter");
      expect(screen.getByLabelText("操作の確認").textContent).toBe("削除しますか? (y / n)");
      key(view, cancel, false, { isComposing: cancel === "変換中" });
      expect({
        confirmation: screen.queryByLabelText("操作の確認"),
        message: controller.snapshot().notice,
      }).toEqual({ confirmation: null, message: null });
      expect(remove).toHaveBeenCalledTimes(0);
      key(view, "Enter");
      key(view, "y");
      await act(async () => {});
      expect(remove).toHaveBeenCalledTimes(1);
    },
  );
  it("処理中は同じウィンドウの Enter を重ねず Spinner を出し、別のボタンをクリックしても操作先を変えない", async () => {
    let finish = () => {};
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const controller = new BufferController();
    const save = register(
      controller,
      "save",
      vi.fn(() => pending),
    );
    const { views } = mount(controller);
    const view = views[1];
    key(view, "1");
    key(view, "Enter");
    key(view, "Enter");
    expect(screen.getByRole("progressbar", { name: "操作の実行中" })).toBeInTheDocument();
    expect(save).toHaveBeenCalledTimes(1);
    await userEvent.click(view.contentDOM.querySelectorAll(".cm-menu-name")[1]);
    await act(async () => finish());
    key(view, "Enter");
    await act(async () => {});
    expect(save).toHaveBeenCalledTimes(2);
  });
  it("メニューの行の h / l で隣のメニューの行へ移り、端のボタンでは動かず、メニューの行の外の h / l は文字に沿って動く", () => {
    const controller = new BufferController();
    const { views, handles } = mount(controller);
    const view = views[1];
    const caret = () => {
      const { head } = view.state.selection.main;
      const line = view.state.doc.lineAt(head);
      return [line.number, head - line.from];
    };
    const moves: number[][] = [caret()];
    for (const value of ["l", "h"]) {
      key(view, value);
      moves.push(caret());
    }
    act(() => handles[1].jumpTo(1));
    for (const value of ["h", "l", "l", "h"]) {
      key(view, value);
      moves.push(caret());
    }

    expect(moves).toEqual([
      [1, 0],
      [1, 1],
      [1, 0],
      [2, 0],
      [3, 0],
      [3, 0],
      [2, 0],
    ]);
  });

  it("本文で番号を打ちかけて別のボタンの名前を押すと、離したときと続く Enter でそのボタンを一度ずつ実行する", async () => {
    const controller = new BufferController();
    const save = register(controller, "save");
    const remove = register(controller, "delete");
    const { views } = mount(controller);
    const view = views[1];
    const user = userEvent.setup();
    vi.spyOn(view, "posAndSideAtCoords").mockReturnValue({
      pos: view.state.doc.line(3).from + 3,
      assoc: 1,
    });

    key(view, "1");
    await user.pointer({
      target: view.contentDOM.querySelectorAll(".cm-menu-name")[1],
      keys: "[MouseLeft>]",
    });
    expect(controller.context().line).toBe(0);
    await user.pointer("[/MouseLeft]");
    expect([save.mock.calls.length, remove.mock.calls.length]).toEqual([0, 1]);
    key(view, "Enter");
    await act(async () => {});
    expect([save.mock.calls.length, remove.mock.calls.length]).toEqual([0, 2]);
  });

  it("押したボタンから外へドラッグして戻しても実行せず、元の番号で Enter を押せる", async () => {
    const controller = new BufferController();
    const save = register(controller, "save");
    const remove = register(controller, "delete");
    const { views, handles } = mount(controller);
    const view = views[1];
    act(() => handles[1].jumpTo(2));
    const user = userEvent.setup();
    const [first, second] = view.contentDOM.querySelectorAll(".cm-menu-button");
    vi.spyOn(view, "posAndSideAtCoords").mockReturnValue({
      pos: view.state.doc.line(3).from,
      assoc: 1,
    });

    key(view, "1");
    await user.pointer([
      { target: second, keys: "[MouseLeft>]" },
      { target: first },
      { target: second, keys: "[/MouseLeft]" },
    ]);
    key(view, "Enter");
    await act(async () => {});

    expect([save.mock.calls.length, remove.mock.calls.length]).toEqual([1, 0]);
  });

  it.each([
    { changed: "動作", change: { action: "next" }, after: [0, 1] },
    { changed: "質問", change: { seq: 2 }, after: [1, 0] },
  ])(
    "ボタンを押している間に同じ名前で $changed が替わると中止し、改めて押したときだけ実行する",
    async ({ change, after }) => {
      const controller = new BufferController();
      const save = register(controller, "save");
      const next = register(controller, "next");
      const original = { ...lines[1], seq: 1 };
      const { views, handles } = mount(controller, [lines[0], original]);
      const view = views[1];
      const button = () => view.contentDOM.querySelector(".cm-menu-button")!;

      fireEvent.mouseDown(button());
      act(() => handles[1].replaceAll([lines[0], { ...original, ...change }]));
      fireEvent.mouseUp(button());
      fireEvent.click(button());
      await act(async () => {});
      expect([save.mock.calls.length, next.mock.calls.length]).toEqual([0, 0]);

      await userEvent.click(button());
      expect([save.mock.calls.length, next.mock.calls.length]).toEqual(after);
    },
  );

  it("番号の入力後、押したボタンを離すまでに本文だけが更新されても、そのボタンを実行し、続く Enter にも番号を渡さない", async () => {
    const controller = new BufferController();
    const save = register(controller, "save");
    const remove = register(controller, "delete");
    const { views, handles } = mount(controller);
    const view = views[1];
    act(() => handles[1].jumpTo(2));
    const user = userEvent.setup();
    key(view, "1");
    await user.pointer({
      target: view.contentDOM.querySelectorAll(".cm-menu-number")[1],
      keys: "[MouseLeft>]",
    });
    act(() => handles[1].replaceAll([{ kind: "text", text: "新しい本文" }, ...lines.slice(1)]));
    await user.pointer("[/MouseLeft]");
    expect([save.mock.calls.length, remove.mock.calls.length]).toEqual([0, 1]);
    key(view, "Enter");
    await act(async () => {});
    expect([save.mock.calls.length, remove.mock.calls.length]).toEqual([0, 2]);
  });

  it("番号入力後のダブルクリックは見出しやボタンの余白で隣の操作を呼ばず、本文ならその行を開く", async () => {
    const controller = new BufferController();
    const open = vi.fn();
    const save = register(controller, "save");
    const { views, handles } = mount(controller, [
      { ...lines[0], open },
      { kind: "heading", text: "操作" },
      lines[1],
    ]);
    const view = views[1];
    act(() => handles[1].jumpTo(2));

    for (const row of [".cm-kind-heading", ".cm-menu", ".cm-kind-text"]) {
      key(view, "1");
      fireEvent.doubleClick(view.contentDOM.querySelector(row)!);
      await act(async () => {});
    }

    expect(save).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledOnce();
  });

  it("メニューの行のボタンを 1 回クリックすると、カーソルがそのボタンへ移ってその動作が実行され、ダブルクリックの 2 回目では実行されない", async () => {
    const controller = new BufferController();
    const save = register(controller, "save");
    const remove = register(controller, "delete");
    const { views } = mount(controller);
    const view = views[1];
    const second = () => view.contentDOM.querySelectorAll(".cm-menu-button")[1];

    fireEvent.click(second(), { detail: 1 });
    await act(async () => {});
    fireEvent.click(second(), { detail: 2 });
    fireEvent.doubleClick(second());
    await act(async () => {});

    expect([save.mock.calls.length, remove.mock.calls.length]).toEqual([0, 1]);
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(3);
  });
  it("lines を持つ動作のキーは、カーソルの行の種類が合うときだけ同じキーのほかの動作より先にその動作を呼び、合わない行では同じキーのほかの動作を呼ぶ", async () => {
    const controller = new BufferController({
      keymap: {
        load: async () => ({
          version: 1,
          entries: [
            { keys: "x", context: "normal", to: { action: "any.line" } },
            { keys: "x", context: "normal", to: { action: "menu.only" } },
          ],
        }),
        subscribe: () => () => {},
        save: vi.fn(),
      },
    });
    const onMenu = register(controller, "menu.only", vi.fn(), { lines: ["menu"] });
    const anywhere = register(controller, "any.line");
    const { views, handles } = mount(controller);
    await act(async () => {});
    key(views[1], "x");
    act(() => handles[1].jumpTo(1));
    key(views[1], "x");
    await act(async () => {});

    expect([anywhere.mock.calls.length, onMenu.mock.calls.length]).toEqual([1, 1]);
  });
});

describe("キーとコマンド", () => {
  it("Space の直後に同じ割り当てを再取得しても w でワークスペースを選べる", async () => {
    let refresh = () => {};
    const controller = new BufferController({
      keymap: {
        load: async () => ({ version: 1, entries: [] }),
        subscribe: (callback) => {
          refresh = callback;
          return () => {};
        },
        save: vi.fn(),
      },
    });
    const choose = register(controller, "workspace.select");
    const { views } = mount(controller);
    await act(async () => {});
    key(views[1], " ");
    await act(async () => refresh());
    key(views[1], "w");
    expect(choose).toHaveBeenCalledTimes(1);
  });
  it("Space と Space s で候補が変わり、Ctrl+[ と Esc で元のウィンドウに戻る", () => {
    const controller = new BufferController();
    register(controller, "stock.send.all");
    register(controller, "stock.question");
    const { views } = mount(controller);
    const view = views[1];
    key(view, " ");
    expect(screen.getByLabelText("続けて押せるキー").textContent).toBe(
      "Spaceq stock.questions +送るm ツリーを開く・閉じる",
    );
    key(view, "s");
    expect(screen.getByLabelText("続けて押せるキー").textContent).toBe("Space sa stock.send.all");
    key(view, "[", true);
    expect(controller.snapshot().prefix).toBe("");
    expect(view.hasFocus).toBe(true);
    key(view, " ");
    key(view, "Escape");
    expect(controller.snapshot().prefix).toBe("");
  });
  it("Space の候補には、今の画面で押しても動かない動作のキーを出さない", () => {
    const controller = new BufferController();
    register(controller, "stock.send.all", vi.fn(), { views: ["conversation"] });
    register(controller, "stock.list", vi.fn(), { views: ["conversation"] });
    register(controller, "search.open");
    const { views } = mount(controller, lines, { view: "inbox" });
    key(views[1], " ");
    expect(screen.getByLabelText("続けて押せるキー").textContent).toBe(
      "Spacef search.openm ツリーを開く・閉じる",
    );
  });
  it("Space の候補には、今の画面で動く動作のキーを出す", () => {
    const controller = new BufferController();
    register(controller, "stock.send.all", vi.fn(), { views: ["conversation"] });
    register(controller, "stock.list", vi.fn(), { views: ["conversation"] });
    register(controller, "search.open");
    const { views } = mount(controller, lines, { view: "conversation" });
    key(views[1], " ");
    expect(screen.getByLabelText("続けて押せるキー").textContent).toBe(
      "Spacel stock.lists +送るf search.openm ツリーを開く・閉じる",
    );
  });
  it("設定の割り当てが無い動作を指すあいだは、そのキーが既定の動作を呼び、動作ができると設定の割り当てが効く", async () => {
    const save = vi.fn();
    const controller = new BufferController({
      keymap: {
        load: async () => ({
          version: 1,
          entries: [{ keys: "<Space>q", context: "normal", to: { action: "example.later" } }],
        }),
        subscribe: () => () => {},
        save,
      },
    });
    const question = register(controller, "stock.question");
    const { views } = mount(controller);
    await act(async () => {});
    key(views[1], " ");
    key(views[1], "q");
    let later = vi.fn();
    act(() => {
      later = register(controller, "example.later");
    });
    key(views[1], " ");
    key(views[1], "q");
    await act(async () => {});
    expect({
      question: question.mock.calls.length,
      later: later.mock.calls.length,
      saved: save.mock.calls.length,
    }).toEqual({ question: 1, later: 1, saved: 0 });
  });
  it("設定の割り当てが無い動作を指すキーへ :map すると、その割り当てとの重なりを確かめ、y で外す行と新しい行を保存する", async () => {
    const save = vi.fn(async () => {});
    const other: KeymapEntry = {
      keys: "<Space>T",
      context: "normal",
      to: { action: "example.elsewhere" },
    };
    const controller = new BufferController({
      keymap: {
        load: async () => ({ version: 1, entries: [other] }),
        subscribe: () => () => {},
        save,
      },
    });
    register(controller, "example.here", vi.fn(), { views: ["conversation"] });
    const stop = controller.start();
    await act(async () => {});
    await controller.command("map <Space>T example.here");
    const confirmation = controller.snapshot().confirmation?.text;
    controller.answer(new KeyboardEvent("keydown", { key: "y" }));
    await act(async () => {});
    stop();
    expect({ confirmation, saved: save.mock.calls }).toEqual({
      confirmation:
        "Space T は「example.elsewhere」に使われています。新しい割り当てを使いますか? (y: 新しい割り当て / n: 今のまま)",
      saved: [
        [{ keys: "<Space>T", context: "normal", to: null }],
        [{ keys: "<Space>T", context: "normal", to: { action: "example.here" } }],
      ],
    });
  });
  it("設定の割り当てが無い動作を指すキーへ、既定の動作と画面の重ならない動作を :map しても、確認はその割り当てだけを示し、y のあとも既定の動作がそのキーで動く", async () => {
    const save = vi.fn(async () => {});
    const controller = new BufferController({
      keymap: {
        load: async () => ({
          version: 1,
          entries: [{ keys: "zo", context: "normal", to: { action: "example.elsewhere" } }],
        }),
        subscribe: () => () => {},
        save,
      },
    });
    const expand = register(controller, "diff.expand", vi.fn(), { views: ["conversation"] });
    register(controller, "files.folder-open", vi.fn(), { views: ["file-tree"] });
    register(controller, "example.here", vi.fn(), { views: ["inbox"] });
    const { views } = mount(controller, lines, { view: "conversation" });
    await act(async () => {});
    await act(() => controller.command("map zo example.here"));
    const confirmation = controller.snapshot().confirmation?.text;
    await act(async () => {
      controller.answer(new KeyboardEvent("keydown", { key: "y" }));
    });
    key(views[1], "z");
    key(views[1], "o");
    expect({ confirmation, expanded: expand.mock.calls.length }).toEqual({
      confirmation:
        "z o は「example.elsewhere」に使われています。新しい割り当てを使いますか? (y: 新しい割り当て / n: 今のまま)",
      expanded: 1,
    });
  });
  it("設定の割り当てが無い動作を指す行のあとに同じキーの別の動作の行があっても、:map はその割り当てとの重なりを確かめる", async () => {
    const controller = new BufferController({
      keymap: {
        load: async () => ({
          version: 1,
          entries: [
            { keys: "zo", context: "normal", to: { action: "example.elsewhere" } },
            { keys: "zo", context: "normal", to: { action: "example.timeline" } },
          ],
        }),
        subscribe: () => () => {},
        save: vi.fn(async () => {}),
      },
    });
    register(controller, "example.timeline", vi.fn(), { views: ["timeline"] });
    register(controller, "example.here", vi.fn(), { views: ["inbox"] });
    mount(controller);
    await act(async () => {});
    await act(() => controller.command("map zo example.here"));
    expect(controller.snapshot().confirmation?.text).toBe(
      "z o は「example.elsewhere」に使われています。新しい割り当てを使いますか? (y: 新しい割り当て / n: 今のまま)",
    );
  });
  it("設定の割り当てが無い動作を指す行を後の行で外したキーへ :map すると、確かめずに新しい行を保存する", async () => {
    const save = vi.fn(async () => {});
    const controller = new BufferController({
      keymap: {
        load: async () => ({
          version: 1,
          entries: [
            { keys: "zo", context: "normal", to: { action: "example.elsewhere" } },
            { keys: "zo", context: "normal", to: null },
          ],
        }),
        subscribe: () => () => {},
        save,
      },
    });
    register(controller, "example.here", vi.fn(), { views: ["inbox"] });
    mount(controller);
    await act(async () => {});
    await act(() => controller.command("map zo example.here"));
    expect({
      confirmation: controller.snapshot().confirmation,
      saved: save.mock.calls,
    }).toEqual({
      confirmation: null,
      saved: [[{ keys: "zo", context: "normal", to: { action: "example.here" } }]],
    });
  });
  it("設定の再配信後も同じ EditorView で、新しいキーだけ動く", async () => {
    let changed = () => {};
    let config: KeymapConfig = { version: 1, entries: [] };
    const controller = new BufferController({
      keymap: {
        load: async () => config,
        subscribe: (fn) => {
          changed = fn;
          return () => {};
        },
        save: vi.fn(),
      },
    });
    const run = register(controller, "stock.question");
    const { views } = mount(controller);
    const view = views[1];
    await act(async () => {});
    key(view, " ");
    key(view, "q");
    expect(run).toHaveBeenCalledTimes(1);
    config = {
      version: 1,
      entries: [
        { keys: "<Space>q", context: "normal", to: null },
        { keys: "Q", context: "normal", to: { action: "stock.question" } },
      ],
    };
    await act(async () => changed());
    key(view, " ");
    key(view, "q");
    expect(run).toHaveBeenCalledTimes(1);
    key(view, "Q");
    expect(run).toHaveBeenCalledTimes(2);
    expect(EditorView.findFromDOM(view.dom)).toBe(view);
  });
  it("コマンド行は完全一致で引き、IME の Enter は実行しない", async () => {
    const controller = new BufferController();
    const run = vi.fn();
    controller.commands.register({ name: "help", label: "ヘルプ", run });
    const { views } = mount(controller);
    key(views[1], ":");
    expect(controller.snapshot().mode).toBe("COMMAND");
    const input = screen.getByRole("textbox", { name: "コマンド" });
    fireEvent.change(input, { target: { value: "help" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(run).toHaveBeenCalledTimes(0);
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {});
    expect(run).toHaveBeenCalledTimes(1);
    key(views[1], ":");
    fireEvent.change(screen.getByRole("textbox", { name: "コマンド" }), { target: { value: "s" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "コマンド" }), { key: "Enter" });
    await act(async () => {});
    expect(screen.getByRole("alert").textContent).toBe(
      "! コマンド :s はありません。:h で一覧を見られます",
    );
  });
});

describe("ウィンドウとジャンプ", () => {
  it("Ctrl+w の左右移動は存在するウィンドウの端で止まる", () => {
    const controller = new BufferController();
    const { views } = mount(controller);
    const [tree, main] = views;
    key(main, "w", true);
    key(main, "l");
    expect(main.hasFocus).toBe(true);
    key(main, "w", true);
    key(main, "h");
    expect(tree.hasFocus).toBe(true);
    key(tree, "w", true);
    key(tree, "l");
    expect(main.hasFocus).toBe(true);
  });
  it("pushJump は動かさず、Ctrl+o で積んだ行へ移る", () => {
    const controller = new BufferController();
    const { handles, views } = mount(controller);
    const main = views[1];
    handles[1].pushJump(2);
    expect(main.state.doc.lineAt(main.state.selection.main.head).number).toBe(1);
    key(main, "o", true);
    expect(main.state.doc.lineAt(main.state.selection.main.head).number).toBe(3);
  });
  it("右の表示を開いて Ctrl+h で前へ戻り、空なら閉じる", () => {
    const controller = new BufferController();
    const { views } = mount(controller, lines, { right: true });
    act(() => {
      controller.openRight({ view: "toc", target: "c1" });
      controller.openRight({ view: "stock", target: "c1" });
    });
    key(views[2], "h", true);
    expect(controller.right.current).toEqual({ view: "toc", target: "c1" });
    key(views[2], "h", true);
    expect(controller.right.current).toBeNull();
  });
});

describe("画面の復元とコピー", () => {
  it("再表示では行の識別子でカーソルを戻し、別のタブの位置には影響しない", () => {
    const controller = new BufferController();
    const first = mount(controller, [
      { kind: "text", text: "一", id: "one" },
      { kind: "text", text: "二", id: "two" },
    ]);
    act(() => first.handles[1].jumpTo(1));
    first.unmount();
    const next = new BufferController({ positions: controller.positions });
    const restored = mount(next, [
      { kind: "text", text: "二", id: "two" },
      { kind: "text", text: "一", id: "one" },
    ]);
    expect(
      restored.views[1].state.doc.lineAt(restored.views[1].state.selection.main.head).number,
    ).toBe(1);
    expect(restored.views[1].state.doc.line(1).text).toBe("二");
    expect(new BufferController().positions.position("/:main:main")).toBeNull();
  });
  it("y の待機と取消しや f の引数では書き込まず、別のバッファと同じ文を連続でコピーできる", () => {
    const write = vi.fn(async (_text: string) => {});
    const controller = new BufferController({
      clipboard: { secure: true, fallback: vi.fn(), write, notify: vi.fn() },
    });
    const { views } = mount(controller, [{ kind: "text", text: "ab😀 yep" }]);
    const [tree, main] = views;
    key(main, "y");
    key(main, "Escape");
    key(main, "f");
    key(main, "y");
    key(main, "y");
    expect(write.mock.calls).toEqual([]);
    key(main, "i");
    key(main, "w");
    expect(write.mock.calls).toEqual([["yep"]]);
    key(tree, "y");
    key(tree, "y");
    key(main, "0");
    key(main, "y");
    key(main, "w");
    key(main, "y");
    key(main, "w");
    expect(write.mock.calls).toEqual([["yep"], ["一覧\n"], ["ab"], ["ab"]]);
  });

  it("回数付きの行コピーは代替手段に一度渡し、書けなければ通知してレジスタに残す", () => {
    const fallback = vi.fn(() => false);
    const notify = vi.fn();
    const controller = new BufferController({
      clipboard: { secure: false, fallback, write: vi.fn(), notify },
    });
    const { views } = mount(controller, lines);
    for (const input of "2yy") key(views[1], input);
    const expected = "本文\n1  保存  内容を保存する\n";
    expect(fallback.mock.calls).toEqual([[expected]]);
    expect(notify.mock.calls).toEqual([
      ["クリップボードに書けませんでした。Vim のレジスタには入っています", "error"],
    ]);
    expect(Vim.getVimGlobalState_().registerController.getRegister('"').toString()).toBe(expected);
  });

  it("y で選択した文字は Vim のレジスタとコピーの手段へ渡す", async () => {
    const fallback = vi.fn(() => true);
    const controller = new BufferController({
      clipboard: { secure: false, fallback, write: vi.fn(), notify: vi.fn() },
    });
    const { views } = mount(controller, [{ kind: "text", text: "copy this" }]);
    key(views[1], "v");
    key(views[1], "l");
    key(views[1], "y");
    await act(async () => {});
    expect(fallback.mock.calls).toEqual([["co"]]);
  });
  it.each([
    { title: "a😀b", keys: ["l", "v"], expected: "😀" },
    { title: "ab😀", keys: ["$", "v", "Escape", "v"], expected: "😀" },
    { title: "a👩🏽‍🚀b", keys: ["l", "v", "h"], expected: "a👩🏽‍🚀" },
  ])(
    "見出し $title で $keys の後、選択した文字だけを y でコピーする",
    async ({ title, keys, expected }) => {
      const write = vi.fn(async (_text: string) => {});
      const controller = new BufferController({
        clipboard: { secure: true, fallback: vi.fn(), write, notify: vi.fn() },
      });
      const { views } = mount(controller, [
        { kind: "text", text: "<details>", markdown: true },
        { kind: "text", text: `<summary>${title}</summary>`, markdown: true },
        { kind: "text", text: "本文", markdown: true },
        { kind: "text", text: "</details>", markdown: true },
      ]);
      const view = views[1];
      for (const input of keys) key(view, input);
      expect(getCM(view)?.getSelection()).toBe(expected);
      expect(view.contentDOM.querySelector(".cm-buffer-visual-selection")?.textContent).toBe(
        expected,
      );
      key(view, "y");
      await act(async () => {});
      expect(Vim.getVimGlobalState_().registerController.getRegister('"').toString()).toBe(
        expected,
      );
      expect(write.mock.calls).toEqual([[expected]]);
    },
  );
  it.each([
    { text: "a😀b", keys: ["v", "l"], expected: "a😀" },
    { text: "aéb", keys: ["l", "v", "l"], expected: "éb" },
    { text: "a👍🏼b", keys: ["v", "2", "l"], expected: "a👍🏼b" },
  ])(
    "通常の行 $text で右へ選択を伸ばしても表示文字を切らずにコピーする",
    async ({ text, keys, expected }) => {
      const fallback = vi.fn(() => true);
      const controller = new BufferController({
        clipboard: { secure: false, fallback, write: vi.fn(), notify: vi.fn() },
      });
      const { views } = mount(controller, [{ kind: "text", text }]);
      for (const input of [...keys, "y"]) key(views[1], input);
      await act(async () => {});
      expect(fallback.mock.calls).toEqual([[expected]]);
    },
  );
  it.each([
    { operation: "追記", first: "👍", rest: "🏼", expected: "👍🏼" },
    { operation: "確定", first: "か", rest: "゙", expected: "が" },
  ])(
    "見出しの末尾の $first が $operation で1文字になったら選択色とコピーに同じ文字を使う",
    async ({ operation, first, rest, expected }) => {
      const write = vi.fn(async (_text: string) => {});
      const controller = new BufferController({
        clipboard: { secure: true, fallback: vi.fn(), write, notify: vi.fn() },
      });
      const { views, handles } = mount(controller, [{ kind: "text", text: "依頼" }]);
      const view = views[1];
      const handle = handles[1];
      const reply = (rows: string[], seq?: number): LineInfo[] =>
        rows.map((text) => ({ kind: "text", text, markdown: true, seq }));
      const title = "<summary>ab" + first;
      await act(async () => {
        handle.setTail("reply", reply(["<details open>", title]));
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      for (const input of ["G", "$", "v"]) key(view, input);
      expect(getCM(view)?.getSelection()).toBe(first);
      const complete = ["<details open>", title + rest + "</summary>", "本文", "</details>"];
      await act(async () => {
        if (operation === "追記") handle.setTail("reply", reply(complete));
        else handle.append(reply(["追加", ...complete], 2), ["reply"]);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(getCM(view)?.getSelection()).toBe(expected);
      expect(view.contentDOM.querySelector(".cm-buffer-visual-selection")?.textContent).toBe(
        expected,
      );
      key(view, "y");
      await act(async () => {});
      expect(Vim.getVimGlobalState_().registerController.getRegister('"').toString()).toBe(
        expected,
      );
      expect(write.mock.calls).toEqual([[expected]]);
    },
  );
  it.each([
    { title: "ab😀 next", keys: "llyE", expected: "😀 next" },
    { title: "abが next", keys: "llyw", expected: "が " },
    { title: "ab👍🏼 next", keys: "llyB", expected: "ab" },
    { title: "ab 👩🏽‍🚀", keys: "y2e", expected: "ab 👩🏽‍🚀" },
    { title: "ab 😀", keys: "wyW", expected: "😀" },
    { title: "ab😀 end", keys: "2yE", expected: "ab😀 end" },
  ])(
    "見出し $title の $keys はタグを語に含めず表示文字の境界までコピーする",
    ({ title, keys, expected }) => {
      const { views } = mount(new BufferController(), [
        { kind: "text", text: `<details><summary>${title}</summary>`, markdown: true },
        { kind: "text", text: "中身", markdown: true },
        { kind: "text", text: "</details>", markdown: true },
        { kind: "text", text: "次" },
      ]);
      for (const input of keys) key(views[1], input);
      expect(Vim.getVimGlobalState_().registerController.getRegister('"').toString()).toBe(
        expected,
      );
    },
  );

  it("ye の移動先が補った「詳細」なら、直前の改行までをコピーする", () => {
    const { views } = mount(
      new BufferController(),
      ["x", "<details>", "中身", "</details>"].map((text) => ({
        kind: "text",
        text,
        markdown: true,
      })),
    );
    for (const input of "ye") key(views[1], input);
    expect(Vim.getVimGlobalState_().registerController.getRegister('"').toString()).toBe("x\n");
  });

  it("閉じた節を越える ye は、移動先の最後の表示文字までの原文をコピーする", () => {
    const body = ["one", "<details><summary>字</summary>", "中身", "</details>", "👩🏽‍🚀 next"];
    const { views } = mount(
      new BufferController(),
      body.map((text) => ({ kind: "text", text, markdown: true })),
    );
    for (const input of "3ye") key(views[1], input);
    expect(Vim.getVimGlobalState_().registerController.getRegister('"').toString()).toBe(
      "one\n<details><summary>字</summary>\n中身\n</details>\n👩🏽‍🚀",
    );
  });

  it("絵文字で終わる単語の先へ E で選択を伸ばし、次の単語までコピーする", async () => {
    const fallback = vi.fn(() => true);
    const controller = new BufferController({
      clipboard: { secure: false, fallback, write: vi.fn(), notify: vi.fn() },
    });
    const { views } = mount(controller, [{ kind: "text", text: "ab👩🏽‍🚀 next more" }]);
    const view = views[1];
    for (const input of ["v", "E", "E", "y"]) key(view, input);
    await act(async () => {});
    expect(fallback.mock.calls).toEqual([["ab👩🏽‍🚀 next"]]);
  });
  it("節の本文の末尾の絵文字まで単語で選択して Esc で戻ると、同じ絵文字だけをコピーできる", async () => {
    const write = vi.fn(async (_text: string) => {});
    const controller = new BufferController({
      clipboard: { secure: true, fallback: vi.fn(), write, notify: vi.fn() },
    });
    const { views, handles } = mount(controller, [
      { kind: "text", text: "<details open>", markdown: true },
      { kind: "text", text: "ab👩🏽‍🚀", markdown: true },
      { kind: "text", text: "</details>", markdown: true },
      { kind: "text", text: "次" },
    ]);
    const view = views[1];
    act(() => handles[1].jumpTo(1));
    for (const input of ["v", "E"]) key(view, input);
    expect(getCM(view)?.getSelection()).toBe("ab👩🏽‍🚀");
    key(view, "Escape");
    expect(getCM(view)?.getCursor()).toEqual({ line: 1, ch: 2 });
    key(view, "v");
    key(view, "y");
    await act(async () => {});
    expect(write.mock.calls).toEqual([["👩🏽‍🚀"]]);
  });
  it("改行直前の文字に選択端を戻して y を押すと、行末の文字までコピーする", async () => {
    const fallback = vi.fn(() => true);
    const controller = new BufferController({
      clipboard: { secure: false, fallback, write: vi.fn(), notify: vi.fn() },
    });
    const { views } = mount(controller, [
      { kind: "text", text: "abcde" },
      { kind: "text", text: "fghij" },
    ]);
    for (const input of ["$", "v", "h", "o", "y"]) key(views[1], input);
    await act(async () => {});
    expect(fallback.mock.calls).toEqual([["de"]]);
  });
  it.each([
    { name: "下へ", start: [], end: ["G", "0", "l", "l"] },
    { name: "上へ", start: ["G"], end: ["g", "g", "0", "l", "l"] },
  ])(
    "Ctrl+v の矩形を $name 伸ばして選んだまま行が全部置き換わっても、y は矩形の全行の文字をコピーする",
    async ({ start, end }) => {
      const fallback = vi.fn(() => true);
      const controller = new BufferController({
        clipboard: { secure: false, fallback, write: vi.fn(), notify: vi.fn() },
      });
      const block: LineInfo[] = ["あいうえお", "かきくけこ", "さしすせそ", "たちつてと"].map(
        (text) => ({ kind: "text", text }),
      );
      const { views, handles } = mount(controller, block);
      for (const input of [...start, "l"]) key(views[1], input);
      key(views[1], "v", true);
      for (const input of end) key(views[1], input);

      await act(async () => {
        handles[1].replaceAll(block);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      key(views[1], "y");
      await act(async () => {});

      expect(fallback.mock.calls).toEqual([["いう\nきく\nしす\nちつ"]]);
    },
  );
  it.each([
    { name: "f", pending: "f", next: "と", copied: "いうえお\nきくけこ\nしすせそ\nちつてと" },
    { name: "回数の 2", pending: "2", next: "h", copied: "あい\nかき\nさし\nたち" },
  ])(
    "Ctrl+v の矩形で $name を打ちかけたまま行が全部置き換わっても、続けて打ったキーが打ちかけにつながり、y は矩形の全行の文字をコピーする",
    async ({ pending, next, copied }) => {
      const fallback = vi.fn(() => true);
      const controller = new BufferController({
        clipboard: { secure: false, fallback, write: vi.fn(), notify: vi.fn() },
      });
      const block: LineInfo[] = ["あいうえお", "かきくけこ", "さしすせそ", "たちつてと"].map(
        (text) => ({ kind: "text", text }),
      );
      const { views, handles } = mount(controller, block);
      key(views[1], "l");
      key(views[1], "v", true);
      for (const input of ["G", "0", "l", "l", pending]) key(views[1], input);

      await act(async () => {
        handles[1].replaceAll(block);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(getCM(views[1])?.state.vim?.status).toBe(pending);
      key(views[1], next);
      key(views[1], "y");
      await act(async () => {});

      expect(fallback.mock.calls).toEqual([[copied]]);
    },
  );
});

describe("Vim の移動を保った割り当て", () => {
  async function mappedBuffer(text: string[], entries: KeymapEntry[], secure = true) {
    const writes: string[] = [];
    const controller = new BufferController({
      keymap: {
        load: async () => ({ version: 1, entries }),
        subscribe: () => () => {},
        save: vi.fn(),
      },
      clipboard: {
        secure,
        write: async (value) => {
          writes.push(value);
        },
        fallback: (value) => {
          writes.push(value);
          return true;
        },
        notify: vi.fn(),
      },
    });
    const { views } = mount(
      controller,
      text.map((text) => ({ kind: "text", text, markdown: true })),
    );
    await act(async () => {});
    return { view: views[1], writes };
  }

  it.each([
    { keys: "yE", title: "ab😀 next", expected: "😀 next" },
    { keys: "vwy", title: "abが! next", expected: "が!" },
    { keys: "yB", title: "ab👍🏼 next", expected: "ab" },
    { keys: "y<C-BS>", title: "abc", expected: "ab" },
    { keys: "y<S-BS>", title: "が next", expected: "が " },
    { keys: "y<C-Space>", title: "abc", expected: "c" },
    { keys: "v<S-Space>y", title: "abが next", expected: "が n" },
    { keys: "yge", title: "👩🏽‍🚀 😀 next", expected: "👩🏽‍🚀 😀" },
    { keys: "ygE", title: "a!😀", expected: "a!😀" },
  ])(
    "見出し $title で割り当てた $keys は表示文字を分けずタグも含めずにコピーする",
    async ({ keys, title, expected }) => {
      const { view, writes } = await mappedBuffer(
        [`<details><summary>${title}</summary>`, "中身", "</details>"],
        [{ keys: "X", context: "normal", to: { keys } }],
      );
      await act(async () => {
        for (const input of "llX") key(view, input);
      });
      expect(writes).toEqual([expected]);
      expect(Vim.getVimGlobalState_().registerController.getRegister('"').toString()).toBe(
        expected,
      );
    },
  );

  it.each([
    { keys: "<Space>vy", expected: "b" },
    { keys: "<End>vy", expected: "字" },
    { keys: "f<lt>vy", expected: "<" },
  ])("割り当てた $keys の特殊キーを移動と文字の引数で使い分ける", async ({ keys, expected }) => {
    const { view, writes } = await mappedBuffer(
      ["<details><summary>ab👩🏽‍🚀b<字</summary>", "中身", "</details>"],
      [{ keys: "X", context: "normal", to: { keys } }],
    );
    await act(async () => {
      for (const input of "llX") key(view, input);
    });
    expect(writes).toEqual([expected]);
  });

  it("Ctrl+n と割り当てた Ctrl+p は閉じた節を飛ばし、見出しと同じ表示の桁へ動く", async () => {
    const { view, writes } = await mappedBuffer(
      ["<details><summary>abc</summary>", "本文", "</details>", "xyz"],
      [{ keys: "X", context: "normal", to: { keys: "<C-p>vy" } }],
    );
    await act(async () => {
      key(view, "l");
      key(view, "n", true);
      key(view, "v");
      key(view, "y");
      key(view, "X");
    });
    expect(writes).toEqual(["y", "b"]);
  });

  it("前の語末へ移り、さらに前へ選択すると閉じた節を飛ばして絵文字までの原文を選ぶ", async () => {
    const rows = ["a😀👩🏽‍🚀", "<details><summary>title</summary>", "本文", "</details>", "次"];
    const { view, writes } = await mappedBuffer(rows, [
      { keys: "X", context: "normal", to: { keys: "GgevgE" } },
    ]);
    await act(async () => key(view, "X"));
    expect(getCM(view)?.getSelection()).toBe("👩🏽‍🚀\n<details><summary>title");
    await act(async () => key(view, "y"));
    expect(writes).toEqual(["👩🏽‍🚀\n<details><summary>title"]);
  });

  it("直接入力の Ctrl+Space は絵文字の先まで進み、Ctrl+Backspace で元の語をコピーする", async () => {
    const { view, writes } = await mappedBuffer(
      ["<details><summary>a😀 b</summary>", "本文", "</details>"],
      [],
    );
    key(view, " ", true);
    key(view, "y");
    key(view, "Backspace", true);
    expect(writes).toEqual(["a😀 "]);
  });

  it("逆向きの語末への回数には空行と見出しを数え、選択の両端の間は原文でコピーする", async () => {
    const rows = [
      "a😀",
      "",
      "<details><summary>foo bar</summary>",
      "隠れた本文",
      "</details>",
      "が",
    ];
    const { view, writes } = await mappedBuffer(rows, []);
    for (const input of "G2y2gE") key(view, input);
    expect(writes).toEqual([rows.join("\n").slice(1)]);
  });

  it("割り当てた y の検索欄で取り消した後、検索を確定すると一致の直前までを一度コピーする", async () => {
    const { view, writes } = await mappedBuffer(
      ["first next word"],
      [{ keys: "X", context: "normal", to: { keys: "y/" } }],
    );
    key(view, "X");
    const input = () => view.dom.querySelector(".cm-vim-panel input")!;
    fireEvent.keyDown(input(), { key: "Escape", keyCode: 27 });
    expect(writes).toEqual([]);
    key(view, "X");
    fireEvent.input(input(), { target: { value: "next" } });
    await act(async () => {
      fireEvent.keyDown(input(), { key: "Enter", keyCode: 13 });
    });
    expect(writes).toEqual(["first "]);
  });

  it("割り当てた y に続く検索は空白を含む検索語の直前までをコピーする", async () => {
    const { view, writes } = await mappedBuffer(
      ["first next word"],
      [{ keys: "X", context: "normal", to: { keys: "y/next<Space>word<CR>" } }],
    );
    key(view, "X");
    expect(writes).toEqual(["first "]);
  });

  it("割り当ての中のキーは別の割り当てを呼ばず、回数だけ閉じた節を越えて移動する", async () => {
    const { view } = await mappedBuffer(
      ["one", "<details><summary>字</summary>", "中身", "</details>", "👩🏽‍🚀 next"],
      [
        { keys: "X", context: "normal", to: { keys: "e" } },
        { keys: "e", context: "normal", to: { keys: "gg" } },
      ],
    );
    key(view, "3");
    key(view, "X");
    expect(getCM(view)?.getCursor()).toEqual({ line: 4, ch: 0 });
    key(view, "e");
    expect(getCM(view)?.getCursor()).toEqual({ line: 0, ch: 0 });
  });

  it("割り当てた下矢印は閉じた節を飛ばし、選択の y は両端の間の原文を含める", async () => {
    const text = ["one", "<details><summary>字</summary>", "中身", "</details>", "two"];
    const { view, writes } = await mappedBuffer(text, [
      { keys: "X", context: "visual", to: { keys: "<Down>y" } },
    ]);
    key(view, "j");
    key(view, "V");
    await act(async () => key(view, "X"));
    expect(writes).toEqual([text.slice(1).join("\n") + "\n"]);
  });

  it("y を押してから割り当てた単語移動を使うと、見出しだけをコピーする", async () => {
    const { view, writes } = await mappedBuffer(
      ["<details><summary>word</summary>", "中身", "</details>"],
      [{ keys: "X", context: "normal", to: { keys: "E" } }],
    );
    key(view, "y");
    key(view, "X");
    expect(writes).toEqual(["word"]);
  });

  it("割り当てた検索語の中の移動キーは検索に使い、Enter の後に見出しをコピーする", async () => {
    const { view, writes } = await mappedBuffer(
      ["before", "<details><summary>word</summary>", "中身", "</details>"],
      [{ keys: "X", context: "normal", to: { keys: "/word<CR>yE" } }],
    );
    key(view, "X");
    expect(writes).toEqual(["word"]);
  });

  it("割り当てたコピーの直後に移動しても、移動前の行を一度だけクリップボードに書く", async () => {
    const { view, writes } = await mappedBuffer(
      ["first", "next"],
      [{ keys: "X", context: "normal", to: { keys: "yyj" } }],
    );
    key(view, "X");
    expect(writes).toEqual(["first\n"]);
    expect(getCM(view)?.getCursor()).toEqual({ line: 1, ch: 0 });
  });

  it("割り当てで同じ行を二度と次の行を一度コピーすると代替手段にも順番に三度書く", async () => {
    const { view, writes } = await mappedBuffer(
      ["first", "next"],
      [{ keys: "X", context: "normal", to: { keys: 'yy"ayyjyy<Esc>' } }],
      false,
    );
    key(view, "X");
    expect(writes).toEqual(["first\n", "first\n", "next\n"]);
    expect(Vim.getVimGlobalState_().registerController.getRegister("a").toString()).toBe("first\n");
  });

  it("割り当てた y の取消しと f・t の引数では書き込まず、最後の y に続けた単語をコピーする", async () => {
    const { view, writes } = await mappedBuffer(
      ["aey foo"],
      [{ keys: "X", context: "normal", to: { keys: "y<Esc>fetywy" } }],
    );
    key(view, "X");
    expect(writes).toEqual([]);
    key(view, "i");
    key(view, "w");
    expect(writes).toEqual(["foo"]);
  });

  it("f の次の i は文字を探し、単独の i は入力欄の動作を呼ぶ", () => {
    const controller = new BufferController();
    const open = register(controller, "prompt.open");
    const { views } = mount(controller, [{ kind: "text", text: "find it" }]);
    key(views[1], "f");
    key(views[1], "i");
    expect(views[1].state.selection.main.head).toBe(1);
    expect(open).toHaveBeenCalledTimes(0);
    key(views[1], "i");
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe("ウィンドウの表示", () => {
  it("q は右のウィンドウを閉じて主へ戻す", () => {
    const controller = new BufferController();
    const { views } = mount(controller, lines, { right: true });
    expect(screen.getByRole("region", { name: "目次" })).toBeInTheDocument();
    key(views[1], "q");
    expect(screen.queryByRole("region", { name: "目次" })).toBeNull();
    expect(views[1].hasFocus).toBe(true);
  });
  it("右のウィンドウの境目をダブルクリックすると、覚えた幅が 23rem に戻る", () => {
    const values = new Map([
      [
        "sukuna:positions:v1",
        JSON.stringify({
          positions: [],
          right: { current: null, stack: [] },
          active: "main",
          commands: [],
          jumps: [],
          rightWidth: 30,
        }),
      ],
    ]);
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const controller = new BufferController({ positions: new PositionStore(storage) });
    mount(controller, lines, { right: true });
    const right = screen.getByRole("region", { name: "目次" }).parentElement!;
    expect(right.style.width).toBe("30rem");
    fireEvent.doubleClick(screen.getByRole("separator", { name: "右のウィンドウの幅" }));
    expect(right.style.width).toBe("23rem");
    controller.positions.flush();
    expect(new PositionStore(storage).rightWidth()).toBe(23);
  });
  it("主のウィンドウを操作中に右のウィンドウの境目を押してドラッグし、続けて j を押すと、主のウィンドウのカーソルが下の行へ動く", () => {
    const controller = new BufferController();
    mount(
      controller,
      [
        { kind: "text", text: "一" },
        { kind: "text", text: "二" },
      ],
      { right: true },
    );
    expect(controller.currentLine()?.text).toBe("一");
    const right = screen.getByRole("region", { name: "目次" }).parentElement!;
    const edge = screen.getByRole("separator", { name: "右のウィンドウの幅" });
    const interaction = controller.interactionRevision();
    fireEvent.pointerDown(edge, { button: 0, clientX: 600 });
    fireEvent.mouseDown(edge, { button: 0, clientX: 600 });
    fireEvent.pointerMove(window, { clientX: 900 });
    fireEvent.pointerUp(window, { clientX: 900 });
    fireEvent.mouseUp(edge, { button: 0, clientX: 900 });
    fireEvent.click(edge, { button: 0, clientX: 900 });
    expect(right.style.width).toBe("16rem");
    expect(controller.interactionRevision()).toBe(interaction);
    act(() => {
      fireEvent.keyDown(document.activeElement!, { key: "j" });
    });
    expect(controller.snapshot().active).toBe("main");
    expect(controller.currentLine()?.text).toBe("二");
  });
  it("右のウィンドウの境目を押して横に動かすまでは、覚えた幅を変えない", () => {
    const positions = new PositionStore();
    positions.setRightWidth(30);
    mount(new BufferController({ positions }), lines, { right: true });
    const right = screen.getByRole("region", { name: "目次" }).parentElement!;
    right.parentElement!.getBoundingClientRect = () => new DOMRect(0, 0, 65 * 16, 600);
    const edge = screen.getByRole("separator", { name: "右のウィンドウの幅" });
    fireEvent.pointerDown(edge, { button: 0, clientX: 500, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 500, clientY: 300 });
    expect([right.style.width, positions.rightWidth()]).toEqual(["30rem", 30]);
    fireEvent.pointerMove(window, { clientX: 480, clientY: 300 });
    fireEvent.pointerUp(window, { clientX: 480, clientY: 300 });
    expect([right.style.width, positions.rightWidth()]).toEqual(["20rem", 20]);
  });
  it("右のウィンドウの境目をドラッグしているあいだに右のウィンドウが閉じると、閉じたときの幅を覚え、その後の動きでは変えない", () => {
    const controller = new BufferController();
    const { views } = mount(controller, lines, { right: true });
    const right = screen.getByRole("region", { name: "目次" }).parentElement!;
    right.parentElement!.getBoundingClientRect = () => new DOMRect(0, 0, 200 * 16, 600);
    const edge = screen.getByRole("separator", { name: "右のウィンドウの幅" });
    fireEvent.pointerDown(edge, { button: 0, clientX: 1000 });
    fireEvent.pointerMove(window, { clientX: 840 });
    expect(right.style.width).toBe("33rem");
    key(views[1], "q");
    expect(screen.queryByRole("region", { name: "目次" })).toBeNull();
    fireEvent.pointerMove(window, { clientX: 680 });
    fireEvent.pointerUp(window, { clientX: 680 });
    act(() => controller.openRight({ view: "toc", target: "c1" }));
    expect(screen.getByRole("region", { name: "目次" }).parentElement!.style.width).toBe("33rem");
  });
});

describe("入力欄から戻る先", () => {
  it("i で開いた入力欄からコマンド行を開いて戻っても、閉じると元のウィンドウへ戻る", () => {
    const close = vi.fn();
    const controller = new BufferController({
      prompt: () => ({
        label: "指示",
        target: "会話",
        verb: "送る",
        initialText: "書きかけ",
        submit: vi.fn(),
        close,
      }),
    });
    const { views, container } = mount(controller);
    key(views[1], "i");
    const prompt = EditorView.findFromDOM(
      container.querySelectorAll<HTMLElement>(".cm-editor")[2],
    )!;
    key(prompt, "[", true);
    key(prompt, ":");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "コマンド" }), {
      key: "[",
      ctrlKey: true,
    });
    key(prompt, "[", true);
    expect(close.mock.calls).toEqual([["書きかけ"]]);
    expect(views[1].hasFocus).toBe(true);
  });
});

describe("メニューの番号", () => {
  it("初期表示・追記・削除のあとも、ウィンドウ全体で上から 1 から番号を振る", async () => {
    const controller = new BufferController();
    const { handles, views } = mount(controller);
    expect(views[1].state.doc.toString()).toBe(
      "本文\n1  保存  内容を保存する\n2  削除  内容を削除する",
    );
    act(() => handles[1].append([{ kind: "menu", text: "続ける  次へ進む", action: "save" }]));
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(views[1].state.doc.line(4).text).toBe("3  続ける  次へ進む");
    act(() => handles[1].replace(1, 2, []));
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(views[1].state.doc.toString()).toBe(
      "本文\n1  削除  内容を削除する\n2  続ける  次へ進む",
    );
  });
});

describe("別画面へのジャンプ", () => {
  it("開く処理が描画を待たなくても、新しい画面のバッファに位置を置く", async () => {
    const controller = new BufferController({ url: "/issues/i1" });
    const first = mount(controller, [{ kind: "text", text: "issue" }]);
    controller.jumps.push({ url: "/conversations/c1", window: "main", line: 2 });
    controller.options.navigate = () => {
      first.rerender(
        <Layout
          controller={controller}
          main={
            <Buffer
              key="conversation"
              side="main"
              lines={[
                { kind: "text", text: "一" },
                { kind: "text", text: "二" },
                { kind: "text", text: "三" },
              ]}
              onReady={() => {}}
            />
          }
        />,
      );
    };
    await act(async () => controller.jumpBack());
    const view = lineView(first.container);
    expect(view.state.doc.toString()).toBe("一\n二\n三");
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(3);
  });
  it("読み込み表示は主ウィンドウのフォーカスを受け取り、保存済みの位置とジャンプを本文へ渡す", async () => {
    const url = "/conversations/c1";
    const position = { line: 2, column: 0, topLine: 2 };
    const controller = new BufferController({ url: "/issues/i1" });
    controller.positions.setPosition(`${url}:main:main`, position);
    controller.jumps.push({ url, window: "main", line: 1 });
    const first = mount(controller, [{ kind: "text", text: "issue" }]);
    controller.options.navigate = () =>
      first.rerender(<Layout controller={controller} main={<Skeleton side="main" />} />);

    await act(async () => key(first.views[1], "o", true));
    expect(screen.getByRole("status", { name: "読み込み中" })).toContainElement(
      document.activeElement as HTMLElement,
    );
    expect(controller.positions.position(`${url}:main:main`)).toEqual(position);
    first.rerender(
      <Layout
        controller={controller}
        main={
          <Buffer
            side="main"
            lines={[
              { kind: "text", text: "一" },
              { kind: "text", text: "二" },
              { kind: "text", text: "三" },
            ]}
            onReady={() => {}}
          />
        }
      />,
    );
    expect(controller.currentLine()?.text).toBe("二");
    expect(screen.getByRole("textbox", { name: "バッファ" })).toHaveFocus();
    expect(controller.positions.position(`${url}:main:main`)).toEqual(position);
  });
});

describe("Ctrl+o で記録の行へ戻る", () => {
  const record: LineInfo[] = [
    { kind: "text", text: "発言", seq: 1, seqLine: 0 },
    { kind: "tool", text: "▸ 結果", seq: 2, id: "result:2" },
    { kind: "text", text: "末尾", seq: 3, seqLine: 0 },
  ];
  const opened: LineInfo[] = [
    { kind: "tool", text: "▾ 結果", seq: 2, id: "result:2" },
    { kind: "tool", text: "一行目", seq: 2, seqLine: 0 },
    { kind: "tool", text: "二行目", seq: 2, seqLine: 1 },
  ];
  it.each([
    {
      name: "主のウィンドウで口が畳んだ記録を開くと、開いた本文の行",
      window: "main",
      opener: "opens",
      jump: { line: 4, seq: 2, seqLine: 1 },
      doc: "発言\n▾ 結果\n一行目\n二行目\n末尾",
      cursor: "二行目",
    },
    {
      name: "口の無い表示では、記録と本文の行番号で探した行",
      window: "main",
      opener: "none",
      jump: { line: 0, seq: 3, seqLine: 0 },
      doc: "発言\n▸ 結果\n末尾",
      cursor: "末尾",
    },
    {
      name: "口が開かない記録では、記録と本文の行番号で探した行",
      window: "main",
      opener: "closed",
      jump: { line: 0, seq: 3, seqLine: 0 },
      doc: "発言\n▸ 結果\n末尾",
      cursor: "末尾",
    },
    {
      name: "どれでも見つからないと、積んだときの行番号",
      window: "main",
      opener: "none",
      jump: { line: 1, seq: 9, seqLine: 0 },
      doc: "発言\n▸ 結果\n末尾",
      cursor: "▸ 結果",
    },
    {
      name: "右のウィンドウでは口を使わず、無ければ積んだときの行番号",
      window: "right",
      opener: "opens",
      jump: { line: 2, seq: 2, seqLine: 1 },
      doc: "発言\n▸ 結果\n末尾",
      cursor: "末尾",
    },
  ] as const)(
    "$name に置き、その行を画面の先頭に出す",
    async ({ window, opener, jump, doc, cursor }) => {
      const controller = new BufferController();
      const handles: Record<string, BufferHandle> = {};
      const view = { main: "conversation", right: "thread" }[window];
      const result = render(
        <Layout
          controller={controller}
          main={
            <Frame title="会話" side="main">
              <Buffer
                side="main"
                viewName="conversation"
                lines={record}
                onReady={(h) => (handles.main = h)}
              />
            </Frame>
          }
          right={
            <Frame title="スレッド" side="right">
              <Buffer
                side="right"
                viewName="thread"
                lines={record}
                onReady={(h) => (handles.right = h)}
              />
            </Frame>
          }
        />,
      );
      if (opener !== "none")
        controller.registerRecordOpener(view, (seq, seqLine) => {
          if (opener === "closed") return undefined;
          handles[window].replace(1, 2, opened);
          return { seq, seqLine };
        });
      controller.jumps.push({ url: "/", window, ...jump });
      const scroll = vi.spyOn(EditorView, "scrollIntoView");
      try {
        await act(async () => controller.jumpBack());
        const target = EditorView.findFromDOM(
          within(
            result.getByRole("region", { name: window === "main" ? "会話" : "スレッド" }),
          ).getByRole("textbox", { name: "バッファ" }),
        )!;
        const line = target.state.doc.lineAt(target.state.selection.main.head);
        expect({ doc: target.state.doc.toString(), cursor: line.text }).toEqual({ doc, cursor });
        const top = scroll.mock.calls.findLast(([, options]) => options?.y === "start");
        expect(target.state.doc.lineAt(top![0] as number).number).toBe(line.number);
      } finally {
        scroll.mockRestore();
      }
    },
  );
});

describe("バッファの検索から戻る", () => {
  it.each([
    ["Escape", false],
    ["[", true],
  ])("検索の入力中も %s は Esc と同じように閉じる", (escape, ctrlKey) => {
    const controller = new BufferController();
    const { views } = mount(controller);
    key(views[1], "/");
    const input = views[1].dom.querySelector<HTMLInputElement>(".cm-vim-panel input")!;
    expect(input).toBeInTheDocument();
    fireEvent.keyDown(input, { key: escape, ctrlKey });
    expect(views[1].dom.querySelector(".cm-vim-panel input")).toBeNull();
    expect(views[1].hasFocus).toBe(true);
  });
});

describe("主の表示の種類と操作対象", () => {
  it.each(["list", "table", "main"] as const)(
    "%s を論理 main として移動・復元する",
    async (side) => {
      const controller = new BufferController();
      const { views, handles } = mount(controller, lines, { side, right: true });
      const [tree, main, right] = views;
      expect(controller.context()).toEqual({ window: "main", view: side, line: 0 });
      key(main, "w", true);
      key(main, "h");
      expect(tree.hasFocus).toBe(true);
      key(tree, "w", true);
      key(tree, "l");
      expect(main.hasFocus).toBe(true);
      expect(
        screen
          .getByRole("region", { name: "会話" })
          .querySelector("h2")
          ?.parentElement?.classList.contains("font-bold"),
      ).toBe(true);
      key(main, "w", true);
      key(main, "l");
      expect(right.hasFocus).toBe(true);
      key(right, "q");
      expect({ focus: main.hasFocus, active: controller.snapshot().active }).toEqual({
        focus: true,
        active: "main",
      });
      key(main, "w", true);
      key(main, "l");
      expect(main.hasFocus).toBe(true);
      act(() => handles[1].pushJump(2));
      key(main, "o", true);
      expect(main.state.doc.lineAt(main.state.selection.main.head).number).toBe(3);
      expect(controller.positions.position(`/:main:${side}`)).toEqual({
        line: 2,
        column: 0,
        topLine: 0,
      });
      act(() =>
        controller.openPrompt({
          label: "指示",
          target: "会話",
          verb: "送る",
          submit: vi.fn(),
          close: vi.fn(),
        }),
      );
      const prompt = EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
      key(prompt, "Escape");
      key(prompt, "w", true);
      key(prompt, "k");
      expect({ focus: main.hasFocus, active: controller.snapshot().active }).toEqual({
        focus: true,
        active: "main",
      });
      act(() => tree.focus());
      fireEvent.mouseDown(screen.getByRole("heading", { name: "会話" }));
      expect({ focus: main.hasFocus, active: controller.snapshot().active }).toEqual({
        focus: true,
        active: "main",
      });
    },
  );
  it.each(["new", "different", "same"])("右の %s 表示は実フォーカスと保存対象を揃える", (kind) => {
    const controller = new BufferController();
    const { views, container } = mount(controller, lines, { right: kind !== "new" });
    if (kind !== "new") act(() => controller.openRight({ view: "toc", target: "c1" }));
    act(() => views[1].focus());
    act(() => controller.openRight({ view: kind === "different" ? "stock" : "toc", target: "c1" }));
    const right = EditorView.findFromDOM(container.querySelectorAll<HTMLElement>(".cm-editor")[2])!;
    expect({
      focus: right.hasFocus,
      active: controller.snapshot().active,
      saved: controller.positions.active(),
      mode: controller.snapshot().mode,
    }).toEqual({ focus: true, active: "right", saved: "right", mode: "NORMAL" });
  });
});

describe("Vim が待つ文字とアプリの先頭キー", () => {
  it.each([{ motion: "f", target: " " }])(
    "$motion の次の $target を直ちに Vim に渡す",
    ({ motion, target }) => {
      const controller = new BufferController();
      for (const name of [
        "item.delete",
        "item.edit",
        "mark.prev",
        "mark.next",
        "diff.expand",
        "files.open-path",
      ])
        register(controller, name);
      const { views } = mount(controller, [{ kind: "text", text: `ab${target} tail` }]);
      key(views[1], motion);
      key(views[1], target);
      expect({
        cursor: views[1].state.selection.main.head,
        prefix: controller.snapshot().prefix,
      }).toEqual({ cursor: 2, prefix: "" });
    },
  );
  it.each([
    ["d", "d", "item.delete"],
    ["c", "c", "item.edit"],
    ["[", "c", "mark.prev"],
  ])("アプリの %s%s はその動作を呼ぶ", (first, second, name) => {
    const controller = new BufferController();
    const run = register(controller, name);
    const { views } = mount(controller);
    key(views[1], first);
    key(views[1], second);
    expect(run).toHaveBeenCalledTimes(1);
    expect(controller.snapshot().prefix).toBe("");
  });
});

const shiftedMappings = Array.from({ length: 8 }, (_, mask) => ({
  keys: `<${mask & 1 ? "C-" : ""}${mask & 2 ? "A-" : ""}${mask & 4 ? "M-" : ""}S-a>`,
  event: {
    key: "A",
    ctrlKey: Boolean(mask & 1),
    altKey: Boolean(mask & 2),
    metaKey: Boolean(mask & 4),
    shiftKey: true,
  },
}));
const lessThanMappings = Array.from({ length: 8 }, (_, mask) => ({
  keys: `<${mask & 1 ? "C-" : ""}${mask & 2 ? "A-" : ""}${mask & 4 ? "M-" : ""}lt>`,
  event: {
    key: "<",
    code: "Comma",
    ctrlKey: Boolean(mask & 1),
    altKey: Boolean(mask & 2),
    metaKey: Boolean(mask & 4),
    shiftKey: true,
  },
}));
const shiftedSpecialMappings = [
  ["CR", "Enter"],
  ["Left", "ArrowLeft"],
  ["Space", " "],
].flatMap(([name, key]) =>
  Array.from({ length: 8 }, (_, mask) => ({
    keys: `<${mask & 1 ? "C-" : ""}${mask & 2 ? "A-" : ""}${mask & 4 ? "M-" : ""}S-${name}>`,
    event: {
      key,
      ctrlKey: Boolean(mask & 1),
      altKey: Boolean(mask & 2),
      metaKey: Boolean(mask & 4),
      shiftKey: true,
    },
  })),
);
const specialMappings = [
  ["Space", " "],
  ["CR", "Enter"],
  ["Esc", "Escape"],
  ["Tab", "Tab"],
  ["BS", "Backspace"],
  ["Del", "Delete"],
  ["Up", "ArrowUp"],
  ["Down", "ArrowDown"],
  ["Left", "ArrowLeft"],
  ["Right", "ArrowRight"],
  ["Home", "Home"],
  ["End", "End"],
  ["lt", "<"],
].map(([name, key]) => ({ keys: `<${name}>`, event: { key } }));
describe("保存した記法で動作を呼ぶ", () => {
  it.each([
    ...specialMappings,
    ...shiftedMappings,
    ...lessThanMappings,
    ...lessThanMappings.map(({ keys, event }) => ({ keys: keys.replace("lt>", "S-lt>"), event })),
    ...shiftedSpecialMappings,
    {
      keys: "<S-A-M-C-a>",
      event: { key: "A", ctrlKey: true, altKey: true, metaKey: true, shiftKey: true },
    },
  ])("$keys の設定を読み直して実際のキー入力で実行する", async ({ keys, event }) => {
    const controller = new BufferController({
      keymap: {
        load: async () => ({
          version: 1,
          entries: [{ keys, context: "normal", to: { action: "test.run" } }],
        }),
        save: vi.fn(),
        subscribe: () => () => {},
      },
    });
    const run = register(controller, "test.run");
    const { views } = mount(controller);
    await act(async () => {});
    key(views[1], event.key, Boolean("ctrlKey" in event && event.ctrlKey), event);
    expect(run).toHaveBeenCalledTimes(1);
    expect(getCM(views[1])?.state.vim?.inputState.keyBuffer).toEqual([]);
  });
});

it("左のツリーでプロジェクトを開き、別の行へ移動してから Ctrl+o で戻ると開いた行に戻る", async () => {
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  const { store } = inboxFixture();
  const navigation = createNavigation({ kind: "home" }, () => {});
  const { controller, dispose } = createBrowserController(window, navigation.open);
  const mounted = render(
    <StrictMode>
      <SWRConfig value={{ provider: () => new Map() }}>
        <App
          controller={controller}
          navigation={navigation}
          renderTree={(route) => (
            <Tree
              store={store}
              route={route}
              terminals={{ open: async () => {} }}
              motion={fullMotion}
              schedule={() => () => {}}
            />
          )}
          loadScreen={async (route) =>
            route.kind === "home"
              ? {
                  kind: "ready",
                  title: "一覧",
                  fullWindow: true,
                  content: <InboxPage {...pageOptions(store, controller)} />,
                }
              : {
                  kind: "ready",
                  title: "プロジェクト",
                  fullWindow: true,
                  content: (
                    <ProjectPage
                      {...pageOptions(store, controller)}
                      id="p"
                      startConversation={async () => {
                        throw Error("not used");
                      }}
                    />
                  ),
                }
          }
        />
      </SWRConfig>
    </StrictMode>,
  );
  const currentLine = (view: EditorView) =>
    view.state.doc.lineAt(view.state.selection.main.head).text;
  try {
    await act(async () => {});
    expect(screen.getByRole("region", { name: "一覧" })).toBeVisible();
    const tree = screen.getByRole("region", { name: "sukuna" });
    await within(tree).findByText("shop-api", { exact: true });
    const view = lineView(tree);
    const key = async (value: string, ctrlKey = false) => {
      await act(async () => fireEvent.keyDown(view.contentDOM, { key: value, ctrlKey }));
    };
    act(() => {
      view.focus();
      const line = view.state.doc.line(4);
      view.dispatch({ selection: { anchor: line.from } });
    });
    expect(currentLine(view)).toBe("shop-api?1");
    await key("Enter");
    expect(window.location.pathname).toBe("/projects/p");
    expect(screen.getByRole("region", { name: "shop-api" })).toBeVisible();
    act(() => {
      view.focus();
      const line = view.state.doc.line(5);
      view.dispatch({ selection: { anchor: line.from } });
    });
    expect(currentLine(view)).toBe("?会話: 予約 API の壁打ち");
    await key("o", true);
    expect(window.location.pathname).toBe("/");
    expect(screen.getByRole("region", { name: "一覧" })).toBeVisible();
    expect(currentLine(view)).toBe("shop-api?1");
    await key("Enter");
    expect(screen.getByRole("region", { name: "shop-api" })).toBeVisible();
    act(() => {
      view.focus();
      view.dispatch({ selection: { anchor: view.state.doc.line(5).from } });
    });
    await key("Enter");
    expect(window.location.pathname).toBe("/conversations/c");
    act(() => view.dispatch({ selection: { anchor: view.state.doc.line(4).from } }));
    await key("o", true);
    expect(window.location.pathname).toBe("/projects/p");
    expect(currentLine(view)).toBe("?会話: 予約 API の壁打ち");
  } finally {
    await act(async () => {
      mounted.unmount();
      dispose();
      store.dispose();
    });
  }
}, 15000);

it("（US-068）左のツリーのターミナルの行で Enter を押してターミナルを開き、Ctrl+o を押すと開く前の画面とツリーの行に戻る", async () => {
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  const { store, api } = inboxFixture();
  api.projects.mockResolvedValue({
    homeTerminals: [],
    urgent: [],
    projects: [
      {
        id: "p",
        name: "shop-api",
        flowPaused: false,
        counts: { decision: 0, instruction: 0, working: 0 },
        conversations: [],
        issues: [],
        terminals: [{ id: "t1", worktreeId: null, name: "main" }],
      },
    ],
  });
  const navigation = createNavigation({ kind: "home" }, () => {});
  const { controller, dispose } = createBrowserController(window, navigation.open);
  const terminals = {
    open: async (_target: unknown, beforeShow: () => void) => {
      beforeShow();
      await controller.navigate("/terminals/t1");
    },
  };
  const mounted = render(
    <StrictMode>
      <SWRConfig value={{ provider: () => new Map() }}>
        <App
          controller={controller}
          navigation={navigation}
          renderTree={(route) => (
            <Tree
              store={store}
              route={route}
              terminals={terminals}
              motion={fullMotion}
              schedule={() => () => {}}
            />
          )}
          loadScreen={async (route) =>
            route.kind === "home"
              ? {
                  kind: "ready",
                  title: "一覧",
                  fullWindow: true,
                  content: <InboxPage {...pageOptions(store, controller)} />,
                }
              : { kind: "ready", title: "ターミナル", fullWindow: true, content: <p>端末</p> }
          }
        />
      </SWRConfig>
    </StrictMode>,
  );
  const currentLine = (view: EditorView) =>
    view.state.doc.lineAt(view.state.selection.main.head).text;
  try {
    await act(async () => {});
    const tree = screen.getByRole("region", { name: "sukuna" });
    await within(tree).findByText("ターミナル: main", { exact: true });
    const view = lineView(tree);
    const key = async (value: string, ctrlKey = false) => {
      await act(async () => fireEvent.keyDown(view.contentDOM, { key: value, ctrlKey }));
    };
    const terminalLine = controller
      .windowLines("tree")
      .findIndex((line) => line.id === "terminal:t1");
    act(() => {
      view.focus();
      view.dispatch({ selection: { anchor: view.state.doc.line(terminalLine + 1).from } });
    });
    await key("Enter");
    expect(window.location.pathname).toBe("/terminals/t1");
    act(() => view.dispatch({ selection: { anchor: view.state.doc.line(1).from } }));
    await key("o", true);
    expect({ path: window.location.pathname, line: currentLine(view) }).toEqual({
      path: "/",
      line: "$ターミナル: main",
    });
  } finally {
    await act(async () => {
      mounted.unmount();
      dispose();
      store.dispose();
    });
  }
}, 15000);

it("開いたままの右のウィンドウから別会話へ移動して、Ctrl+o で元の右の行へ戻る", async () => {
  const path = "/conversations/c1";
  window.history.replaceState(null, "", path);
  window.sessionStorage.clear();
  const navigation = createNavigation({ kind: "conversation", id: "c1" }, () => {});
  const { controller, dispose } = createBrowserController(window, navigation.open);
  const api = createConversationApi(async () =>
    Response.json({
      projects: [
        {
          id: "p",
          name: "shop-api",
          conversations: [
            { id: "c1", title: "最初の会話" },
            { id: "c2", title: "別の会話" },
            { id: "c3", title: "三番目の会話" },
          ],
          issues: [],
        },
      ],
    }),
  );
  const mounted = render(
    <StrictMode>
      <SWRConfig value={{ provider: () => new Map() }}>
        <App
          controller={controller}
          navigation={navigation}
          loadScreen={async ({ id }) => ({
            kind: "ready",
            title: "会話 " + id,
            content: (
              <Buffer side="main" lines={[{ kind: "text", text: id ?? "" }]} onReady={() => {}} />
            ),
          })}
          renderRight={(view) => (view.view === linksView ? <ConversationLinks api={api} /> : null)}
        />
      </SWRConfig>
    </StrictMode>,
  );
  const getEditor = (region: HTMLElement) => lineView(region);
  const currentLine = (view: EditorView) =>
    view.state.doc.lineAt(view.state.selection.main.head).text;
  const key = async (view: EditorView, value: string, ctrlKey = false) => {
    await act(async () => fireEvent.keyDown(view.contentDOM, { key: value, ctrlKey }));
  };
  const choose = (view: EditorView, text: string) => {
    const element = within(screen.getByRole("region", { name: linksTitle })).getByText(text, {
      exact: true,
    });
    act(() => {
      view.focus();
      view.dispatch({ selection: { anchor: view.posAtDOM(element) } });
    });
    expect(currentLine(view)).toBe(text);
  };
  try {
    const main = getEditor(await screen.findByRole("region", { name: "会話 c1" }));
    act(() => main.focus());
    act(() => controller.openRight({ view: linksView, target: "" }));
    const right = await screen.findByRole("region", { name: linksTitle });
    await within(right).findByText("会話: 別の会話", { exact: true });
    const view = getEditor(right);
    choose(view, "会話: 別の会話");
    await key(view, "Enter");
    expect(window.location.pathname).toBe("/conversations/c2");
    await screen.findByRole("region", { name: "会話 c2" });
    expect(getEditor(screen.getByRole("region", { name: linksTitle })).contentDOM).toBe(
      view.contentDOM,
    );
    choose(view, "会話: 三番目の会話");
    await key(view, "o", true);
    expect(window.location.pathname).toBe(path);
    await screen.findByRole("region", { name: "会話 c1" });
    expect(currentLine(view)).toBe("会話: 別の会話");
    await key(view, "Enter");
    await screen.findByRole("region", { name: "会話 c2" });
    choose(view, "会話: 三番目の会話");
    await key(view, "Enter");
    await screen.findByRole("region", { name: "会話 c3" });
    choose(view, "会話: 最初の会話");
    await key(view, "o", true);
    expect(window.location.pathname).toBe("/conversations/c2");
    expect(currentLine(view)).toBe("会話: 三番目の会話");
  } finally {
    mounted.unmount();
    dispose();
  }
}, 15000);

it("Ctrl+o の遷移中に右の表示が置き換わると、別の表示へ履歴を適用しない", async () => {
  const controller = new BufferController({ url: "/conversations/c1" });
  const result = render(
    <Layout
      controller={controller}
      main={<Buffer side="main" lines={[{ kind: "text", text: "本文" }]} onReady={() => {}} />}
      right={
        <Frame title="元の右" side="right">
          <Buffer
            viewName="original"
            side="right"
            lines={[
              { kind: "text", text: "先頭" },
              { kind: "text", text: "別の会話", target: { url: "/conversations/c2" } },
            ]}
            onReady={() => {}}
          />
        </Frame>
      }
    />,
  );
  const original = lineView(screen.getByRole("region", { name: "元の右" }));
  act(() => {
    original.focus();
    original.dispatch({ selection: { anchor: original.state.doc.line(2).from } });
  });
  key(original, "Enter");
  expect(controller.options.url).toBe("/conversations/c2");
  let finish = () => {};
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  controller.options.navigate = () => pending;
  key(original, "o", true);
  result.rerender(
    <Layout
      controller={controller}
      main={<Skeleton side="main" />}
      right={
        <Frame title="別の右" side="right">
          <Buffer
            key="replacement"
            viewName="replacement"
            side="right"
            lines={[
              { kind: "text", text: "別の先頭" },
              { kind: "text", text: "別の末尾" },
            ]}
            onReady={() => {}}
          />
        </Frame>
      }
    />,
  );
  await act(async () => finish());
  const replacement = lineView(screen.getByRole("region", { name: "別の右" }));
  expect(controller.options.url).toBe("/conversations/c1");
  expect(replacement.state.doc.toString()).toBe("別の先頭\n別の末尾");
  expect(replacement.state.doc.lineAt(replacement.state.selection.main.head).text).toBe("別の先頭");
});

describe("左のツリーの開閉", () => {
  const treeRegion = () => screen.queryByRole("region", { name: "ツリー" });
  const space = (view: EditorView, next: string) => {
    key(view, " ");
    key(view, next);
  };
  const ctrlW = (view: EditorView, next: string) => {
    key(view, "w", true);
    key(view, next);
  };
  const memory = (saved?: object) => {
    const values = new Map<string, string>(
      saved ? [["sukuna:positions:v1", JSON.stringify(saved)]] : [],
    );
    return {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => {
        values.set(name, value);
      },
    };
  };
  it("主のウィンドウを操作中に Space m を押すとツリーが消えて主のウィンドウが操作中のまま残り、もう一度押すとツリーが出て、主のウィンドウが操作中のまま残る", () => {
    const controller = new BufferController();
    const { views } = mount(controller);
    space(views[1], "m");
    expect(treeRegion()).toBeNull();
    expect(controller.snapshot().active).toBe("main");
    expect(views[1].hasFocus).toBe(true);
    space(views[1], "m");
    expect(treeRegion()).toBeInTheDocument();
    expect(controller.snapshot().active).toBe("main");
    expect(views[1].hasFocus).toBe(true);
  });
  it("ツリーを操作中に Space m を押すとツリーが消え、主のウィンドウが操作中になる", () => {
    const controller = new BufferController();
    const { views } = mount(controller);
    ctrlW(views[1], "h");
    expect(controller.snapshot().active).toBe("tree");
    space(views[0], "m");
    expect(treeRegion()).toBeNull();
    expect(controller.snapshot().active).toBe("main");
    expect(views[1].hasFocus).toBe(true);
  });
  it("ツリーを閉じているあいだ、主のウィンドウで Ctrl+w h を押しても操作中のウィンドウは変わらず、右のウィンドウで Ctrl+w h を押すと主のウィンドウへ移る", () => {
    const controller = new BufferController();
    const { views } = mount(controller, lines, { right: true });
    space(views[1], "m");
    ctrlW(views[1], "h");
    expect(controller.snapshot().active).toBe("main");
    expect(views[1].hasFocus).toBe(true);
    act(() => controller.focus("right"));
    ctrlW(views[2], "h");
    expect(controller.snapshot().active).toBe("main");
    expect(views[1].hasFocus).toBe(true);
  });
  it("Space m でツリーを閉じて再読み込みするとツリーは閉じたまま出て、もう一度 Space m を押すとツリーが出る", () => {
    const storage = memory();
    const first = mount(new BufferController({ positions: new PositionStore(storage) }));
    space(first.views[1], "m");
    first.unmount();
    const { views } = mount(new BufferController({ positions: new PositionStore(storage) }));
    expect(treeRegion()).toBeNull();
    space(views[0], "m");
    expect(treeRegion()).toBeInTheDocument();
  });
  it("ツリーを閉じ、操作中のウィンドウをツリーと覚えた位置の記憶を読むと、主のウィンドウが操作中になる", () => {
    const storage = memory({
      positions: [],
      right: { current: null, stack: [] },
      active: "tree",
      commands: [],
      jumps: [],
      rightWidth: 23,
      treeOpen: false,
    });
    const controller = new BufferController({ positions: new PositionStore(storage) });
    expect(controller.snapshot().active).toBe("main");
  });
  it("ツリーを閉じているときの右のウィンドウの出す幅は、段の幅から 30rem を引いた幅を上限にする", () => {
    const observed: [Element, ResizeObserverCallback][] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(element: Element) {
          observed.push([element, this.callback]);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    try {
      const positions = new PositionStore();
      positions.setRightWidth(40);
      const { views } = mount(new BufferController({ positions }), lines, { right: true });
      const right = screen.getByRole("region", { name: "目次" }).parentElement!;
      const row = right.parentElement!;
      row.getBoundingClientRect = () => new DOMRect(0, 0, 65 * 16, 600);
      act(() => {
        for (const [element, callback] of observed)
          if (element === row) callback([], {} as ResizeObserver);
      });
      expect(right.style.width).toBe("20rem");
      space(views[1], "m");
      expect(right.style.width).toBe("35rem");
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("右のウィンドウの境目をドラッグしているあいだに Space m でツリーを閉じると、ツリーの幅を 0 として上限を求め直す", () => {
    const positions = new PositionStore();
    positions.setRightWidth(20);
    const { views } = mount(new BufferController({ positions }), lines, { right: true });
    const right = screen.getByRole("region", { name: "目次" }).parentElement!;
    right.parentElement!.getBoundingClientRect = () => new DOMRect(0, 0, 65 * 16, 600);
    const edge = screen.getByRole("separator", { name: "右のウィンドウの幅" });
    fireEvent.pointerDown(edge, { button: 0, clientX: 800 });
    space(views[1], "m");
    fireEvent.pointerMove(window, { clientX: 800 - 10 * 16 });
    fireEvent.pointerUp(window, { clientX: 800 - 10 * 16 });
    expect(right.style.width).toBe("30rem");
  });
  it("ツリーで i を押して入力欄を開き、Ctrl+w k で主のウィンドウへ移って Space m でツリーを閉じ、入力欄を閉じると、主のウィンドウが操作中になる", () => {
    const close = vi.fn();
    const controller = new BufferController({
      prompt: () => ({ label: "指示", target: "会話", verb: "送る", submit: vi.fn(), close }),
    });
    const { views } = mount(controller);
    const prompt = () =>
      EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "指示" }).closest<HTMLElement>(".cm-editor")!,
      )!;
    ctrlW(views[1], "h");
    key(views[0], "i");
    key(prompt(), "[", true);
    ctrlW(prompt(), "k");
    space(views[1], "m");
    ctrlW(views[1], "j");
    expect(controller.snapshot().active).toBe("prompt");
    key(prompt(), "[", true);
    expect(close.mock.calls).toEqual([[""]]);
    expect(controller.snapshot().active).toBe("main");
    expect(views[1].hasFocus).toBe(true);
  });
  it("ツリーの行で Enter を押して画面を移り、Space m でツリーを閉じて右のウィンドウへ移ってから Ctrl+o を押すと、元の画面が開いて主のウィンドウが操作中になり、後で Space m でツリーを開いてもツリーのカーソルは動かない", async () => {
    const navigate = vi.fn();
    const controller = new BufferController({ url: "/a", navigate });
    const { views } = mount(controller, lines, {
      right: true,
      treeLines: [
        { kind: "text", text: "別の画面", target: { url: "/b" } },
        { kind: "text", text: "下" },
      ],
    });
    ctrlW(views[1], "h");
    key(views[0], "Enter");
    key(views[0], "j");
    space(views[0], "m");
    ctrlW(views[1], "l");
    expect(controller.snapshot().active).toBe("right");
    await act(async () => key(views[2], "o", true));
    expect(navigate.mock.calls).toEqual([["/b"], ["/a"]]);
    expect(controller.snapshot().active).toBe("main");
    space(views[1], "m");
    expect(controller.currentLine("tree")?.text).toBe("下");
  });
  it("ツリーを閉じてからツリーが復元先の Ctrl+o を押し、画面を開くあいだに右のウィンドウへ移ると、開いた後も右のウィンドウが操作中のまま残る", async () => {
    let finish = () => {};
    const controller = new BufferController({
      url: "/a",
      navigate: (url) =>
        url === "/a"
          ? new Promise<void>((resolve) => {
              finish = resolve;
            })
          : undefined,
    });
    const { views } = mount(controller, lines, {
      right: true,
      treeLines: [{ kind: "text", text: "別の画面", target: { url: "/b" } }],
    });
    ctrlW(views[1], "h");
    key(views[0], "Enter");
    space(views[0], "m");
    key(views[1], "o", true);
    ctrlW(views[1], "l");
    await act(async () => finish());
    expect(controller.options.url).toBe("/a");
    expect(controller.snapshot().active).toBe("right");
  });
  it("ツリーを閉じてから、同じ画面のツリーの行が復元先の Ctrl+o を右のウィンドウで押すと、主のウィンドウが操作中になる", () => {
    const controller = new BufferController();
    const { handles, views } = mount(controller, lines, { right: true });
    handles[0].pushJump(0);
    space(views[1], "m");
    ctrlW(views[1], "l");
    expect(controller.snapshot().active).toBe("right");
    key(views[2], "o", true);
    expect(controller.snapshot().active).toBe("main");
    expect(views[1].hasFocus).toBe(true);
  });
  it("ツリーを閉じてからツリーが復元先の Ctrl+o を押し、画面を開くあいだに右のウィンドウで Space m でツリーを開くと、開いた後も右のウィンドウが操作中のまま残り、ツリーのカーソルは動かない", async () => {
    let finish = () => {};
    const controller = new BufferController({
      url: "/a",
      navigate: (url) =>
        url === "/a"
          ? new Promise<void>((resolve) => {
              finish = resolve;
            })
          : undefined,
    });
    const { views } = mount(controller, lines, {
      right: true,
      treeLines: [
        { kind: "text", text: "別の画面", target: { url: "/b" } },
        { kind: "text", text: "下" },
      ],
    });
    ctrlW(views[1], "h");
    key(views[0], "Enter");
    key(views[0], "j");
    space(views[0], "m");
    ctrlW(views[1], "l");
    key(views[2], "o", true);
    space(views[2], "m");
    expect(treeRegion()).toBeInTheDocument();
    await act(async () => finish());
    expect({
      active: controller.snapshot().active,
      line: controller.currentLine("tree")?.text,
    }).toEqual({ active: "right", line: "下" });
  });
  it("ツリーを操作中に機能のモーダルを開き、ツリーを閉じて右のウィンドウへ移ってからモーダルを閉じると、主のウィンドウが操作中になる", () => {
    const controller = new BufferController();
    const { views } = mount(controller, lines, { right: true });
    ctrlW(views[1], "h");
    const modal = { content: null, receiveKey: () => {} };
    act(() => {
      controller.openModal(modal);
      controller.toggleTree();
      controller.focus("right");
    });
    act(() => controller.closeModal(modal));
    expect(controller.snapshot().active).toBe("main");
    expect(views[1].hasFocus).toBe(true);
  });
});

it("プレフィックス変更後は新しい候補からだけ操作し、同じ設定の再配信では続きを入力できる", async () => {
  let changed = () => {};
  const controller = new BufferController({
    keymap: {
      load: async () => ({
        version: 1,
        leader: ",",
        entries: [{ keys: "<Space>P", context: "normal", to: { action: "back" } }],
      }),
      subscribe: (listener) => {
        changed = listener;
        return () => {};
      },
      save: vi.fn(),
    },
  });
  const run = register(controller, "stock.question");
  const {
    views: [, view],
  } = mount(controller);
  await act(async () => {});
  key(view, " ");
  expect(screen.queryByLabelText("続けて押せるキー")).toBeNull();
  key(view, "q");
  key(view, ",");
  await act(async () => changed());
  expect(screen.getByLabelText("続けて押せるキー").textContent).toBe(
    ",q stock.questionm ツリーを開く・閉じる",
  );
  key(view, "q");
  expect(run).toHaveBeenCalledTimes(1);
});

it("メニューの候補は同じキーの通常動作より行の動作を優先し、Vim の右辺も案内する", async () => {
  const controller = new BufferController({
    keymap: {
      load: async () => ({
        version: 1,
        leader: ",",
        entries: [
          { context: "normal", keys: "<Leader>Q", to: { action: "menu.next" } },
          { context: "normal", keys: "<Leader>Q", to: { action: "back" } },
          { context: "normal", keys: "<Leader>Z", to: { keys: "j" } },
          { context: "normal", keys: "<Leader>sZ", to: { action: "back" } },
        ],
      }),
      subscribe: () => () => {},
      save: vi.fn(),
    },
  });
  const {
    views: [, view],
  } = mount(controller);
  await act(async () => {});
  key(view, "2");
  key(view, "G");
  key(view, ",");
  expect(screen.getByLabelText("続けて押せるキー").textContent).toBe(
    ",m ツリーを開く・閉じるQ 並びの右のボタンへZ Vim: js +操作",
  );
  key(view, "Q");
  expect(controller.currentLine()?.action).toBe("delete");
});

it("設定を変えると Vim の回数と次の文字待ちだけを消す", async () => {
  const controller = new BufferController({
    keymap: {
      load: async () => ({ version: 1, entries: [] }),
      save: vi.fn(),
      subscribe: () => () => {},
    },
  });
  const {
    views: [, view],
  } = mount(controller, [{ kind: "text", text: "abcdef" }]);
  await act(async () => {});
  key(view, "2");
  await act(() => controller.command("map Q back"));
  key(view, "l");
  expect(view.state.selection.main.head).toBe(1);
  key(view, "f");
  await act(() => controller.command("map R back"));
  key(view, " ");
  expect(screen.getByLabelText("続けて押せるキー")).toBeVisible();
});

it("入力欄の移動と主の戻るが同じ xx でも、ウィンドウを移ると打ちかけを引き継がない", async () => {
  const controller = new BufferController({
    keymap: {
      load: async () => ({
        version: 1,
        entries: [
          { context: "prompt", keys: "xx", to: { action: "win.up" } },
          { context: "normal", keys: "xx", to: { action: "back" } },
        ],
      }),
      save: vi.fn(),
      subscribe: () => () => {},
    },
  });
  const back = register(controller, "back");
  const {
    views: [, main],
  } = mount(controller);
  await act(async () => {
    controller.openPrompt({
      label: "指示",
      target: "会話",
      verb: "送る",
      submit: vi.fn(),
      close: vi.fn(),
    });
  });
  const prompt = EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
  key(prompt, "Escape");
  key(prompt, "x");
  expect(controller.snapshot().prefix).toBe("x");
  key(prompt, "Escape");
  key(main, "x");
  expect(back).toHaveBeenCalledTimes(0);
  act(() => controller.focus("main"));
  key(main, "x");
  expect(back).toHaveBeenCalledTimes(1);
});

it("別のウィンドウに移ると Vim の回数と文字待ちを解除し、選択中の範囲は残す", async () => {
  const controller = new BufferController();
  const {
    views: [, view],
  } = mount(controller, [{ kind: "text", text: "abcdef" }]);
  const visitTree = () =>
    act(() => {
      controller.focus("tree");
      controller.focus("main");
    });
  key(view, "v");
  key(view, "3");
  visitTree();
  key(view, "l");
  expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
    "ab",
  );
  key(view, "Escape");
  key(view, "f");
  visitTree();
  key(view, " ");
  await act(async () => {});
  expect(screen.getByLabelText("続けて押せるキー")).toBeVisible();
});

it("画面の切り替えを始めたら以前の候補を消し、同じ側の表示が差し替わっても続きを受け付けない", () => {
  const controller = new BufferController();
  const {
    views: [, view],
  } = mount(controller);
  key(view, " ");
  act(() => controller.changeScreen("/settings"));
  expect(controller.snapshot().prefix).toBe("");
  const handle = {
    name: "設定",
    temporary: true,
    url: "/settings",
    posKey: "settings",
    position: () => ({ line: 0, column: 0, topLine: 0 }),
    lines: () => [],
    place() {},
    scrollCursor() {},
    focus() {},
  };
  key(view, " ");
  act(() => {
    controller.registerWindow("main", { ...handle, view: "settings", identity: {} });
  });
  key(view, "m");
  expect(controller.snapshot().treeOpen).toBe(true);
});

it("0 を先頭に持つ割り当ては通常の動作も選択中の Vim の移動も一度だけ実行する", async () => {
  const controller = new BufferController({
    keymap: {
      load: async () => ({
        version: 1,
        leader: "0",
        entries: [
          { context: "normal", keys: "0", to: null },
          { context: "visual", keys: "0Q", to: { keys: "l" } },
        ],
      }),
      save: vi.fn(),
      subscribe: () => () => {},
    },
  });
  const {
    views: [, view],
  } = mount(controller, [{ kind: "text", text: "abc" }]);
  await act(async () => {});
  key(view, "0");
  key(view, "m");
  expect(controller.snapshot().treeOpen).toBe(false);
  key(view, "v");
  key(view, "0");
  key(view, "Q");
  await act(async () => {});
  expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
    "ab",
  );
});

it("プレフィックスが 0 でも 10 の末尾は回数として読み取る", async () => {
  const controller = new BufferController({
    keymap: {
      load: async () => ({
        version: 1,
        leader: "0",
        entries: [{ context: "normal", keys: "0", to: null }],
      }),
      save: vi.fn(),
      subscribe: () => () => {},
    },
  });
  const {
    views: [, view],
  } = mount(controller, [{ kind: "text", text: "abcdefghijk" }]);
  await act(async () => {});
  for (const token of "10l") key(view, token);
  expect(view.state.selection.main.head).toBe(10);
});

it("Vim はプレフィックスの途中の PageDown で候補を閉じ、修飾キーだけでは閉じない", async () => {
  const controller = new BufferController();
  const {
    views: [, view],
  } = mount(controller);
  key(view, " ");
  expect(fireEvent.keyDown(view.contentDOM, { key: "PageDown" })).toBe(false);
  expect(screen.queryByLabelText("続けて押せるキー")).toBeNull();
  key(view, "m");
  expect(controller.snapshot().treeOpen).toBe(true);
  key(view, "Escape");
  key(view, " ");
  key(view, "Shift");
  key(view, "m");
  expect(controller.snapshot().treeOpen).toBe(false);
  await act(async () => {});
});

it("割り当ての確認中は会話のボタンをクリックしても動かず、取り消した後は実行できる", async () => {
  const controller = new BufferController({
    keymap: {
      load: async () => ({ version: 1, entries: [] }),
      save: async () => {},
      subscribe: () => () => {},
    },
  });
  const save = register(controller, "save");
  const {
    views: [, view],
  } = mount(controller);
  await act(() => controller.command("map j back"));
  const button = () => view.contentDOM.querySelector(".cm-menu-button")!;
  await userEvent.click(button());
  expect(save).not.toHaveBeenCalled();
  key(view, "n");
  await userEvent.click(button());
  expect(save).toHaveBeenCalledOnce();
});

async function mapWithDelayedRead() {
  const config: KeymapConfig = { version: 1, entries: [] };
  const loadLatest = vi.fn(async () => config);
  const replace = vi.fn(async (entries: KeymapEntry[]) => ({ ...config, entries }));
  const controller = new BufferController({
    keymap: { load: async () => config, loadLatest, replace, subscribe: () => () => {} },
  });
  const {
    views: [, view, right],
  } = mount(controller, lines, { right: true });
  await act(async () => {});
  const delay = () => {
    const read = deferred<KeymapConfig>();
    loadLatest.mockReturnValueOnce(read.promise);
    return () => act(async () => read.resolve(config));
  };
  const submit = async (value: string) => {
    key(view, ":");
    const input = screen.getByRole("textbox", { name: "コマンド" });
    fireEvent.change(input, { target: { value } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
  };
  return { delay, submit, replace, view, right };
}

it("キー変更の読み直しと承認後の再取得で同じ行をクリックしても、確認と保存を続ける", async () => {
  const { view, delay, submit, replace } = await mapWithDelayedRead();
  const line = () => view.contentDOM.querySelector(".cm-line")!;
  const finish = delay();
  await submit("map j back");
  await userEvent.click(line());
  await finish();
  expect(screen.getByLabelText("操作の確認")).toBeVisible();
  const finishApproved = delay();
  key(view, "y");
  await userEvent.click(line());
  await finishApproved();
  expect(replace).toHaveBeenCalledOnce();
  expect(screen.getByText("キーの割り当てを保存しました")).toBeVisible();
});

it("読み直し中に範囲選択に入り元のモードへ戻ったらキー変更の確認を出さない", async () => {
  const { view, delay, submit, replace } = await mapWithDelayedRead();
  const finish = delay();
  await submit("map j back");
  await act(async () => key(view, "v"));
  await act(async () => key(view, "Escape"));
  await finish();
  expect(screen.queryByLabelText("操作の確認")).toBeNull();
  await submit("map <F4> back");
  expect(replace).toHaveBeenCalledOnce();
});

it("別ウィンドウへのクリックで未送信の変更を中止し、送信済みの保存を続ける", async () => {
  const { view, right, delay, submit, replace } = await mapWithDelayedRead();
  const other = () => userEvent.click(right.contentDOM.querySelector(".cm-line")!);
  const finish = delay();
  await submit("map <F4> back");
  await other();
  await finish();
  expect(replace.mock.calls).toEqual([]);
  await userEvent.click(view.contentDOM.querySelector(".cm-line")!);
  const saved = deferred<KeymapConfig>();
  replace.mockReturnValueOnce(saved.promise);
  await submit("map <F5> back");
  await other();
  const entries = [{ context: "normal", keys: "<F5>", to: { action: "back" } }] as const;
  expect(replace.mock.calls).toEqual([[entries]]);
  await act(async () => saved.resolve({ version: 1, entries: [...entries] }));
  await userEvent.click(view.contentDOM.querySelector(".cm-line")!);
  key(view, "F5");
  expect(screen.getByText("これより前の画面はありません")).toBeVisible();
});
