import { paragraphParts } from "./markdown-paragraphs";
import { timelineLines } from "../components/timeline-pane";
import { prLines } from "../pages/issue/pr-lines";
import { base } from "../pages/issue/pr.test-support";
import { deferred } from "../deferred.test-support";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BufferHandle } from "../buffer/Buffer";
import { BufferController } from "../buffer/controller";
import { Frame } from "../buffer/Frame";
import type { ClipboardPort } from "../buffer/clipboard";
import { Layout } from "../buffer/Layout";
import type { FieldDef, FieldValue, LineInfo } from "../buffer/line";
import { diagramImageUrl, type MermaidRender } from "../lib/files/markdown-mermaid";
import { ItemWindow } from "./ItemWindow";
import { DiagramRenderer } from "./MarkdownBlock";
import { cursorText, itemRows, itemWindow, press, visualTexts } from "./item-window.test-support";

const text = (value: string, id?: string): LineInfo => ({
  kind: "text",
  text: value,
  ...(id ? { id } : {}),
});

function setup(
  lines: LineInfo[],
  options: {
    onFieldSave?: (name: string, value: FieldValue) => Promise<void>;
    clipboard?: ClipboardPort;
    diagrams?: MermaidRender;
  } = {},
) {
  const controller = new BufferController({ clipboard: options.clipboard });
  let handle: BufferHandle | null = null;
  render(
    <Layout
      controller={controller}
      main={
        <Frame title="一覧" side="main">
          <DiagramRenderer value={options.diagrams ?? (async () => "")}>
            <ItemWindow
              side="main"
              viewName="list"
              lines={lines}
              onReady={(ready) => {
                handle = ready;
              }}
              onFieldSave={options.onFieldSave}
            />
          </DiagramRenderer>
        </Frame>
      }
    />,
  );
  act(() => controller.focus("main"));
  return { controller, window: itemWindow("一覧"), handle: () => handle! };
}

const flush = () => act(async () => {});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("部品のウィンドウの移動", () => {
  it("j・k・5j・gg・G・Ctrl+d・{ } で、置ける行の単位で動き、列の見出しと空の行を飛ばす", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(130);
    const { window } = setup([
      { kind: "colhead", text: "列" },
      text("a1"),
      text(""),
      text("a2"),
      { kind: "heading", text: "見出し B" },
      text("b1"),
      text("b2"),
      text("b3"),
      { kind: "section", text: "区分 C" },
      text("c1"),
    ]);
    const moves: (string | null)[] = [cursorText(window)];
    for (const keys of ["j", "k", "5j", "gg", "G", "gg", "<C-d>", "}", "}", "k", "{"]) {
      press(window, keys);
      moves.push(cursorText(window));
    }

    expect(moves).toEqual(["a1", "a2", "a1", "c1", "a1", "c1", "a1", "a2", "b1", "c1", "b3", "b1"]);
  });

  it("メニューの行の外で h・w・$ を押してもカーソルの行は変わらない", () => {
    const { window } = setup([text("一行目"), text("二行目")]);
    press(window, "j");

    press(window, "hw$");

    expect(cursorText(window)).toBe("二行目");
  });

  it("全体を置き換えると、カーソルは同じ識別子の行へ移る", () => {
    const { window, handle } = setup([text("a", "a"), text("b", "b"), text("c", "c")]);
    press(window, "j");

    act(() =>
      handle().replaceAll([text("c", "c"), text("a", "a"), text("x", "x"), text("b", "b")]),
    );

    expect(cursorText(window)).toBe("b");
  });

  it("履歴で戻った画面は、渡す行が同じままでも ready が true に変わった時点で戻る先の行へ移る", () => {
    const controller = new BufferController({ url: "/list" });
    const lines = [text("a", "a"), text("b", "b"), text("c", "c")];
    controller.changeScreen("/list", undefined, true, {
      url: "/list",
      window: "main",
      line: 2,
      id: "c",
    });
    const view = (ready: boolean) => (
      <Layout
        controller={controller}
        main={
          <Frame title="一覧" side="main">
            <ItemWindow side="main" lines={lines} ready={ready} onReady={() => {}} />
          </Frame>
        }
      />
    );
    const { rerender } = render(view(false));
    const waiting = cursorText(itemWindow("一覧"));

    rerender(view(true));

    expect([waiting, cursorText(itemWindow("一覧"))]).toEqual(["a", "c"]);
  });

  it("開くときに置く行を渡すと、覚えた位置よりその行を優先し、後から渡し直した置く行へも移る", () => {
    const controller = new BufferController();
    const lines = [text("a", "a"), text("b", "b"), text("c", "c")];
    controller.positions.setPosition("list:main", { line: 1, column: 0, topLine: 0, id: "b" });
    const view = (placement: { id: string }) => (
      <Layout
        controller={controller}
        main={
          <Frame title="一覧" side="main">
            <ItemWindow
              side="main"
              posKey="list:main"
              lines={lines}
              placement={placement}
              onReady={() => {}}
            />
          </Frame>
        }
      />
    );
    const { rerender } = render(view({ id: "c" }));
    const opened = cursorText(itemWindow("一覧"));

    rerender(view({ id: "a" }));

    expect([opened, cursorText(itemWindow("一覧"))]).toEqual(["c", "a"]);
  });
});

describe("部品のウィンドウのメニューの行", () => {
  const buttons = (): LineInfo[] => [
    text("上の行"),
    { kind: "menu", text: "送る  1 通にまとめて届く", action: "t.send", main: true },
    { kind: "menu", text: "下書き  AI は動かない", action: "t.draft", done: true },
    { kind: "menu", text: "止める  このスレッドだけ", action: "t.halt", danger: true },
    text("下の行"),
  ];
  const runs = (window: HTMLElement) =>
    [...window.querySelectorAll<HTMLElement>('[role="group"]')].map((group) =>
      itemRows(group).map((row) => row.querySelector(".item-text")?.textContent),
    );
  const outlined = (window: HTMLElement) =>
    itemRows(window)
      .filter((row) => row.classList.contains("outline-accent"))
      .map((row) => row.querySelector(".item-text")?.textContent);
  const cursorButton = (window: HTMLElement) =>
    window.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')!;

  it("続く 3 つのメニューの行が 1 つの並びのボタンとして描かれ、カーソルのあるボタンにだけ sel の地と輪郭が付き、並びの下にそのボタンの名前と説明が出る。並びの外へ出ると説明の行が消える", () => {
    const { window } = setup(buttons());

    press(window, "jl");
    const onSecond = {
      runs: runs(window),
      outlined: outlined(window),
      selected: cursorButton(window).classList.contains("bg-sel"),
    };
    expect(cursorButton(window)).toHaveAccessibleDescription("下書き: AI は動かない");
    press(window, "j");

    expect(onSecond).toEqual({
      runs: [["1  送る", "2  下書き", "3  止める"]],
      outlined: ["2  下書き"],
      selected: true,
    });
    expect(cursorText(window)).toBe("下の行");
    expect(screen.queryByText("下書き: AI は動かない")).toBeNull();
  });

  it("並びの上の行から j で最初のボタンに置かれ、l で次のボタン、端では l で動かず、j で並びの下の行へ移り、k で並びに戻ると最初のボタンに置かれる", () => {
    const { window } = setup(buttons());
    const moves: (string | null)[] = [];

    for (const keys of ["j", "l", "l", "l", "j", "k"]) {
      press(window, keys);
      moves.push(cursorText(window));
    }

    expect(moves).toEqual(["1  送る", "2  下書き", "3  止める", "3  止める", "下の行", "1  送る"]);
  });

  it("group の違う続くメニューの行は別の並びになり、group の無い続くメニューの行は 1 つの並びになる", () => {
    const { window } = setup([
      { kind: "menu", text: "一", action: "t.a" },
      { kind: "menu", text: "二", action: "t.b" },
      { kind: "menu", text: "三", action: "t.c", group: "x" },
      { kind: "menu", text: "四", action: "t.d", group: "y" },
      { kind: "menu", text: "五", action: "t.e", group: "y" },
    ]);

    expect(runs(window)).toEqual([["1  一", "2  二"], ["3  三"], ["4  四", "5  五"]]);
  });

  it("主の操作は塗りのボタン、danger は wait の色、done は「✓」付きで描かれ、操作中でないウィンドウではカーソルのボタンに輪郭も説明の行も出ない", () => {
    const { window, controller } = setup(buttons());
    press(window, "j");
    const [main, done, danger] = itemRows(window).slice(1, 4);
    const name = (row: HTMLElement) => row.querySelector(".item-text")!.lastElementChild!;

    act(() => controller.update({ active: "right" }));

    expect({
      main: main.classList.contains("bg-accent"),
      done: name(done).classList.contains("before:content-['✓_']"),
      danger: name(danger).classList.contains("text-wait"),
      outlined: outlined(window),
      described: cursorButton(window).getAttribute("aria-describedby"),
    }).toEqual({ main: true, done: true, danger: true, outlined: [], described: null });
  });

  it("選んだ印が止める操作と重なると、カーソルの無いボタンの枠は選んだ色にならず、名前は止める操作の色で「✓」が付く", () => {
    const { window } = setup([
      text("上の行"),
      { kind: "menu", text: "止める", action: "t.halt", danger: true, done: true },
    ]);
    const [, button] = itemRows(window);
    const name = button.querySelector(".item-text")!.lastElementChild!;

    expect({
      line: button.classList.contains("border-line"),
      accent: button.classList.contains("border-accent"),
      wait: name.classList.contains("text-wait"),
      check: name.classList.contains("before:content-['✓_']"),
    }).toEqual({ line: true, accent: false, wait: true, check: true });
  });

  const tall = (): LineInfo[] => [
    ...Array.from({ length: 10 }, (_, index) => text(`上${index}`)),
    { kind: "menu", text: "一", action: "t.a" },
    { kind: "menu", text: "二", action: "t.b" },
    { kind: "menu", text: "三", action: "t.c" },
    ...Array.from({ length: 10 }, (_, index) => text(`下${index}`)),
  ];

  it("Ctrl+d は並びを1行と数え、並びに着いたときは最初のボタンに置く", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(130);
    const { window } = setup(tall());
    press(window, "9j");
    press(window, "<C-d>");
    expect(cursorText(window)).toBe("下0");

    press(window, "gg8j");
    press(window, "<C-d>");
    expect(cursorText(window)).toBe("1  一");
  });

  it("2番目のボタンから全画面戻るときも並びの位置を起点にする", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(130);
    const { window } = setup(tall());
    press(window, "12G");
    expect(cursorText(window)).toBe("2  二");
    press(window, "<C-b>");
    expect(cursorText(window)).toBe("上5");
  });

  it("2 番目のボタンで zt を押すと、ボタンの並びがウィンドウの上に出る", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(130);
    const { window } = setup(tall());
    press(window, "12G");

    press(window, "zt");

    expect([cursorText(window), window.scrollTop]).toEqual(["2  二", 10 * 26]);
  });

  it("並びより下の行で zt を押すと、並びを 1 行分の高さに数えてその行がウィンドウの上に出る", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(130);
    const { window } = setup(tall());
    press(window, "14G");

    press(window, "zt");

    expect([cursorText(window), window.scrollTop]).toEqual(["下0", 11 * 26]);
  });

  it("値の欄の選択肢を開いているあいだはボタンの番号を隠し、選択肢を閉じると番号を出す", () => {
    const { window } = setup([fieldLine(choiceField), ...buttons().slice(1, 4)]);
    const hidden = () =>
      [...window.querySelectorAll<HTMLElement>('[data-kind="menu"]')].map((button) =>
        button.querySelector(".item-text")!.firstElementChild!.classList.contains("invisible"),
      );

    press(window, "<CR>");
    const opened = hidden();
    press(window, "<Esc>");

    expect([opened, hidden()]).toEqual([
      [true, true, true],
      [false, false, false],
    ]);
  });

  it("描く範囲の端が並びの途中に来ても、並び全体を描き、上の空きは並びの手前までの高さになる", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(130);
    const { window } = setup([
      { kind: "menu", text: "一", action: "t.a" },
      { kind: "menu", text: "二", action: "t.b" },
      { kind: "menu", text: "三", action: "t.c" },
      ...Array.from({ length: 200 }, (_, index) => text(`行${index}`)),
    ]);

    press(window, "104G");

    expect([
      runs(window)[0],
      (window.firstElementChild!.firstElementChild as HTMLElement).style.height,
    ]).toEqual([["1  一", "2  二", "3  三"], "0px"]);
  });

  it("行単位の選択に入ったボタンは地が sel になり、選択のあいだの l ではボタンを移らない", () => {
    const { window, controller } = setup(buttons());
    press(window, "Vj");

    press(window, "l");

    expect({
      selected: itemRows(window)
        .filter((row) => row.classList.contains("bg-sel"))
        .map((row) => row.querySelector(".item-text")?.textContent),
      cursor: cursorText(window),
      mode: controller.snapshot().mode,
    }).toEqual({ selected: ["上の行", "1  送る"], cursor: "1  送る", mode: "VISUAL LINE" });
  });

  it("開く先のない見出しをダブルクリックしても隣のボタンを実行せず、開く先のある見出しはその行を開く", async () => {
    const user = userEvent.setup();
    const opened = vi.fn();
    const confirmed = vi.fn();
    setup([
      { kind: "menu", text: "戻る", open: confirmed },
      { kind: "heading", text: "操作" },
      { kind: "menu", text: "確定する", open: confirmed },
      { kind: "heading", text: "詳細", target: { url: "/detail" }, open: opened },
    ]);

    await user.dblClick(screen.getByText("操作"));
    expect(confirmed).not.toHaveBeenCalled();
    await user.dblClick(screen.getByText("詳細"));

    expect(opened).toHaveBeenCalledOnce();
  });

  it("番号を打ちかけてもクリックしたボタンだけを実行し、行を押すと打ちかけの列も消える", async () => {
    const allow = vi.fn();
    const deny = vi.fn();
    const { window } = setup([
      { kind: "menu", text: "許可する", open: allow },
      { kind: "menu", text: "拒否する", open: deny },
      text("本文"),
    ]);
    press(window, "1");
    const second = itemRows(window)[1];
    fireEvent.mouseDown(second);
    fireEvent.click(second, { detail: 1 });
    await flush();
    expect([allow.mock.calls.length, deny.mock.calls.length]).toEqual([0, 1]);

    press(window, "g");
    fireEvent.mouseDown(itemRows(window)[2]);
    press(window, "g");
    expect(cursorText(window)).toBe("本文");
  });

  it("メニューの行のボタンを 1 回クリックすると、カーソルがそのボタンへ移ってその動作が実行され、ダブルクリックの 2 回目では実行されない", async () => {
    const { window, controller } = setup(buttons());
    const draft = vi.fn();
    act(() => {
      controller.actions.register({
        name: "t.draft",
        label: "下書き",
        group: "そのほか",
        where: "一覧",
        run: draft,
      });
    });
    const second = itemRows(window)[2];

    fireEvent.mouseDown(second);
    fireEvent.click(second, { detail: 1 });
    await flush();
    fireEvent.mouseDown(second);
    fireEvent.click(second, { detail: 2 });
    fireEvent.doubleClick(second);
    await flush();

    expect(draft).toHaveBeenCalledOnce();
    expect(cursorText(window)).toBe("2  下書き");
  });
});

