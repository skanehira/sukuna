import { findConflicts } from "../../buffer/keymap/conflicts";
import { helpLines } from "../../buffer/help-lines";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { expect, it, vi } from "vite-plus/test";
import type { StockItem, StockSendResponse, Thread } from "../../../shared/stock";
import type { ServerMessage } from "../../../shared/ws";
import { Buffer } from "../../buffer/Buffer";
import { Frame } from "../../buffer/Frame";
import { Layout } from "../../buffer/Layout";
import { BufferController } from "../../buffer/controller";
import type { LineInfo } from "../../buffer/line";
import { ConversationApiError, createConversationApi } from "../../lib/conversation/api";
import { ConversationCompletion } from "../../lib/conversation/completion";
import type { Event, Snapshot } from "../../lib/conversation/types";
import { markdownPreview } from "../../lib/files/markdown-decorations";
import type { StockApi } from "../../lib/stock/api";
import { conversationSource, fileSource } from "../../lib/stock/quote";
import { createStockWorkspace } from "../../lib/stock/workspace";
import { deferred } from "../../deferred.test-support";
import { cursorText, itemWindow, lineView } from "../../items/item-window.test-support";

const conversationLines: LineInfo[] = [
  { kind: "text", text: "abcd", seq: 1, seqLine: 0 },
  { kind: "text", text: "xyzt", seq: 1, seqLine: 1 },
  { kind: "separator", text: "ここから未読" },
];
const fileLines: LineInfo[] = [{ kind: "code", text: "# **見出し**" }];

async function fixture(
  lines = conversationLines,
  view = "conversation",
  initial: StockItem[] = [],
  conversations = createConversationApi(async () => new Response(null, { status: 404 })),
  threads: Thread[] = [],
  lookup?: (id: string) => { id: string; title: string; issueId: null } | undefined,
) {
  let items = initial;
  const callbacks = new Set<(message?: ServerMessage) => void>();
  const file = view !== "conversation";
  const openFile = vi.fn<() => void>();
  const api = {
    list: vi.fn(async () => items.filter((item) => item.state !== "cancelled")),
    threads: vi.fn(async () => threads),
    add: vi.fn<StockApi["add"]>(async (conversationId, body) => {
      const item: StockItem = {
        ...body,
        id: "a",
        conversationId,
        state: "stocked",
        stale: false,
        sentAt: null,
        sentSeq: null,
        thread: null,
        githubCommentUrl: null,
      };
      items = [item];
      return item;
    }),
    edit: vi.fn<StockApi["edit"]>(async (id, text) => {
      const edited = { ...items.find((item) => item.id === id)!, text };
      items = [edited];
      return edited;
    }),
    cancel: vi.fn<StockApi["cancel"]>(async (id) => {
      const cancelled = { ...items.find((item) => item.id === id)!, state: "cancelled" as const };
      items = [cancelled];
      return cancelled;
    }),
    restore: vi.fn<StockApi["restore"]>(async (id) => {
      const restored = { ...items.find((item) => item.id === id)!, state: "stocked" as const };
      items = [restored];
      return restored;
    }),
    send: vi.fn<StockApi["send"]>(async () => ({
      instructions: { count: 0, delivery: null },
      questions: [],
    })),
    propose: vi.fn<StockApi["propose"]>(async () => null),
    close: vi.fn(async () => ({ id: "thread", closedAt: 100 })),
    finish: vi.fn(async () => ({ item: items[0], thread: { id: "thread", closedAt: 100 } })),
  } satisfies StockApi;
  const controller = new BufferController({
    url: file ? "/conversations/c/file?path=readme.md&line=1" : "/conversations/c",
  });
  const env = { clientId: "test", id: () => "entry", now: () => 0, schedule: () => () => {} };
  const workspace = createStockWorkspace({
    api,
    controller,
    conversations,
    env,
    completion: new ConversationCompletion(conversations, env),
    subscribe: (_topic, callback) => {
      callbacks.add(callback);
      return () => {
        callbacks.delete(callback);
      };
    },
    subscribeThread: (session, reload) => {
      const receive = (message?: ServerMessage) => {
        if (!message || message.type === "resync") reload();
        else session.receive(message);
      };
      callbacks.add(receive);
      return () => {
        callbacks.delete(receive);
      };
    },
    openFile,
    queuedId: () => undefined,
    lookup,
  });
  const stop = workspace.start();
  workspace.enter({ id: "c", title: "予約の会話", issueId: null, cwd: "/tmp/shop" });
  const store = workspace.session("c");
  const frame = render(
    <Layout
      controller={controller}
      renderRight={(view) => workspace.right(view)}
      main={
        <Frame side="main" title="本文">
          <Buffer
            side="main"
            viewName={view}
            lines={lines}
            marks={store.bufferMarks(
              file ? (value) => fileSource("readme.md", value) : conversationSource,
            )}
            display={view === "markdown-file" ? markdownPreview : undefined}
            onReady={() => {}}
          />
        </Frame>
      }
    />,
  );
  await act(async () => {});
  const main = screen.getByRole("region", { name: "本文" });
  const editor = lineView(main);
  const press = async (
    ...keys: (string | { key: string; ctrlKey?: boolean; shiftKey?: boolean })[]
  ) => {
    await act(async () => {
      for (const key of keys) {
        const target = document.activeElement!;
        fireEvent.keyDown(target, typeof key === "string" ? { key } : key);
      }
    });
  };
  const submit = async (text: string) => {
    await act(async () => {
      controller.setPromptDraft(text);
      await controller.submitPrompt(text);
    });
  };
  const focus = (line: number, col: number) =>
    act(() => {
      editor.focus();
      controller.place("main", line, col);
    });
  const marks = () =>
    [...main.querySelectorAll(".cm-gutters .cm-gutterElement span")]
      .map((node) => node.textContent)
      .filter((text) => text === "!" || text === "?" || text === "›");
  return {
    api,
    controller,
    workspace,
    main,
    marks,
    press,
    submit,
    focus,
    reconnect: async () => {
      await act(async () => {
        callbacks.forEach((callback) => callback());
      });
    },
    update: async (replacement: StockItem[]) => {
      items = replacement;
      await act(async () => {
        callbacks.forEach((callback) =>
          callback({
            type: "changed",
            topic: "conversation:c",
            seq: 2,
            payload: { parts: ["stock"] },
          }),
        );
      });
    },
    close: () =>
      act(() => {
        frame.unmount();
        stop();
      }),
  };
}

const skills = [
  { name: "dev-spec", description: "設計を進める" },
  { name: "review", description: "レビューする" },
];
const workingFiles = ["README.md", "src/order/confirm.ts", "src/order/reconfirm.ts"];
function completionRoutes(id: string, path: RequestInfo | URL): Response | undefined {
  if (path === `/api/conversations/${id}/commands`)
    return Response.json({ commands: skills, loading: false });
  if (path === `/api/conversations/${id}/files`)
    return Response.json({ files: workingFiles, truncated: false, changed: [] });
}
const conversationsWithCompletion = () =>
  createConversationApi(
    async (path) => completionRoutes("c", path) ?? new Response(null, { status: 404 }),
  );
