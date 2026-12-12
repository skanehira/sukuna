import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vite-plus/test";
import { ConversationApiError, createConversationApi } from "../../lib/conversation/api";
import { ConversationCompletion, type CompletionApi } from "../../lib/conversation/completion";
import { createStockApi } from "../../lib/stock/api";
import { createWorktreeLocation, worktreeSelection } from "../../lib/worktree-location";
import { createWorktreeApi } from "../../lib/worktree-api";
import { createTerminalRestart, createWorktreeWorkspace } from "../../lib/worktree-workspace";
import { parseRoute } from "../../lib/routes";
import type { TerminalOutputFrame } from "../../../shared/api/terminal";
import { Layout } from "../../buffer/Layout";
import { BufferController } from "../../buffer/controller";
import type { KeymapEntry } from "../../buffer/keymap/registry";
import { terminalRowsOf } from "../../buffer/terminal-motions";
import { Terminal } from "@xterm/headless";
import type { TerminalSurface } from "./terminal-client";
import {
  createTerminalComposer,
  registerTerminalOpen,
  terminalTitle,
  TerminalPage,
  type TerminalRecord,
} from "./terminal-page";

const noClock = { now: () => 0, schedule: () => () => {} };
const record: TerminalRecord = {
  opened: {
    id: "term",
    cwd: "/test",
    label: "worktree: demo",
    conversationId: null,
    reused: false,
  },
  input: { projectId: "p", worktreeId: "w", conversationId: null, cols: 120, rows: 40 },
  projectName: "demo",
};
function mount(
  exists = vi.fn(async () => false),
  destination: string | null = null,
  delayed = false,
  findDestination: (id: string) => Promise<{ title: string } | null> = async () => ({
    title: "作業の会話",
  }),
  entries: KeymapEntry[] = [],
) {
  const controller = new BufferController({
    keymap: {
      load: async () => ({ version: 1, entries }),
      subscribe: () => () => {},
      save: async () => {},
    },
  });
  const send = vi.fn();
  const recordForPage = {
    ...record,
    opened: { ...record.opened, conversationId: destination },
    input: { ...record.input, conversationId: destination },
  };
  const remember = vi.fn();
  const requests: unknown[] = [];
  const stock = createStockApi(async (_path, init) => {
    if (init?.method !== "POST" || typeof init.body !== "string")
      return Response.json({ items: [] });
    const body = JSON.parse(init.body);
    requests.push(body);
    return Response.json({
      item: {
        ...body,
        id: "stocked",
        conversationId: destination,
        state: "stocked",
        stale: false,
        sentAt: null,
        sentSeq: null,
        thread: null,
        githubCommentUrl: null,
      },
    });
  });
  const restart = vi.fn(async () => record);
  const completion = new ConversationCompletion(
    {
      commands: async () => ({ commands: [], loading: false }),
      files: async (id) => ({
        files: id === destination ? ["src/order/confirm.ts"] : ["src/other/confirm.ts"],
        truncated: false,
      }),
      directory: async () => ({ entries: [], truncated: false, status: "listed" }),
    } satisfies CompletionApi,
    noClock,
  );
  const key = vi.fn();
  const writes: (() => void)[] = [];
  const pending: Promise<void>[] = [];
  const surfaceCalls: string[] = [];
  let mouse = false;
  let hostSize: { cols: number; rows: number } | undefined;
  const observers: (() => void)[] = [];
  type Range = { start: { row: number; col: number }; end: { row: number; col: number } };
  let dragRange: Range | undefined;
  let selectionChanged = () => {};
  let term!: Terminal;
  let messages: (frame: TerminalOutputFrame) => void;
  let closed: () => void;
  let emitData!: (text: string) => void;
  const createSurface = vi.fn((host: HTMLDivElement, input: (text: string) => void) => {
    emitData = input;
    term = new Terminal({ cols: 20, rows: 4, scrollback: 50, allowProposedApi: true });
    const buffer = () => term.buffer.active;
    const record = (name: string) => () => {
      surfaceCalls.push(name);
    };
    return {
      focus: () => host.focus(),
      blur: record("blur"),
      fit: () => {
        if (hostSize && (hostSize.cols !== term.cols || hostSize.rows !== term.rows))
          term.resize(hostSize.cols, hostSize.rows);
        return { cols: term.cols, rows: term.rows };
      },
      resize: (cols: number, rows: number) => term.resize(cols, rows),
      write: (text: string, done: () => void) => {
        const written = () =>
          new Promise<void>((resolve) =>
            term.write(text, () => {
              done();
              resolve();
            }),
          );
        if (delayed) writes.push(() => void pending.push(written()));
        else pending.push(written());
      },
      reset: () => term.reset(),
      scrollToBottom: record("scrollToBottom"),
      rows: () => terminalRowsOf(buffer()),
      cursor: () => ({ row: buffer().baseY + buffer().cursorY, col: buffer().cursorX }),
      viewport: () => ({ top: buffer().viewportY, height: term.rows }),
      cols: () => term.cols,
      alternate: () => buffer().type === "alternate",
      scrollToLine: (line: number) => term.scrollToLine(line),
      select: (col: number, row: number, length: number) =>
        surfaceCalls.push(`select ${col} ${row} ${length}`),
      selectLines: (from: number, to: number) => surfaceCalls.push(`selectLines ${from} ${to}`),
      clearSelection: record("clearSelection"),
      mouseReporting: () => mouse,
      selectionRange: () => dragRange,
      onSelectionChange: (handler: () => void) => {
        selectionChanged = handler;
        return () => {};
      },
      onChange: (handler: (change: "resize" | "buffer" | "scroll") => void) => {
        const listeners = [
          term.onResize(() => handler("resize")),
          term.buffer.onBufferChange(() => handler("buffer")),
        ];
        return () => listeners.forEach((listener) => listener.dispose());
      },
      marker: (row: number) => {
        const marker = term.registerMarker(row - (buffer().baseY + buffer().cursorY));
        if (!marker) return null;
        return {
          line: () => marker.line,
          disposed: () => marker.isDisposed,
          dispose: () => marker.dispose(),
        };
      },
      setNormal: (on: boolean) => surfaceCalls.push(on ? "setNormal on" : "setNormal off"),
      geometry: () => ({ left: 12, top: 0, width: 8, height: 16 }),
      onKey: key,
      observe: (resize: () => void) => {
        observers.push(resize);
        return () => {};
      },
      dispose: vi.fn(),
    } satisfies TerminalSurface;
  });
  const settle = async () => {
    while (pending.length) await pending.shift();
  };
  const connect = vi.fn(
    (_id: string, handlers: { frame: (value: TerminalOutputFrame) => void; close: () => void }) => {
      messages = handlers.frame;
      closed = handlers.close;
      return { send, close: vi.fn() };
    },
  );
  render(
    <Layout
      controller={controller}
      main={
        <TerminalPage
          initial={recordForPage}
          controller={controller}
          terminal={{ connect, createSurface, exists, restart }}
          remember={remember}
          initialMode="input"
          rememberMode={vi.fn()}
          compose={createTerminalComposer(
            controller,
            findDestination,
            stock,
            completion,
            () => "click",
          )}
        />
      }
    />,
  );
  return {
    controller,
    requests,
    surfaceCalls,
    data: (text: string) => emitData(text),
    term: () => term,
    useMouse: () => {
      mouse = true;
    },
    resizeHost: (cols: number, rows: number) =>
      act(() => {
        hostSize = { cols, rows };
        observers.forEach((resize) => resize());
      }),
    drag: (range: Range) =>
      act(() => {
        dragRange = range;
        selectionChanged();
      }),
    flush: () =>
      act(async () => {
        writes.splice(0).forEach((write) => write());
        await settle();
      }),
    send,
    key,
    connect,
    restart,
    exists,
    remember,
    frame: (value: TerminalOutputFrame) =>
      act(async () => {
        messages(value);
        await settle();
      }),
    frames: (...values: TerminalOutputFrame[]) =>
      act(async () => {
        values.forEach((value) => messages(value));
        await settle();
      }),
    disconnect: () =>
      act(async () => {
        closed();
        await settle();
      }),
    press: (...keys: KeyboardEventInit[]) =>
      act(async () => {
        for (const init of keys) fireEvent.keyDown(screen.getByLabelText("ターミナルの出力"), init);
        await settle();
      }),
  };
}

