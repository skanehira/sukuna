import { describe, expect, it, vi } from "vite-plus/test";
import { BufferController } from "./controller";
import type { KeymapEntry } from "./keymap/registry";
import { parseKeys } from "./keymap/notation";
import { TerminalInput, TerminalNormal, type TerminalView } from "./terminal";
import { writeTerminal } from "./terminal.test-support";
import { keyInit } from "../items/item-window.test-support";
import { terminalText } from "../pages/terminal/terminal-lines";

describe("ターミナルの入力", () => {
  it("割り当てたキーだけ Normal へ戻し、ほかのキーと Ctrl+[ はターミナルへ送る", () => {
    const controller = new BufferController();
    const send = vi.fn();
    const terminal = new TerminalInput(controller, send);
    terminal.enter();
    for (const event of [
      new KeyboardEvent("keydown", { key: "i" }),
      new KeyboardEvent("keydown", { key: "[", ctrlKey: true }),
      new KeyboardEvent("keydown", { key: "]", ctrlKey: true }),
    ])
      terminal.receive(event);
    expect(send.mock.calls).toEqual([["i"], ["\u001b"]]);
    expect(controller.snapshot().mode).toBe("NORMAL");
  });
  it(":tmap の保存後は新しいキーで戻り、前のキーはターミナルへ送る", async () => {
    const save = vi.fn(async () => {});
    const controller = new BufferController({
      keymap: { load: async () => ({ version: 1, entries: [] }), save, subscribe: () => () => {} },
    });
    await controller.command("tmap <C-x> terminal.normal");
    const send = vi.fn();
    const terminal = new TerminalInput(controller, send);
    terminal.enter();
    terminal.receive(new KeyboardEvent("keydown", { key: "]", ctrlKey: true }));
    terminal.receive(new KeyboardEvent("keydown", { key: "x", ctrlKey: true }));
    expect(send.mock.calls).toEqual([["\u001d"]]);
    expect(controller.snapshot().mode).toBe("NORMAL");
    expect(save.mock.calls).toEqual([
      [{ keys: "<C-]>", context: "terminal", to: null }],
      [{ keys: "<C-x>", context: "terminal", to: { action: "terminal.normal" } }],
    ]);
  });
});

describe("ターミナルの複数キー", () => {
  it.each([
    ...["complete", "mismatch", "restart", "ime"].map((outcome) => ({
      mapping: "jk",
      first: { key: "j" },
      text: "j",
      last: "k",
      outcome,
    })),
    {
      mapping: "<C-w>x",
      first: { key: "w", ctrlKey: true },
      text: "\u0017",
      last: "x",
      outcome: "mismatch",
    },
  ])(
    "$mapping の $outcome で入力を失わず一致時だけ戻る",
    async ({ mapping, first, text, last, outcome }) => {
      const controller = new BufferController({
        keymap: {
          load: async () => ({ version: 1, entries: [] }),
          save: vi.fn(),
          subscribe: () => () => {},
        },
      });
      await controller.command(`tmap ${mapping} terminal.normal`);
      const send = vi.fn();
      const terminal = new TerminalInput(controller, send);
      terminal.enter();
      expect(terminal.receive(new KeyboardEvent("keydown", first))).toBe(true);
      expect(send.mock.calls).toEqual([]);
      if (outcome === "restart") terminal.receive(new KeyboardEvent("keydown", first));
      terminal.receive(
        new KeyboardEvent("keydown", {
          key: outcome === "mismatch" ? "z" : last,
          isComposing: outcome === "ime",
        }),
      );
      expect({
        sent: send.mock.calls.map(([value]) => value).join(""),
        mode: controller.snapshot().mode,
      }).toEqual({
        sent:
          outcome === "complete"
            ? ""
            : outcome === "restart"
              ? text
              : text + (outcome === "mismatch" ? "z" : last),
        mode: outcome === "complete" || outcome === "restart" ? "NORMAL" : "TERMINAL",
      });
    },
  );
});