async function promptView(name: string): Promise<EditorView> {
  return EditorView.findFromDOM(await screen.findByRole("textbox", { name }))!;
}
function write(view: EditorView, text: string) {
  act(() => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: { anchor: text.length },
    });
  });
}
function completionRows(): string[] | string | null {
  const window = screen.queryByLabelText("補完の候補");
  const list = window && within(window).queryByRole("listbox");
  if (!list) return window?.textContent ?? null;
  return within(list)
    .getAllByRole("option")
    .map(
      (option) =>
        `${option.getAttribute("aria-selected") === "true" ? ">" : " "}${[...option.children].map((child) => child.textContent).join(" ")}`,
    );
}
const skillRows = [">/dev-spec 設計を進める", " /review レビューする"];
const fileRows = [">README.md ", " src/order/confirm.ts ", " src/order/reconfirm.ts "];

it("（US-082）会話で行を選んで Space c で開いた「指示」の入力欄で @ に続けて名前の一部を打つと、送り先の会話の作業ディレクトリのファイルが並び、Enter で @<パス> を入れる", async () => {
  const f = await fixture(conversationLines, "conversation", [], conversationsWithCompletion());
  try {
    f.focus(0, 0);
    await f.press({ key: "V", shiftKey: true }, " ", "c");
    const input = await promptView("指示");
    write(input, "@conf");
    await waitFor(() =>
      expect(completionRows()).toEqual([">src/order/confirm.ts ", " src/order/reconfirm.ts "]),
    );
    act(() => {
      fireEvent.keyDown(input.contentDOM, { key: "Enter" });
    });
    expect(input.state.doc.toString()).toBe("@src/order/confirm.ts ");
  } finally {
    f.close();
  }
});

it("（US-046）ファイルの表示で Space q で開いた「質問」の入力欄の先頭で / を打つと、そのファイルを開いた会話のスキルが並び、Enter で /<スキルの名前> を入れる", async () => {
  const f = await fixture(fileLines, "file", [], conversationsWithCompletion());
  try {
    f.focus(0, 0);
    await f.press(" ", "q");
    const input = await promptView("質問");
    write(input, "/");
    await waitFor(() => expect(completionRows()).toEqual(skillRows));
    act(() => {
      fireEvent.keyDown(input.contentDOM, { key: "Enter" });
    });
    expect(input.state.doc.toString()).toBe("/dev-spec ");
  } finally {
    f.close();
  }
});

it("（US-046）印の行で Space c を押して開いた、ストックの指示を直す入力欄でも、/ と @ で候補のウィンドウが出る", async () => {
  const f = await fixture(
    conversationLines,
    "conversation",
    [stockSeed("a", "abcd", 0)],
    conversationsWithCompletion(),
  );
  try {
    f.focus(0, 0);
    await f.press(" ", "c");
    const input = await promptView("指示");
    write(input, "/");
    await waitFor(() => expect(completionRows()).toEqual(skillRows));
    write(input, "@");
    await waitFor(() => expect(completionRows()).toEqual(fileRows));
    expect(f.controller.snapshot().prompt?.initialText).toBe("abcd");
  } finally {
    f.close();
  }
});

it("文字の選択を会話の1行から引用して質問を入れる", async () => {
  const f = await fixture();
  try {
    f.focus(0, 1);
    await f.press("v", "l", " ", "q");
    expect(f.marks()).toEqual(["›"]);
    await f.submit("質問を保存");
    expect(f.api.add).toHaveBeenCalledWith("c", {
      kind: "question",
      text: "質問を保存",
      quote: {
        kind: "conversation",
        mode: "char",
        text: "bc",
        start: { seq: 1, line: 0, col: 1 },
        end: { seq: 1, line: 0, col: 3 },
      },
    });
    expect(f.marks()).toEqual(["?"]);
  } finally {
    f.close();
  }
});

it("矩形で二行を選ぶと両行の同じ桁を引用し、取り消しとuで印が変わる", async () => {
  const f = await fixture();
  try {
    f.focus(0, 1);
    await f.press({ key: "v", ctrlKey: true }, "2", "G", "0", "l", "l");
    await f.press(" ", "c");
    await f.submit("指示を保存");
    expect(f.api.add).toHaveBeenCalledWith("c", {
      kind: "instruction",
      text: "指示を保存",
      quote: {
        kind: "conversation",
        mode: "block",
        text: "bc\nyz",
        start: { seq: 1, line: 0, col: 1 },
        end: { seq: 1, line: 1, col: 3 },
      },
    });
    expect(f.marks()).toEqual(["!", "!"]);
    await f.press("d", "d");
    expect(f.marks()).toEqual([]);
    expect(f.api.cancel).toHaveBeenCalledWith("a");
    await f.press("u");
    expect(f.marks()).toEqual(["!", "!"]);
    expect(f.api.restore).toHaveBeenCalledWith("a");
  } finally {
    f.close();
  }
});

it("印を dd で取り消したあとに、ほかの取り消せる操作 (送った発言など) をすると、u は印を戻さない", async () => {
  const f = await fixture();
  try {
    f.focus(0, 1);
    await f.press(" ", "c");
    await f.submit("指示を保存");
    await f.press("d", "d");
    f.controller.claimUndo();

    await f.press("u");

    expect({
      cancelled: f.api.cancel.mock.calls.length,
      restored: f.api.restore.mock.calls,
    }).toEqual({ cancelled: 1, restored: [] });
  } finally {
    f.close();
  }
});

it("選ばない場合は行を引用し、印のEnterでストックへ移って編集できる", async () => {
  const f = await fixture();
  try {
    f.focus(1, 1);
    await f.press(" ", "c");
    await f.submit("直して");
    expect(f.api.add).toHaveBeenCalledWith("c", {
      kind: "instruction",
      text: "直して",
      quote: {
        kind: "conversation",
        mode: "line",
        text: "xyzt",
        start: { seq: 1, line: 1, col: 0 },
        end: { seq: 1, line: 1, col: 4 },
      },
    });
    await f.press("Enter");
    const right = await screen.findByRole("region", { name: "ストック: 予約の会話" });
    await waitFor(() =>
      expect(within(right).getByText("! 会話 直して", { exact: true })).toBeVisible(),
    );
    expect(within(right).getByText("> xyzt", { exact: true })).toBeVisible();
    expect(right.querySelectorAll(".cm-editor")).toHaveLength(0);
    await f.press("c", "c");
    expect(f.controller.snapshot().prompt?.initialText).toBe("直して");
    await f.submit("追記して");
    expect(f.api.edit).toHaveBeenCalledWith("a", "追記して");
  } finally {
    f.close();
  }
});