describe("部品のウィンドウの Space の候補", () => {
  const register = (controller: BufferController, name: string, views?: string[]) =>
    controller.actions.register({
      name,
      label: name,
      group: "そのほか",
      where: "共通",
      ...(views ? { views } : {}),
      run: vi.fn(),
    });
  const choices = () => screen.getByLabelText("続けて押せるキー").textContent;

  it("Space を押すと、今の表示で動く動作のキーだけを候補に出す", () => {
    const { controller, window } = setup([text("一行目"), text("二行目")]);
    act(() => {
      register(controller, "stock.send.all", ["conversation"]);
      register(controller, "stock.list");
      register(controller, "search.open", ["list"]);
    });
    press(window, "<Space>");
    expect(choices()).toBe("Spacel stock.listf search.openm ツリーを開く・閉じる");
  });
  it("行を選んで Space を押すと、選択の割り当ても既定の割り当ての順に候補に出す", () => {
    const { controller, window } = setup([text("一行目"), text("二行目")]);
    act(() => {
      register(controller, "stock.list");
      register(controller, "stock.publish", ["list"]);
    });
    press(window, "V<Space>");
    expect(choices()).toBe("Spacel stock.lists +送るm ツリーを開く・閉じる");
  });
});

describe("部品のウィンドウの検索", () => {
  it("/ で一致した行へ移り、n / N で次と前の一致へ移り、Esc で始めた行へ戻る。語に大文字があるときだけ大文字と小文字を区別する", () => {
    const { window } = setup([
      text("alpha"),
      text("Beta one"),
      text("gamma"),
      text("beta two"),
      text("Gamma"),
    ]);
    const visited: (string | null)[] = [];

    press(window, "/");
    fireEvent.change(screen.getByRole("textbox", { name: "検索" }), { target: { value: "beta" } });
    visited.push(cursorText(window));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "検索" }), { key: "Enter" });
    press(window, "n");
    visited.push(cursorText(window));
    press(window, "N");
    visited.push(cursorText(window));
    press(window, "n");
    press(window, "/");
    fireEvent.change(screen.getByRole("textbox", { name: "検索" }), { target: { value: "Beta" } });
    visited.push(cursorText(window));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "検索" }), { key: "Escape" });
    visited.push(cursorText(window));

    expect(visited).toEqual(["Beta one", "beta two", "Beta one", "Beta one", "beta two"]);
  });

  it("検索中に同じ側の表示が入れ替わっても、入力と確定で新しい一覧の選択を動かさない", () => {
    const controller = new BufferController();
    const view = (name: string) => (
      <Layout
        controller={controller}
        main={
          <ItemWindow
            key={name}
            side="main"
            posKey={name}
            lines={[text(name), text("在庫")]}
            onReady={() => {}}
          />
        }
      />
    );
    const { rerender } = render(view("注文"));
    press(itemWindow(), "/");
    const search = screen.getByRole("textbox", { name: "検索" });
    fireEvent.change(search, { target: { value: "在" } });
    expect(cursorText(itemWindow())).toBe("在庫");

    rerender(view("決済"));
    expect(cursorText(itemWindow())).toBe("決済");
    fireEvent.change(search, { target: { value: "在庫" } });
    const preview = cursorText(itemWindow());
    press(search, "<CR>");

    expect([preview, cursorText(itemWindow())]).toEqual(["決済", "決済"]);
  });

  it("/ で打った語に一致した文字は、値の欄の行と Markdown のかたまりでも sel の地で示される", () => {
    const { window } = setup([
      text("zzz"),
      fieldLine(textField),
      { kind: "text", text: "**太字** の shop", markdown: true, seq: 1 },
      text("shop text"),
      { ...text("shop node"), node: (mark) => <span>{mark("shop node", 0)}</span> },
    ]);

    press(window, "/");
    fireEvent.change(screen.getByRole("textbox", { name: "検索" }), { target: { value: "shop" } });

    expect(
      [...window.querySelectorAll("mark")].map((mark) => [
        mark.closest<HTMLElement>("[data-line]")?.dataset.line,
        mark.textContent,
      ]),
    ).toEqual([
      ["1", "shop"],
      ["2", "shop"],
      ["3", "shop"],
      ["4", "shop"],
    ]);
  });
});

describe("部品のウィンドウの行単位の選択", () => {
  it("V で 3 行を選んで y を押すと、3 行の文字が改行でつながってクリップボードに書かれる", () => {
    const write = vi.fn(async () => {});
    const { window, controller } = setup([text("a"), text("b"), text("c"), text("d")], {
      clipboard: { secure: true, write, fallback: () => false, notify: () => {} },
    });

    press(window, "Vjj");
    const selected = visualTexts(window);
    press(window, "y");

    expect(selected).toEqual(["a", "b", "c"]);
    expect(write).toHaveBeenCalledExactlyOnceWith("a\nb\nc");
    expect(controller.snapshot().mode).toBe("NORMAL");
  });

  it("2 行を選んでメニューの行の番号 + Enter を押すと、選んだ 2 行だけが動作に渡り、カーソルはメニューの行へ移らない", async () => {
    const { window, controller } = setup([
      text("a", "a"),
      text("b", "b"),
      text("c", "c"),
      { kind: "menu", text: "取り込む", action: "test.take" },
    ]);
    const take = vi.fn();
    act(() => {
      controller.actions.register({
        name: "test.take",
        label: "取り込む",
        group: "そのほか",
        where: "一覧",
        range: true,
        run: (context) => take(context.selectedLines?.map((line) => line.text)),
      });
    });

    press(window, "Vj1<CR>");
    await flush();

    expect(take).toHaveBeenCalledExactlyOnceWith(["a", "b"]);
    expect(cursorText(window)).toBe("b");
    expect(controller.snapshot().mode).toBe("NORMAL");
  });

  it("選んでいるあいだに行を置き換えると、選んだ範囲は同じ識別子の行に付いて行き、端の行が無くなると選択を抜ける", () => {
    const { window, controller, handle } = setup([
      text("a", "a"),
      text("b", "b"),
      text("c", "c"),
      text("d", "d"),
    ]);
    press(window, "jVj");

    act(() =>
      handle().replaceAll([text("a", "a"), text("x", "x"), text("b", "b"), text("c", "c")]),
    );
    const followed = visualTexts(window);
    act(() => handle().replaceAll([text("a", "a"), text("b", "b"), text("d", "d")]));

    expect(followed).toEqual(["b", "c"]);
    expect([visualTexts(window), controller.snapshot().mode]).toEqual([[], "NORMAL"]);
  });
});

describe("部品のウィンドウの印の桁", () => {
  it("印の持ち主が変化を知らせると、その時点の印を行の印の桁に出し直す", () => {
    let marked = new Map<number, string>();
    let notify = () => {};
    const marks = {
      read: () => marked,
      subscribe: (listener: () => void) => {
        notify = listener;
        return () => {};
      },
    };
    render(
      <ItemWindow side="main" lines={[text("a"), text("b")]} marks={marks} onReady={() => {}} />,
    );
    const shown = () =>
      itemRows(itemWindow()).map((row) => row.querySelector(".item-mark")?.textContent);
    const before = shown();

    marked = new Map([[1, "S"]]);
    act(() => notify());

    expect([before, shown()]).toEqual([
      ["", ""],
      ["", "S"],
    ]);
  });
});

