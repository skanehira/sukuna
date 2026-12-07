import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { App, type ScreenLoader } from "../../App";
import { BufferController } from "../../buffer/controller";
import { createConversationApi } from "../../lib/conversation/api";
import { createConversationWorkspace } from "../../lib/conversation/workspace";
import type { FilesApi } from "../../lib/files/api";
import type { RealtimeSocket } from "../../lib/realtime";
import { parseRoute } from "../../lib/routes";
import { createStockApi } from "../../lib/stock/api";
import { createNavigation } from "../../shell/navigation";
import { ItemWindow } from "../../items/ItemWindow";
import { lineView } from "../../items/item-window.test-support";

const unused = async () => {
  throw new Error("会話の範囲の API は使わない");
};
const conversationFiles: FilesApi = {
  list: unused,
  content: unused,
  search: unused,
  changes: unused,
  threads: unused,
};

const closers: (() => void)[] = [];
afterEach(() => {
  cleanup();
  closers.splice(0).forEach((close) => close());
});

function mount(initial: string, overrides: Partial<FilesApi> = {}) {
  const history: string[] = [initial];
  const navigation = createNavigation(parseRoute(initial), () => {});
  const controller = new BufferController({
    url: initial,
    navigate: (url, entry?: string) => {
      history.push(url);
      navigation.open({ ...parseRoute(url), entry });
    },
  });
  const socket: RealtimeSocket = {
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send: () => {},
    close: () => {},
  };
  let readme = "# 設計\n";
  const projectFiles: FilesApi = {
    list: vi.fn(async () => ({
      files: ["README.md", "docs/DESIGN.md"],
      changed: ["README.md"],
      truncated: false,
    })),
    content: vi.fn<FilesApi["content"]>(async (_id, path) => ({
      path,
      kind: "text",
      size: 9,
      content: path === "README.md" ? readme : "一行目\n二行目\n",
    })),
    search: vi.fn(async (_id, mode, query) =>
      mode === "content"
        ? {
            mode,
            query,
            matches: [{ path: "docs/DESIGN.md", line: 2, col: 1, text: "二行目" }],
            timedOut: false,
            truncated: false,
          }
        : { mode, query, matches: [], truncated: false },
    ),
    changes: unused,
    threads: unused,
    ...overrides,
  };
  const fail = async () =>
    Response.json({ error: { code: "not_found", message: "無い" } }, { status: 404 });
  const workspace = createConversationWorkspace(
    createConversationApi(fail),
    controller,
    {
      clientId: "tab",
      id: () => "entry",
      now: () => 1,
      schedule: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
    },
    () => socket,
    { files: conversationFiles, projectFiles, stock: createStockApi(fail) },
  );
  const stop = workspace.start();
  socket.onopen?.();
  const loadScreen: ScreenLoader = async (route) =>
    route.view || (route.kind !== "project" && route.kind !== "home")
      ? workspace.loadScreen(route)
      : {
          kind: "ready",
          title: route.kind === "home" ? "一覧" : "プロジェクト",
          content: (
            <ItemWindow
              side="main"
              viewName={route.kind === "home" ? "inbox" : "project"}
              lines={[{ kind: "note", text: "ボード" }]}
              onReady={() => {}}
            />
          ),
        };
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <App
        controller={controller}
        navigation={navigation}
        loadScreen={loadScreen}
        renderRight={workspace.renderRight}
      />
    </SWRConfig>,
  );
  closers.push(stop);
  return {
    controller,
    projectFiles,
    url: () => history.at(-1)!,
    changeReadme: (text: string) => {
      readme = text;
    },
  };
}

function key(view: EditorView, ...keys: string[]) {
  for (const key of keys)
    act(() => {
      fireEvent.keyDown(view.contentDOM, { key });
    });
}
async function buffer(title: string | RegExp, text: string) {
  const region = await screen.findByRole("region", { name: title });
  return waitFor(() => {
    expect(region.querySelector('.cm-editor, [role="listbox"]')).not.toBeNull();
    const view = lineView(region);
    expect(view.state.doc.toString()).toContain(text);
    return view;
  });
}
function select(view: EditorView, text: string) {
  const line = Array.from({ length: view.state.doc.lines }, (_, i) =>
    view.state.doc.line(i + 1),
  ).find((line) => line.text.includes(text))!;
  act(() => view.dispatch({ selection: { anchor: line.from } }));
}
function caret(view: EditorView) {
  const { head } = view.state.selection.main;
  const line = view.state.doc.lineAt(head);
  return { line: line.number, column: head - line.from };
}