it("装飾を表示したMarkdownの選択がソースの位置になり、配信後は古い印だけ消える", async () => {
  const f = await fixture(fileLines, "markdown-file");
  try {
    f.focus(0, 4);
    await f.press("v", "l", "l", " ", "q");
    await f.submit("見出しの質問");
    const quote = {
      kind: "file",
      mode: "char",
      path: "readme.md",
      text: "見出し",
      start: { line: 1, col: 4 },
      end: { line: 1, col: 7 },
    } as const;
    expect(f.api.add).toHaveBeenCalledWith("c", { kind: "question", text: "見出しの質問", quote });
    expect(f.marks()).toEqual(["?"]);
    await f.update([
      {
        id: "a",
        conversationId: "c",
        kind: "question",
        text: "見出しの質問",
        quote,
        state: "stocked",
        stale: true,
        sentAt: null,
        sentSeq: null,
        thread: null,
        githubCommentUrl: null,
      },
    ]);
    expect(f.marks()).toEqual([]);
    await f.press(" ", "l");
    const right = await screen.findByRole("region", { name: "ストック: 予約の会話" });
    expect(
      within(right).getByText("箇所が古くなっています (保存した引用の文を出しています)", {
        exact: true,
      }),
    ).toBeVisible();
  } finally {
    f.close();
  }
});

it("普通のファイルで指示を書けて、会話の区切りでは理由を知らせる", async () => {
  const file = await fixture([{ kind: "code", text: "return value" }], "file");
  try {
    file.focus(0, 3);
    await file.press(" ", "c");
    await file.submit("戻り値を変える");
    expect(file.api.add).toHaveBeenCalledWith("c", {
      kind: "instruction",
      text: "戻り値を変える",
      quote: {
        kind: "file",
        mode: "line",
        path: "readme.md",
        text: "return value",
        start: { line: 1, col: 0 },
        end: { line: 1, col: 12 },
      },
    });
    expect(file.marks()).toEqual(["!"]);
  } finally {
    file.close();
  }

  const conversation = await fixture([
    { kind: "separator", text: "ここから未読", seq: 1, seqLine: 0 },
  ]);
  try {
    conversation.focus(0, 0);
    await conversation.press(" ", "q");
    expect(conversation.controller.snapshot().notice?.message).toBe(
      "この行には質問と指示を付けられません",
    );
  } finally {
    conversation.close();
  }
});

it("Vで選んだ二行は最後の行の行末まで指示に入れる", async () => {
  const f = await fixture();
  try {
    f.focus(0, 2);
    await f.press({ key: "V", shiftKey: true }, "2", "G", " ", "c");
    await f.submit("二行を保存");
    expect(f.api.add).toHaveBeenCalledWith("c", {
      kind: "instruction",
      text: "二行を保存",
      quote: {
        kind: "conversation",
        mode: "line",
        text: "abcd\nxyzt",
        start: { seq: 1, line: 0, col: 0 },
        end: { seq: 1, line: 1, col: 4 },
      },
    });
  } finally {
    f.close();
  }
});

const stockSeed = (id: string, text: string, start: number, end = start): StockItem => ({
  id,
  conversationId: "c",
  kind: "instruction",
  text,
  state: "stocked",
  stale: false,
  sentAt: null,
  sentSeq: null,
  thread: null,
  githubCommentUrl: null,
  quote: {
    kind: "conversation",
    mode: "line",
    text,
    start: { seq: 1, line: start, col: 0 },
    end: { seq: 1, line: end, col: 4 },
  },
});

async function openStockForSend() {
  const instruction = stockSeed("i", "残す指示", 1);
  const f = await fixture(conversationLines, "conversation", [
    { ...stockSeed("q", "質問", 0), kind: "question" },
    instruction,
  ]);
  const sending = deferred<StockSendResponse>();
  f.api.send.mockReturnValueOnce(sending.promise);
  f.focus(0, 0);
  await f.press(" ", "l");
  const requests = () => f.api.send.mock.calls.map(([, body]) => body.kinds);
  return { f, instruction, sending, requests };
}

it("ストックの質問を送信中に 3 番を Enter で選んでも、完了後の Enter はカーソルの質問だけを送る", async () => {
  const { f, instruction, sending, requests } = await openStockForSend();
  try {
    await f.press("2", "Enter");
    await f.press("3", "Enter");
    await f.update([instruction]);
    await act(async () =>
      sending.resolve({
        instructions: { count: 0, delivery: null },
        questions: [{ stockId: "q", ok: true, threadId: "t" }],
      }),
    );
    expect(cursorText(itemWindow())).toBe("2  質問だけ送る (0 件)");
    await f.press("Enter");
    expect(requests()).toEqual(["questions", "questions"]);
  } finally {
    f.close();
  }
});

it("ストックの送信キーで送信中は番号でも別の送信キーでも重ねず、失敗後は送り直せる", async () => {
  const { f, sending, requests } = await openStockForSend();
  try {
    await f.press(" ", "s", "q");
    await f.press("3", "Enter");
    await f.press(" ", "s", "a");
    expect(requests()).toEqual(["questions"]);
    await act(async () => sending.reject(new Error("送信できませんでした")));
    expect(f.controller.snapshot().notice?.message).toBe("送信できませんでした");
    await f.press(" ", "s", "c");
    expect(requests()).toEqual(["questions", "instructions"]);
  } finally {
    f.close();
  }
});

async function openThread(
  events: Event[],
  {
    draft = null,
    saved = [],
    closedAt = 100,
    others = [],
    runState = "idle",
  }: {
    draft?: Snapshot["draft"];
    saved?: unknown[];
    closedAt?: number | null;
    runState?: "idle" | "working";
    others?: { id: string; title: string; events: Event[] }[];
  } = {},
) {
  const title = "期限についての質問";
  const threads = [{ id: "thread", title, events }, ...others];
  const snapshot = (id: string, title: string) =>
    ({
      conversation: {
        id,
        projectId: "p",
        projectName: "予約管理",
        kind: "thread",
        issueId: null,
        provider: "claude",
        parentConversationId: "c",
        title,
        cwd: "/tmp/shop",
        worktree: null,
        runState,
        stopReason: null,
        resetsAt: null,
        lastSeq: 0,
        lastReadSeq: 0,
        lastPosition: null,
        closedAt,
      },
      draft,
      queue: [],
      pendingAnswers: null,
      pendingPermission: null,
      backgroundWait: null,
    }) satisfies Snapshot;
  const stopped: string[] = [];
  const conversations = createConversationApi(async (path, init) => {
    if (path === "/api/conversations/thread/stop" && init?.method === "POST") {
      stopped.push("thread");
      return Response.json({ runState: "stopped" }, { status: 202 });
    }
    if (path === "/api/conversations/thread/draft" && init?.method === "PUT") {
      const body = JSON.parse(init.body as string) as { text: string; images: string[] };
      saved.push(body);
      return Response.json({
        applied: true,
        draft: { text: body.text, images: body.images, updatedAt: 2, updatedBy: "test" },
      });
    }
    const completion = completionRoutes("thread", path);
    if (completion) return completion;
    for (const thread of threads) {
      if (path === `/api/conversations/${thread.id}`)
        return Response.json(snapshot(thread.id, thread.title));
      if (typeof path === "string" && path.startsWith(`/api/conversations/${thread.id}/events?`))
        return Response.json({
          events: thread.events,
          lastSeq: thread.events.length,
          hasMore: false,
        });
    }
    return new Response(null, { status: 404 });
  });
  const question = stockSeed("question", "abcd", 0);
  const f = await fixture(
    conversationLines,
    "conversation",
    [
      {
        ...question,
        kind: "question",
        state: "sent",
        sentAt: 1,
        thread: { id: "thread", title, runState: "idle", closed: closedAt !== null },
      },
    ],
    conversations,
    others.length
      ? threads.map((thread) => ({
          id: thread.id,
          title: thread.title,
          stockId: question.id,
          quote: question.quote,
          runState: "idle",
          closedAt,
          lastActivityAt: null,
        }))
      : [],
  );
  try {
    await waitFor(() =>
      expect(
        within(f.main).getByText(closedAt === null ? "»" : "✓", { exact: true }),
      ).toBeVisible(),
    );
    f.focus(0, 0);
    await f.press("Enter");
    return {
      f,
      stopped,
      thread: await screen.findByRole("region", { name: `スレッド: ${title}` }),
    };
  } catch (error) {
    f.close();
    throw error;
  }
}

