import { StrictMode, useCallback, useContext, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it } from "vite-plus/test";
import { SWRConfig } from "swr";
import { App, type ScreenContent } from "../App";
import { Buffer, type BufferHandle } from "./Buffer";
import { Frame } from "./Frame";
import { BufferController, BufferControllerContext } from "./controller";
import type { KeymapEntry } from "./keymap/registry";
import type { LineInfo } from "./line";
import { ItemWindow } from "../items/ItemWindow";
import { ConversationList } from "../components/lifecycle/ConversationList";
import { createConversationApi } from "../lib/conversation/api";
import { createLifecycleApi } from "../lib/lifecycle/api";
import { cursorText } from "../items/item-window.test-support";
import { parseRoute, routeUrl, type Route } from "../lib/routes";
import { createNavigation } from "../shell/navigation";

const lines = (name: string): LineInfo[] =>
  [1, 2, 3, 4, 5].map((number) => ({ kind: "text", text: `${name}${number}` }));
const tail = (name: string) => `/conversations/${name}?tail=1`;
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

afterEach(() => {
  cleanup();
});

function FakeTerminal({
  received,
  normal,
  restart,
}: {
  received: string[];
  normal: boolean;
  restart?: Promise<void>;
}) {
  const controller = useContext(BufferControllerContext)!;
  const [input, setInput] = useState(!normal);
  const attach = useCallback(
    (element: HTMLElement | null) => {
      if (!element) return;
      const mode = element instanceof HTMLTextAreaElement ? "TERMINAL" : "NORMAL";
      const stopRestart = controller.registerActionInterceptor("prompt.open", {
        views: ["terminal-output"],
        async run() {
          await restart;
          setInput(true);
          return true;
        },
      });
      const unregister = controller.registerWindow("main", {
        focus() {
          element.focus();
          controller.update({ mode });
        },
        lines: () => [],
        position: () => ({ line: 0, column: 0, topLine: 0 }),
        place() {},
        view: mode === "TERMINAL" ? "terminal-input" : "terminal-output",
        name: "端末",
        posKey: `${mode}:t`,
        url: controller.options.url ?? "/",
        scrollCursor() {},
        temporary: true,
      });
      return () => {
        stopRestart();
        unregister();
      };
    },
    [controller, restart],
  );
  const pressNormal = (key: string) => {
    if (key !== "i") received.push(key);
    else void controller.run("prompt.open");
  };
  return input ? (
    <textarea aria-label="端末" ref={attach} onKeyDown={(event) => received.push(event.key)} />
  ) : (
    <div
      tabIndex={-1}
      aria-label="ターミナルの出力"
      ref={attach}
      onKeyDown={(event) => pressNormal(event.key)}
    />
  );
}

type Options = {
  tree?: { ready: boolean; startLine?: number };
  right?: boolean;
  keymap?: KeymapEntry[];
  terminal?: string[];
  normalTerminal?: boolean;
  restart?: Promise<void>;
  content?: (name: string) => ReactNode;
  fail?: string;
};