type Call = [string, ...number[]];
async function normalMode(
  text: string,
  size: { cols: number; rows?: number; scrollback?: number },
  options: { mouse?: boolean; entries?: KeymapEntry[] } = {},
) {
  const written = await writeTerminal(text, size);
  const calls: Call[] = [];
  const copied: string[] = [];
  const controller = new BufferController({
    clipboard: {
      secure: true,
      write: async (value) => {
        copied.push(value);
      },
      fallback: () => true,
      notify: () => {},
    },
    keymap: {
      load: async () => ({ version: 1, entries: options.entries ?? [] }),
      save: async () => {},
      subscribe: () => () => {},
    },
  });
  const stop = controller.start();
  await new Promise((resolve) => setTimeout(resolve));
  const buffer = () => written.terminal.buffer.active;
  const view: TerminalView = {
    rows: () => written.rows(),
    cursor: () => written.cursor(),
    viewport: () => ({ top: buffer().viewportY, height: written.terminal.rows }),
    cols: () => written.terminal.cols,
    alternate: () => buffer().type === "alternate",
    scrollToLine(line) {
      calls.push(["scrollToLine", line]);
      written.terminal.scrollToLine(line);
    },
    select: (col, row, length) => calls.push(["select", col, row, length]),
    selectLines: (start, end) => calls.push(["selectLines", start, end]),
    clearSelection: () => calls.push(["clearSelection"]),
    mouseReporting: () => options.mouse ?? false,
  };
  const normal = new TerminalNormal(controller, view, {
    side: "main",
    changed: () => {},
    text: terminalText,
  });
  const unregister = controller.registerWindow("main", {
    focus: () => {},
    lines: () => [],
    position: () => ({ line: normal.cursor.row, column: normal.cursor.col, topLine: 0 }),
    place: (position) => normal.place(position.line),
    selectedQuote: () => normal.selectedQuote(),
    view: "terminal-output",
    name: "ターミナル",
    posKey: "terminal",
    url: "/terminals/t",
    temporary: true,
    scrollCursor() {},
    items: normal.target,
  });
  normal.enter();
  const press = async (keys: string) => {
    for (const token of parseKeys(keys) ?? [])
      controller.receiveItemKey(
        new KeyboardEvent("keydown", keyInit(token)),
        "main",
        "terminal-output",
        normal.target,
      );
    await Promise.resolve();
  };
  return {
    written,
    controller,
    normal,
    calls,
    copied,
    press,
    dispose: () => {
      unregister();
      stop();
    },
  };
}