const cursorBlock = () => document.querySelector<HTMLElement>("[data-terminal-cursor]");
const blockAt = () => {
  const block = cursorBlock();
  return block ? { left: block.style.left, top: block.style.top, text: block.textContent } : null;
};

it("xterm の入力中に Ctrl+[ は Esc を送り、Ctrl+] は表示を替えずに Normal へ移って、端末のカーソルの位置にカーソルのブロックを重ねる", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "output" });
  const onKey = ui.key.mock.calls[0][0] as (event: KeyboardEvent) => boolean;
  act(() => {
    onKey(new KeyboardEvent("keydown", { key: "[", ctrlKey: true }));
    onKey(new KeyboardEvent("keydown", { key: "]", ctrlKey: true }));
  });
  expect({
    sent: ui.send.mock.calls.filter(([frame]) => frame.type === "input"),
    mode: ui.controller.snapshot().mode,
    calls: ui.surfaceCalls,
    block: blockAt(),
    focused: document.activeElement === screen.getByLabelText("ターミナルの出力"),
  }).toEqual({
    sent: [[{ type: "input", data: "\u001b" }]],
    mode: "NORMAL",
    calls: ["setNormal on"],
    block: { left: "60px", top: "0px", text: "" },
    focused: true,
  });
});

it("Normal のあいだに押したキーはプログラムへ送らず、i で入力に戻ると端末の入力とカーソルを戻す", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "output" });
  normal(ui);
  await ui.press({ key: "h" }, { key: "x" }, { key: "Enter" });
  const sent = ui.send.mock.calls.filter(([frame]) => frame.type === "input");

  await ui.press({ key: "i" });

  expect({ sent, calls: ui.surfaceCalls, mode: ui.controller.snapshot().mode }).toEqual({
    sent: [],
    calls: ["setNormal on", "setNormal off", "scrollToBottom"],
    mode: "TERMINAL",
  });
});

it("終了のフレームを案内の行に出して Normal に移り、i で同じ端末の作業場所を開く", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "" });
  await ui.frame({ type: "exit", code: 0, signal: null });
  expect(screen.getByText("[終了しました (コード 0)]")).toBeVisible();
  expect(ui.controller.snapshot().mode).toBe("NORMAL");
  await ui.press({ key: "i" });
  await waitFor(() => expect(ui.restart).toHaveBeenCalledWith(record));
});

it("終了済みの端末へ接続すると、終了の後に届いた最後の出力の末尾にカーソルを置き、終了結果を出す", async () => {
  const ui = mount(undefined, null, true);
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "last output" });
  await ui.frame({ type: "exit", code: 0, signal: null });
  await ui.flush();
  expect(blockAt()).toEqual({ left: "100px", top: "0px", text: "" });
  expect(screen.getByText("[終了しました (コード 0)]")).toBeVisible();
});

it("つながっていた端末の ID が残っていればシェルを開かず再接続する", async () => {
  const ui = mount(vi.fn(async () => true));
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "output" });
  await ui.disconnect();
  await waitFor(() => expect(ui.connect.mock.calls.map(([id]) => id)).toEqual(["term", "term"]));
  expect(ui.restart).not.toHaveBeenCalled();
});