it("終えたスレッドの ✓ の行で Enter を押すと、右にそのスレッドが開く", async () => {
  const { f, thread } = await openThread([]);
  try {
    expect(await within(thread).findByText(/再開する/)).toBeVisible();
  } finally {
    f.close();
  }
});

it("（US-014）右に開いたスレッドでもツールの結果の画像を並びに出す", async () => {
  const { f, thread } = await openThread([
    {
      seq: 1,
      createdAt: 0,
      type: "tool_use",
      payload: { tool_use_id: "t", name: "take_screenshot", input: {}, parent_tool_use_id: null },
    },
    {
      seq: 2,
      createdAt: 0,
      type: "tool_result",
      payload: {
        tool_use_id: "t",
        is_error: false,
        content: "Took a screenshot.",
        truncated: false,
        bytes: 18,
        images: [{ id: "01J0000000000000000000000A", media_type: "image/png" }],
      },
    },
  ]);
  try {
    await within(thread).findByText("▸ ツールの実行を表示 (1 件)", { exact: false });
    await pressOn(f, thread, "▸ ツールの実行を表示 (1 件)", "Enter");
    await within(thread).findByText("▸ 結果を表示 (1 行・画像 1 件)", { exact: false });
    expect(within(thread).queryByRole("img", { name: "画像 1 / 1" })).toBeNull();
    await pressOn(f, thread, "  ▸ 結果を表示 (1 行・画像 1 件)", "Enter");
    expect(await within(thread).findByRole("img", { name: "画像 1 / 1" })).toHaveAttribute(
      "src",
      "/api/conversations/thread/images/01J0000000000000000000000A",
    );
  } finally {
    f.close();
  }
});

async function pressOn(
  f: Awaited<ReturnType<typeof fixture>>,
  region: HTMLElement,
  text: string,
  key: string,
) {
  const view = lineView(region);
  const line = Array.from({ length: view.state.doc.lines }, (_, index) =>
    view.state.doc.line(index + 1),
  ).find((line) => line.text === text || line.text.split("  ")[1] === text);
  expect(line).toBeDefined();
  act(() => {
    view.focus();
    view.dispatch({ selection: { anchor: line!.from } });
  });
  await f.press(key);
}
function toolLines(region: HTMLElement) {
  const lines = lineView(region).state.doc.toString().split("\n");
  const from = lines.findIndex((line) => /^[▸▾] ツールの実行/.test(line)) - 1;
  return lines.slice(
    from,
    lines.findIndex(
      (line, index) => index > from + 1 && !line.startsWith(" ") && !line.startsWith("●"),
    ),
  );
}

it("（US-014）右に開いたストックのスレッドで、要約の行の Enter で結果を開閉でき、つなぎ直しでは開いたまま残り、閉じて開き直すと畳まれる", async () => {
  const { f, thread } = await openThread([
    {
      seq: 1,
      createdAt: 0,
      type: "tool_use",
      payload: {
        tool_use_id: "t",
        name: "Bash",
        input: { command: "ls" },
        parent_tool_use_id: null,
      },
    },
    {
      seq: 2,
      createdAt: 0,
      type: "tool_result",
      payload: {
        tool_use_id: "t",
        is_error: false,
        content: "a.ts\n\nb.ts",
        truncated: false,
        bytes: 0,
      },
    },
  ]);
  const opened = [
    "AI",
    "▾ ツールの実行を隠す (1 件)",
    "● Bash(ls)",
    "  ▾ 結果を隠す (2 行)",
    "  ⎿  a.ts",
    "     b.ts",
  ];
  try {
    await within(thread).findByText("▸ ツールの実行を表示 (1 件)", { exact: false });
    expect(toolLines(thread)).toEqual(["AI", "▸ ツールの実行を表示 (1 件)"]);
    await pressOn(f, thread, "▸ ツールの実行を表示 (1 件)", "Enter");
    await waitFor(() =>
      expect(toolLines(thread)).toEqual([
        "AI",
        "▾ ツールの実行を隠す (1 件)",
        "● Bash(ls)",
        "  ▸ 結果を表示 (2 行)",
      ]),
    );
    await pressOn(f, thread, "  ▸ 結果を表示 (2 行)", "Enter");
    await waitFor(() => expect(toolLines(thread)).toEqual(opened));
    await f.reconnect();
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(toolLines(thread)).toEqual(opened);
    await pressOn(f, thread, "▾ ツールの実行を隠す (1 件)", "Enter");
    await waitFor(() => expect(toolLines(thread)).toEqual(["AI", "▸ ツールの実行を表示 (1 件)"]));
    await pressOn(f, thread, "▸ ツールの実行を表示 (1 件)", "Enter");
    await waitFor(() => expect(toolLines(thread)).toEqual(opened));
    await f.press("q");
    await waitFor(() => expect(screen.queryByRole("region", { name: /^スレッド:/ })).toBeNull());
    f.focus(0, 0);
    await f.press("Enter");
    const reopened = await screen.findByRole("region", { name: /^スレッド:/ });
    await within(reopened).findByText("▸ ツールの実行を表示 (1 件)", { exact: false });
    expect(toolLines(reopened)).toEqual(["AI", "▸ ツールの実行を表示 (1 件)"]);
    await pressOn(f, reopened, "▸ ツールの実行を表示 (1 件)", "Enter");
    await waitFor(() =>
      expect(toolLines(reopened)).toEqual([
        "AI",
        "▾ ツールの実行を隠す (1 件)",
        "● Bash(ls)",
        "  ▸ 結果を表示 (2 行)",
      ]),
    );
    await pressOn(f, reopened, "  ▸ 結果を表示 (2 行)", "Enter");
    await waitFor(() => expect(toolLines(reopened)).toEqual(opened));
  } finally {
    f.close();
  }
});