async function mount(start: string, options: Options = {}) {
  const clock = { now: 0 };
  const navigation = createNavigation(parseRoute(start), () => {});
  const controller = new BufferController({
    url: start,
    navigate: (url) => navigation.navigate(url),
    now: () => clock.now,
    ...(options.keymap
      ? {
          keymap: {
            load: async () => ({ version: 1 as const, entries: options.keymap! }),
            subscribe: () => () => {},
            save: async () => {},
          },
        }
      : {}),
  });
  const loads: { url: string; finish: () => void }[] = [];
  const loadScreen = (route: Route) =>
    new Promise<ScreenContent>((resolve) => {
      const name = route.id ?? "home";
      loads.push({
        url: routeUrl(route),
        finish: () =>
          resolve(
            routeUrl(route) === options.fail
              ? { kind: "error", error: { code: "failed", message: "1行目\n2行目" } }
              : {
                  kind: "ready",
                  title: `画面 ${name}`,
                  content:
                    route.kind === "terminal" ? (
                      <FakeTerminal
                        received={options.terminal ?? []}
                        normal={options.normalTerminal ?? false}
                        restart={options.restart}
                      />
                    ) : (
                      (options.content?.(name) ?? (
                        <Buffer side="main" lines={lines(name)} onReady={() => {}} />
                      ))
                    ),
                },
          ),
      });
    });
  let right: BufferHandle | undefined;
  await act(async () => {
    render(
      <StrictMode>
        <SWRConfig value={{ provider: () => new Map() }}>
          <App
            controller={controller}
            navigation={navigation}
            loadScreen={loadScreen}
            renderTree={
              options.tree
                ? () => (
                    <Frame title="ツリー" side="tree">
                      <ItemWindow
                        side="tree"
                        lines={lines("t")}
                        ready={options.tree!.ready}
                        startLine={options.tree!.startLine}
                        onReady={() => {}}
                      />
                    </Frame>
                  )
                : undefined
            }
            renderRight={() => (
              <Frame title="右" side="right">
                <Buffer side="right" lines={lines("r")} onReady={(handle) => (right = handle)} />
              </Frame>
            )}
          />
        </SWRConfig>
      </StrictMode>,
    );
  });
  const finish = async (url: string) => {
    await act(async () => {
      for (const load of loads.filter((load) => load.url === url)) {
        loads.splice(loads.indexOf(load), 1);
        load.finish();
      }
    });
    await act(async () => {});
  };
  await finish(start);
  if (options.right) act(() => controller.openRight({ view: "links", target: "" }));
  const editor = (name: string) =>
    EditorView.findFromDOM(
      screen.getByRole("region", { name }).querySelector<HTMLElement>(".cm-editor")!,
    )!;
  const cursor = (name: string) => {
    const view = editor(name);
    return view.state.doc.lineAt(view.state.selection.main.head).text;
  };
  return {
    controller,
    clock,
    finish,
    route: () => routeUrl(navigation.snapshot()),
    editor,
    cursor,
    right: () => right!,
    press: (init: KeyboardEventInit) =>
      fireEvent.keyDown(document.activeElement ?? document.body, init),
    async visit(url: string, line: number) {
      act(() => {
        controller.pushJump("main", line);
        void controller.navigate(url);
      });
      await finish(url);
    },
  };
}

const ctrlO = { key: "o", ctrlKey: true };
const lastLine = { key: "G", shiftKey: true };

it("読み込み中の表示がフォーカスを持つあいだに押したキーは、読み込み中の表示に届かず、利用者の操作にも数えずに溜まり、Ctrl+o の行を復元した後に押した順に渡る", async () => {
  const file = (name: string) => `/conversations/${name}/file?path=x`;
  const app = await mount(file("a"));
  await app.visit(tail("b"), 3);
  app.press(ctrlO);
  expect(screen.getByRole("status", { name: "読み込み中" })).toContainElement(
    document.activeElement as HTMLElement,
  );
  const before = app.controller.interactionRevision();
  app.press({ key: "2" });
  app.press(lastLine);
  expect(app.controller.interactionRevision()).toBe(before);
  await app.finish(file("a"));
  expect([app.cursor("画面 a"), app.controller.interactionRevision()]).toEqual(["a2", before + 2]);
});

it.each([
  {
    window: "バッファのウィンドウ",
    render: (ready: (handle: BufferHandle) => void) => (
      <Buffer
        side="main"
        lines={[{ kind: "text", text: "取得中" }]}
        ready={false}
        onReady={ready}
      />
    ),
    cursor: (app: App) => app.cursor("画面 b"),
  },
  {
    window: "部品のウィンドウ",
    render: (ready: (handle: BufferHandle) => void) => (
      <ItemWindow
        side="main"
        lines={[{ kind: "text", text: "取得中" }]}
        ready={false}
        onReady={ready}
      />
    ),
    cursor: () =>
      cursorText(within(screen.getByRole("region", { name: "画面 b" })).getByRole("listbox")),
  },
])(
  "主の $window が取得済みの行を待つあいだにフォーカスを持って押したキーは、行が入った後に渡る",
  async ({ render, cursor }) => {
    let waiting: BufferHandle | undefined;
    const app = await mount(tail("a"), {
      content: (name) => (name === "b" ? render((handle) => (waiting = handle)) : undefined),
    });
    act(() => void app.controller.navigate(tail("b")));
    await app.finish(tail("b"));
    const region = screen.getByRole("region", { name: "画面 b" });
    expect(region).toContainElement(document.activeElement as HTMLElement);
    app.press(lastLine);
    act(() => waiting!.replaceAll(lines("b")));
    await act(nextFrame);
    expect(cursor(app)).toBe("b5");
  },
);