it("つなぎ直して端末の状態を受け取り直すと、選択を抜けてカーソルを端末のカーソルの位置へ移す", async () => {
  const ui = mount(vi.fn(async () => true));
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "one\r\ntwo" });
  normal(ui);
  await ui.press({ key: "g" }, { key: "g" }, { key: "v" });
  await ui.disconnect();
  await waitFor(() => expect(ui.connect).toHaveBeenCalledTimes(2));

  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "one\r\ntwo\r\nthree" });

  expect({
    mode: ui.controller.snapshot().mode,
    block: blockAt(),
    last: ui.surfaceCalls.at(-1),
  }).toEqual({
    mode: "NORMAL",
    block: { left: "52px", top: "32px", text: "" },
    last: "clearSelection",
  });
});

it("再接続前に ID が消えていればサーバー再起動として案内の行に出し、Normal に移る", async () => {
  const ui = mount();
  await ui.disconnect();
  await screen.findByText(
    "ターミナルは終了しています (画面のサーバーが再起動しました)。i で新しく開きます",
  );
  expect(ui.controller.snapshot().mode).toBe("NORMAL");
  expect(ui.exists).toHaveBeenCalledWith("term", expect.any(AbortSignal));
  expect(ui.restart).not.toHaveBeenCalled();
});

it.each(["Enter", "ボタン"])(
  "接続と存在確認の両方が失敗したら案内の行に再読み込みを出し、%s でつなぎ直す",
  async (how) => {
    const exists = vi.fn(async (): Promise<boolean> => {
      throw new Error("offline");
    });
    const ui = mount(exists);
    await ui.disconnect();
    await screen.findByText("ターミナルにつながりません");
    const mode = ui.controller.snapshot().mode;
    exists.mockResolvedValueOnce(true);

    if (how === "Enter") await ui.press({ key: "Enter" });
    else await act(async () => fireEvent.click(screen.getByRole("button", { name: "再読み込み" })));

    await waitFor(() => expect(ui.connect).toHaveBeenCalledTimes(2));
    expect(mode).toBe("NORMAL");
  },
);

it("代替バッファのあいだもカーソルのブロックが出る", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "shell\r\n" });
  normal(ui);

  await ui.frame({ type: "output", data: "\u001b[?1049h\u001b[Hless view\r\n~" });

  expect({ alternate: ui.term().buffer.active.type, block: blockAt() }).toEqual({
    alternate: "alternate",
    block: { left: "20px", top: "16px", text: "" },
  });
});

it("/ で探した語の、表示している範囲の一致に地が付き、Esc で消える", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "fail a\r\nfail b\r\n$ " });
  normal(ui);
  await act(async () => {
    ui.controller.openItemSearch("main", 1);
    await ui.controller.command("fail");
  });
  const matches = () =>
    [...document.querySelectorAll<HTMLElement>("[data-terminal-match]")].map(
      (match) => `${match.style.left},${match.style.top},${match.style.width}`,
    );
  const found = matches();

  await ui.press({ key: "Escape" });

  expect([found, matches()]).toEqual([["12px,0px,32px", "12px,16px,32px"], []]);
});

function normal(ui: ReturnType<typeof mount>) {
  const onKey = ui.key.mock.calls[0][0] as (event: KeyboardEvent) => boolean;
  act(() => {
    onKey(new KeyboardEvent("keydown", { key: "]", ctrlKey: true }));
  });
}

it.each([
  { key: "q", kind: "question" },
  { key: "c", kind: "instruction" },
] as const)(
  "Normal の Space $key は、選ばなければカーソルの出力の行を $kind の terminal 引用にする",
  async ({ key, kind }) => {
    const ui = mount(undefined, "c");
    await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "command output" });
    normal(ui);
    await ui.press({ key: " " }, { key });
    await screen.findByRole("textbox", { name: kind === "question" ? "質問" : "指示" });
    act(() => ui.controller.replacePromptText("行について"));
    await act(async () => ui.controller.submitPrompt("行について"));
    expect(ui.requests).toEqual([
      {
        kind,
        text: "行について",
        quote: { kind: "terminal", text: "command output", mode: "line" },
      },
    ]);
  },
);

it("（US-082）Normal で Space c を押して開いた「指示」の入力欄で @ に続けて名前の一部を打つと、ターミナルの送り先の会話の作業ディレクトリのファイルが候補のウィンドウに並ぶ", async () => {
  const ui = mount(undefined, "c");
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "command output" });
  normal(ui);
  await ui.press({ key: " " }, { key: "c" });
  const input = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "指示" }))!;
  act(() => input.dispatch({ changes: { from: 0, insert: "@conf" }, selection: { anchor: 5 } }));

  await waitFor(() =>
    expect(
      within(screen.getByRole("listbox"))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["src/order/confirm.ts"]),
  );
});

it("Normal で v と e で選んだ語に Space c を押すと、その語の char の terminal 引用にする", async () => {
  const ui = mount(undefined, "c");
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "Error: boom\r\n$ " });
  normal(ui);
  await ui.press(
    { key: "k" },
    { key: "0" },
    { key: "v" },
    { key: "e" },
    { key: " " },
    { key: "c" },
  );
  await screen.findByRole("textbox", { name: "指示" });
  act(() => ui.controller.replacePromptText("直して"));
  await act(async () => ui.controller.submitPrompt("直して"));
  expect(ui.requests).toEqual([
    {
      kind: "instruction",
      text: "直して",
      quote: { kind: "terminal", text: "Error", mode: "char" },
    },
  ]);
});

it("Normal で V で折り返された行を選んで Space c を押すと、まとまり全体の line の terminal 引用にする", async () => {
  const ui = mount(undefined, "c");
  await ui.frame({
    type: "snapshot",
    cols: 20,
    rows: 4,
    data: "Error: boom boom boom boom\r\n$ ",
  });
  normal(ui);
  await ui.press({ key: "k" }, { key: "V" }, { key: " " }, { key: "c" });
  await screen.findByRole("textbox", { name: "指示" });
  act(() => ui.controller.replacePromptText("直して"));
  await act(async () => ui.controller.submitPrompt("直して"));
  expect(ui.requests).toEqual([
    {
      kind: "instruction",
      text: "直して",
      quote: { kind: "terminal", text: "Error: boom boom boom boom", mode: "line" },
    },
  ]);
});