it("右に開いたストックのスレッドで結果を開いたまま確定事項の案を読み込んでも、結果は開いたまま残る", async () => {
  const { f, thread } = await openThread(
    [
      {
        seq: 1,
        createdAt: 0,
        type: "tool_use",
        payload: {
          tool_use_id: "t",
          name: "Bash",
          input: { command: "ls" },
          parent_tool_use_id: null,
        },
      },
      {
        seq: 2,
        createdAt: 0,
        type: "tool_result",
        payload: { tool_use_id: "t", is_error: false, content: "a.ts", truncated: false, bytes: 0 },
      },
      {
        seq: 3,
        createdAt: 0,
        type: "user_message",
        payload: { text: "まとめて", images: [], origin: "finish_proposal" },
      },
      {
        seq: 4,
        createdAt: 0,
        type: "assistant_text",
        payload: { text: "期限は 30 分", parent_tool_use_id: null },
      },
      {
        seq: 5,
        createdAt: 0,
        type: "turn_end",
        payload: {
          subtype: "success",
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          cost_usd: 0,
          duration_ms: 0,
          permission_denials: 0,
        },
      },
    ],
    { closedAt: null },
  );
  try {
    await openBashResult(f, thread);
    await pressOn(f, thread, "確定事項をまとめて終える", "Enter");
    expect(
      await screen.findByText("記録 3 の確定事項の案「期限は 30 分」を開きますか?", {
        exact: false,
      }),
    ).toBeVisible();
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(toolLines(thread)).toEqual(openedBash);
  } finally {
    f.close();
  }
});

const proposalEvents: Event[] = [
  {
    seq: 1,
    createdAt: 0,
    type: "user_message",
    payload: { text: "まとめて", images: [], origin: "finish_proposal" },
  },
  {
    seq: 2,
    createdAt: 0,
    type: "assistant_text",
    payload: { text: "期限は 30 分", parent_tool_use_id: null },
  },
  {
    seq: 3,
    createdAt: 0,
    type: "turn_end",
    payload: {
      subtype: "success",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      cost_usd: 0,
      duration_ms: 0,
      permission_denials: 0,
    },
  },
];

it("確定事項を指示としてストックに入れてスレッドを終えると、メッセージは出さない", async () => {
  const { f, thread } = await openThread(proposalEvents, { closedAt: null });
  try {
    await waitFor(() =>
      expect(lineView(thread).state.doc.toString()).toContain("確定事項をまとめて終える"),
    );
    await pressOn(f, thread, "確定事項をまとめて終える", "Enter");
    await waitFor(() =>
      expect(f.controller.snapshot().confirmation?.text).toContain("確定事項の案「期限は 30 分」"),
    );
    act(() => {
      f.controller.answer(new KeyboardEvent("keydown", { key: "y" }));
    });
    await waitFor(() => expect(f.controller.snapshot().prompt?.label).toBe("確定事項"));
    await act(async () => {
      await f.controller.submitPrompt("期限は 30 分");
    });
    await waitFor(() => expect(f.api.finish).toHaveBeenCalledOnce());
    await act(async () => {});
    expect(f.controller.snapshot().notice).toBeNull();
  } finally {
    f.close();
  }
});

it("（US-046・US-082）スレッドの返信の入力欄では / と @ で候補のウィンドウが出て、「確定事項」の入力欄では出ない", async () => {
  const { f, thread } = await openThread(proposalEvents, { closedAt: null });
  try {
    await f.press("i");
    const reply = await promptView("返信");
    write(reply, "/");
    await waitFor(() => expect(completionRows()).toEqual(skillRows));
    write(reply, "@");
    await waitFor(() => expect(completionRows()).toEqual(fileRows));
    write(reply, "");
    await f.press("Escape", "Escape");
    await pressOn(f, thread, "確定事項をまとめて終える", "Enter");
    await waitFor(() => expect(f.controller.snapshot().confirmation).not.toBeNull());
    act(() => {
      f.controller.answer(new KeyboardEvent("keydown", { key: "y" }));
    });
    const finish = await promptView("確定事項");
    write(finish, "/");
    const afterSlash = completionRows();
    write(finish, "@");
    await act(async () => {});
    expect({ afterSlash, afterAt: completionRows() }).toEqual({ afterSlash: null, afterAt: null });
  } finally {
    f.close();
  }
});

it("確定事項の案を頼んで主のウィンドウへ移ると、案が届いたことを、そのスレッドを開き先にしたこのタブだけの通知で知らせる", async () => {
  const events: Event[] = [];
  const { f, thread } = await openThread(events, { closedAt: null });
  const notifyTab = vi.fn();
  f.controller.options.notifyTab = notifyTab;
  let accept!: (sequence: number) => void;
  f.api.propose.mockImplementationOnce(
    () =>
      new Promise<number>((resolve) => {
        accept = resolve;
      }),
  );
  try {
    await waitFor(() =>
      expect(lineView(thread).state.doc.toString()).toContain("確定事項をまとめて終える"),
    );
    await pressOn(f, thread, "確定事項をまとめて終える", "Enter");
    f.focus(0, 0);
    events.push(
      {
        seq: 1,
        createdAt: 0,
        type: "user_message",
        payload: { text: "まとめて", images: [], origin: "finish_proposal" },
      },
      {
        seq: 2,
        createdAt: 0,
        type: "assistant_text",
        payload: { text: "期限は 30 分", parent_tool_use_id: null },
      },
      {
        seq: 3,
        createdAt: 0,
        type: "turn_end",
        payload: {
          subtype: "success",
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          cost_usd: 0,
          duration_ms: 0,
          permission_denials: 0,
        },
      },
    );
    await act(async () => accept(1));
    await waitFor(() => expect(notifyTab).toHaveBeenCalled());
    expect(notifyTab.mock.calls).toEqual([
      [
        "proposal",
        {
          title: "スレッド: 期限についての質問",
          body: "確定事項の案が届きました。スレッドのメニューから開けます",
          level: "info",
          url: "/conversations/c?thread=thread",
        },
      ],
    ]);
  } finally {
    f.close();
  }
});

const bashEvents: Event[] = [
  {
    seq: 1,
    createdAt: 0,
    type: "tool_use",
    payload: { tool_use_id: "t", name: "Bash", input: { command: "ls" }, parent_tool_use_id: null },
  },
  {
    seq: 2,
    createdAt: 0,
    type: "tool_result",
    payload: { tool_use_id: "t", is_error: false, content: "a.ts", truncated: false, bytes: 0 },
  },
];
const foldedBash = ["AI", "▸ ツールの実行を表示 (1 件)"];
const collapsedBash = ["AI", "▾ ツールの実行を隠す (1 件)", "● Bash(ls)", "  ▸ 結果を表示 (1 行)"];
const openedBash = [
  "AI",
  "▾ ツールの実行を隠す (1 件)",
  "● Bash(ls)",
  "  ▾ 結果を隠す (1 行)",
  "  ⎿  a.ts",
];
const firstThread = { name: "スレッド: 期限についての質問" };
async function openBashResult(f: Awaited<ReturnType<typeof fixture>>, region: HTMLElement) {
  await within(region).findByText("▸ ツールの実行を表示 (1 件)", { exact: false });
  await pressOn(f, region, "▸ ツールの実行を表示 (1 件)", "Enter");
  await within(region).findByText("● Bash(ls)", { exact: false });
  await pressOn(f, region, "  ▸ 結果を表示 (1 行)", "Enter");
  await waitFor(() => expect(toolLines(region)).toEqual(openedBash));
}
async function shownBash(name: string) {
  const region = await screen.findByRole("region", { name });
  await within(region).findByText("ツールの実行を", { exact: false });
  return toolLines(region);
}
async function reopenedBash(f: Awaited<ReturnType<typeof fixture>>, name: string) {
  expect(await shownBash(name)).toEqual(foldedBash);
  const region = await screen.findByRole("region", { name });
  await pressOn(f, region, "▸ ツールの実行を表示 (1 件)", "Enter");
  await within(region).findByText("● Bash(ls)", { exact: false });
  return toolLines(region);
}
const nextFrame = () =>
  act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