describe("ターミナルの Normal モード", () => {
  it("Normal モードに移ると、カーソルは端末のカーソルの位置に置かれる", async () => {
    const t = await normalMode("ab\r\n$ ", { cols: 8 });

    expect([t.normal.cursor, t.controller.snapshot().mode]).toEqual([{ row: 1, col: 2 }, "NORMAL"]);
  });

  it("v を押して e で伸ばすと端末の選択がカーソルの文字まで伸び、y で選んだ文字がクリップボードに書かれて選択を抜ける", async () => {
    const t = await normalMode("Error: boom\r\n$ ", { cols: 20 });
    await t.press("k0ve");
    const selected = t.calls.at(-1);
    const mode = t.controller.snapshot().mode;

    await t.press("y");

    expect({
      selected,
      mode,
      copied: t.copied,
      after: t.controller.snapshot().mode,
      last: t.calls.at(-1),
    }).toEqual({
      selected: ["select", 0, 0, 5],
      mode: "VISUAL",
      copied: ["Error"],
      after: "NORMAL",
      last: ["clearSelection"],
    });
  });

  it("v の選択を次の行へ伸ばすと、端末の選択の長さは行の差の分だけ列の数を足した長さになる", async () => {
    const t = await normalMode("abcdef\r\nghij\r\n$ ", { cols: 8 });

    await t.press("gg0vj");

    expect(t.calls.at(-1)).toEqual(["select", 0, 0, 9]);
  });

  it("選ばずに yy を押すと、カーソルのある出力の折り返された行のまとまり全体をコピーし、NORMAL のままである", async () => {
    const t = await normalMode("abcdefghij\r\n$ ", { cols: 4 });

    await t.press("kyy");

    expect({ copied: t.copied, mode: t.controller.snapshot().mode }).toEqual({
      copied: ["abcdefghij"],
      mode: "NORMAL",
    });
  });

  it("V では折り返された行のまとまり全体が選ばれ、札は VISUAL LINE になり、Esc で NORMAL に戻る", async () => {
    const t = await normalMode("abcdefghij\r\n$ ", { cols: 4 });
    await t.press("kkV");
    const selected = [t.calls.at(-1), t.controller.snapshot().mode];

    await t.press("<Esc>");

    expect([...selected, t.controller.snapshot().mode]).toEqual([
      ["selectLines", 0, 2],
      "VISUAL LINE",
      "NORMAL",
    ]);
  });

  it("選択のあいだに出力が届いても選んだ範囲が残り、カーソルは末尾へついて行かない", async () => {
    const t = await normalMode("one\r\n$ ", { cols: 8 });
    await t.press("vh");
    t.calls.length = 0;

    t.normal.beforeOutput();
    await t.written.write("x\r\nmore\r\n$ ");
    t.normal.afterOutput();

    expect({ calls: t.calls, cursor: t.normal.cursor, mode: t.controller.snapshot().mode }).toEqual(
      {
        calls: [["select", 0, 1, 3]],
        cursor: { row: 1, col: 0 },
        mode: "VISUAL",
      },
    );
  });

  it("選択していないときに出力のある最後の行にいれば、出力が届くとカーソルは新しい最後の行へ移る", async () => {
    const t = await normalMode("one\r\n$ ", { cols: 8 });

    t.normal.beforeOutput();
    await t.written.write("ls\r\nfile\r\n$ ");
    t.normal.afterOutput();

    expect(t.normal.cursor).toEqual({ row: 3, col: 2 });
  });

  it("古い行が消えると、選択の始まりとカーソルは消えた行の数だけ上の行へ移り、選んだ範囲を描き直す", async () => {
    const t = await normalMode("one\r\ntwo\r\n$ ", { cols: 8 });
    await t.press("kv");

    t.normal.shift(1, 1);

    expect(t.calls.at(-1)).toEqual(["select", 2, 0, 1]);
  });

  it("選択の始まりの行が古い行として消えると、選択を抜けて NORMAL に戻る", async () => {
    const t = await normalMode("one\r\ntwo\r\n$ ", { cols: 8 });
    await t.press("kv");

    t.normal.shift(1, "gone");

    expect({ mode: t.controller.snapshot().mode, last: t.calls.at(-1) }).toEqual({
      mode: "NORMAL",
      last: ["clearSelection"],
    });
  });

  it("出力が届いてから書かれるまでのあいだにカーソルを動かすと、カーソルは末尾へついて行かない", async () => {
    const t = await normalMode("one\r\n$ ", { cols: 8 });

    t.normal.beforeOutput();
    await t.press("k");
    await t.written.write("ls\r\nfile\r\n$ ");
    t.normal.afterOutput();

    expect(t.normal.cursor).toEqual({ row: 0, col: 2 });
  });

  it("出力が届いてから書かれるまでのあいだに選択を始めると、カーソルは末尾へついて行かない", async () => {
    const t = await normalMode("one\r\n$ ", { cols: 8 });

    t.normal.beforeOutput();
    await t.press("v");
    await t.written.write("ls\r\nfile\r\n$ ");
    t.normal.afterOutput();

    expect(t.normal.cursor).toEqual({ row: 1, col: 2 });
  });

  it("端末の行の数が変わると選択を抜け、カーソルは端末のカーソルの位置へ移る", async () => {
    const t = await normalMode("one\r\ntwo\r\n$ ", { cols: 8 });
    await t.press("ggvl");

    t.written.terminal.resize(8, 6);
    t.normal.reset();

    expect({
      cursor: t.normal.cursor,
      mode: t.controller.snapshot().mode,
      last: t.calls.at(-1),
    }).toEqual({
      cursor: t.written.cursor(),
      mode: "NORMAL",
      last: ["clearSelection"],
    });
  });

  it("代替バッファのあいだは、画面の行だけを動く", async () => {
    const t = await normalMode(`${"old\r\n".repeat(20)}\u001b[?1049h\u001b[Hvim line\r\n~`, {
      cols: 10,
      rows: 4,
    });
    t.normal.reset();
    const start = t.normal.cursor;

    await t.press("ggG");

    expect({
      start,
      end: t.normal.cursor,
      alternate: t.written.terminal.buffer.active.type,
    }).toEqual({
      start: { row: 1, col: 1 },
      end: { row: 1, col: 0 },
      alternate: "alternate",
    });
  });

  it("/ に語を打つとカーソルが次の一致の頭へ動き、表示している範囲の一致に地が付き、端まで行くと反対の端から続けてお知らせが出て、Esc で地が消える", async () => {
    const t = await normalMode("fail one\r\nok\r\nfail two\r\n$ ", { cols: 12 });
    await t.press("gg");
    t.controller.openItemSearch("main", 1);
    t.controller.commandInput("fail");
    await t.controller.command("fail");
    const first = { cursor: t.normal.cursor, matches: t.normal.matches() };
    await t.press("n");
    const wrapped = { cursor: t.normal.cursor, notice: t.controller.snapshot().notice?.message };

    await t.press("<Esc>");

    expect({ first, wrapped, after: t.normal.matches() }).toEqual({
      first: {
        cursor: { row: 2, col: 0 },
        matches: [
          { row: 0, col: 0, width: 4 },
          { row: 2, col: 0, width: 4 },
        ],
      },
      wrapped: { cursor: { row: 0, col: 0 }, notice: "末尾まで検索したので先頭から続けます" },
      after: [],
    });
  });

  it("代替バッファのあいだも検索の一致に地が付く", async () => {
    const t = await normalMode("\u001b[?1049h\u001b[Hless fail\r\n~", { cols: 12, rows: 4 });
    t.normal.reset();
    t.controller.openItemSearch("main", 1);
    await t.controller.command("fail");

    expect(t.normal.matches()).toEqual([{ row: 0, col: 5, width: 4 }]);
  });

  it("Ctrl+d / Ctrl+u / Ctrl+f / Ctrl+b で、カーソルが表示の高さの半分か全体だけ動き、同じだけスクロールする", async () => {
    const t = await normalMode(
      Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\r\n"),
      {
        cols: 10,
        rows: 10,
      },
    );
    await t.press("gg");
    const seen: [number, number][] = [];
    for (const keys of ["<C-d>", "<C-f>", "<C-u>", "<C-b>"]) {
      await t.press(keys);
      seen.push([t.normal.cursor.row, t.written.terminal.buffer.active.viewportY]);
    }

    expect(seen).toEqual([
      [5, 5],
      [15, 15],
      [10, 10],
      [0, 0],
    ]);
  });

  it("カーソルが表示の下へ出ると、下から 3 行目に見えるようにスクロールする", async () => {
    const t = await normalMode(
      Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\r\n"),
      { cols: 10, rows: 10 },
    );
    await t.press("gg");

    await t.press("10j");

    expect([t.normal.cursor.row, t.written.terminal.buffer.active.viewportY]).toEqual([10, 3]);
  });

  it(":map で割り当てたキーと Space の候補が、部品のウィンドウと同じに動く", async () => {
    const t = await normalMode(
      "ab\r\ncd\r\n$ ",
      { cols: 8 },
      {
        entries: [{ keys: "J", context: "normal", to: { keys: "G" } }],
      },
    );
    await t.press("ggJ");
    const mapped = t.normal.cursor;

    await t.press("<Space>");

    expect([mapped, t.controller.snapshot().prefix]).toEqual([{ row: 2, col: 0 }, "<Space>"]);
  });

  it("出力をドラッグして選ぶと v の選択になり、クリックで選択を抜けてその文字にカーソルが置かれる", async () => {
    const t = await normalMode("hello world\r\n$ ", { cols: 20 });

    t.normal.dragged({ row: 0, col: 6 }, { row: 0, col: 10 });
    const dragged = {
      anchor: t.normal.anchor,
      cursor: t.normal.cursor,
      mode: t.controller.snapshot().mode,
    };
    t.normal.click({ row: 0, col: 2 });

    expect({ dragged, cursor: t.normal.cursor, mode: t.controller.snapshot().mode }).toEqual({
      dragged: { anchor: { row: 0, col: 6 }, cursor: { row: 0, col: 10 }, mode: "VISUAL" },
      cursor: { row: 0, col: 2 },
      mode: "NORMAL",
    });
  });

  it("プログラムがマウスの報告を使っているあいだは、クリックでカーソルが動かない", async () => {
    const t = await normalMode("hello world\r\n$ ", { cols: 20 }, { mouse: true });

    t.normal.click({ row: 0, col: 2 });

    expect(t.normal.cursor).toEqual({ row: 1, col: 2 });
  });
});