it("取得失敗の案内にフォーカスがあるあいだに押したキーは、案内に届かずに溜まる", async () => {
  const file = (name: string) => `/conversations/${name}/file?path=x`;
  const app = await mount(file("a"), { fail: file("b") });
  act(() => void app.controller.navigate(file("b")));
  await app.finish(file("b"));
  const notice = within(screen.getByRole("alert")).getByRole("listbox");
  expect(notice).toHaveFocus();
  app.press(lastLine);
  expect(cursorText(notice)).toBe("1行目");
});

it.each([{ right: "主のウィンドウより先" }, { right: "主のウィンドウより後" }])(
  "Ctrl+o の復元先が右のウィンドウなら、溜めたキーは主のウィンドウの準備が済んだ時点で渡り、右のウィンドウは行だけを復元してフォーカスを取らない (右の行の取得が$right)",
  async ({ right }) => {
    const app = await mount(tail("a"), { right: true });
    act(() => app.controller.pushJump("right", 2));
    act(() => void app.controller.navigate(tail("b")));
    await app.finish(tail("b"));
    act(() => app.right().replaceAll(lines("r"), { ready: false }));
    await act(nextFrame);
    act(() => app.controller.focus("main"));
    app.press(ctrlO);
    app.press(lastLine);
    const loadRight = async () => {
      act(() => app.right().replaceAll(lines("r"), { ready: true }));
      await act(nextFrame);
    };
    if (right === "主のウィンドウより先") {
      await loadRight();
      await app.finish(tail("a"));
    } else {
      await app.finish(tail("a"));
      expect(app.cursor("画面 a")).toBe("a5");
      await loadRight();
    }
    expect([app.cursor("画面 a"), app.cursor("右"), app.editor("画面 a").hasFocus]).toEqual([
      "a5",
      "r3",
      true,
    ]);
  },
);

it("キーを溜めているあいだにフォーカスのある場所で押したキーは、そこに届かずに後ろへ溜まる", async () => {
  const app = await mount(tail("a"), { tree: { ready: false, startLine: 2 } });
  act(() => void app.controller.navigate(tail("b")));
  app.press(lastLine);
  const tree = within(screen.getByRole("region", { name: "ツリー" })).getByRole("listbox");
  act(() => tree.focus());
  fireEvent.keyDown(tree, { key: "k" });
  expect(cursorText(tree)).toBe("t3");
  await act(async () => {});
  expect(cursorText(tree)).toBe("t4");
});

it.each([
  { name: "Command を伴うキー", init: { key: "r", metaKey: true }, held: false },
  { name: "IME の変換中のキー", init: { key: "a", isComposing: true }, held: false },
  { name: "Shift だけの押下", init: { key: "Shift", shiftKey: true }, held: false },
  { name: "Control だけの押下", init: { key: "Control", ctrlKey: true }, held: false },
  { name: "Alt だけの押下", init: { key: "Alt", altKey: true }, held: false },
  { name: "ほかのキー", init: { key: "j" }, held: true },
])(
  "切り替えのあいだにどこにもフォーカスが無いとき、$name は溜まるか: $held",
  async ({ init, held }) => {
    const app = await mount(tail("a"));
    act(() => void app.controller.navigate(tail("b")));
    expect(app.press(init)).toBe(!held);
  },
);