it("右に開いたストックのスレッドで結果を開き、スレッドの一覧から別のスレッドに替えて開き直すと、結果は畳まれている", async () => {
  const { f, thread } = await openThread(bashEvents, {
    others: [{ id: "other", title: "別の質問", events: [] }],
  });
  try {
    await openBashResult(f, thread);
    await f.press(" ", "r");
    const list = await screen.findByRole("region", { name: "スレッド: 予約の会話" });
    await within(list).findByText("✓ 別の質問", { exact: false });
    expect(list.querySelectorAll(".cm-editor")).toHaveLength(0);
    await pressOn(f, list, "✓ 別の質問  終了", "Enter");
    expect(await screen.findByRole("region", { name: "スレッド: 別の質問" })).toBeVisible();
    await f.press(" ", "r");
    const again = await screen.findByRole("region", { name: "スレッド: 予約の会話" });
    await within(again).findByText("✓ 期限についての質問", { exact: false });
    await pressOn(f, again, "✓ 期限についての質問  終了", "Enter");
    expect(await reopenedBash(f, firstThread.name)).toEqual(collapsedBash);
  } finally {
    f.close();
  }
});

it("右に開いたストックのスレッドで結果を開き、URL の指定と同じく別のスレッドへ直接替えてから開き直すと、結果は畳まれている", async () => {
  const { f, thread } = await openThread(bashEvents, {
    others: [{ id: "other", title: "別の質問", events: [] }],
  });
  try {
    await openBashResult(f, thread);
    await act(async () => f.controller.openRight({ view: "thread", target: "other", parent: "c" }));
    expect(await screen.findByRole("region", { name: "スレッド: 別の質問" })).toBeVisible();
    await act(async () =>
      f.controller.openRight({ view: "thread", target: "thread", parent: "c" }),
    );
    expect(await reopenedBash(f, firstThread.name)).toEqual(collapsedBash);
  } finally {
    f.close();
  }
});

it("右に開いたストックのスレッドで結果を開き、ストックの一覧を開いてから Ctrl+h でスレッドへ戻ると、結果は畳まれている", async () => {
  const { f, thread } = await openThread(bashEvents);
  try {
    await openBashResult(f, thread);
    await f.press(" ", "l");
    await waitFor(() => expect(screen.queryByRole("region", firstThread)).toBeNull());
    await f.press({ key: "h", ctrlKey: true });
    expect(await reopenedBash(f, firstThread.name)).toEqual(collapsedBash);
  } finally {
    f.close();
  }
});

it("右に開いたストックのスレッドで結果を開き、主のウィンドウが別の会話へ移って右のウィンドウが閉じたあと、戻ってスレッドを開き直すと、結果は畳まれている", async () => {
  const { f, thread } = await openThread(bashEvents);
  try {
    await openBashResult(f, thread);
    await act(async () => {
      f.controller.changeScreen("/conversations/other");
      f.controller.right.navigate("conversation", "other");
      f.controller.update({});
    });
    expect(f.controller.right.current).toBeNull();
    await act(async () => {
      f.controller.changeScreen("/conversations/c");
      f.workspace.enter({ id: "c", title: "予約の会話", issueId: null, cwd: "/tmp/shop" });
    });
    f.focus(0, 0);
    await f.press("Enter");
    expect(await reopenedBash(f, firstThread.name)).toEqual(collapsedBash);
  } finally {
    f.close();
  }
});

it("右にストックのスレッドを出したまま、主のウィンドウでそのスレッドの印を Enter で開くと、開いた結果は配信をつなぎ直しても開いたまま残る", async () => {
  const { f, thread } = await openThread(bashEvents);
  try {
    await openBashResult(f, thread);
    f.focus(0, 0);
    await f.press("Enter");
    await f.reconnect();
    await nextFrame();
    expect(f.controller.right.current).toEqual({ view: "thread", target: "thread", parent: "c" });
    expect(await shownBash(firstThread.name)).toEqual(openedBash);
  } finally {
    f.close();
  }
});

it("右の表示をストックのスレッドのまま、ストックから出て入り直すと、開いた結果は開いたまま残る", async () => {
  const { f, thread } = await openThread(bashEvents);
  try {
    await openBashResult(f, thread);
    await act(async () => f.workspace.leave());
    expect(screen.queryByRole("region", firstThread)).toBeNull();
    await act(async () =>
      f.workspace.enter({ id: "c", title: "予約の会話", issueId: null, cwd: "/tmp/shop" }),
    );
    await nextFrame();
    expect(await shownBash(firstThread.name)).toEqual(openedBash);
  } finally {
    f.close();
  }
});

async function showScreen(f: Awaited<ReturnType<typeof fixture>>, url: string) {
  await act(async () => {
    f.controller.changeScreen(url);
    f.controller.update({});
  });
}

async function leaveAndReturn(f: Awaited<ReturnType<typeof fixture>>, url = "/conversations/c") {
  await showScreen(f, "/terminals/t");
  await showScreen(f, url);
  f.focus(0, 0);
  await f.press(" ", "l");
}

it("会話から外の画面へ移って会話へ戻ると、会話を読み込み直さなくても Space l でストックの一覧が開く", async () => {
  const f = await fixture();
  try {
    await leaveAndReturn(f);
    expect(await screen.findByRole("region", { name: "ストック: 予約の会話" })).toBeVisible();
  } finally {
    f.close();
  }
});

it("記録を消した会話へ外の画面から戻ると、Space l で会話を開くよう知らせ、ストックの一覧を開かない", async () => {
  const f = await fixture();
  try {
    act(() => f.workspace.forget("c"));
    await leaveAndReturn(f);
    expect(f.controller.snapshot().notice?.message).toBe("会話を開いてから使えます");
    expect(f.controller.right.current).toBeNull();
  } finally {
    f.close();
  }
});

it("ストックに入ったことの無い会話へ外の画面から移ると、Space l で会話を開くよう知らせる", async () => {
  const f = await fixture(undefined, undefined, undefined, undefined, undefined, (id) =>
    id === "thread" ? { id, title: "前提のスレッド", issueId: null } : undefined,
  );
  try {
    await leaveAndReturn(f, "/conversations/thread");
    expect(f.controller.snapshot().notice?.message).toBe("会話を開いてから使えます");
    expect(f.controller.right.current).toBeNull();
  } finally {
    f.close();
  }
});

const reservedConversation = (id: string) =>
  id === "c" ? { id, title: "予約の会話", issueId: null } : undefined;
const prReview = { issueId: "i", view: "issue-diff", sources: () => [] };

it("issue の画面で会話のストックに入り、会話へ戻ってから issue の画面の後片付けが走ると、会話を読み込み直さなくても Space l でストックの一覧が開く", async () => {
  const f = await fixture(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    reservedConversation,
  );
  try {
    await showScreen(f, "/issues/i");
    let cleanup = () => {};
    act(() => {
      cleanup = f.workspace.enterIssue({ id: "c", title: "予約の会話", issueId: "i" }, "i");
    });
    await showScreen(f, "/conversations/c");
    await act(async () => cleanup());
    f.focus(0, 0);
    await f.press(" ", "l");
    expect(await screen.findByRole("region", { name: "ストック: 予約の会話" })).toBeVisible();
  } finally {
    f.close();
  }
});