it("配信でキーを変更すると保留中の文字を元のターミナルに一度だけ渡し、新しいキーとつなげない", async () => {
  let keys = "jk";
  let changed = () => {};
  const controller = new BufferController({
    keymap: {
      load: async () => ({
        version: 1,
        entries: [{ context: "terminal", keys, to: { action: "terminal.normal" } }],
      }),
      save: vi.fn(),
      subscribe: (fn) => {
        changed = fn;
        return () => {};
      },
    },
  });
  const stop = controller.start();
  await Promise.resolve();
  const send = vi.fn();
  const terminal = new TerminalInput(controller, send);
  terminal.enter();
  terminal.receive(new KeyboardEvent("keydown", { key: "j" }));
  expect(send.mock.calls).toEqual([]);
  keys = "jl";
  changed();
  await Promise.resolve();
  expect(send.mock.calls).toEqual([["j"]]);
  terminal.receive(new KeyboardEvent("keydown", { key: "l" }));
  expect(send.mock.calls).toEqual([["j"], ["l"]]);
  stop();
});

it("Normal の g の途中で設定が変わっても次の g で先頭へ飛ばず選択を保つ", async () => {
  const t = await normalMode("abc\r\ndef", { cols: 10 });
  await t.press("vg");
  await t.controller.command("map Q back");
  await t.press("g");
  expect([t.normal.cursor.row, t.normal.visual]).toEqual([1, "char"]);
  t.dispose();
});