it("送り先のない端末からのストックは理由を表示して送らない", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "command output" });
  normal(ui);
  await ui.press({ key: " " }, { key: "q" });
  expect(ui.controller.snapshot().notice).toEqual({
    message: "送り先の会話がありません。会話か issue を開いてから押してください",
    kind: "error",
  });
  expect(ui.requests).toEqual([]);
});

it("出力を開いている間に送り先が削除されると、端末を維持して送り先の記録を消す", async () => {
  const findDestination = vi.fn(async () => null);
  const ui = mount(undefined, "c", false, findDestination);
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "command output" });
  normal(ui);

  await ui.press({ key: " " }, { key: "c" });
  expect(ui.controller.snapshot().notice?.message).toBe(
    "送り先の会話がありません。会話か issue を開いてから押してください",
  );
  expect(ui.remember).toHaveBeenCalledWith(record);
  expect(ui.connect).toHaveBeenCalledTimes(1);
  expect(ui.requests).toEqual([]);
  await ui.press({ key: "Escape" }, { key: " " }, { key: "q" });
  expect(findDestination).toHaveBeenCalledTimes(1);
});

it("出力の質問時に送り先の取得が一時的に失敗しても、再試行で同じ会話を使う", async () => {
  const findDestination = vi.fn(async (_id: string) => ({ title: "作業の会話" }));
  findDestination.mockRejectedValueOnce(new ConversationApiError(503, "offline", "再試行できます"));
  const ui = mount(undefined, "c", false, findDestination);
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "command output" });
  normal(ui);

  await ui.press({ key: " " }, { key: "q" });
  expect(ui.controller.snapshot().notice?.message).toBe("再試行できます");
  await ui.press({ key: "Escape" }, { key: " " }, { key: "q" });
  await screen.findByRole("textbox", { name: "質問" });
  expect(findDestination.mock.calls).toEqual([["c"], ["c"]]);
  expect(ui.remember).not.toHaveBeenCalled();
});

it.each([
  {
    route: "/conversations/c",
    stage: [],
    selected: null,
    expectedWorktree: null,
    expectedConversation: "c",
  },
  {
    route: "/issues/i",
    stage: ["design", "impl"],
    selected: null,
    expectedWorktree: null,
    expectedConversation: "impl",
  },
  {
    route: "/issues/i",
    stage: ["design"],
    selected: null,
    expectedWorktree: null,
    expectedConversation: "design",
  },
  {
    route: "/issues/i",
    stage: ["triage"],
    selected: null,
    expectedWorktree: null,
    expectedConversation: null,
  },
  {
    route: "/projects/p",
    stage: [],
    selected: "chosen",
    expectedWorktree: "chosen",
    expectedConversation: null,
  },
  {
    route: "/projects/p",
    stage: [],
    selected: null,
    expectedWorktree: null,
    expectedConversation: null,
  },
] as const)("Space g の $route で開く場所を決める ($stage / $selected)", async (fixture) => {
  const storage = worktreeSelection(window.sessionStorage);
  storage.write("p", fixture.selected);
  const controller = new BufferController({ url: fixture.route });
  const requests: unknown[] = [];
  const fetcher = vi.fn<typeof fetch>(async (path, init) => {
    if (typeof path !== "string") throw new Error("URL は文字列で指定します");
    if (path === "/api/terminals") {
      if (typeof init?.body !== "string") throw new Error("作業場所を指定します");
      requests.push(JSON.parse(init.body));
      return Response.json(record.opened, { status: 201 });
    }
    if (path === "/api/projects")
      return Response.json({ projects: [{ id: "p", name: "project" }] });
    if (path === "/api/issues/i")
      return Response.json({
        issue: {
          projectId: "p",
          state: "design",
          conversations: fixture.stage.map((kind) => ({ id: kind, kind })),
        },
      });
    const id = path.split("/").at(-1);
    return Response.json({
      conversation: {
        id,
        projectId: "p",
        projectName: "project",
        worktree: { id: id === "c" ? "w" : id + "-w" },
      },
    });
  });
  const api = createWorktreeApi(fetcher);
  const conversations = createConversationApi(fetcher);
  const locate = createWorktreeLocation({
    conversation: conversations.get,
    projects: conversations.projects,
    issue: api.issue,
    selection: storage,
  });
  const show = vi.fn();
  const unregister = registerTerminalOpen(controller, locate, api.openTerminal, show);
  try {
    await controller.run("terminal.open");
    expect(requests).toEqual([
      {
        projectId: "p",
        worktreeId: fixture.expectedWorktree,
        conversationId: fixture.expectedConversation,
        cols: 120,
        rows: 40,
      },
    ]);
    expect(show).toHaveBeenCalledExactlyOnceWith({
      projectName: "project",
      opened: record.opened,
      input: requests[0],
    });
  } finally {
    unregister();
  }
});