it("PR の差分の表示で PR の題名のストックに入り、会話へ戻ってから後片付けが走ると、Space l で会話の題名のストックの一覧が開く", async () => {
  const f = await fixture(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    reservedConversation,
  );
  try {
    await showScreen(f, "/issues/i");
    let cleanup = () => {};
    act(() => {
      cleanup = f.workspace.enterReview({ id: "c", title: "#12 の実装", issueId: "i" }, prReview);
    });
    await showScreen(f, "/conversations/c");
    await act(async () => cleanup());
    f.focus(0, 0);
    await f.press(" ", "l");
    expect(await screen.findByRole("region", { name: "ストック: 予約の会話" })).toBeVisible();
  } finally {
    f.close();
  }
});

it("PR の差分の表示で開いたストックの一覧は、会話へ戻ってから後片付けが走ると閉じる", async () => {
  const f = await fixture(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    reservedConversation,
  );
  try {
    await showScreen(f, "/issues/i");
    let cleanup = () => {};
    act(() => {
      cleanup = f.workspace.enterReview({ id: "c", title: "#12 の実装", issueId: "i" }, prReview);
    });
    f.focus(0, 0);
    await f.press(" ", "l");
    await showScreen(f, "/conversations/c");
    expect(f.controller.right.current).toEqual({ view: "stock-list", target: "c" });
    await act(async () => cleanup());
    expect(f.controller.right.current).toBeNull();
  } finally {
    f.close();
  }
});

it("右のウィンドウのスレッドの入力欄では、d がそのスレッドの書きかけの画像を外す", async () => {
  const saved: unknown[] = [];
  const { f, thread } = await openThread([], {
    draft: { text: "返信", images: ["img-a", "img-b"], updatedAt: 1, updatedBy: "other" },
    saved,
  });
  try {
    expect(thread).toBeVisible();
    await f.press("i");
    await f.press("Escape", { key: "w", ctrlKey: true }, "j");
    await f.press("d");
    await waitFor(() =>
      expect(saved).toEqual([{ text: "返信", images: ["img-a"], clientId: "test", editedAt: 2 }]),
    );
    expect(
      within(screen.getByRole("listbox", { name: "貼った画像" }))
        .getAllByRole("img")
        .map((image) => image.getAttribute("src")),
    ).toEqual(["/api/conversations/thread/images/img-a"]);
  } finally {
    f.close();
  }
});

it.each([
  {
    where: "畳んだツールの実行の中にだけある",
    stock: [stockSeed("a", "abcd", 0)],
    notice: "この画面の印は、畳んだツールの実行の中にあります",
  },
  {
    where: "畳んだツールの実行の中にも外にも無い",
    stock: [],
    notice: "この画面に質問・指示の印はありません",
  },
])("印が$whereとき、]c は止まらずに「$notice」と知らせる", async ({ stock, notice }) => {
  const summary: LineInfo = {
    kind: "tool",
    text: "▸ ツールの実行を表示 (1 件)",
    seq: 1,
    id: "tools:1",
    seqs: [1],
  };
  const f = await fixture(
    [{ kind: "text", text: "前の発言", seq: 0, seqLine: 0 }, summary],
    "conversation",
    stock,
  );
  const unregister = f.controller.registerUnfoldedLines("conversation", () => [
    { kind: "text", text: "前の発言", seq: 0, seqLine: 0 },
    summary,
    { kind: "tool", text: "abcd", seq: 1, seqLine: 0 },
  ]);
  try {
    f.focus(0, 0);
    await f.press("]", "c");
    expect(f.controller.currentLine("main")?.text).toBe("前の発言");
    expect(f.controller.snapshot().notice?.message).toBe(notice);
  } finally {
    unregister();
    f.close();
  }
});

it("非引用の行で分かれても ]c と [c は同じ件を再び数えない", async () => {
  const f = await fixture(
    [
      { kind: "text", text: "第一行", seq: 1, seqLine: 0 },
      { kind: "separator", text: "区切り" },
      { kind: "text", text: "同じ件の第二行", seq: 1, seqLine: 1 },
      { kind: "text", text: "別の件", seq: 1, seqLine: 2 },
    ],
    "conversation",
    [stockSeed("a", "第一行\n同じ件の第二行", 0, 1), stockSeed("b", "別の件", 2)],
  );
  try {
    f.focus(0, 0);
    await f.press("]", "c");
    expect(f.controller.currentLine("main")?.text).toBe("別の件");
    await f.press("[", "c");
    expect(f.controller.currentLine("main")?.text).toBe("第一行");
  } finally {
    f.close();
  }
});

it("引用品の入力欄は先頭5行と残件数を示し、未保存文を捨てると案内する", async () => {
  const f = await fixture(conversationLines, "conversation", [
    stockSeed("a", "一\n二\n三\n四\n五\n六", 0),
  ]);
  try {
    f.focus(0, 0);
    await f.press(" ", "c");
    expect(f.controller.snapshot().prompt?.quote).toEqual(["一", "二", "三", "四", "五", "六"]);
    expect(screen.getByText("…ほか 1 行", { exact: true })).toBeVisible();
    await f.press("Escape");
    expect(
      screen.getByText("Enter ストックする Esc 閉じる (書きかけは捨てる)", { exact: true }),
    ).toBeVisible();
  } finally {
    f.close();
  }
});

it("取り消し済みの新しい件をuで戻したあとも、遅い古い応答を復元対象にしない", async () => {
  const first = stockSeed("a", "先の指示", 0);
  const second = stockSeed("b", "後の指示", 1);
  const f = await fixture(conversationLines, "conversation", [first, second]);
  try {
    let resolveFirst!: (item: StockItem) => void;
    const firstResponse = new Promise<StockItem>((resolve) => {
      resolveFirst = resolve;
    });
    f.api.cancel.mockImplementationOnce(() => firstResponse);
    f.focus(0, 0);
    await f.press("d", "d");
    f.focus(1, 0);
    await f.press("d", "d");
    await f.press("u");
    expect(f.api.restore.mock.calls).toEqual([["b"]]);
    await act(async () => resolveFirst({ ...first, state: "cancelled" }));
    await f.press("u");
    expect(f.api.restore.mock.calls).toEqual([["b"]]);
  } finally {
    f.close();
  }
});

it("新しい取消しが配信された後も、応答がそろうまでuで先の別件を戻さない", async () => {
  const first = stockSeed("a", "先の指示", 0);
  const second = stockSeed("b", "後の指示", 1);
  const f = await fixture(conversationLines, "conversation", [first, second]);
  try {
    f.focus(0, 0);
    await f.press("d", "d");
    await f.update([second]);
    let resolveSecond!: (item: StockItem) => void;
    const secondResponse = new Promise<StockItem>((resolve) => {
      resolveSecond = resolve;
    });
    f.api.cancel.mockImplementationOnce(() => secondResponse);
    f.focus(1, 0);
    await f.press("d", "d");
    const cancelled = { ...second, state: "cancelled" as const };
    await f.update([cancelled]);
    await f.press("u");
    expect(f.api.restore.mock.calls).toEqual([]);
    expect(f.controller.snapshot().notice?.message).toBe(
      "取り消しの結果を確認してから u で戻せます",
    );
    await act(async () => resolveSecond(cancelled));
    await f.press("u");
    expect(f.api.restore.mock.calls).toEqual([["b"]]);
  } finally {
    f.close();
  }
});