it("（US-024）Ctrl+o を続けて押すと、新しい画面の中身が出る前に押した Ctrl+o も中身が出た後に働き、渡したキーで画面の移動が始まると残りは次の画面の準備が済んだ後に渡るので、2 回で 2 つ前、3 回で 3 つ前の画面に戻る", async () => {
  const app = await mount(tail("a"));
  await app.visit(tail("b"), 0);
  await app.visit(tail("c"), 0);
  await app.visit(tail("d"), 0);
  app.press(ctrlO);
  app.press(ctrlO);
  app.press(ctrlO);
  await app.finish(tail("c"));
  expect(app.route()).toBe(tail("b"));
  await app.finish(tail("b"));
  expect(app.route()).toBe(tail("a"));
});

it.each([
  { place: "ページ", target: () => document.body, line: "a2" },
  {
    place: "右のウィンドウの境目",
    target: () => screen.getByRole("separator", { name: "右のウィンドウの幅" }),
    line: "a5",
  },
])("溜めたキーは、$place をポインターで押した後に渡るか: $line", async ({ target, line }) => {
  const app = await mount(tail("a"), { right: true });
  act(() => app.controller.focus("main"));
  await app.visit(tail("b"), 1);
  app.press(ctrlO);
  app.press(lastLine);
  fireEvent.pointerDown(target());
  await app.finish(tail("a"));
  expect(app.cursor("画面 a")).toBe(line);
});

it.each([
  { elapsed: 999, line: "a5" },
  { elapsed: 1000, line: "a2" },
])(
  "画面の移動を始めてから $elapsed ミリ秒後に渡す時点になると、溜めたキーが渡った行は $line",
  async ({ elapsed, line }) => {
    const app = await mount(tail("a"));
    await app.visit(tail("b"), 1);
    app.clock.now = 5000;
    app.press(ctrlO);
    app.press(lastLine);
    app.clock.now = 5000 + elapsed;
    await app.finish(tail("a"));
    expect(app.cursor("画面 a")).toBe(line);
  },
);

it("画面の移動を始めてから 1 秒たつと、溜めたキーは捨てられ、その後のキーはブラウザの既定の動きに渡る", async () => {
  const app = await mount(tail("a"));
  await app.visit(tail("b"), 1);
  app.press(ctrlO);
  app.press(lastLine);
  app.clock.now = 1000;
  expect(app.press(lastLine)).toBe(true);
  await app.finish(tail("a"));
  expect(app.cursor("画面 a")).toBe("a2");
});

const opens = [
  {
    place: "入力欄",
    key: "i",
    next: { key: "Escape" },
    observe: (app: App) => [
      app.cursor("画面 a"),
      app.controller.snapshot().prompt?.label,
      app.controller.snapshot().mode,
    ],
    expected: ["a2", "指示", "INSERT"],
  },
  {
    place: "コマンド行",
    key: ":",
    next: lastLine,
    observe: (app: App) => [app.cursor("画面 a"), app.controller.snapshot().command],
    expected: ["a2", ""],
  },
  {
    place: "検索の欄",
    key: "/",
    next: { key: "Escape" },
    observe: (app: App) => [
      app.cursor("画面 a"),
      app.editor("画面 a").dom.querySelector(".cm-vim-panel input") === document.activeElement,
    ],
    expected: ["a2", true],
  },
  {
    place: "y / n の確認",
    key: "X",
    next: lastLine,
    open: (controller: BufferController) =>
      controller.confirm("消しますか", controller.context(), () => {}),
    observe: (app: App) => [app.cursor("画面 a"), app.controller.snapshot().confirmation?.text],
    expected: ["a2", "消しますか"],
  },
  {
    place: "モーダル",
    key: "X",
    next: lastLine,
    open: (controller: BufferController) =>
      controller.openModal({ content: null, receiveKey: (event) => modalKeys.push(event.key) }),
    observe: () => modalKeys,
    expected: [],
  },
  {
    place: "画像のモーダル",
    key: "X",
    next: { key: "q" },
    open: (controller: BufferController) => controller.openImageModal(["/a.png"], 0),
    observe: (app: App) => app.controller.snapshot().imageModal?.urls,
    expected: ["/a.png"],
  },
];
const modalKeys: string[] = [];
type App = Awaited<ReturnType<typeof mount>>;