it("Command を含む列は先頭も保留せず有効なターミナルの戻りキーだけを残す", async () => {
  const t = await normalMode(
    "abc",
    { cols: 10 },
    {
      entries: [
        { context: "terminal", keys: "<C-]>", to: null },
        { context: "terminal", keys: "x<M-a>", to: { action: "terminal.normal" } },
        { context: "terminal", keys: "jk", to: { action: "terminal.normal" } },
      ],
    },
  );
  const input = new TerminalInput(t.controller, vi.fn());
  input.enter();
  expect(input.intercept(new KeyboardEvent("keydown", { key: "x" }))).toBe(false);
  expect(
    t.controller
      .entries()
      .filter((e) => e.context === "terminal")
      .map((e) => e.keys),
  ).toEqual(["jk"]);
  t.dispose();
});

it("端末で保留した文字は通知に移ったとき一度だけ送られ、戻った後の打鍵とつながらない", async () => {
  const controller = new BufferController({
    keymap: {
      load: async () => ({ version: 1, entries: [] }),
      save: vi.fn(),
      subscribe: () => () => {},
    },
  });
  await controller.command("tmap jk terminal.normal");
  const send = vi.fn();
  const terminal = new TerminalInput(controller, send);
  terminal.enter();
  terminal.intercept(new KeyboardEvent("keydown", { key: "j" }));
  terminal.data("j");
  controller.update({ active: "notifications", mode: "NORMAL" });
  expect(send.mock.calls).toEqual([["j"]]);
  controller.update({ active: "main", mode: "TERMINAL" });
  terminal.receive(new KeyboardEvent("keydown", { key: "k" }));
  terminal.flush();
  expect(send.mock.calls).toEqual([["j"], ["k"]]);
  expect(controller.snapshot().mode).toBe("TERMINAL");
});