it("応答がなく別端末で取り消された同じ件をuで戻さず、後に自タブで成功した件だけを戻す", async () => {
  const first = stockSeed("a", "先の指示", 0);
  const second = stockSeed("b", "応答を失った指示", 1);
  const f = await fixture(conversationLines, "conversation", [first, second]);
  try {
    f.focus(0, 0);
    await f.press("d", "d");
    await f.update([second]);
    f.api.cancel.mockRejectedValueOnce(new Error("応答がありません"));
    f.focus(1, 0);
    await f.press("d", "d");
    await f.update([{ ...second, state: "cancelled" }]);
    await f.press("u");
    expect(f.api.restore.mock.calls).toEqual([]);
    expect(f.controller.snapshot().notice?.message).toBe(
      "このタブで取り消したことを確認できないため、戻せません",
    );
    await f.update([second]);
    f.focus(1, 0);
    await f.press("d", "d");
    await f.press("u");
    expect(f.api.restore.mock.calls).toEqual([["b"]]);
  } finally {
    f.close();
  }
});

it("後の取り消しが409で拒否されたときは先に成功した件を戻せる", async () => {
  const first = stockSeed("a", "先の指示", 0);
  const second = stockSeed("b", "送られた指示", 1);
  const f = await fixture(conversationLines, "conversation", [first, second]);
  try {
    f.focus(0, 0);
    await f.press("d", "d");
    await f.update([second]);
    f.api.cancel.mockRejectedValueOnce(
      new ConversationApiError(409, "conflict", "この指示はすでに送っています"),
    );
    f.api.restore.mockResolvedValueOnce(first);
    f.focus(1, 0);
    await f.press("d", "d");
    expect(f.controller.snapshot().notice?.message).toBe("この指示はすでに送っています");
    await f.press("u");
    expect(f.api.restore.mock.calls).toEqual([["a"]]);
  } finally {
    f.close();
  }
});

it("作業中のスレッドの AI を止めると、止める要求を送り、メッセージは出さない", async () => {
  const { f, thread, stopped } = await openThread([], { closedAt: null, runState: "working" });
  try {
    await waitFor(() =>
      expect(lineView(thread).state.doc.toString()).toContain("このスレッドの AI を止める"),
    );
    await pressOn(f, thread, "このスレッドの AI を止める", "Enter");
    await waitFor(() => expect(stopped).toEqual(["thread"]));
    await act(async () => {});
    expect(f.controller.snapshot().notice).toBeNull();
  } finally {
    f.close();
  }
});

it("（US-077）Markdown ファイルで閉じた中を飛ばし、検索は該当する節だけ開いて原文の行を引用する", async () => {
  const source = [
    "最初",
    "<details>",
    "<summary>結果</summary>",
    "一つ目",
    "対象の行",
    "</details>",
    "続き",
    "<details>",
    "別",
    "</details>",
  ];
  const f = await fixture(
    source.map((text) => ({ kind: "code", text, cursor: true })),
    "markdown-file",
  );
  try {
    f.focus(0, 0);
    await f.press("j");
    expect(screen.getByRole("button", { name: "結果" })).toHaveAttribute("aria-expanded", "false");
    expect(f.controller.windowPosition("main")?.line).toBe(2);
    await f.press("j");
    expect(f.controller.currentLine()?.text).toBe("続き");
    await f.press("k");
    expect(f.controller.windowPosition("main")?.column).toBe(9);
    await f.press("/");
    const input = f.main.querySelector<HTMLInputElement>(".cm-vim-panel input")!;
    fireEvent.input(input, { target: { value: "対象" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    expect(screen.getByRole("button", { name: "結果" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "詳細" })).toHaveAttribute("aria-expanded", "false");
    await f.press("V", " ", "q");
    await f.submit("位置");
    expect(f.api.add).toHaveBeenCalledWith("c", {
      kind: "question",
      text: "位置",
      quote: {
        kind: "file",
        mode: "line",
        path: "readme.md",
        text: "対象の行",
        start: { line: 5, col: 0 },
        end: { line: 5, col: 4 },
      },
    });
    expect(f.marks()).toEqual(["?"]);
    fireEvent.click(screen.getByRole("button", { name: "結果" }));
    expect(f.marks()).toEqual([]);
    expect(f.controller.windowPosition("main")?.line).toBe(2);
    expect(screen.getByRole("button", { name: "結果" }).textContent).toBe("結果");
  } finally {
    f.close();
  }
});

it("開始タグと見出しに別の印があると、見出しの Enter は表示した印のストックを開く", async () => {
  const lines = ["前", "<details>", "<summary>案</summary>", "本文", "</details>"].map(
    (text, seqLine): LineInfo => ({ kind: "text", text, markdown: true, seq: 1, seqLine }),
  );
  const f = await fixture(lines, "conversation", [
    stockSeed("b", "開始行への指示", 1),
    { ...stockSeed("a", "見出しへの質問", 2), kind: "question" },
  ]);
  try {
    f.focus(2, 9);
    expect(f.marks()).toEqual(["!"]);
    await f.press("Enter");
    expect(f.controller.currentLine()?.id).toBe("b");
    await f.press("c", "c");
    expect(f.controller.snapshot().prompt?.initialText).toBe("開始行への指示");
  } finally {
    f.close();
  }
});

it("ストックの質問と指示のヘルプは送信できる表示に限り、拒否する表示でもキーの重なりを検出する", async () => {
  const f = await fixture();
  const { controller } = f;
  const rows = helpLines(controller.entries(), controller.actions, controller.commands).filter(
    (line) => ["stock.question", "stock.instruct"].includes(line.cols?.[2] ?? ""),
  );
  expect(rows.map((line) => [line.cols![2], line.cols![3]])).toEqual(
    ["stock.question", "stock.instruct"].map((name) => [
      name,
      "会話・ファイル・設計・差分・ターミナル",
    ]),
  );
  act(() => {
    controller.actions.declareHelp([
      {
        name: "subagent.only",
        label: "詳細",
        group: "そのほか",
        where: "サブエージェント",
        views: ["subagent"],
      },
      ...["files.diff-question", "files.diff-instruct"].map((name) => ({
        name,
        label: name,
        group: "そのほか" as const,
        where: "差分",
        views: ["file-changes"],
      })),
    ]);
  });
  expect(
    ["<Space>q", "<Space>c"].map((keys) =>
      findConflicts(
        controller.entries(),
        { keys, context: "normal", to: { action: "subagent.only" } },
        controller.actions,
      ).map((entry) => entry.to),
    ),
  ).toEqual([[{ action: "stock.question" }], [{ action: "stock.instruct" }]]);
  f.close();
});