it.each([
  { status: 404, expected: null },
  { status: 503, expected: "previous" },
  { status: 200, expected: "previous" },
])(
  "プロジェクトで開いた端末に会話の応答 $status に応じた送り先を保存する",
  async ({ status, expected }) => {
    const controller = new BufferController({ url: "/projects/p" });
    const fetcher = vi.fn<typeof fetch>(async (path) => {
      if (typeof path !== "string") throw new Error("URL は文字列で指定します");
      if (path === "/api/projects") return Response.json({ projects: [{ id: "p", name: "demo" }] });
      if (path === "/api/terminals")
        return Response.json({ ...record.opened, conversationId: "previous", reused: true });
      if (path === "/api/conversations/previous") {
        return status === 200
          ? Response.json({ conversation: { id: "previous", title: "前回の会話" } })
          : Response.json(
              { error: { code: "unavailable", message: "取得できません" } },
              { status },
            );
      }
      throw new Error(`予定外の取得先: ${path}`);
    });
    const workspace = createWorktreeWorkspace({
      browser: window,
      controller,
      api: createWorktreeApi(fetcher),
      conversations: createConversationApi(fetcher),
      stock: createStockApi(fetcher),
      id: () => "click",
      completion: new ConversationCompletion(createConversationApi(fetcher), noClock),
    });
    const storageKey = "sukuna:terminal:term";
    const unregister = workspace.start();
    try {
      await controller.run("terminal.open");
      expect(controller.options.url).toBe("/terminals/term");
      expect(JSON.parse(window.sessionStorage.getItem(storageKey)!)).toMatchObject({
        opened: { id: "term", conversationId: expected },
      });
      expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
        "/api/projects",
        "/api/terminals",
        "/api/conversations/previous",
      ]);
    } finally {
      unregister();
      window.sessionStorage.removeItem(storageKey);
    }
  },
);

it.each([
  { name: "既定の割り当て", entries: [], heading: "Ctrl+] Normal へ" },
  {
    name: ":tmap で変えた割り当て",
    entries: [
      { keys: "<C-]>", context: "terminal", to: null },
      { keys: "<C-g>", context: "terminal", to: { action: "terminal.normal" } },
    ] satisfies KeymapEntry[],
    heading: "Ctrl+g Normal へ",
  },
])(
  "ターミナルの入力中は、見出しの右に $name の Normal へ戻るキーを出し、Normal に戻ると消す",
  async ({ entries, heading }) => {
    const ui = mount(undefined, null, false, undefined, entries);
    const header = () =>
      screen.getByRole("heading", { name: /^ターミナル/ }).parentElement!.textContent;
    await waitFor(() => expect(header()).toBe(`ターミナル  demo / worktree: demo${heading}`));
    await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "output" });
    const onKey = ui.key.mock.calls[0][0] as (event: KeyboardEvent) => boolean;
    act(() => {
      onKey(
        new KeyboardEvent("keydown", {
          key: heading.startsWith("Ctrl+g") ? "g" : "]",
          ctrlKey: true,
        }),
      );
    });
    expect(ui.controller.snapshot().mode).toBe("NORMAL");
    expect(header()).toBe("ターミナル  demo / worktree: demo");
  },
);

it("スクロールバックの上限を超えて古い行が消えても、カーソルは同じ文字の行に付いて行く", async () => {
  const ui = mount();
  const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: lines.join("\r\n") });
  normal(ui);
  await ui.press({ key: "1" }, { key: "1" }, { key: "G" });
  const rowText = () => {
    const row = ui.controller.windowPosition("main")?.line ?? -1;
    return ui.term().buffer.active.getLine(row)?.translateToString(true);
  };
  const before = rowText();

  await ui.frame({ type: "output", data: "\r\nnew a\r\nnew b\r\nnew c" });

  expect({ before, after: rowText(), row: ui.controller.windowPosition("main")?.line }).toEqual({
    before: "line 16",
    after: "line 16",
    row: 7,
  });
});

it("解析の前に 2 つの出力が続けて届いて古い行が消えても、カーソルは同じ文字の行に付いて行く", async () => {
  const ui = mount();
  const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: lines.join("\r\n") });
  normal(ui);
  await ui.press({ key: "1" }, { key: "1" }, { key: "G" });
  const rowText = () => {
    const row = ui.controller.windowPosition("main")?.line ?? -1;
    return ui.term().buffer.active.getLine(row)?.translateToString(true);
  };
  const before = rowText();

  await ui.frames(
    { type: "output", data: "\r\nnew a\r\nnew b" },
    { type: "output", data: "\r\nnew c\r\nnew d" },
  );

  expect({ before, after: rowText() }).toEqual({ before: "line 16", after: "line 16" });
});

it("出力の解析を待つあいだにカーソルを動かすと、古い行が消えても動かした先の文字の行に付いて行く", async () => {
  const ui = mount(undefined, null, true);
  const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: lines.join("\r\n") });
  await ui.flush();
  normal(ui);
  await ui.press({ key: "g" }, { key: "g" });
  await ui.frame({ type: "output", data: "\r\nnew a\r\nnew b\r\nnew c" });
  await ui.press({ key: "5" }, { key: "j" });
  const rowText = () => {
    const row = ui.controller.windowPosition("main")?.line ?? -1;
    return ui.term().buffer.active.getLine(row)?.translateToString(true);
  };
  const before = rowText();

  await ui.flush();

  expect({ before, after: rowText() }).toEqual({ before: "line 11", after: "line 11" });
});

it.each([
  {
    during: "つなぎ直しても",
    line: "line 15",
    interrupt: async (ui: ReturnType<typeof mount>, lines: string[]) => {
      normal(ui);
      await ui.frame({ type: "output", data: "\r\nold a" });
      await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: lines.join("\r\n") });
    },
  },
  {
    during: "Ctrl+] で Normal へ移っても",
    line: "line 16",
    interrupt: async (ui: ReturnType<typeof mount>) => {
      await ui.frame({ type: "output", data: "\r\nold a" });
      normal(ui);
    },
  },
])(
  "出力の解析を待つあいだに$during、その後に動かしたカーソルは古い行が消えても同じ文字の行に付いて行く",
  async ({ interrupt, line }) => {
    const ui = mount(undefined, null, true);
    const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);
    await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: lines.join("\r\n") });
    await ui.flush();
    await interrupt(ui, lines);
    await ui.flush();
    await ui.press({ key: "1" }, { key: "1" }, { key: "G" });
    await ui.frame({ type: "output", data: "\r\nnew a\r\nnew b" });
    await ui.press({ key: "k" });
    const rowText = () => {
      const row = ui.controller.windowPosition("main")?.line ?? -1;
      return ui.term().buffer.active.getLine(row)?.translateToString(true);
    };
    const before = rowText();

    await ui.flush();

    expect({ before, after: rowText() }).toEqual({ before: line, after: line });
  },
);