test("（US-066）プロジェクトの画面で開いたファイルツリーには、AI が変えた箇所のメニューの行と `●` の印が出ない", async () => {
  mount("/projects/p1");
  key(await buffer("プロジェクト", "ボード"), " ", "e");

  const tree = await buffer("ファイル", "README.md");

  expect({
    lines: tree.state.doc.toString(),
    marks: [...tree.dom.querySelectorAll(".item-mark")].map((mark) => mark.textContent),
  }).toEqual({ lines: "▸ docs\n  README.md", marks: ["", ""] });
});

test("（US-066）プロジェクトの画面から開いたファイルでは、質問と指示のキーが Space の候補に出ず、押しても何も起きない", async () => {
  const app = mount("/projects/p1/file?path=docs%2FDESIGN.md&line=1");
  const file = await buffer(/docs\/DESIGN.md.*読み取り専用/, "一行目");

  key(file, " ");
  const choices = await screen.findByRole("generic", { name: "続けて押せるキー" });
  const keys = [...choices.querySelectorAll(".text-ink")].map((entry) => entry.textContent);
  key(file, "q");

  expect({
    e: keys.includes("e"),
    q: keys.includes("q"),
    c: keys.includes("c"),
    notice: app.controller.snapshot().notice,
    prompt: app.controller.snapshot().prompt,
  }).toEqual({ e: true, q: false, c: false, notice: null, prompt: null });
});

test("（US-066）会話もプロジェクトも開いていない画面でファイルツリーを開こうとすると、「会話かプロジェクトを開いてから使えます」が出る", async () => {
  const app = mount("/");
  key(await buffer("一覧", "ボード"), " ", "e");

  expect({
    notice: app.controller.snapshot().notice,
    right: app.controller.right.current,
  }).toEqual({
    notice: { message: "会話かプロジェクトを開いてから使えます", kind: "error" },
    right: null,
  });
});

test("会話もプロジェクトも開いていない画面で中身を検索しようとすると、「会話かプロジェクトを開いてから検索してください」が出る", async () => {
  const app = mount("/");
  await buffer("一覧", "ボード");

  await act(async () => app.controller.commands.get("rg")!.run(["語"], "語"));

  expect(app.controller.snapshot().notice).toEqual({
    message: "会話かプロジェクトを開いてから検索してください",
    kind: "error",
  });
});

test("プロジェクトの画面で中身を検索すると、プロジェクトの範囲の結果の画面に並び、行を選ぶとその行の桁へ移る", async () => {
  const app = mount("/projects/p1");
  await buffer("プロジェクト", "ボード");

  await act(async () => app.controller.commands.get("rg")!.run(["二行目"], "二行目"));
  const results = await buffer("ファイルの中身を検索", "docs/DESIGN.md:2:  二行目");
  select(results, "docs/DESIGN.md:2:");
  key(results, "Enter");
  const file = await buffer(/docs\/DESIGN.md.*読み取り専用/, "二行目");

  expect({
    urls: [app.url()],
    searched: vi
      .mocked(app.projectFiles.search)
      .mock.calls.map(([id, mode, query]) => [id, mode, query]),
    caret: caret(file),
  }).toEqual({
    urls: ["/projects/p1/file?path=docs%2FDESIGN.md&line=2"],
    searched: [["p1", "content", "二行目"]],
    caret: { line: 2, column: 1 },
  });
});

test("プロジェクトの範囲のファイルは、:e で中身を読み直す", async () => {
  const app = mount("/projects/p1/file?path=README.md&line=1");
  await buffer(/README.md.*読み取り専用/, "設計");
  app.changeReadme("# 新しい設計\n");

  await act(async () => app.controller.commands.get("e")!.run([], ""));

  await buffer(/README.md.*読み取り専用/, "新しい設計");
});

test("プロジェクトの範囲の Markdown の相対パスの画像は、そのファイルのフォルダからプロジェクトの API で読む", async () => {
  mount("/projects/p1/file?path=docs%2FREADME.md&line=1", {
    content: async (_id, path) => ({
      path,
      kind: "text",
      size: 20,
      content: "![図](images/a.png)\n次の行",
    }),
  });
  const file = await buffer(/docs\/README.md.*読み取り専用/, "次の行");

  const sources = await waitFor(() => {
    const images = [...file.contentDOM.querySelectorAll(".cm-md-images img")];
    expect(images).toHaveLength(1);
    return images.map((image) => image.getAttribute("src"));
  });

  expect(sources).toEqual(["/api/projects/p1/files/image?path=docs%2Fimages%2Fa.png"]);
});