it.each(opens)(
  "渡したキーで $place へ移るか $place が開くと、残りのキーは捨てられる",
  async ({ key, next, open, observe, expected }) => {
    modalKeys.splice(0);
    const app = await mount(tail("a"), {
      keymap: [{ keys: "X", context: "normal", to: { action: "test.open" } }],
    });
    app.controller.options.prompt = () => ({
      label: "指示",
      target: "会話",
      verb: "送る",
      submit: () => {},
      close: () => {},
    });
    act(() => {
      app.controller.actions.register({
        name: "test.open",
        label: "開く",
        group: "そのほか",
        where: "会話",
        run: () => {
          open?.(app.controller);
        },
      });
    });
    await app.visit(tail("b"), 1);
    app.press(ctrlO);
    app.press({ key });
    app.press(next);
    await app.finish(tail("a"));
    expect(observe(app)).toEqual(expected);
  },
);

it("渡す時点のウィンドウがターミナルの入力中なら、溜めたキーはすべて捨てられる", async () => {
  const received: string[] = [];
  const app = await mount(tail("a"), { terminal: received });
  act(() => void app.controller.navigate("/terminals/t"));
  app.press({ key: "j" });
  await app.finish("/terminals/t");
  expect([
    screen.getByRole("textbox", { name: "端末" }) === document.activeElement,
    app.controller.snapshot().mode,
    received,
  ]).toEqual([true, "TERMINAL", []]);
  app.press({ key: "k" });
  expect(received).toEqual(["k"]);
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
};

it("渡したキーの操作が応答を待ってからターミナルの入力中へ移るときは、残りのキーは応答を待ち、移った後に捨てられる", async () => {
  const received: string[] = [];
  const restart = deferred();
  const app = await mount(tail("a"), {
    terminal: received,
    normalTerminal: true,
    restart: restart.promise,
  });
  act(() => void app.controller.navigate("/terminals/t"));
  app.press({ key: "i" });
  app.press({ key: "x" });
  await app.finish("/terminals/t");
  restart.resolve();
  await waitFor(() => expect(app.controller.snapshot().mode).toBe("TERMINAL"));
  expect(received).toEqual([]);
});

it("渡したキーで開いた行の操作が応答を待ってから確認を開くときは、残りのキーは応答を待ち、確認が開いた後に捨てられる", async () => {
  const response = deferred();
  const app: App = await mount(tail("a"), {
    content: (name) => (
      <Buffer
        side="main"
        lines={[
          ...lines(name),
          {
            kind: "menu",
            text: "閉じる",
            open: async () => {
              await response.promise;
              app.controller.confirm("閉じますか", app.controller.context(), () => {});
            },
          },
        ]}
        onReady={() => {}}
      />
    ),
  });
  await app.visit(tail("b"), 5);
  app.press(ctrlO);
  app.press({ key: "Enter" });
  app.press({ key: "2" });
  app.press(lastLine);
  await app.finish(tail("a"));
  await act(async () => response.resolve());
  expect([app.cursor("画面 a"), app.controller.snapshot().confirmation?.text]).toEqual([
    "1  閉じる  ",
    "閉じますか",
  ]);
});

async function mountWaitingKey(
  run: (app: App) => Promise<void>,
  held: KeyboardEventInit = lastLine,
) {
  const app = await mount(tail("a"), {
    keymap: [{ keys: "X", context: "normal", to: { action: "test.wait" } }],
  });
  act(() => {
    app.controller.actions.register({
      name: "test.wait",
      label: "待つ",
      group: "そのほか",
      where: "会話",
      run: () => run(app),
    });
  });
  await app.visit(tail("b"), 1);
  app.clock.now = 5000;
  app.press(ctrlO);
  app.press({ key: "X" });
  app.press(held);
  await app.finish(tail("a"));
  return app;
}

it.each([
  { elapsed: 999, line: "a5" },
  { elapsed: 1000, line: "a2" },
])(
  "渡したキーの操作が、渡してから $elapsed ミリ秒後に終わると、残りのキーが渡った行は $line",
  async ({ elapsed, line }) => {
    const response = deferred();
    const app = await mountWaitingKey(() => response.promise);
    app.clock.now = 5000 + elapsed;
    await act(async () => response.resolve());
    expect(app.cursor("画面 a")).toBe(line);
  },
);

it("渡したキーの操作が 1 秒たっても終わらないと、残りのキーは捨てられ、その後のキーはフォーカスのある場所に届く", async () => {
  const response = deferred();
  const app = await mountWaitingKey(() => response.promise, { key: "3" });
  app.clock.now = 6000;
  app.press(lastLine);
  await act(async () => response.resolve());
  expect(app.cursor("画面 a")).toBe("a5");
});

it("渡したキーの操作が終わる前に画面の移動が始まると、残りのキーは操作を待たずに次の画面の準備が済んだ後に渡る", async () => {
  const app = await mountWaitingKey((app) => {
    void app.controller.navigate(tail("c"));
    return new Promise(() => {});
  });
  await app.finish(tail("c"));
  expect([app.route(), app.cursor("画面 c")]).toEqual([tail("c"), "c5"]);
});

it("画面の移動の前に渡したキーの操作が後から終わっても、次の画面で渡したキーの操作を待たずに残りのキーを渡すことはない", async () => {
  const responses = [deferred(), deferred()];
  let calls = 0;
  const app = await mountWaitingKey(
    (app) => {
      calls += 1;
      if (calls === 1) void app.controller.navigate(tail("c"));
      return responses[calls - 1].promise;
    },
    { key: "X" },
  );
  app.press(lastLine);
  await app.finish(tail("c"));
  await act(async () => responses[0].resolve());
  const beforeResponse = app.cursor("画面 c");
  await act(async () => responses[1].resolve());
  expect([beforeResponse, app.cursor("画面 c")]).toEqual(["c1", "c5"]);
});

it("渡したキーの操作が 1 秒たっても終わらないまま画面の移動を始めると、残りのキーは捨てられ、次の画面で働かない", async () => {
  const response = deferred();
  const app = await mountWaitingKey(async (app) => {
    await response.promise;
    void app.controller.navigate(tail("c"));
  });
  app.clock.now = 6000;
  await act(async () => response.resolve());
  await app.finish(tail("c"));
  expect([app.route(), app.cursor("画面 c")]).toEqual([tail("c"), "c1"]);
});

it("画面の移動を始めてから 1 秒たった後に次の画面の移動が始まると、溜めたキーは捨てられ、次の画面で働かない", async () => {
  const app = await mount(tail("a"));
  await app.visit(tail("b"), 1);
  app.press(ctrlO);
  app.press(lastLine);
  app.clock.now = 1000;
  act(() => void app.controller.navigate(tail("c")));
  await app.finish(tail("c"));
  expect([app.route(), app.cursor("画面 c")]).toEqual([tail("c"), "c1"]);
});

it("移った先の会話の一覧が読み込み中の行を出すあいだに押したキーは、読み込み中の行に届かずに溜まり、一覧の行が入った後に渡る", async () => {
  const projects = deferred();
  const fetcher: typeof fetch = async (input) => {
    if (input === "/api/projects") {
      await projects.promise;
      return Response.json({ projects: [{ id: "p1", name: "予約" }] });
    }
    return Response.json({
      conversations: [3, 2, 1].map((number) => ({
        id: `c${number}`,
        title: `相談 ${number}`,
        runState: "idle",
        closedAt: null,
        lastActivityAt: number,
        threads: [],
      })),
      issueThreads: [],
    });
  };
  const app: App = await mount(tail("a"), {
    content: (name) =>
      name === "b" ? (
        <ConversationList
          api={createLifecycleApi(fetcher)}
          conversations={createConversationApi(fetcher)}
          controller={app.controller}
          subscribe={() => () => {}}
          clock={{ now: () => 0, schedule: () => () => {} }}
        />
      ) : undefined,
  });
  act(() => void app.controller.navigate(tail("b")));
  await app.finish(tail("b"));
  app.press(lastLine);
  await act(async () => projects.resolve());
  const list = within(screen.getByRole("region", { name: "会話とスレッドの一覧" })).getByRole(
    "listbox",
  );
  await waitFor(() =>
    expect(cursorText(list)).toBe(
      "閉じた会話は、開くと読めます。続きを書いて送ると再開し、一覧に戻ります。",
    ),
  );
});

it("ツリーにフォーカスがあるあいだに画面を移ると、ツリーが一覧を読み込み中でも、キーはツリーに届き、溜まらない", async () => {
  const app = await mount(tail("a"), { tree: { ready: false } });
  const tree = within(screen.getByRole("region", { name: "ツリー" })).getByRole("listbox");
  act(() => tree.focus());
  act(() => void app.controller.navigate(tail("b")));
  fireEvent.keyDown(tree, { key: "j" });
  expect(cursorText(tree)).toBe("t2");
});

it("機能が始めた溜めるあいだに押したキーは、フォーカスのある場所に届かずに溜まり、1 秒たっても捨てられず、渡すと押した順に渡る", async () => {
  const app = await mount(tail("a"));
  const hold = app.controller.holdKeys(() => {});
  app.press({ key: "2" });
  app.press(lastLine);
  app.clock.now = 5000;
  expect(app.cursor("画面 a")).toBe("a1");
  await act(async () => hold.end(true));
  await waitFor(() => expect(app.cursor("画面 a")).toBe("a2"));
});

it.each([
  { label: "Esc", init: { key: "Escape" } },
  { label: "Ctrl+[", init: { key: "[", ctrlKey: true } },
])(
  "機能が始めた溜めるあいだの $label は溜めずに始めた機能へ渡り、捨てて終えると溜めたキーは渡らず、その後のキーはフォーカスのある場所に届く",
  async ({ init }) => {
    const app = await mount(tail("a"));
    let escaped = 0;
    const hold = app.controller.holdKeys(() => (escaped += 1));
    app.press(lastLine);
    app.press(init);
    await act(async () => hold.end(false));
    app.press({ key: "2" });
    app.press(lastLine);
    await act(async () => {});
    expect({ escaped, cursor: app.cursor("画面 a") }).toEqual({ escaped: 1, cursor: "a2" });
  },
);

it("溜めたキーを渡している途中に、渡したキーで新しい溜めるあいだが始まると、まだ渡していないキーは新しいあいだに引き継がれる", async () => {
  const app = await mount(tail("a"), {
    keymap: [{ keys: "X", context: "normal", to: { action: "test.hold" } }],
  });
  const holds: { end(deliver: boolean): void }[] = [];
  act(() => {
    app.controller.actions.register({
      name: "test.hold",
      label: "溜める",
      group: "そのほか",
      where: "会話",
      run: () => {
        holds.push(app.controller.holdKeys(() => {}));
      },
    });
  });
  holds.push(app.controller.holdKeys(() => {}));
  app.press({ key: "X" });
  app.press({ key: "2" });
  app.press(lastLine);
  await act(async () => holds[0]!.end(true));
  await waitFor(() => expect(holds).toHaveLength(2));
  app.clock.now = 5000;
  await act(async () => {});
  expect(app.cursor("画面 a")).toBe("a1");
  await act(async () => holds[1]!.end(true));
  await waitFor(() => expect(app.cursor("画面 a")).toBe("a2"));
});

it("機能が始めた溜めるあいだにポインターで押すと、溜めたキーは捨てられ、溜めるあいだは続く", async () => {
  const app = await mount(tail("a"));
  const hold = app.controller.holdKeys(() => {});
  app.press({ key: "3" });
  fireEvent.pointerDown(document.body);
  app.press(lastLine);
  expect(app.cursor("画面 a")).toBe("a1");
  await act(async () => hold.end(true));
  await waitFor(() => expect(app.cursor("画面 a")).toBe("a5"));
});

it("会話の確認が先に済んでも、所属の確認が済むまでキーを渡さない", async () => {
  const app = await mount(tail("a"));
  const closing = app.controller.holdKeys(() => {});
  const membership = app.controller.holdKeys();
  app.press(lastLine);
  await act(async () => closing.end(true));
  expect(app.cursor("画面 a")).toBe("a1");
  await act(async () => membership.end(true));
  await waitFor(() => expect(app.cursor("画面 a")).toBe("a5"));
});