it("出力のある最後の行にいると、解析の前に 2 つの出力が続けて届いても、新しい最後の行へ付いて行く", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "$ " });
  normal(ui);

  await ui.frames({ type: "output", data: "a\r\n" }, { type: "output", data: "b\r\nc\r\n$ " });

  expect(ui.controller.windowPosition("main")).toEqual({ line: 3, column: 2, topLine: 0 });
});

it("入力中に届いた出力の解析を待つあいだに Ctrl+] で Normal へ移ると、解析の後にカーソルが端末のカーソルの位置へ移る", async () => {
  const ui = mount(undefined, null, true);
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "$ " });
  await ui.flush();
  await ui.frame({ type: "output", data: "ls\r\nfile\r\n$ " });
  normal(ui);

  await ui.flush();

  expect(ui.controller.windowPosition("main")).toEqual({ line: 2, column: 2, topLine: 0 });
});

it("入力中に届いた出力の解析を待つあいだに終了の知らせが届くと、解析の後にカーソルが端末のカーソルの位置へ移る", async () => {
  const ui = mount(undefined, null, true);
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "$ exit" });
  await ui.flush();
  await ui.frame({ type: "output", data: "\r\nlogout\r\n" });
  await ui.frame({ type: "exit", code: 0, signal: null });

  await ui.flush();

  expect(ui.controller.windowPosition("main")).toEqual({ line: 2, column: 0, topLine: 0 });
});

it("選んでいるあいだにカーソルの行だけが古い行として消えても、引用の範囲は選び始めた行のまま残る", async () => {
  const ui = mount(undefined, "c");
  const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: lines.join("\r\n") });
  normal(ui);
  await ui.press({ key: "1" }, { key: "1" }, { key: "G" }, { key: "V" });
  await ui.press({ key: "1" }, { key: "0" }, { key: "k" });

  await ui.frame({ type: "output", data: "\r\nnew a\r\nnew b\r\nnew c" });
  await ui.press({ key: " " }, { key: "c" });
  await screen.findByRole("textbox", { name: "指示" });
  act(() => ui.controller.replacePromptText("直して"));
  await act(async () => ui.controller.submitPrompt("直して"));

  expect(ui.requests).toEqual([
    {
      kind: "instruction",
      text: "直して",
      quote: {
        kind: "terminal",
        text: Array.from({ length: 8 }, (_, index) => `line ${index + 9}`).join("\n"),
        mode: "line",
      },
    },
  ]);
});

it("Normal で選んでいるあいだに端末の行の数が変わると、選択を抜けてカーソルのブロックが端末のカーソルの位置へ移る", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "one\r\ntwo" });
  normal(ui);
  await ui.press({ key: "g" }, { key: "g" }, { key: "v" });

  act(() => ui.term().resize(20, 6));

  expect({
    mode: ui.controller.snapshot().mode,
    last: ui.surfaceCalls.at(-1),
    block: blockAt(),
  }).toEqual({
    mode: "NORMAL",
    last: "clearSelection",
    block: { left: "36px", top: "16px", text: "" },
  });
});

const resizesSent = (ui: ReturnType<typeof mount>) =>
  ui.send.mock.calls.map(([frame]) => frame).filter((frame) => frame.type === "resize");

it.each([
  { cover: "Space の候補", open: (ui: ReturnType<typeof mount>) => ui.press({ key: " " }) },
  { cover: "検索の欄", open: (ui: ReturnType<typeof mount>) => ui.press({ key: "/" }) },
  {
    cover: "y / n の確認",
    open: (ui: ReturnType<typeof mount>) =>
      act(async () => {
        ui.controller.confirm("消しますか?", ui.controller.context(), () => {});
      }),
  },
  {
    cover: "メッセージ",
    open: (ui: ReturnType<typeof mount>) =>
      act(async () => {
        ui.controller.notify("見つかりません: foo");
      }),
  },
])(
  "Normal で選んで $cover を出しているあいだに端末の画面が縮んでも、端末の大きさを変えず、選択とカーソルが残る",
  async ({ open }) => {
    const ui = mount();
    await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "hello world\r\n$ " });
    normal(ui);
    await ui.press({ key: "g" }, { key: "g" }, { key: "v" }, { key: "e" });
    await open(ui);

    ui.resizeHost(20, 3);

    expect({
      rows: ui.term().rows,
      position: ui.controller.windowPosition("main"),
      selection: ui.surfaceCalls.at(-1),
      resizes: resizesSent(ui),
    }).toEqual({
      rows: 4,
      position: { line: 0, column: 4, topLine: 0 },
      selection: "select 0 0 5",
      resizes: [{ type: "resize", cols: 20, rows: 4 }],
    });
  },
);

it("Space の候補を出しているあいだに端末の画面の大きさが変わると、候補を閉じたときに端末の大きさを合わせ直してシェルへ送る", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "$ " });
  normal(ui);
  await ui.press({ key: " " });
  ui.resizeHost(20, 3);
  await ui.press({ key: "Escape" });

  ui.resizeHost(20, 3);

  expect({ rows: ui.term().rows, resizes: resizesSent(ui) }).toEqual({
    rows: 3,
    resizes: [
      { type: "resize", cols: 20, rows: 4 },
      { type: "resize", cols: 20, rows: 3 },
    ],
  });
});

it("Normal で出力をドラッグして選ぶと v の選択になり、クリックで選択を抜けてその文字にカーソルが置かれる", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "hello world\r\n$ " });
  normal(ui);
  ui.drag({ start: { row: 0, col: 6 }, end: { row: 0, col: 10 } });
  const dragged = { mode: ui.controller.snapshot().mode, block: blockAt() };

  act(() => {
    fireEvent.mouseDown(screen.getByLabelText("ターミナルの出力"), { clientX: 29, clientY: 1 });
  });

  expect({ dragged, mode: ui.controller.snapshot().mode, block: blockAt() }).toEqual({
    dragged: { mode: "VISUAL", block: { left: "92px", top: "0px", text: "d" } },
    mode: "NORMAL",
    block: { left: "28px", top: "0px", text: "l" },
  });
});