describe("部品のウィンドウの描く範囲", () => {
  function mountChangingList(viewport = 322, paddingTop = 0) {
    if (paddingTop) render(<style>{`[role="listbox"] { padding-top: ${paddingTop}px }`}</style>);
    let height = 58;
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(viewport);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => height);
    const controller = new BufferController();
    const view = (rows: LineInfo[], line: number, pending: boolean) => (
      <Layout
        controller={controller}
        main={null}
        right={
          <ItemWindow
            side="right"
            preserveRowPosition
            lines={rows}
            initialPosition={rows.length ? { line, pending } : undefined}
            onReady={() => {}}
          />
        }
      />
    );
    const { rerender } = render(view([], 0, true));
    act(() => controller.focus("right"));
    const list = itemWindow();
    const bounds = (row: HTMLElement) => {
      const spacer = list.firstElementChild!.firstElementChild as HTMLElement;
      const first = spacer.nextElementSibling as HTMLElement;
      const index = Number(row.dataset.line) - Number(first.dataset.line);
      const top = paddingTop + parseFloat(spacer.style.height) + index * height - list.scrollTop;
      return new DOMRect(0, top, 368, height);
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this === list ? new DOMRect(0, 0, 368, list.clientHeight) : bounds(this);
    });
    return {
      controller,
      list,
      show: (rows: LineInfo[], line: number, pending: boolean) =>
        rerender(view(rows, line, pending)),
      widen: () =>
        act(() => {
          const restore = controller.holdScroll(["right"]);
          height = 34;
          restore();
        }),
      roundTrip: (whileOpen?: () => void) => {
        const modal = { content: null, receiveKey: () => {} };
        act(() => {
          controller.openModal(modal);
        });
        whileOpen?.();
        act(() => controller.closeModal(modal));
      },
      visibleTop: (name: string) => {
        expect(cursorText(list)).toBe(name);
        const row = list.querySelector<HTMLElement>('[aria-selected="true"]')!;
        const { top, bottom } = bounds(row);
        expect(top).toBeGreaterThanOrEqual(0);
        expect(bottom).toBeLessThanOrEqual(list.clientHeight);
        return top;
      },
    };
  }

  const tasks = [text("親", "parent"), text("決済", "payment"), text("在庫", "stock")];

  function preview(list: HTMLElement, query: string) {
    press(list, "/");
    const input = screen.getByRole("textbox", { name: "検索" });
    fireEvent.change(input, { target: { value: query } });
    return input;
  }

  it("受信中に :2 で選んだ作業の前に子が入っても、その作業を選んだままにする", () => {
    const { show, list } = mountChangingList();
    show(tasks, 0, true);
    press(list, ":");
    const command = screen.getByRole("textbox", { name: "コマンド" });
    fireEvent.change(command, { target: { value: "2" } });
    press(command, "<CR>");
    expect(cursorText(list)).toBe("決済");

    show([tasks[0], text("子", "child"), ...tasks.slice(1)], 3, false);
    expect(cursorText(list)).toBe("決済");
  });

  it.each(["2G", "2gg"])("受信中に %s で同じ行を指定しても、完了時にその作業を保つ", (keys) => {
    const { show, list } = mountChangingList();
    show(tasks, 1, true);
    press(list, keys);
    show(tasks, 2, false);
    expect(cursorText(list)).toBe("決済");
  });

  it("受信中に保存位置を復元しただけなら、受信完了時に動作中の作業を選び直す", () => {
    const { show, list, controller } = mountChangingList();
    show(tasks, 0, true);
    act(() => controller.place("right", 1, 0));
    expect(cursorText(list)).toBe("決済");
    show(tasks, 2, false);
    expect(cursorText(list)).toBe("在庫");
  });

  it("検索結果の前に同じ語を含む子が届いても、Enter で表示中の作業を選べる", () => {
    const { show, list } = mountChangingList();
    show(tasks, 0, true);
    const input = preview(list, "決済");
    show([tasks[0], text("決済の子", "child"), ...tasks.slice(1)], 3, false);
    expect(cursorText(list)).toBe("決済");

    press(input, "<CR>");
    expect(cursorText(list)).toBe("決済");
  });

  it("受信で検索中の一致が消えて確定すると、子が増えても検索前に選んだ作業に戻る", () => {
    const { show, list } = mountChangingList();
    show([tasks[0], tasks[1], text("在庫 動作中", "stock")], 0, true);
    press(list, "j");
    const input = preview(list, "動作中");
    expect(cursorText(list)).toBe("在庫 動作中");

    show([tasks[0], text("子", "child"), ...tasks.slice(1)], 3, false);
    press(input, "<CR>");
    expect(cursorText(list)).toBe("決済");
    expect(screen.getByText("見つかりません: 動作中")).toBeVisible();
  });

  it("受信中に一致しない検索を確定しても、受信完了時に動作中の作業を選び直す", () => {
    const { show, list } = mountChangingList();
    show(tasks, 0, true);
    press(preview(list, "配送"), "<CR>");
    show(tasks, 2, false);
    expect(cursorText(list)).toBe("在庫");
  });

  it("検索結果を表示中に受信が終わると、取消時に動作中の作業へ戻る", () => {
    const { show, list } = mountChangingList();
    show(tasks, 0, true);
    const input = preview(list, "決済");
    show(tasks, 2, false);
    expect(cursorText(list)).toBe("決済");
    press(input, "<Esc>");
    expect(cursorText(list)).toBe("在庫");
  });

  it("受信中に自分で選んだ行の前に子が入っても、検索を取り消すと選んだ作業に戻る", () => {
    const { show, list } = mountChangingList();
    show(tasks, 0, true);
    press(list, "j");
    const input = preview(list, "在庫");
    show([tasks[0], text("子", "child"), ...tasks.slice(1)], 3, false);
    press(input, "<Esc>");
    expect(cursorText(list)).toBe("決済");
  });

  it("受信中に移動先の見出しがなければ、受信完了時に動作中の作業を選び直す", () => {
    const { show, list } = mountChangingList();
    show(tasks, 0, true);
    press(list, "}");
    show(tasks, 2, false);
    expect(cursorText(list)).toBe("在庫");
  });

  it("受信中に表示した検索結果を確定すると、受信が終わってもその作業を選んだままにする", () => {
    const { show, list } = mountChangingList();
    show(tasks, 0, true);
    press(preview(list, "決済"), "<CR>");
    show(tasks, 2, false);
    expect(cursorText(list)).toBe("決済");
  });

  it("行単位で選んで検索中に受信が終わっても、取り消すと元の 1 行だけが選ばれる", () => {
    const { show, list } = mountChangingList();
    show(tasks, 0, true);
    press(list, "V");
    const input = preview(list, "決済");
    expect(visualTexts(list)).toEqual(["親", "決済"]);

    show([text("親 完了", "parent"), ...tasks.slice(1)], 2, false);
    press(input, "<Esc>");

    expect(visualTexts(list)).toEqual(["親 完了"]);
  });

  it("検索中に仮の範囲だけに子が入っても、取り消すと元の選択範囲に戻る", () => {
    const { show, list } = mountChangingList();
    show(tasks, 1, true);
    press(list, "Vj");
    const input = preview(list, "親");

    show([tasks[0], text("子", "child"), ...tasks.slice(1)], 0, false);
    expect(cursorText(list)).toBe("親");
    press(input, "<Esc>");

    expect(visualTexts(list)).toEqual(["決済", "在庫"]);
  });

  it("検索前に選んだ範囲に子が入ったら、検索を続けたまま行単位の選択を抜ける", () => {
    const { show, list, controller } = mountChangingList();
    show(tasks, 0, true);
    press(list, "Vj");
    const input = preview(list, "親");

    show([tasks[0], text("子", "child"), ...tasks.slice(1)], 3, false);
    expect(controller.snapshot().mode).toBe("COMMAND");
    press(input, "<Esc>");

    expect(cursorText(list)).toBe("決済");
    expect(visualTexts(list)).toEqual([]);
  });

  it("検索語を入力する前に選択範囲へ子が入っても、検索欄を閉じるまで COMMAND を保つ", () => {
    const { show, list, controller } = mountChangingList();
    show(tasks, 0, true);
    press(list, "Vj/");

    show([tasks[0], text("子", "child"), ...tasks.slice(1)], 3, false);

    expect(controller.snapshot().mode).toBe("COMMAND");
    expect(visualTexts(list)).toEqual([]);
    press(screen.getByRole("textbox", { name: "検索" }), "<Esc>");
    expect(controller.snapshot().mode).toBe("NORMAL");
  });

  it("行単位の選択を抜けても、受信完了後に一致しない検索を確定すると選んだ行に戻る", () => {
    const { show, list } = mountChangingList();
    show(tasks, 0, true);
    press(list, "V<Esc>");
    const input = preview(list, "配送");

    show(tasks, 2, false);
    press(input, "<CR>");

    expect(cursorText(list)).toBe("親");
    expect(screen.getByText("見つかりません: 配送")).toBeVisible();
  });

  it("受信中に同じ行をクリックすると、受信が終わってもその作業を選んだままにする", () => {
    const { show, list } = mountChangingList();
    show(tasks, 0, true);
    fireEvent.mouseDown(itemRows(list)[0]);
    show(tasks, 2, false);
    expect(cursorText(list)).toBe("親");
  });

  it("受信途中で初めて届いた一覧の選択行を表示し、未操作なら完了時に選び直した行を表示する", () => {
    const { show, visibleTop } = mountChangingList();
    const rows = Array.from({ length: 16 }, (_, index) => text(`作業 ${index}`, String(index)));

    show(rows.slice(0, 12), 10, true);
    visibleTop("作業 10");
    show(rows.slice(0, 15), 14, true);
    visibleTop("作業 10");
    show(rows, 15, false);
    visibleTop("作業 15");
  });

  it("受信完了時に同じ行番号の子を選び直すと、先頭行の復元で隠れた子の行を表示する", () => {
    const { show, visibleTop } = mountChangingList(322, 4);
    const rows = Array.from({ length: 9 }, (_, index) => text(`作業 ${index}`, String(index)));
    const children = Array.from({ length: 12 }, (_, index) =>
      text(`子 ${index}`, `child-${index}`),
    );
    show(rows, 8, true);
    visibleTop("作業 8");

    show([rows[0], ...children, ...rows.slice(1)], 8, false);

    visibleTop("子 7");
  });

  it("受信途中に選んだ行の前に子が入ると、行が画面外に出たときだけ同じ作業までスクロールする", () => {
    const { list, show, visibleTop } = mountChangingList();
    const parent = text("親", "parent");
    const selected = text("選んだ作業", "chosen");
    const children = Array.from({ length: 120 }, (_, index) => text(`子 ${index}`, String(index)));
    show([parent, selected], 0, true);
    fireEvent.mouseDown(itemRows(list)[1]);

    show([parent, ...children.slice(0, 3), selected], 0, true);
    visibleTop("選んだ作業");
    expect(list.scrollTop).toBe(0);
    show([parent, ...children, selected], 0, false);
    visibleTop("選んだ作業");

    show([parent, ...children, text("次の子", "new-child"), selected], 0, false);
    visibleTop("選んだ作業");
  });

  it("受信中のスクロールで選択行を画面外に出すと、子が入って受信が終わっても位置を戻さない", () => {
    const { list, show, visibleTop } = mountChangingList();
    const rows = Array.from({ length: 12 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 10, true);
    visibleTop("作業 10");
    fireEvent.scroll(list, { target: { scrollTop: 0 } });

    show([rows[0], text("子", "child"), ...rows.slice(1)], 11, false);

    expect([cursorText(list), list.scrollTop]).toEqual(["作業 10", 0]);
  });

  it("上余白のある一覧で zt・zz・zb は選択行を上端・中央・下端に置き、直前に子が入っても行全体が見える", () => {
    const { list, show, visibleTop } = mountChangingList(322, 4);
    const rows = Array.from({ length: 16 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 8, true);
    fireEvent.mouseDown(itemRows(list)[8]);

    press(list, "zt");
    expect(visibleTop("作業 8")).toBe(0);
    press(list, "zz");
    expect(visibleTop("作業 8")).toBe((322 - 58) / 2);
    press(list, "zb");
    expect(visibleTop("作業 8")).toBe(322 - 58);

    show([...rows.slice(0, 8), text("子", "child"), ...rows.slice(8)], 0, false);
    visibleTop("作業 8");
  });

  it("zb で下端に置いた行がモーダルから戻っても冒頭の余白で欠けず、後から子が入っても全体が見える", () => {
    const { list, show, visibleTop, roundTrip } = mountChangingList(348, 4);
    const rows = Array.from({ length: 12 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 5, true);
    fireEvent.mouseDown(itemRows(list)[5]);
    press(list, "zb");

    roundTrip();

    expect(visibleTop("作業 5")).toBe(290);
    show([...rows.slice(0, 5), text("子", "child"), ...rows.slice(5)], 0, false);
    visibleTop("作業 5");
  });

  it("モーダルを開いている間に選択行の前に子が入っても、戻るときに行全体が収まる下端まで補正する", () => {
    const { list, show, visibleTop, roundTrip } = mountChangingList(322, 4);
    const rows = Array.from({ length: 16 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 8, true);
    fireEvent.mouseDown(itemRows(list)[8]);
    press(list, "zb");

    roundTrip(() => {
      show([...rows.slice(0, 8), text("子", "child"), ...rows.slice(8)], 0, false);
      visibleTop("作業 8");
    });

    expect(visibleTop("作業 8")).toBe(264);
  });

  it("手でスクロールして下端が欠けた選択行はモーダルから戻っても追わず、先頭の行を復元する", () => {
    const { list, show, roundTrip } = mountChangingList(322, 4);
    const rows = Array.from({ length: 16 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 8, true);
    press(list, "zb");
    fireEvent.scroll(list, { target: { scrollTop: list.scrollTop - 1 } });

    roundTrip();

    expect([cursorText(list), list.scrollTop]).toEqual(["作業 8", 4 + 3 * 58]);
  });

  it("モーダルの表示中に受信が終わって別の作業が選ばれたときは、開く前の作業と先頭行に戻る", () => {
    const { list, show, visibleTop, roundTrip } = mountChangingList(322, 4);
    const rows = Array.from({ length: 16 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 8, true);
    press(list, "zb");

    roundTrip(() => {
      show(rows, 9, false);
      visibleTop("作業 9");
    });

    expect([cursorText(list), list.scrollTop]).toEqual(["作業 8", 4 + 3 * 58]);
  });

  it("上余白のある一覧でモーダルから繰り返し戻っても、先頭に見えていた行と一覧冒頭の余白を保つ", () => {
    const { list, show, roundTrip } = mountChangingList(322, 4);
    const rows = Array.from({ length: 16 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 0, false);

    fireEvent.scroll(list, { target: { scrollTop: 2 } });
    roundTrip();
    expect(list.scrollTop).toBe(0);

    press(list, "9G");
    fireEvent.scroll(list, { target: { scrollTop: 4 + 6 * 58 + 7 } });
    roundTrip();
    roundTrip();
    expect(itemRows(list)[6].getBoundingClientRect().top).toBe(0);
  });

  it("手でスクロールして先頭行の下端だけが見えているとき、その直後に子が入っても先頭行を保つ", () => {
    const { show, list } = mountChangingList(322, 4);
    const rows = Array.from({ length: 12 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 10, true);
    fireEvent.scroll(list, { target: { scrollTop: 58 } });
    show([rows[0], text("子", "child"), ...rows.slice(1)], 11, false);
    expect(list.scrollTop).toBe(58);
  });

  it("長い一覧を手でスクロールした後に先頭より前に子が入っても、読んでいた行の途中を保つ", () => {
    const { show, list } = mountChangingList();
    const rows = Array.from({ length: 400 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 0, true);
    Object.defineProperty(itemRows(list)[4], "offsetHeight", { value: 100 });
    show(
      rows.map((row) => ({ ...row })),
      0,
      true,
    );
    fireEvent.scroll(list, { target: { scrollTop: 200 * 58 + 42 + 7 } });
    const first = () => itemRows(list).find((item) => item.textContent === "作業 200");
    expect(first()?.getBoundingClientRect().top).toBe(-7);

    const updated = [rows[0], text("子", "child"), ...rows.slice(1)];
    show(updated, 0, false);
    expect(first()?.getBoundingClientRect().top).toBe(-7);
    expect(list.scrollTop).toBe(201 * 58 + 42 + 7);
    show([...updated], 0, false);
    expect(first()?.getBoundingClientRect().top).toBe(-7);
  });

  it("長い一覧を広げた後は、前に子が入っても広げた幅で測り直した先頭行と行内の位置を保つ", () => {
    const { show, list, widen } = mountChangingList();
    const rows = Array.from({ length: 400 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 162, true);
    fireEvent.scroll(list, { target: { scrollTop: 130 * 58 + 7 } });
    widen();
    show([rows[0], text("子", "child"), ...rows.slice(1)], 163, false);

    const first = itemRows(list).find((item) => item.textContent === "作業 130");
    expect(first?.getBoundingClientRect().top).toBe(-7);
    expect(list.scrollTop).toBe(131 * 34 + 7);
  });

  it("半画面と全画面の移動で、2 段と 4 列のそれぞれで収まる行数だけ上下に動き、同じ分スクロールする", () => {
    const { show, list, widen } = mountChangingList();
    const rows = Array.from({ length: 60 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 22, false);
    const move = (key: string) => {
      const before = list.scrollTop;
      press(list, key);
      return [cursorText(list), list.scrollTop - before];
    };

    press(list, "zz");
    expect(move("<C-d>")).toEqual(["作業 24", 116]);
    expect(move("<C-b>")).toEqual(["作業 19", -290]);
    widen();
    press(list, "zz");
    expect(move("<C-f>")).toEqual(["作業 28", 306]);
    expect(move("<C-u>")).toEqual(["作業 24", -136]);
  });

  it("全画面移動では折り返した行の高さも数えて、画面に収まる分だけスクロールする", () => {
    const { show, list } = mountChangingList();
    const rows = Array.from({ length: 40 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 10, false);
    Object.defineProperty(itemRows(list)[12], "offsetHeight", { value: 100 });
    show(
      rows.map((row) => ({ ...row })),
      10,
      false,
    );
    press(list, "zz");
    const before = list.scrollTop;

    press(list, "<C-f>");

    expect([cursorText(list), list.scrollTop - before]).toEqual(["作業 14", 274]);
  });

  it("1 行しか入らない画面では半画面を移動すると、上下の余白を縮めて次の行全体が見える", () => {
    const { show, list, visibleTop } = mountChangingList(74);
    show(tasks, 0, false);
    press(list, "<C-d>");
    visibleTop("決済");
  });

  it("2 段表示の上下の余白には、移動した先の前後 2 行が収まる", () => {
    const { show, list, visibleTop } = mountChangingList();
    const rows = Array.from({ length: 20 }, (_, index) => text(`作業 ${index}`, String(index)));
    show(rows, 0, false);
    press(list, "10G");
    expect(visibleTop("作業 9")).toBe(322 - 3 * 58);
    press(list, "5G");
    expect(visibleTop("作業 4")).toBe(2 * 58);
  });

  it("行の高さを保つ一覧で初期位置が後から決まると、選択行全体が見え、更新しても位置が変わらない", () => {
    const { list, show, visibleTop } = mountChangingList();
    const lines = Array.from({ length: 500 }, (_, index) => text(`作業 ${index}`, String(index)));

    show(lines, 150, false);
    const top = visibleTop("作業 150");

    show([...lines.map((line) => ({ ...line })), text("次の作業", "500")], 150, false);
    expect(visibleTop("作業 150")).toBe(top);

    fireEvent.scroll(list, { target: { scrollTop: 0 } });
    expect(itemRows(list)[0].textContent).toBe("作業 0");
    expect(itemRows(list).length).toBeLessThan(150);
  });

  it("1 万行のウィンドウでは、見えている範囲と前後 100 行だけを描く", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(260);
    const { window } = setup(Array.from({ length: 10_000 }, (_, index) => text(`行 ${index}`)));
    const lines = () => itemRows(window).map((row) => Number(row.dataset.line));
    const first = lines();

    press(window, "G");

    expect([first[0], first.at(-1), first.length]).toEqual([0, 109, 110]);
    expect([lines()[0], lines().at(-1), lines().length]).toEqual([9892, 9999, 108]);
  });
});

const numberField: FieldDef = {
  name: "project.maxParallel",
  label: "実装の同時実行",
  type: "number",
  value: 2,
  min: 1,
  max: 5,
  unit: "件まで",
  editable: true,
};
const choiceField: FieldDef = {
  name: "project.permission",
  label: "許可の扱い",
  type: "choice",
  value: "bypassPermissions",
  options: [
    { value: "bypassPermissions", label: "確認しない (bypassPermissions)" },
    { value: "acceptEdits", label: "編集だけ確認しない (acceptEdits)" },
    { value: "default", label: "毎回確認する (default)" },
  ],
  editable: true,
};
const textField: FieldDef = {
  name: "project.name",
  label: "名前",
  type: "text",
  value: "shop",
  editable: true,
};
const fieldLine = (field: FieldDef): LineInfo => ({
  kind: "field",
  id: field.name,
  text: field.label,
  field,
});

describe("値の欄", () => {
  it("値をダブルクリックして編集し、欄内で単語をダブルクリックしても書きかけの値を保存できる", async () => {
    const user = userEvent.setup();
    const save = vi.fn(async () => {});
    setup([fieldLine(textField)], { onFieldSave: save });

    await user.dblClick(screen.getByText("shop"));
    const input = screen.getByRole("textbox", { name: "名前" });
    await user.type(input, " api");
    await user.dblClick(input);
    await user.keyboard("{Enter}");

    expect(save.mock.calls).toEqual([["project.name", "shop api"]]);
  });

  it("値の欄に入る前の g は閉じた後に続かず、選択肢の中の gg は先頭を選べる", async () => {
    const save = vi.fn(async () => {});
    const { window } = setup([text("先頭"), fieldLine(choiceField)], { onFieldSave: save });

    press(window, "jg<CR>Ggg<CR>");
    await flush();
    press(window, "g");

    expect(save.mock.calls).toEqual([["project.permission", "bypassPermissions"]]);
    expect(cursorText(window)).toBe("許可の扱い  確認しない (bypassPermissions)");
  });

  it("番号で開いた確認を中止すると、確認前の g は次の g に続かない", () => {
    const { window, controller } = setup([
      text("先頭"),
      { kind: "menu", text: "削除する", action: "remove" },
    ]);
    act(() => {
      controller.actions.register({
        name: "remove",
        label: "削除する",
        where: "一覧",
        group: "そのほか",
        confirm: "削除しますか?",
        run: vi.fn(),
      });
    });

    press(window, "g1<CR>");
    expect(screen.getByLabelText("操作の確認").textContent).toBe("削除しますか? (y / n)");
    press(window, "ng");

    expect(cursorText(window)).toBe("1  削除する");
  });

  it("数の欄で Ctrl+a を 3 回続けて押すと、値が 3 増えて出て、最後に押してから 500 ミリ秒後に保存が 1 回だけ呼ばれる。max の値では増えない", async () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => {});
    const { window } = setup([fieldLine({ ...numberField, value: 1 }), text("次")], {
      onFieldSave: save,
    });

    press(window, "<C-a><C-a><C-a>");
    const shown = cursorText(window);
    act(() => {
      vi.advanceTimersByTime(499);
    });
    const before = save.mock.calls.length;
    act(() => {
      vi.advanceTimersByTime(1);
    });
    await flush();
    press(window, "<C-a><C-a>");
    act(() => {
      vi.advanceTimersByTime(500);
    });
    await flush();
    press(window, "<C-a>");
    act(() => {
      vi.advanceTimersByTime(500);
    });
    await flush();

    expect([shown, before]).toEqual(["実装の同時実行  4 件まで", 0]);
    expect(save.mock.calls).toEqual([
      ["project.maxParallel", 4],
      ["project.maxParallel", 5],
    ]);
    expect(cursorText(window)).toBe("実装の同時実行  5 件まで");
  });

  it("数の欄で Ctrl+a を押して 500 ミリ秒たつ前に j で別の行へ移ると、その時点で保存が 1 回呼ばれる", async () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => {});
    const { window } = setup([fieldLine(numberField), text("次")], { onFieldSave: save });

    press(window, "<C-a>j");
    await flush();
    const onMove = [...save.mock.calls];
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(onMove).toEqual([["project.maxParallel", 3]]);
    expect(save.mock.calls).toEqual([["project.maxParallel", 3]]);
  });

  it("数の欄で Ctrl+a を押して 500 ミリ秒たつ前に行が読み直されても、増えた値のまま出て、その値で保存される", async () => {
    vi.useFakeTimers();
    const save = vi.fn(async () => {});
    const { window, handle } = setup([fieldLine(numberField)], { onFieldSave: save });

    press(window, "<C-a>");
    act(() => handle().replaceAll([fieldLine(numberField)]));
    const reloaded = cursorText(window);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    await flush();

    expect(reloaded).toBe("実装の同時実行  3 件まで");
    expect(save.mock.calls).toEqual([["project.maxParallel", 3]]);
  });

  it("数の欄で Enter を押して全角の「３」を書いて Enter を押すと 3 で保存され、範囲の外の値では保存されずにお知らせが出て欄が書いたままになる", async () => {
    const save = vi.fn(async () => {});
    const { window, controller } = setup([fieldLine(numberField)], { onFieldSave: save });

    press(window, "<CR>");
    const input = screen.getByRole("textbox", { name: "実装の同時実行" });
    fireEvent.change(input, { target: { value: "９" } });
    fireEvent.keyDown(input, { key: "Enter" });
    const rejected = [
      save.mock.calls.length,
      controller.snapshot().notice,
      (screen.getByRole("textbox", { name: "実装の同時実行" }) as HTMLInputElement).value,
    ];
    fireEvent.change(input, { target: { value: " ３ " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();

    expect(rejected).toEqual([
      0,
      { message: "実装の同時実行に書ける値: 1〜5 の整数", kind: "error" },
      "９",
    ]);
    expect(save.mock.calls).toEqual([["project.maxParallel", 3]]);
    expect(screen.queryByRole("textbox", { name: "実装の同時実行" })).toBeNull();
    expect(cursorText(window)).toBe("実装の同時実行  3 件まで");
  });

  it("選択肢の欄で Enter を押すと選択肢が番号付きで開き、番号 + Enter でその値が保存されて閉じ、Esc では保存されずに閉じる", async () => {
    const save = vi.fn(async () => {});
    const { window } = setup([fieldLine(choiceField)], { onFieldSave: save });

    press(window, "<CR>");
    const options = screen
      .getAllByRole("menuitemradio")
      .map((option) => [option.textContent, option.getAttribute("aria-checked")]);
    press(window, "<Esc>");
    const afterEscape = [screen.queryByRole("menu"), save.mock.calls.length];
    press(window, "<CR>2<CR>");
    await flush();

    expect(options).toEqual([
      ["1確認しない (bypassPermissions)", "true"],
      ["2編集だけ確認しない (acceptEdits)", "false"],
      ["3毎回確認する (default)", "false"],
    ]);
    expect(afterEscape).toEqual([null, 0]);
    expect(save.mock.calls).toEqual([["project.permission", "acceptEdits"]]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(cursorText(window)).toBe("許可の扱い  編集だけ確認しない (acceptEdits)");
  });

  it("文字の欄で、かな漢字変換を確定する Enter では保存されず、確定した後の Enter で保存される。Esc では元の値に戻る", async () => {
    const save = vi.fn(async () => {});
    const { window } = setup([fieldLine(textField)], { onFieldSave: save });

    press(window, "i");
    const input = () => screen.getByRole("textbox", { name: "名前" });
    fireEvent.change(input(), { target: { value: "うりば" } });
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    const composing = save.mock.calls.length;
    fireEvent.keyDown(input(), { key: "Escape" });
    const cancelled = cursorText(window);
    press(window, "<CR>");
    fireEvent.change(input(), { target: { value: "売り場" } });
    fireEvent.mouseDown(input());
    fireEvent.keyDown(input(), { key: "Enter" });
    await flush();

    expect([composing, cancelled]).toEqual([0, "名前  shop"]);
    expect(save.mock.calls).toEqual([["project.name", "売り場"]]);
    expect(cursorText(window)).toBe("名前  売り場");
  });

  it("切り替えの欄で Enter を押すと反対の値で保存して選択肢の語で出し、i では何もしない", async () => {
    const save = vi.fn(async () => {});
    const toggle: FieldDef = {
      name: "project.github",
      label: "GitHub を使う",
      type: "toggle",
      value: true,
      options: [
        { value: "true", label: "使う" },
        { value: "false", label: "使わない" },
      ],
      editable: true,
    };
    const { window } = setup([fieldLine(toggle)], { onFieldSave: save });

    press(window, "i");
    const afterInsert = [
      save.mock.calls.length,
      screen.queryByRole("textbox"),
      screen.queryByRole("menu"),
    ];
    press(window, "<CR>");
    await flush();

    expect(afterInsert).toEqual([0, null, null]);
    expect(save.mock.calls).toEqual([["project.github", false]]);
    expect(cursorText(window)).toBe("GitHub を使う  使わない");
  });

  it("保存が失敗すると、文字の欄は書いた値のまま開いていて、選択肢の欄は保存する前の値に戻る", async () => {
    const save = vi.fn(async () => {
      throw new Error("保存できませんでした");
    });
    const { window, controller } = setup([fieldLine(textField), fieldLine(choiceField)], {
      onFieldSave: save,
    });

    press(window, "<CR>");
    fireEvent.change(screen.getByRole("textbox", { name: "名前" }), { target: { value: "x y" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "名前" }), { key: "Enter" });
    await flush();
    const typed = (screen.getByRole("textbox", { name: "名前" }) as HTMLInputElement).value;
    fireEvent.keyDown(screen.getByRole("textbox", { name: "名前" }), { key: "Escape" });
    press(window, "j<CR>3<CR>");
    await flush();

    expect([typed, controller.snapshot().notice]).toEqual([
      "x y",
      { message: "保存できませんでした", kind: "error" },
    ]);
    expect(cursorText(window)).toBe("許可の扱い  確認しない (bypassPermissions)");
  });

  it("保存の応答を待つあいだは、その欄の Enter・Ctrl+a を受け付けず、保存はもう 1 つ始まらない", () => {
    const save = vi.fn(() => new Promise<void>(() => {}));
    const multi: FieldDef = {
      name: "project.stages",
      label: "自動で処理する段階",
      type: "multi",
      value: [],
      options: [
        { value: "a", label: "段階 A" },
        { value: "b", label: "段階 B" },
      ],
      editable: true,
    };
    const toggle: FieldDef = {
      name: "project.github",
      label: "GitHub を使う",
      type: "toggle",
      value: true,
      editable: true,
    };
    const { window } = setup([fieldLine(multi), fieldLine(numberField), fieldLine(toggle)], {
      onFieldSave: save,
    });

    press(window, "<CR><CR><CR><Esc>");
    press(window, "j<C-a><CR>");
    const opened = screen.queryByRole("textbox");
    press(window, "<C-a>");
    const shown = cursorText(window);
    press(window, "j<CR><CR>");

    expect([opened, shown]).toEqual([null, "実装の同時実行  3 件まで"]);
    expect(save.mock.calls).toEqual([
      ["project.stages", ["a"]],
      ["project.maxParallel", 3],
      ["project.github", false],
    ]);
  });

  it("開いた選択肢が確定前に編集できなくなると、値を保存せずに閉じる", () => {
    let editable = true;
    const save = vi.fn(async () => {});
    const { window } = setup([fieldLine({ ...choiceField, canEdit: () => editable })], {
      onFieldSave: save,
    });

    press(window, "<CR>2");
    expect(screen.getByRole("menu", { name: "許可の扱いの選択肢" })).toBeVisible();
    editable = false;
    press(window, "<CR>");

    expect(screen.queryByRole("menu")).toBeNull();
    expect(save.mock.calls).toEqual([]);
  });

  it("選択肢を開いたまま別のウィンドウの行を押すと、保存せずに選択肢が閉じ、選択肢のヒントが残らない", () => {
    const save = vi.fn(async () => {});
    const controller = new BufferController();
    render(
      <Layout
        controller={controller}
        tree={
          <Frame title="ツリー" side="tree">
            <ItemWindow side="tree" lines={[text("一"), text("二")]} onReady={() => {}} />
          </Frame>
        }
        main={
          <Frame title="一覧" side="main">
            <ItemWindow
              side="main"
              lines={[fieldLine(choiceField)]}
              onReady={() => {}}
              onFieldSave={save}
            />
          </Frame>
        }
      />,
    );
    act(() => controller.focus("main"));
    press(itemWindow("一覧"), "<CR>");
    const opened = screen.getAllByRole("menuitemradio").length;

    fireEvent.mouseDown(itemRows(itemWindow("ツリー"))[1]);

    expect(opened).toBe(3);
    expect(screen.queryByRole("menu")).toBeNull();
    expect([controller.snapshot().active, controller.snapshot().field]).toEqual(["tree", null]);
    expect(document.activeElement).toBe(itemWindow("ツリー"));
    expect(save).not.toHaveBeenCalled();
  });

  it("選択肢を開いているあいだに Space か q を押すと、保存せずに選択肢が閉じてから、そのキーの動作が呼ばれる", () => {
    const save = vi.fn(async () => {});
    const { window, controller } = setup([fieldLine(choiceField)], { onFieldSave: save });
    const close = vi.spyOn(controller, "closeRight");

    press(window, "<CR><Space>");
    const space = [screen.queryByRole("menu"), controller.snapshot().prefix];
    press(window, "<Esc><CR>q");

    expect(space).toEqual([null, "<Space>"]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(close).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
  });
});

describe("ツリーの行の省略", () => {
  const ROW_HEIGHT = 26;
  type Geometry = {
    screenWidth: number;
    textLeft: number;
    widths: Record<string, { shown: number; full: number }>;
    scrollTop?: number;
  };

  function measure(geometry: Geometry) {
    const of = (element: HTMLElement) =>
      element.classList.contains("item-text")
        ? geometry.widths[element.textContent ?? ""]
        : undefined;
    const top = (element: Element) =>
      Number(element.closest<HTMLElement>("[data-line]")?.dataset.line ?? 0) * ROW_HEIGHT -
      (geometry.scrollTop ?? 0);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this === document.documentElement ? geometry.screenWidth : (of(this)?.shown ?? 0);
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return of(this)?.full ?? 0;
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.getAttribute("role") === "listbox")
        return new DOMRect(0, 0, geometry.screenWidth, 10_000);
      const width = of(this);
      if (width) return new DOMRect(geometry.textLeft, top(this), width.shown, ROW_HEIGHT);
      if (this.matches("[data-line]"))
        return new DOMRect(geometry.textLeft - 20, top(this), 200, ROW_HEIGHT);
      return new DOMRect(0, 0, 0, 0);
    });
  }

  function observeResizes() {
    const observers: { notify: () => void; targets: Element[] }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        targets: Element[] = [];
        constructor(notify: () => void) {
          observers.push({ notify, targets: this.targets });
        }
        observe(target: Element) {
          this.targets.push(target);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    return (target: Element) =>
      act(() =>
        observers
          .filter((observer) => observer.targets.includes(target))
          .forEach((observer) => observer.notify()),
      );
  }

  const treeLine = (value: string, id: string, open?: () => void): LineInfo => ({
    kind: "tree",
    id,
    text: value,
    ...(open ? { open } : {}),
  });

  function tree(lines: LineInfo[], focus: "tree" | "main") {
    const controller = new BufferController();
    render(
      <Layout
        controller={controller}
        tree={
          <Frame title="sukuna" side="tree">
            <ItemWindow side="tree" viewName="tree" lines={lines} onReady={() => {}} />
          </Frame>
        }
        main={
          <Frame title="一覧" side="main">
            <ItemWindow side="main" lines={[text("本文")]} onReady={() => {}} />
          </Frame>
        }
      />,
    );
    act(() => controller.focus(focus));
    return { controller, window: itemWindow("sukuna") };
  }

  const fullTexts = () =>
    screen
      .queryAllByRole("tooltip")
      .map((element) => element.querySelector(".item-text")?.textContent);
  const LONG = "  会話: Webhook の二重受信で注文が 2 回確定する不具合の調査";

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ファイルツリーで長い名前のファイルの行にカーソルを当てると、全文の表示が左へ寄り、右端が画面の右端から 8px 内側にそろう", () => {
    const name = "      reservation-expiry-scheduler.when-payment-webhook-arrives-twice.ts";
    measure({
      screenWidth: 1280,
      textLeft: 1020,
      widths: { "  ▸ src": { shown: 40, full: 40 }, [name]: { shown: 240, full: 600 } },
    });
    const controller = new BufferController();
    render(
      <Layout
        controller={controller}
        main={
          <Frame title="一覧" side="main">
            <ItemWindow side="main" lines={[text("本文")]} onReady={() => {}} />
          </Frame>
        }
        right={
          <Frame title="ファイル" side="right">
            <ItemWindow
              side="right"
              viewName="file-tree"
              lines={[treeLine("  ▸ src", "src"), { ...treeLine(name, "file"), mark: "●" }]}
              onReady={() => {}}
            />
          </Frame>
        }
      />,
    );
    act(() => controller.focus("right"));

    press(itemWindow("ファイル"), "j");

    const full = screen.getByRole("tooltip");
    expect({
      mark: full.querySelector(".item-mark")?.textContent,
      text: full.querySelector(".item-text")?.textContent,
      right: parseFloat(full.style.left) + parseFloat(full.style.width),
      width: full.style.width,
    }).toEqual({ mark: "●", text: name, right: 1280 - 8, width: `${16 + 600 + 1 + 4 + 12 + 2}px` });
  });

  it("ウィンドウを操作していないとき、文字が切れている行にマウスを乗せると全文が出て、全文の表示へ移っても出たままで、行と全文の表示の外へ出ると消える", () => {
    measure({ screenWidth: 1440, textLeft: 20, widths: { [LONG]: { shown: 200, full: 420 } } });
    const { window } = tree([treeLine("一覧", "home"), treeLine(LONG, "long")], "main");
    const row = itemRows(window)[1];

    fireEvent.mouseEnter(row);
    const shown = fullTexts();
    fireEvent.mouseLeave(row, { relatedTarget: screen.getByRole("tooltip") });
    const onFull = fullTexts();
    fireEvent.mouseLeave(screen.getByRole("tooltip"), { relatedTarget: document.body });
    const leftFull = fullTexts();
    fireEvent.mouseEnter(row);
    fireEvent.mouseLeave(row, { relatedTarget: document.body });

    expect({ shown, onFull, leftFull, leftRow: fullTexts() }).toEqual({
      shown: [LONG],
      onFull: [LONG],
      leftFull: [],
      leftRow: [],
    });
  });

  it("node で描く行の全文の表示にも、/ で打った語に一致した文字を sel の地で示す", () => {
    measure({ screenWidth: 1440, textLeft: 20, widths: { [LONG]: { shown: 200, full: 420 } } });
    const { window } = tree(
      [
        treeLine("一覧", "home"),
        { ...treeLine(LONG, "long"), node: (mark) => <span>{mark(LONG, 0)}</span> },
      ],
      "tree",
    );

    press(window, "/");
    fireEvent.change(screen.getByRole("textbox", { name: "検索" }), {
      target: { value: "二重受信" },
    });

    expect(
      [...screen.getByRole("tooltip").querySelectorAll("mark")].map((mark) => mark.textContent),
    ).toEqual(["二重受信"]);
  });

  it("いま開いている行にマウスを乗せると、全文の表示の地は元の行と同じ地になる", () => {
    measure({ screenWidth: 1440, textLeft: 20, widths: { [LONG]: { shown: 200, full: 420 } } });
    const { window } = tree(
      [treeLine("一覧", "home"), { ...treeLine(LONG, "long"), current: true }],
      "main",
    );
    const row = itemRows(window)[1];
    const ground = (element: Element) =>
      element.className.split(" ").filter((name) => name.startsWith("bg-"));

    fireEvent.mouseEnter(row);

    expect({ full: ground(screen.getByRole("tooltip")), row: ground(row) }).toEqual({
      full: ground(row),
      row: [expect.stringContaining("color-mix")],
    });
  });

  it("文字が切れていない行には、カーソルを当ててもマウスを乗せても全文の表示が出ず、切れている行には出る", () => {
    measure({
      screenWidth: 1440,
      textLeft: 20,
      widths: { "  会話: 短い題名": { shown: 120, full: 120 }, [LONG]: { shown: 200, full: 420 } },
    });
    const { window } = tree(
      [treeLine("  会話: 短い題名", "short"), treeLine(LONG, "long")],
      "tree",
    );

    fireEvent.mouseEnter(itemRows(window)[0]);
    const short = fullTexts();
    press(window, "j");

    expect({ short, long: fullTexts() }).toEqual({ short: [], long: [LONG] });
  });

  it("全文の表示をクリックするとその行にカーソルが置かれ、ダブルクリックするとその行を開く", async () => {
    measure({ screenWidth: 1440, textLeft: 20, widths: { [LONG]: { shown: 200, full: 420 } } });
    const open = vi.fn();
    const { window, controller } = tree(
      [treeLine("一覧", "home"), treeLine(LONG, "long", open)],
      "main",
    );
    fireEvent.mouseEnter(itemRows(window)[1]);

    fireEvent.mouseDown(screen.getByRole("tooltip"));
    const picked = [controller.snapshot().active, cursorText(window)];
    fireEvent.doubleClick(screen.getByRole("tooltip"));
    await flush();

    expect(picked).toEqual(["tree", LONG]);
    expect(open).toHaveBeenCalledOnce();
  });

  it("全文の表示は字の頭を元の行にそろえて重なり、スクロールすると行と一緒に動き、行がウィンドウの上か下の外へ出ると消える", () => {
    const geometry: Geometry = {
      screenWidth: 1440,
      textLeft: 20,
      widths: { [LONG]: { shown: 200, full: 420 } },
    };
    measure(geometry);
    const { window } = tree([treeLine("一覧", "home"), treeLine(LONG, "long")], "tree");
    press(window, "j");
    const left = screen.getByRole("tooltip").style.left;
    const tops = [screen.getByRole("tooltip").style.top];

    geometry.scrollTop = 20;
    fireEvent.scroll(window);
    tops.push(screen.getByRole("tooltip").style.top);
    geometry.scrollTop = 30;
    fireEvent.scroll(window);
    const aboveWindow = fullTexts();
    geometry.scrollTop = 20 - 10_000;
    fireEvent.scroll(window);

    expect({ left, tops, aboveWindow, belowWindow: fullTexts() }).toEqual({
      left: `${20 - 4 - 1}px`,
      tops: ["25px", "5px"],
      aboveWindow: [],
      belowWindow: [],
    });
  });

  it("ウィンドウの幅が変わって文字が切れなくなると、カーソルの行の全文の表示が消える", () => {
    const geometry: Geometry = {
      screenWidth: 1440,
      textLeft: 20,
      widths: { [LONG]: { shown: 200, full: 420 } },
    };
    measure(geometry);
    const resize = observeResizes();
    const { window } = tree([treeLine("一覧", "home"), treeLine(LONG, "long")], "tree");
    press(window, "j");
    const before = fullTexts();

    geometry.widths[LONG] = { shown: 420, full: 420 };
    resize(window);

    expect({ before, after: fullTexts() }).toEqual({ before: [LONG], after: [] });
  });

  it("画面の幅が狭くなると、カーソルの行の全文の表示が左へ寄り、右端が新しい画面の右端から 8px 内側にそろう", () => {
    const geometry: Geometry = {
      screenWidth: 1440,
      textLeft: 20,
      widths: { [LONG]: { shown: 200, full: 420 } },
    };
    measure(geometry);
    const resize = observeResizes();
    const { window } = tree([treeLine("一覧", "home"), treeLine(LONG, "long")], "tree");
    press(window, "j");

    geometry.screenWidth = 400;
    resize(document.documentElement);

    const full = screen.getByRole("tooltip");
    expect(parseFloat(full.style.left) + parseFloat(full.style.width)).toBe(400 - 8);
  });
});

describe("設計と差分の表示の部品のウィンドウ", () => {
  const modeBadge = () => screen.getByRole("status").firstElementChild?.textContent;
  function mountView(
    viewName: string,
    lines: LineInfo[],
    options: { initialPosition?: { line: number }; controller?: BufferController } = {},
  ) {
    const controller = options.controller ?? new BufferController();
    const view = (next: LineInfo[]) => (
      <Layout
        controller={controller}
        main={
          <Frame title="設計" side="main">
            <ItemWindow
              side="main"
              posKey="issue:design"
              viewName={viewName}
              lines={next}
              initialPosition={options.initialPosition}
              onReady={() => {}}
            />
          </Frame>
        }
      />
    );
    const { rerender } = render(view(lines));
    act(() => controller.focus("main"));
    return {
      controller,
      window: itemWindow("設計"),
      rerender: (next: LineInfo[]) => rerender(view(next)),
    };
  }

  it.each(["issue-design", "issue-diff"])(
    "%s で v を押しても行単位の選択に入らず札は NORMAL のまま、V と Ctrl+v では VISUAL LINE になる",
    (viewName) => {
      const { window } = mountView(viewName, [text("一行目"), text("二行目")]);
      const seen: (string | null | undefined)[] = [];

      press(window, "vj");
      seen.push(modeBadge(), visualTexts(window).join("|"));
      press(window, "<Esc>ggVj");
      seen.push(modeBadge(), visualTexts(window).join("|"));
      press(window, "<Esc>gg<C-v>j");
      seen.push(modeBadge(), visualTexts(window).join("|"));

      expect(seen).toEqual([
        "NORMAL",
        "",
        "VISUAL LINE",
        "一行目|二行目",
        "VISUAL LINE",
        "一行目|二行目",
      ]);
    },
  );

  it("ほかの表示では v で行単位の選択に入る", () => {
    const { window } = mountView("list", [text("一行目"), text("二行目")]);

    press(window, "vj");

    expect([modeBadge(), visualTexts(window)]).toEqual(["VISUAL LINE", ["一行目", "二行目"]]);
  });

  it("lineNumber を持つ行がある表示には行番号の桁が出て、lineNumber の無い行の桁は空く", () => {
    const { window } = mountView("issue-diff", [
      { kind: "heading", text: "a.ts  +1 −1" },
      { kind: "del", text: "old", lineNumber: 12 },
      { kind: "add", text: "new", lineNumber: 12 },
      { kind: "note", text: "残り 30 行 (Enter か zo で開く)" },
    ]);

    expect(
      itemRows(window).map((row) => row.querySelector(".item-line-number")?.textContent ?? null),
    ).toEqual(["", "12", "12", ""]);
  });

  it("lineNumber を持つ行が無い表示には行番号の桁を出さない", () => {
    const { window } = mountView("list", [text("一行目"), text("二行目")]);

    expect(itemRows(window).map((row) => row.querySelector(".item-line-number"))).toEqual([
      null,
      null,
    ]);
  });

  it("開く位置の指定付きで開くと、覚えた位置があっても指定の行に置かれ、同じ指定のまま行を取り直してもカーソルは動かない", () => {
    const controller = new BufferController();
    const lines = [text("a", "a"), text("b", "b"), text("c", "c"), text("d", "d")];
    controller.positions.setPosition("issue:design", { line: 1, column: 0, topLine: 0, id: "b" });
    const { window, rerender } = mountView("issue-design", lines, {
      controller,
      initialPosition: { line: 2 },
    });
    const opened = cursorText(window);
    press(window, "j");

    rerender([...lines]);

    expect([opened, cursorText(window)]).toEqual(["c", "d"]);
  });

  it("行の下の画像は読み込めると onLoad を呼び、読み込めないと画像が消えて onError を呼ぶ", () => {
    const onLoad = vi.fn();
    const onError = vi.fn();
    const { window } = mountView("issue-diff", [
      {
        kind: "row",
        text: "https://example.test/a.png",
        belowImage: { url: "https://example.test/a.png", alt: "一覧", onLoad },
      },
      {
        kind: "row",
        text: "https://example.test/b.png",
        belowImage: { url: "https://example.test/b.png", alt: "詳細", onError },
      },
    ]);
    const [first, second] = itemRows(window).map((row) => row.querySelector("img")!);
    const shown = [first.getAttribute("src"), first.alt, second.getAttribute("src"), second.alt];

    fireEvent.load(first);
    fireEvent.error(second);

    expect({
      shown,
      after: itemRows(window).map((row) => row.querySelector("img")?.alt ?? null),
      onLoad: onLoad.mock.calls.length,
      onError: onError.mock.calls.length,
    }).toEqual({
      shown: ["https://example.test/a.png", "一覧", "https://example.test/b.png", "詳細"],
      after: ["一覧", null],
      onLoad: 1,
      onError: 1,
    });
  });

  it("（US-077）Markdown のかたまりで Enter を押すと、かたまりの画像をモーダルに並べ、Enter の動きを持つかたまりでは、その動きを先にする", async () => {
    const opened = vi.fn();
    const md = (value: string, id: string, extra: Partial<LineInfo> = {}): LineInfo => ({
      kind: "text",
      text: value,
      id,
      markdown: true,
      ...extra,
    });
    const { controller, window } = setup([
      md("変更前 ![前](https://example.test/before.png)", "a"),
      md("変更後 ![後](https://example.test/after.png)", "a"),
      md("質問 ![問](https://example.test/question.png)", "b", { open: opened }),
    ]);

    press(window, "<CR>");
    const first = controller.snapshot().imageModal;
    act(() => controller.closeImageModal());
    press(window, "j<CR>");
    await flush();

    expect({
      first,
      opened: opened.mock.calls.length,
      after: controller.snapshot().imageModal,
    }).toEqual({
      first: {
        urls: ["https://example.test/before.png", "https://example.test/after.png"],
        index: 0,
      },
      opened: 1,
      after: null,
    });

    act(() => {
      fireEvent.doubleClick(window.querySelector('img[alt="問"]')!);
    });
    await flush();
    expect({ opened: opened.mock.calls.length, modal: controller.snapshot().imageModal }).toEqual({
      opened: 1,
      modal: { urls: ["https://example.test/question.png"], index: 0 },
    });
  });

  it("Markdown のかたまりで Enter を押すと、画像が無ければかたまりの最初の描き終えた図からモーダルに出し、画像があれば画像を出す", async () => {
    const svgs: Record<string, string> = {
      "graph TD": '<svg width="100%" viewBox="0 0 200 100"><text>TD</text></svg>',
      "graph LR": '<svg width="100%" viewBox="0 0 300 100"><text>LR</text></svg>',
    };
    const md = (value: string, id: string): LineInfo => ({
      kind: "text",
      text: value,
      id,
      markdown: true,
    });
    const { controller, window } = setup(
      [
        ...["```mermaid", "graph ??", "```", "```mermaid", "graph TD", "```"].map((line) =>
          md(line, "a"),
        ),
        ...["```mermaid", "graph LR", "```"].map((line) => md(line, "a")),
        ...["![図](https://example.test/a.png)", "", "```mermaid", "graph TD", "```"].map((line) =>
          md(line, "b"),
        ),
      ],
      {
        diagrams: async (code) => {
          const svg = svgs[code];
          if (svg === undefined) throw new Error("Parse error");
          return svg;
        },
      },
    );
    await flush();

    press(window, "<CR>");
    const diagrams = controller.snapshot().imageModal;
    act(() => controller.closeImageModal());
    press(window, "j<CR>");
    await flush();

    expect({ diagrams, images: controller.snapshot().imageModal }).toEqual({
      diagrams: {
        urls: [diagramImageUrl(svgs["graph TD"]), diagramImageUrl(svgs["graph LR"])],
        index: 0,
        kind: "diagram",
      },
      images: { urls: ["https://example.test/a.png"], index: 0 },
    });
  });
});

it("（US-077）同じ時刻と文の報告が先頭に加わっても元の開閉を保ち、閉じた画像と図を並べない", async () => {
  const report = {
    at: 5,
    text: "<details>\n![内](https://a.test/in.png)\n\n```mermaid\nA\n```\n</details>\n![外](https://a.test/out.png)",
  };
  const rows = (count: number) =>
    timelineLines(
      {
        tasks: [],
        trees: [],
        defaultTreeId: null,
        history: [],
        reports: Array.from({ length: count }, () => report),
        comments: [],
        unresolvedComments: [],
      },
      null,
      false,
      new Date(5000),
    );
  const render = vi.fn(async () => "<svg/>");
  const { controller, window, handle } = setup(rows(1), { diagrams: render });
  const headers = () => screen.getAllByRole("button", { name: "詳細" });
  expect(render).not.toHaveBeenCalled();
  fireEvent.click(headers()[0]);
  await flush();
  act(() => handle().replaceAll(rows(2)));
  expect(headers().map((el) => el.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
  expect(render).toHaveBeenCalledWith("A");
  fireEvent.mouseDown(headers()[1]);
  fireEvent.click(headers()[1]);
  press(window, "<CR>");
  expect(controller.snapshot().imageModal).toEqual({ urls: ["https://a.test/out.png"], index: 0 });
});

it("直近の質問の行指定は内側の節まで開き、かたまりの Enter は質問への移動に使う", async () => {
  const open = vi.fn();
  const { window } = setup(
    ["質問", "<details>", "<details>", "内側", "</details>", "</details>"].map((text) => ({
      kind: "text",
      id: "question:1",
      seq: 2,
      text,
      markdown: true,
      open,
    })),
  );
  press(window, "4G");
  expect(screen.getByText("内側")).toBeVisible();
  fireEvent.click(screen.getAllByRole("button", { name: "詳細" })[0]);
  press(window, "<CR>");
  await flush();
  expect(open).toHaveBeenCalledOnce();
  expect(screen.queryByText("内側")).toBeNull();
});

it("（US-033）証跡の開閉で文と画像が元の順に並び、閉じた画像をモーダルから外す", async () => {
  const images = ["内", "外"].map((alt) => ({
    alt,
    url: "https://a.test/" + (alt === "内" ? "in" : "out") + ".png",
  }));
  const open = vi.fn();
  const markdown =
    "前\n<details>\n中\n![内](https://a.test/in.png)\n</details>\n後\n![外](https://a.test/out.png)";
  const { window } = setup(
    prLines(
      { ...base, evidence: { images, markdown } },
      {
        github: true,
        merged: false,
        expanded: new Set(),
        evidenceImages: { open, failed: () => false },
      },
    ),
  );
  const header = screen.getByRole("button", { name: "詳細" });
  fireEvent.click(header);
  expect(
    itemRows(window)
      .map((e) => e.textContent)
      .filter((text) => ["前", "中", "後", ...images.map((i) => i.url)].includes(text!)),
  ).toEqual(["前", "中", images[0].url, "後", images[1].url]);
  const show = async () => {
    fireEvent.mouseDown(screen.getByText(images[1].url));
    press(window, "<CR>");
    await flush();
  };
  await show();
  fireEvent.click(header);
  await show();
  expect(open.mock.calls).toEqual([
    [[images[0].url, images[1].url], 1],
    [[images[1].url], 0],
  ]);
});

describe("部品のウィンドウでの節の表示と移動", () => {
  const question = (rows: string[]): LineInfo[] =>
    rows.map((value) => ({ ...text(value, "question:1"), markdown: true }));
  const body = (source: string): LineInfo[] =>
    paragraphParts(source, "draft").flatMap(({ lines, meta }, block) =>
      lines.map((value) => ({ ...text(value, "body:" + block), markdown: true, ...meta })),
    );
  const search = (window: HTMLElement, query: string) => {
    press(window, "/");
    const input = screen.getByRole("textbox", { name: "検索" });
    fireEvent.change(input, { target: { value: query } });
    fireEvent.keyDown(input, { key: "Enter" });
  };
  it("リストの間にある節で、開閉の前後も見出しの下にだけ中身が出る", () => {
    const { window } = setup(
      question(["- 前", "<details open><summary>題</summary>", "- 中", "</details>", "- 次"]),
    );
    expect(cursorText(window)).toBe("前▾題中次");
    fireEvent.click(screen.getByRole("button", { name: "題" }));
    expect(cursorText(window)).toBe("前▸題次");
  });

  it("節の後の画像を拡大すると開いた中身も含めて質問内での順番に合わせる", async () => {
    const { controller, window } = setup(
      question([
        "![前](https://a.test/1.png)",
        "<details open>",
        "![中](https://a.test/2.png)",
        "</details>",
        "![後](https://a.test/3.png)",
      ]),
    );
    fireEvent.doubleClick(window.querySelector('img[alt="後"]')!);
    await flush();
    expect(controller.snapshot().imageModal).toEqual({
      urls: ["https://a.test/1.png", "https://a.test/2.png", "https://a.test/3.png"],
      index: 2,
    });
  });

  it("長い質問の直後へ移っても、閉じた本文を別の行として描かずに先頭の高さだけ数える", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(156);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(26);
    const rows = question([
      "<details>",
      ...Array.from({ length: 120 }, (_, i) => "本文" + i),
      "</details>",
    ]);
    const { window, handle } = setup([
      ...rows,
      ...Array.from({ length: 160 }, (_, i) => text("次" + i)),
    ]);
    act(() => handle().jumpTo(rows.length));
    fireEvent.scroll(window);
    expect([itemRows(window)[0].textContent, cursorText(window), window.scrollTop]).toEqual([
      "▸詳細",
      "次0",
      0,
    ]);
  });

  it("半画面と全画面の移動は閉じた段落を上下どちらの向きでも飛ばす", () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(156);
    const { window } = setup(
      body(
        [
          "<details>",
          ...Array.from({ length: 9 }, (_, i) => "中" + i),
          "</details>",
          ...Array.from({ length: 12 }, (_, i) => "次" + (i + 1)),
        ].join("\n\n"),
      ),
    );
    const positions = [];
    for (const key of ["<C-d>", "<C-u>", "<C-f>", "<C-b>"]) {
      press(window, key);
      positions.push(cursorText(window));
    }
    expect(positions).toEqual(["次3", "▸詳細", "次6", "▸詳細"]);
  });

  it("同じ質問で n が次の節の一致を開き、その後の行まで進み、N で戻れる", () => {
    const { window } = setup([
      ...question(["頭", "<details>", "項1", "</details>", "<details>", "項2", "</details>"]),
      text("項3"),
    ]);
    search(window, "項");
    expect(cursorText(window)).toBe("頭▾詳細項1▸詳細");
    press(window, "n");
    expect(cursorText(window)).toBe("頭▾詳細項1▾詳細項2");
    press(window, "n");
    expect(cursorText(window)).toBe("項3");
    press(window, "N");
    expect(cursorText(window)).toBe("頭▾詳細項1▾詳細項2");
  });

  it("同じ報告を再取得して先頭に新着が入っても、次の一致は元の報告の2節目を開く", () => {
    const rows = (foldScope: string): LineInfo[] =>
      ["頭", "<details>", "項1", "</details>", "<details>", "項2", "</details>"].map((value) => ({
        ...text(value),
        markdown: true,
        foldScope,
      }));
    const { window, handle } = setup([text("前"), ...rows("old"), text("項3")]);
    search(window, "項");
    act(() => handle().replaceAll([...rows("new"), text("前"), ...rows("old"), text("項3")]));
    press(window, "n");
    expect(cursorText(window)).toBe("頭▾詳細項1▾詳細項2");
    expect(
      screen.getAllByRole("button", { name: "詳細" }).map((el) => el.getAttribute("aria-expanded")),
    ).toEqual(["false", "false", "true", "true"]);
  });

  it("同じ質問への追記後に逆順で検索すると、直前の節を飛ばさず開く", () => {
    const { window, handle } = setup([
      ...question(["頭", "<details>", "項1", "</details>", "<details>", "項2", "</details>"]),
      text("項3"),
    ]);
    press(window, "G");
    search(window, "項");
    press(window, "n");
    act(() => handle().append([text("後")]));
    press(window, "N");
    expect(cursorText(window)).toBe("頭▾詳細項1▾詳細項2");
  });

  it("本文を再取得しても、終了タグの一致から次の段落の一致へ進める", () => {
    const source = "前\n<details>\n中\n</details>\n次の details";
    const { window, handle } = setup(body(source));
    search(window, "details");
    press(window, "n");
    act(() => handle().replaceAll(body(source)));
    press(window, "n");
    expect(cursorText(window)).toBe("次の details");
  });

  it("内側の終了タグの検索で親だけを開き、見出しの装飾は検索に含めない", () => {
    const { window } = setup(
      body("前\n<details>\n<details>\n<summary>題</summary>\n中\n</details>\n</details>\n後"),
    );
    search(window, "</details>");
    expect(cursorText(window)).toBe("▸題");
    press(window, "n");
    expect(cursorText(window)).toBe("▾詳細");
    press(window, "G");
    search(window, "**");
    expect(cursorText(window)).toBe("後");
  });

  it("yy は見出しのタグを写し、節をまたぐ選択には終了行も含む", () => {
    const source = "前\n<details>\n<summary>題</summary>\n中\n</details>\n後";
    const write = vi.fn(async () => {});
    const { window } = setup(body(source), {
      clipboard: { secure: true, write, fallback: () => false, notify: () => {} },
    });
    press(window, "jyykVjjy");
    expect(write.mock.calls).toEqual([["<details>\n<summary>題</summary>"], [source]]);
  });
});

it("範囲選択中は通常操作の長い列より選択の完全一致を案内し、変更後は g の続きを破棄する", async () => {
  const { controller, window } = setup([text("先頭"), text("次")]);
  const run = vi.fn();
  controller.options.keymap = {
    load: async () => ({
      version: 1,
      leader: ",",
      entries: [
        { context: "visual", keys: "<Leader>Q", to: { action: "stock.question" } },
        { context: "normal", keys: "<Leader>Qz", to: { action: "back" } },
      ],
    }),
    subscribe: () => () => {},
    save: vi.fn(),
  };
  let stop!: () => void;
  await act(async () => {
    controller.actions.register({
      name: "stock.question",
      label: "質問",
      run,
      where: "一覧",
      group: "会話",
    });
    stop = controller.start();
  });
  press(window, "jV,");
  expect(screen.getByLabelText("続けて押せるキー").textContent).toBe(
    ",q 質問m ツリーを開く・閉じるQ 質問",
  );
  press(window, "Q");
  expect(run).toHaveBeenCalledTimes(1);
  press(window, "g");
  await act(() => controller.command("map R back"));
  press(window, "g");
  expect(cursorText(window)).toBe("次");
  stop();
});

it("同じ一覧への再フォーカスなら回数を保ち、入力欄への移動では g の続きを破棄する", () => {
  const { controller, window } = setup([text("先頭"), text("中"), text("末尾")]);
  press(window, "2");
  act(() => controller.focus("main"));
  press(window, "j");
  expect(cursorText(window)).toBe("末尾");
  press(window, "g");
  act(() =>
    controller.openPrompt({
      label: "編集",
      target: "一覧",
      verb: "保存",
      submit: vi.fn(),
      close: vi.fn(),
    }),
  );
  act(() => controller.closePrompt());
  press(window, "g");
  expect(cursorText(window)).toBe("末尾");
});

it("範囲選択の取り込みを変更すると旧キーと通常の開くは取り込まず、新キーと番号付き Enter は選択行を渡す", async () => {
  const action = "github-import.selected";
  const { controller, window } = setup([
    { ...text("42"), action },
    { ...text("43"), action },
    { kind: "menu", text: "取り込む", action },
  ]);
  const run = vi.fn();
  controller.options.keymap = {
    load: async () => ({
      version: 1,
      entries: [
        { context: "visual", keys: "<CR>", to: null },
        { context: "visual", keys: "Q", to: { action } },
        { context: "normal", keys: "<Leader>Q", to: { action: "open" } },
      ],
    }),
    save: vi.fn(),
    subscribe: () => () => {},
  };
  let stop!: () => void;
  await act(async () => {
    controller.actions.register({
      name: action,
      label: "取り込む",
      where: "一覧",
      group: "そのほか",
      range: true,
      run,
    });
    stop = controller.start();
  });
  press(window, "Vj<CR>");
  expect(visualTexts(window)).toEqual(["42", "43"]);
  press(window, "<Space>");
  expect(controller.snapshot().prefixChoices.map(({ keys }) => keys)).not.toContain("<Space>Q");
  press(window, "QQ");
  await flush();
  press(window, "Vk1<CR>");
  await flush();
  press(window, "<CR>");
  await flush();
  expect(
    run.mock.calls.map(([ctx]) => ctx.selectedLines?.map((line: LineInfo) => line.text)),
  ).toEqual([["42", "43"], ["42", "43"], undefined]);
  stop();
});

it("処理中に番号と複数打で開こうとしたら、その番号だけを捨てて次の移動回数を使う", async () => {
  const wait = deferred<void>();
  const save = vi.fn(() => wait.promise);
  const remove = vi.fn();
  const { window, controller } = setup([
    { kind: "menu", text: "保存", open: save },
    { kind: "menu", text: "削除", open: remove },
    text("先頭"),
    text("中央"),
    text("末尾"),
  ]);
  controller.options.keymap = {
    load: async () => ({ version: 1, entries: [] }),
    save: vi.fn(),
    subscribe: () => () => {},
  };
  await act(() => controller.command("map <Leader><F5> open"));
  press(window, "1<Space><F5>");
  await flush();
  press(window, "2<Space><F5>2j");
  await act(async () => wait.resolve());
  expect([save.mock.calls.length, remove.mock.calls.length, cursorText(window)]).toEqual([
    1,
    0,
    "中央",
  ]);
});

it("処理中に押したメニューは、完了後に離しても番号とカーソルを保ち、新しく押したときだけ実行する", async () => {
  const user = userEvent.setup();
  const wait = deferred<void>();
  const save = vi.fn(() => wait.promise);
  const remove = vi.fn();
  const { window, controller } = setup([
    { kind: "menu", text: "保存", open: save },
    { kind: "menu", text: "削除", open: remove },
  ]);
  press(window, "<CR>1");
  await user.pointer({ target: itemRows(window)[1], keys: "[MouseLeft>]" });
  await act(async () => wait.resolve());
  await user.pointer("[/MouseLeft]");
  expect([cursorText(window), controller.snapshot().number, remove.mock.calls.length]).toEqual([
    "1  保存",
    "1",
    0,
  ]);
  press(window, "<CR>");
  await flush();
  expect(save).toHaveBeenCalledTimes(2);
  await user.click(itemRows(window)[1]);
  expect(remove).toHaveBeenCalledOnce();
});

it("キー変更コマンドの確認中に別ボタンを押してもカーソルを移さず、確認後に離しても実行しない", async () => {
  const user = userEvent.setup();
  const remove = vi.fn();
  const { controller, window } = setup([
    { kind: "menu", text: "保存", open: vi.fn() },
    { kind: "menu", text: "削除", open: remove },
  ]);
  controller.options.keymap = {
    load: async () => ({ version: 1, entries: [] }),
    save: async () => {},
    subscribe: () => () => {},
  };
  await act(() => controller.command("map j back"));
  await user.pointer({ target: itemRows(window)[1], keys: "[MouseLeft>]" });
  press(window, "n");
  await user.pointer("[/MouseLeft]");
  expect(cursorText(window)).toBe("1  保存");
  expect(remove).not.toHaveBeenCalled();
  await user.click(itemRows(window)[1]);
  expect(remove).toHaveBeenCalledOnce();
});