it("Normal で最後の行の下の余白をクリックすると、カーソルは最後の行に置かれる", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "a\r\nb\r\nc\r\nd" });
  normal(ui);

  act(() => {
    fireEvent.mouseDown(screen.getByLabelText("ターミナルの出力"), { clientX: 13, clientY: 66 });
  });

  expect(blockAt()).toEqual({ left: "12px", top: "48px", text: "d" });
});

it("プログラムがマウスの報告を使っているあいだは、Normal でクリックしてもカーソルが動かない", async () => {
  const ui = mount();
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "hello world\r\n$ " });
  normal(ui);
  ui.useMouse();

  act(() => {
    fireEvent.mouseDown(screen.getByLabelText("ターミナルの出力"), { clientX: 29, clientY: 1 });
  });

  expect(blockAt()).toEqual({ left: "28px", top: "16px", text: "" });
});

const homeOpened = {
  id: "term",
  cwd: "/Users/me",
  label: "ホームのディレクトリ",
  conversationId: null,
  reused: false,
};
const homeInput = { projectId: null, worktreeId: null, conversationId: null, cols: 120, rows: 40 };

async function loadTerminalScreen(workspace: ReturnType<typeof createWorktreeWorkspace>) {
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  try {
    return await workspace.loadScreen(parseRoute("/terminals/term"));
  } finally {
    canvas.mockRestore();
  }
}

it("（US-068）プロジェクトを開いていない一覧で Space g を押すと、プロジェクトも worktree も会話も渡さずに開き、ターミナルの画面へ移る", async () => {
  const controller = new BufferController({ url: "/" });
  const requests: unknown[] = [];
  const fetcher = vi.fn<typeof fetch>(async (path, init) => {
    if (typeof path !== "string") throw new Error("URL は文字列で指定します");
    if (path !== "/api/terminals" || typeof init?.body !== "string")
      throw new Error(`予定外の取得先: ${path}`);
    requests.push(JSON.parse(init.body));
    return Response.json(homeOpened, { status: 201 });
  });
  const workspace = createWorktreeWorkspace({
    browser: window,
    controller,
    api: createWorktreeApi(fetcher),
    conversations: createConversationApi(fetcher),
    stock: createStockApi(fetcher),
    id: () => "click",
    completion: new ConversationCompletion(createConversationApi(fetcher), noClock),
  });
  const unregister = workspace.start();
  try {
    await controller.run("terminal.open");
    expect({
      requests,
      url: controller.options.url,
      notice: controller.snapshot().notice,
      project: workspace.screenProject(parseRoute("/terminals/term")),
      screen: (await loadTerminalScreen(workspace))?.kind,
    }).toEqual({
      requests: [homeInput],
      url: "/terminals/term",
      notice: null,
      project: null,
      screen: "ready",
    });
  } finally {
    unregister();
    window.sessionStorage.removeItem("sukuna:terminal:term");
  }
});

it("ホームのディレクトリのターミナルの画面の見出しは、プロジェクト名を付けずに出す", () => {
  expect(terminalTitle({ ...record, projectName: null, opened: homeOpened })).toBe(
    "ターミナル  ホームのディレクトリ",
  );
});

it("ホームのディレクトリで終わったターミナルを開き直すと、worktree の一覧を読まずに同じ入力で開く", async () => {
  const api = {
    list: vi.fn(async () => []),
    openTerminal: vi.fn(async () => ({ ...homeOpened, id: "next" })),
  };
  const restart = createTerminalRestart(api, async () => null);
  const home = { opened: homeOpened, input: homeInput, projectName: null };

  expect({
    restarted: await restart(home),
    listed: api.list.mock.calls,
    opened: api.openTerminal.mock.calls,
  }).toEqual({
    restarted: { ...home, opened: { ...homeOpened, id: "next" } },
    listed: [],
    opened: [[homeInput]],
  });
});

it("プロジェクトが決まらない一覧で worktree の一覧を開こうとすると、エラーのメッセージを出す", async () => {
  const controller = new BufferController({ url: "/" });
  const fetcher = vi.fn<typeof fetch>(async (path) => {
    if (typeof path !== "string") throw new Error("URL は文字列で指定します");
    if (path === "/api/projects") return Response.json({ projects: [] });
    throw new Error(`予定外の取得先: ${path}`);
  });
  const workspace = createWorktreeWorkspace({
    browser: window,
    controller,
    api: createWorktreeApi(fetcher),
    conversations: createConversationApi(fetcher),
    stock: createStockApi(fetcher),
    id: () => "click",
    completion: new ConversationCompletion(createConversationApi(fetcher), noClock),
  });
  const unregister = workspace.start();
  try {
    await controller.run("worktree.list");
    expect({
      notice: controller.snapshot().notice,
      right: controller.right.current,
    }).toEqual({
      notice: { message: "プロジェクトを開いてから使えます", kind: "error" },
      right: null,
    });
  } finally {
    unregister();
  }
});

function treeWorkspace(
  terminalResponse: () => Promise<Response>,
  space?: { id: string; projectIds: string[] },
) {
  const controller = new BufferController({ url: "/projects/p" });
  const requests: unknown[] = [];
  const fetcher = vi.fn<typeof fetch>(async (path, init) => {
    if (typeof path !== "string") throw new Error("URL は文字列で指定します");
    if (path !== "/api/terminals" || typeof init?.body !== "string")
      throw new Error(`予定外の取得先: ${path}`);
    requests.push(JSON.parse(init.body));
    return terminalResponse();
  });
  const workspace = createWorktreeWorkspace({
    space,
    browser: window,
    controller,
    api: createWorktreeApi(fetcher),
    conversations: createConversationApi(fetcher),
    stock: createStockApi(fetcher),
    id: () => "click",
    completion: new ConversationCompletion(createConversationApi(fetcher), noClock),
  });
  const urlsAtJump: (string | undefined)[] = [];
  const pushJump = () => {
    urlsAtJump.push(controller.options.url);
  };
  return { controller, requests, workspace, urlsAtJump, pushJump };
}

it("（US-068）ツリーの worktree のターミナルの行から開くと、その worktree を渡して開き、移る前の画面で位置を積んでからターミナルの画面へ移る", async () => {
  const storageKey = "sukuna:terminal:term";
  window.sessionStorage.removeItem(storageKey);
  const tree = treeWorkspace(async () => Response.json(record.opened, { status: 201 }));
  try {
    await tree.workspace.openFromTree(
      { projectId: "p", projectName: "demo", worktreeId: "w" },
      tree.pushJump,
    );
    expect({
      requests: tree.requests,
      url: tree.controller.options.url,
      project: tree.workspace.screenProject(parseRoute("/terminals/term")),
      urlsAtJump: tree.urlsAtJump,
    }).toEqual({
      requests: [{ projectId: "p", worktreeId: "w", conversationId: null, cols: 120, rows: 40 }],
      url: "/terminals/term",
      project: { id: "p", name: "demo" },
      urlsAtJump: ["/projects/p"],
    });
  } finally {
    window.sessionStorage.removeItem(storageKey);
  }
});

it("ツリーの行からターミナルを開く応答を待つあいだに別の画面へ移ると、応答の後もターミナルの画面へ移らず、位置も積まない", async () => {
  let respond!: (response: Response) => void;
  const tree = treeWorkspace(() => new Promise<Response>((resolve) => (respond = resolve)));
  const opening = tree.workspace.openFromTree(
    { projectId: "p", projectName: "demo", worktreeId: null },
    tree.pushJump,
  );
  try {
    await waitFor(() => expect(tree.requests).toHaveLength(1));
    await tree.controller.navigate("/");
    respond(Response.json(record.opened, { status: 201 }));
    await opening;
    expect({ url: tree.controller.options.url, urlsAtJump: tree.urlsAtJump }).toEqual({
      url: "/",
      urlsAtJump: [],
    });
  } finally {
    window.sessionStorage.removeItem("sukuna:terminal:term");
  }
});

it("（US-068）ターミナルを終える口は DELETE /api/terminals/:id を送り、204 の応答で何も返さない", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const result = await createWorktreeApi(fetcher).endTerminal("t1");
  expect({
    result,
    requests: fetcher.mock.calls.map(([path, init]) => [path, init?.method]),
  }).toEqual({ result: undefined, requests: [["/api/terminals/t1", "DELETE"]] });
});

it("同じシェルでもプロジェクトの記録をホームの表示先や移動後の表示先に引き継がない", async () => {
  window.sessionStorage.clear();
  const open = (id: string, projectIds: string[]) =>
    treeWorkspace(async () => Response.json(homeOpened), { id, projectIds }).workspace;
  const first = open("A", ["p"]);
  const route = parseRoute("/terminals/term");
  try {
    await first.openFromTree({ projectId: null, projectName: null, worktreeId: null }, () => {});
    await first.openFromTree({ projectId: "p", projectName: "仕事", worktreeId: null }, () => {});
    const second = open("B", []);
    const moved = open("A", []);
    expect([
      first.screenProject(route),
      second.screenProject(route),
      moved.screenProject(route),
      (await loadTerminalScreen(second))?.kind,
    ]).toEqual([{ id: "p", name: "仕事" }, null, null, "ready"]);
    await first.openFromTree({ projectId: null, projectName: null, worktreeId: null }, () => {});
    expect(first.screenProject(route)).toBeNull();
  } finally {
    window.sessionStorage.clear();
  }
});
it("シェルを開き直したら新しい識別子で所属を確認する画面へ履歴を置き換える", async () => {
  const ui = mount();
  const next = { ...record, opened: { ...record.opened, id: "new" } };
  ui.restart.mockResolvedValue(next);
  const navigate = vi.fn();
  ui.controller.options.navigate = navigate;
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "" });
  await ui.frame({ type: "exit", code: 0, signal: null });
  await ui.press({ key: "i" });
  await waitFor(() => expect(ui.remember).toHaveBeenCalledWith(next));
  expect(navigate.mock.calls).toEqual([["/terminals/new", undefined, true]]);
});

it("複数打の途中で設定が変わると xterm が返した制御列を一度だけ送る", async () => {
  const ui = mount(undefined, null, false, undefined, [
    { keys: "<Home>j", context: "terminal", to: { action: "terminal.normal" } },
  ]);
  await ui.frame({ type: "snapshot", cols: 20, rows: 4, data: "output" });
  const onKey = ui.key.mock.calls[0][0] as (event: KeyboardEvent) => boolean;
  const sent = () => ui.send.mock.calls.filter(([frame]) => frame.type === "input");
  if (onKey(new KeyboardEvent("keydown", { key: "Home" }))) ui.data("\x1bOH");
  expect(sent()).toEqual([]);
  await act(() => ui.controller.command("tmap jk terminal.normal"));
  expect(sent()).toEqual([[{ type: "input", data: "\x1bOH" }]]);
});

it("再接続時に端末が消えていたら割り当て直したキーでの起動を案内する", async () => {
  const ui = mount(undefined, null, false, undefined, [
    { keys: "i", context: "normal", to: null },
    { keys: "a", context: "normal", to: null },
    { keys: "T", context: "normal", to: { action: "prompt.open" } },
  ]);
  await ui.disconnect();
  expect(
    screen.getByText(
      "ターミナルは終了しています (画面のサーバーが再起動しました)。T で新しく開きます",
    ),
  ).toBeVisible();
});
