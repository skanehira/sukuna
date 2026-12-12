import { deferred } from "../../deferred.test-support";
import type { KeymapConfig } from "../../buffer/keymap/registry";
import { sameDraftReceipt } from "../../../shared/conversation/api";
import { joinDraftContent } from "../../../shared/progress/draft";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { getCM } from "@replit/codemirror-vim";
import { StrictMode } from "react";
import { SWRConfig } from "swr";
import { App } from "../../App";
import { createNavigation } from "../../shell/navigation";
import type { RealtimeSocket } from "../../lib/realtime";
import type { ClientMessage } from "../../../shared/ws";
import { BufferController } from "../../buffer/controller";
import { createBrowserController } from "../../lib/browser";
import { board, card, inboxFixture, pageOptions } from "../../lib/inbox.test-support";
import { InboxPage } from "../inbox";
import { Tree } from "../../components/tree";
import { Buffer } from "../../buffer/Buffer";
import { conversationActionHelp } from "../../lib/conversation/keymap";
import { Layout } from "../../buffer/Layout";
import { ConversationSession, type ConversationEnvironment } from "../../lib/conversation/session";
import { ConversationApiError, createConversationApi } from "../../lib/conversation/api";
import { createResumeApi } from "../../lib/conversation/resume-api";
import { createRecapApi } from "../../lib/recap/api";
import type { ConversationApi, Draft, Event, Snapshot } from "../../lib/conversation/types";
import { ConversationPage } from "./ConversationPage";
import { createConversationWorkspace } from "../../lib/conversation/workspace";
import { lineView } from "../../items/item-window.test-support";
import { fullMotion } from "../../components/working-line";

const snapshot: Snapshot = {
  conversation: {
    id: "c1",
    projectId: "p1",
    projectName: "project",
    title: "予約 API",
    kind: "chat",
    issueId: null,
    provider: "claude",
    parentConversationId: null,
    cwd: "/project",
    worktree: null,
    runState: "idle",
    stopReason: null,
    resetsAt: null,
    lastSeq: 0,
    lastReadSeq: 0,
    lastPosition: null,
    closedAt: null,
  },
  draft: null,
  queue: [],
  pendingAnswers: null,
  pendingPermission: null,
  backgroundWait: null,
};
const skillList = [
  { name: "dev-spec", description: "設計を進める\n詳細" },
  { name: "review", description: "レビューする" },
];
const question: Event = {
  seq: 1,
  createdAt: 0,
  type: "question",
  payload: {
    request_id: "q1",
    questions: [
      {
        question: "戻す方法は?",
        header: "方法",
        multi_select: false,
        options: [
          { label: "A", description: "定期処理" },
          { label: "B", description: "次の処理" },
        ],
      },
      {
        question: "設定で変える?",
        header: "設定",
        multi_select: false,
        options: [{ label: "はい", description: "変えられる" }],
      },
    ],
  },
};
function fakeApi(overrides: Partial<ConversationApi> = {}): ConversationApi {
  return {
    get: async () => structuredClone(snapshot),
    events: async () => ({ events: [], lastSeq: 0, hasMore: false }),
    projects: async () => [],
    start: async () => ({ conversation: snapshot.conversation }),
    switchProvider: async (_id, provider, revision) => ({
      provider,
      providerRevision: revision + 1,
    }),
    send: vi.fn<ConversationApi["send"]>(async () => ({ result: "delivered", queueItem: null })),
    retract: vi.fn(async () => ({ draft: null })),
    saveDraft: vi.fn(async (_id, body) => ({
      draft: {
        text: body.text,
        images: body.images,
        updatedAt: body.editedAt,
        updatedBy: body.clientId,
      },
      applied: true,
    })),
    saveAnswers: vi.fn(async (_id, questionSeq, answers) => ({
      pendingAnswers: { questionSeq, answers },
    })),
    sendAnswers: vi.fn(async () => ({})),
    permission: async () => ({}),
    stop: async () => ({}),
    resume: async () => ({}),
    editQueue: async () => ({}),
    deleteQueue: vi.fn(async () => {}),
    sendStock: vi.fn(async () => ({})),
    upload: async () => ({ image: { id: "image-1" } }),
    commands: async () => ({ commands: skillList, loading: false }),
    files: async () => ({ files: [], truncated: false }),
    directory: async () => ({ entries: [], truncated: false, status: "listed" }),
    ...overrides,
  };
}
function persistentQueueApi(queued: Snapshot["queue"][number], initial: Snapshot["draft"] = null) {
  let draft = initial;
  let queue = [queued];
  return fakeApi({
    get: async () => ({ ...snapshot, draft, queue }),
    send: vi.fn<ConversationApi["send"]>(async (_id, body) => {
      const restore = body.restoreDraft;
      if (restore) {
        if (!sameDraftReceipt(restore.expected, draft))
          throw new Error("別の端末で書きかけが変わりました。");
        draft =
          restore.replacement.text || restore.replacement.images.length
            ? restore.replacement
            : null;
      }
      return { result: "delivered", queueItem: null };
    }),
    deleteQueue: vi.fn(async () => {
      queue = [];
      if (!queued.stockItemId)
        draft = {
          ...joinDraftContent(draft ?? { text: "", images: [] }, queued),
          updatedAt: 1000,
          updatedBy: draft?.updatedBy ?? "other",
        };
    }),
    saveDraft: vi.fn(async (_id, body) => {
      const { clientId, editedAt, ...content } = body;
      if (draft && editedAt <= draft.updatedAt) return { draft, applied: false };
      draft =
        content.text || content.images.length
          ? { ...content, updatedAt: editedAt, updatedBy: clientId }
          : null;
      return { draft, applied: true };
    }),
  });
}

async function mount(
  api = fakeApi(),
  events: Event[] = [],
  schedule: ConversationEnvironment["schedule"] = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  now: () => number = () => 1000,
) {
  const controller = new BufferController({ url: "/conversations/c1" });
  const session = new ConversationSession("c1", api, controller, {
    clientId: "tab",
    id: () => "message-id",
    now,
    schedule,
  });
  await session.load();
  events.forEach((event) => session.receiveEvent(event));
  render(<Layout controller={controller} main={<ConversationPage session={session} />} />);
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  return { session, api, controller };
}
function prompt(): EditorView {
  return EditorView.findFromDOM(screen.getByRole("textbox", { name: "指示" }))!;
}

const navigationTestTimeout = 15_000;

it.each([
  [true, "fresh", true, "即応", "移動なし"],
  [false, "fresh", false, "即応", "移動なし"],
  [true, "fresh", true, "取得失敗", "移動なし"],
  [true, "cached", true, "即応", "移動なし"],
  [false, "cached", false, "即応", "移動なし"],
  [true, "ordinary", true, "即応", "移動なし"],
  [false, "ordinary", false, "即応", "移動なし"],
  [false, "cached", true, "即応", "移動なし"],
  [false, "cached", true, "保留", "ツリーを選択"],
  [false, "cached", true, "保留", "3G"],
  [false, "cached", true, "保留", "Ctrl+o"],
  [false, "cached", true, "保留", "離脱して再訪"],
  [true, "cached", false, "保留", "移動なし"],
  [false, "cached", true, "取得失敗", "移動なし"],
] as const)(
  "tail指定の初回working=%s・再表示=%s・再表示時working=%s・取得=%s (%s)",
  async (initialWorking, revisit, reopenWorking, response, action) => {
    const events: Event[] = [
      {
        seq: 1,
        createdAt: 0,
        type: "assistant_text",
        payload: { text: "最初の行\n途中の行\n最後の行", parent_tool_use_id: null },
      },
    ];
    let working = initialWorking;
    let releaseGet = () => {};
    const reopenedGet = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    let nextResponse: typeof response = revisit === "fresh" ? response : "即応";
    const statesRead: Snapshot["conversation"]["runState"][] = [];
    const get = vi.fn(async (): Promise<Snapshot> => {
      const runState = working ? "working" : "idle";
      const result = nextResponse;
      nextResponse = "即応";
      if (result === "保留") await reopenedGet;
      if (result === "取得失敗")
        throw new ConversationApiError(0, "network_error", "会話を取得できませんでした");
      statesRead.push(runState);
      return {
        ...structuredClone(snapshot),
        conversation: { ...snapshot.conversation, runState, lastSeq: events.length },
      };
    });
    const api = fakeApi({
      get,
      events: async (_id, after) => ({
        events: events.filter((event) => event.seq > after),
        lastSeq: events.length,
        hasMore: false,
      }),
    });
    const navigation = createNavigation({ kind: "home" }, () => {});
    const controller = new BufferController({ navigate: navigation.navigate });
    const socket: RealtimeSocket = {
      onopen: null,
      onclose: null,
      onmessage: null,
      onerror: null,
      send: () => {},
      close: () => {},
    };
    let reportConnectionLoss = () => {};
    const workspace = createConversationWorkspace(
      api,
      controller,
      {
        clientId: "tab",
        id: () => "id",
        now: () => 0,
        schedule: (fn, ms) => {
          if (ms === 3000) reportConnectionLoss = fn;
          return () => {};
        },
      },
      () => socket,
    );
    const stop = workspace.start();
    socket.onopen?.();
    const mounted = render(
      <StrictMode>
        <SWRConfig value={{ provider: () => new Map(), revalidateOnFocus: false }}>
          <App
            controller={controller}
            navigation={navigation}
            loadScreen={workspace.loadScreen}
            connection={workspace.connection}
          />
        </SWRConfig>
      </StrictMode>,
    );
    const open = async (url: string) => {
      await act(async () => controller.navigate(url));
      await screen.findByText("最後の行", { exact: true });
      await flush();
    };
    const home = async () => {
      await act(async () => controller.navigate("/"));
      await flush();
    };
    try {
      if (revisit === "fresh" && response === "取得失敗") {
        await act(async () => controller.navigate("/conversations/c1?tail=1"));
        expect(await screen.findByRole("alert")).toHaveTextContent("会話を取得できませんでした");
        expect(statesRead).toEqual([]);
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
        });
        await screen.findByText("最後の行", { exact: true });
        await flush();
      } else {
        await open("/conversations/c1?tail=1");
      }
      expect(statesRead).toEqual([initialWorking ? "working" : "idle"]);
      expect(controller.currentLine()?.text).toBe(initialWorking ? "最後の行" : "最初の行");
      if (revisit === "fresh" && initialWorking) {
        await act(async () => controller.jumpBack());
        expect(controller.currentLine()?.text).toBe("最後の行");
      }
      if (revisit !== "fresh") {
        act(() => main().dispatch({ selection: { anchor: main().state.doc.line(2).from } }));
        await home();
        if (revisit === "ordinary") {
          await open("/conversations/c1");
          act(() => main().dispatch({ selection: { anchor: main().state.doc.line(2).from } }));
          await home();
        }
        const readCount = statesRead.length;
        working = reopenWorking;
        nextResponse = response;
        if (response === "保留") {
          await act(async () => controller.navigate("/conversations/c1?tail=1"));
          await flush();
          expect(screen.getByRole("status", { name: "読み込み中" })).toBeVisible();
          expect(statesRead).toHaveLength(readCount);
          expect(screen.queryByRole("region", { name: "会話: 予約 API" })).not.toBeInTheDocument();
          const tree = lineView(screen.getByRole("region", { name: "sukuna" }));
          if (action === "ツリーを選択") act(() => tree.focus());
          if (action === "離脱して再訪") {
            await home();
            working = false;
            await open("/conversations/c1?tail=1");
            expect(controller.currentLine()?.text).toBe("最初の行");
          }
          await act(async () => releaseGet());
          await screen.findByText("最後の行", { exact: true });
          await flush();
          if (action === "ツリーを選択") {
            expect({ hasFocus: tree.hasFocus, active: controller.snapshot().active }).toEqual({
              hasFocus: true,
              active: "tree",
            });
            act(() => controller.focus("main"));
          }
        } else {
          await open("/conversations/c1?tail=1");
        }
        if (response === "取得失敗") {
          expect(
            await screen.findByText("会話を取得できませんでした", { exact: true }),
          ).toBeVisible();
          expect(statesRead).toHaveLength(readCount);
          expect(controller.currentLine()?.text).toBe("最初の行");
        } else if (action === "離脱して再訪") {
          expect(statesRead.slice(readCount)).toEqual(["idle", "working"]);
          expect(controller.currentLine()?.text).toBe("最初の行");
        } else {
          expect(statesRead.slice(readCount)).toEqual([reopenWorking ? "working" : "idle"]);
          expect(controller.currentLine()?.text).toBe(reopenWorking ? "最後の行" : "最初の行");
        }
      }
      if (action === "3G") {
        key(main(), "3");
        key(main(), "G", { shiftKey: true });
      } else if (action === "Ctrl+o") {
        controller.pushJump("main", 2);
        await act(async () => {
          key(main(), "o", { ctrlKey: true });
        });
      } else {
        act(() => main().dispatch({ selection: { anchor: main().state.doc.line(3).from } }));
      }
      expect(controller.currentLine()?.text).toBe("途中の行");
      const event: Event = {
        seq: 2,
        createdAt: 1,
        type: "assistant_text",
        payload: { text: "新しい出力", parent_tool_use_id: null },
      };
      events.push(event);
      await act(async () =>
        socket.onmessage?.({
          data: JSON.stringify({
            topic: "conversation:c1",
            seq: 2,
            type: "event",
            payload: {
              ...event,
              conversation_id: "c1",
              sdk_uuid: null,
              created_at: event.createdAt,
            },
          }),
        }),
      );
      await screen.findByText("新しい出力", { exact: true });
      await flush();
      expect(controller.currentLine()?.text).toBe("途中の行");
      if (revisit === "fresh" || response !== "取得失敗") {
        act(() => {
          socket.onclose?.();
          reportConnectionLoss();
        });
      }
      const count = get.mock.calls.length;
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
      });
      await waitFor(() => expect(get).toHaveBeenCalledTimes(count + 1));
      await flush();
      expect(controller.currentLine()?.text).toBe("途中の行");
      if (revisit !== "fresh" && response === "取得失敗") {
        expect(statesRead.at(-1)).toBe("working");
        expect(
          screen.queryByText("会話を取得できませんでした", { exact: true }),
        ).not.toBeInTheDocument();
      }
    } finally {
      await act(async () => {
        mounted.unmount();
        stop();
        releaseGet();
      });
    }
  },
  navigationTestTimeout,
);
function main(): EditorView {
  return lineView(screen.getByRole("region", { name: "会話: 予約 API" }));
}
const navigationRecords: Event[] = [
  {
    seq: 1,
    createdAt: 0,
    type: "assistant_text",
    payload: { text: "リンクより前の行", parent_tool_use_id: null },
  },
  {
    seq: 2,
    createdAt: 1,
    type: "tool_use",
    payload: {
      tool_use_id: "tool",
      name: "mcp__sukuna__issue_create",
      input: {},
      parent_tool_use_id: null,
    },
  },
  {
    seq: 3,
    createdAt: 2,
    type: "tool_result",
    payload: {
      tool_use_id: "tool",
      content: '{"issue":{"number":42}}',
      is_error: false,
      truncated: false,
      bytes: 23,
    },
  },
  {
    seq: 4,
    createdAt: 3,
    type: "assistant_text",
    payload: { text: "最後の行", parent_tool_use_id: null },
  },
];

it.each(["idle", "working"] as const)(
  "別画面で Ctrl+o を押すと %s の会話のリンク元へ戻り、再取得後も行を保つ",
  async (runState) => {
    const url = "/conversations/c1?tail=1";
    const records = navigationRecords;
    let release = () => {};
    const delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    const get = vi.fn(async (): Promise<Snapshot> => ({
      ...structuredClone(snapshot),
      conversation: { ...snapshot.conversation, runState, lastSeq: records.length },
    }));
    get.mockImplementationOnce(async () => ({
      ...structuredClone(snapshot),
      conversation: { ...snapshot.conversation, lastSeq: records.length },
    }));
    get.mockImplementationOnce(async () => {
      await delay;
      return {
        ...structuredClone(snapshot),
        conversation: { ...snapshot.conversation, runState, lastSeq: records.length },
      };
    });
    const api = fakeApi({
      get,
      events: async (_id, after) => ({
        events: records.filter((record) => record.seq > after),
        lastSeq: records.length,
        hasMore: false,
      }),
    });
    const navigation = createNavigation({ kind: "home" }, () => {});
    const controller = new BufferController({ navigate: navigation.navigate });
    const workspace = createConversationWorkspace(
      api,
      controller,
      { clientId: "tab", id: () => "id", now: () => 0, schedule: () => () => {} },
      () => {
        throw new Error("このテストでは配信へ接続しない");
      },
    );
    render(
      <StrictMode>
        <SWRConfig value={{ provider: () => new Map(), revalidateOnFocus: false }}>
          <App
            controller={controller}
            navigation={navigation}
            loadScreen={workspace.loadScreen}
            connection={{ snapshot: () => false, subscribe: () => () => {} }}
          />
        </SWRConfig>
      </StrictMode>,
    );
    await act(() => controller.navigate(url));
    await screen.findByText("最後の行", { exact: true });
    await openToolGroups();
    await openLine("● issue_create()");
    expect(controller.options.url).toBe("/issues/42");
    const tree = lineView(screen.getByRole("region", { name: "sukuna" }));
    act(() => tree.focus());
    await act(async () => key(tree, "o", { ctrlKey: true }));
    expect(await screen.findByRole("status", { name: "読み込み中" })).toBeVisible();
    expect(controller.options.url).toBe(url);
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => release());
    await screen.findByText("最後の行", { exact: true });
    await flush();
    expect(main().hasFocus).toBe(true);
    expect(controller.currentLine()?.text).toBe("● issue_create()");

    fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    await flush();
    expect(controller.currentLine()?.text).toBe("● issue_create()");
  },
  navigationTestTimeout,
);
it.each([
  ["一覧へ戻る", "通常表示より先", "working", "最後の行"],
  ["一覧へ戻る", "通常表示より後", "working", "最後の行"],
  ["同じURLを開く", "通常表示より後", "working", "最後の行"],
  ["Ctrl+oを続ける", "通常表示より後", "working", "最後の行"],
  ["ブラウザで戻って進む", "通常表示より後", "idle", "リンクより前の行"],
] as const)(
  "Ctrl+oの読み込み中に%sとき、元のGETが%sでも通常表示の位置を保つ (%s)",
  async (cancel, oldResponse, runState, expected) => {
    const url = "/conversations/c1?tail=1";
    const path = () => `${window.location.pathname}${window.location.search}`;
    const previousUrl = path();
    const previousState = window.history.state;
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/");
    const navigation = createNavigation({ kind: "home" }, () => {});
    const { controller, dispose } = createBrowserController(window, navigation.open);
    const inboxTitle = "会話: 作業中の予約 API";
    const { store } = inboxFixture(
      board({
        reply: [
          card({
            id: "c1",
            key: "conversation:c1",
            title: inboxTitle,
            sign: "working",
            section: "working",
            reason: "working",
          }),
        ],
      }),
    );
    let releaseOldGet = () => {};
    const oldGet = new Promise<void>((resolve) => {
      releaseOldGet = resolve;
    });
    const completedGets: number[] = [];
    const get = vi.fn(async (): Promise<Snapshot> => {
      const index = get.mock.calls.length;
      if (index === 2) await oldGet;
      completedGets.push(index);
      return {
        ...structuredClone(snapshot),
        conversation: {
          ...snapshot.conversation,
          runState: index < 3 ? "idle" : runState,
          lastSeq: navigationRecords.length,
        },
      };
    });
    const workspace = createConversationWorkspace(
      fakeApi({
        get,
        events: async (_id, after) => ({
          events: navigationRecords.filter((record) => record.seq > after),
          lastSeq: navigationRecords.length,
          hasMore: false,
        }),
      }),
      controller,
      { clientId: "tab", id: () => "id", now: () => 0, schedule: () => () => {} },
      () => {
        throw new Error("このテストでは配信へ接続しない");
      },
    );
    const mounted = render(
      <StrictMode>
        <SWRConfig value={{ provider: () => new Map(), revalidateOnFocus: false }}>
          <App
            controller={controller}
            navigation={navigation}
            loadScreen={async (route) =>
              route.kind === "home"
                ? {
                    kind: "ready",
                    title: "一覧",
                    fullWindow: true,
                    content: <InboxPage {...pageOptions(store, controller)} />,
                  }
                : workspace.loadScreen(route)
            }
            renderTree={(route) => (
              <Tree
                store={store}
                route={route}
                terminals={{ open: async () => {} }}
                motion={fullMotion}
                schedule={() => () => {}}
              />
            )}
          />
        </SWRConfig>
      </StrictMode>,
    );
    const editor = (name: string) => lineView(screen.getByRole("region", { name }));
    const enterInboxRow = async () => {
      const row = await screen.findByText(inboxTitle, { exact: true });
      const view = editor("一覧");
      await act(async () => {
        view.dispatch({ selection: { anchor: view.posAtDOM(row) } });
        view.focus();
        fireEvent.keyDown(view.contentDOM, { key: "Enter" });
      });
      expect(path()).toBe(url);
    };
    try {
      await enterInboxRow();
      await screen.findByText("最後の行", { exact: true });
      await openToolGroups();
      await openLine("● issue_create()");
      expect(path()).toBe("/issues/42");
      await screen.findByRole("alert");
      const tree = editor("sukuna");
      await act(async () => {
        tree.focus();
        fireEvent.keyDown(tree.contentDOM, { key: "o", ctrlKey: true });
      });
      expect(await screen.findByRole("status", { name: "読み込み中" })).toBeVisible();
      expect(path()).toBe(url);
      expect(completedGets).toEqual([1]);
      expect(get).toHaveBeenCalledTimes(2);

      if (cancel === "一覧へ戻る") {
        const home = within(screen.getByRole("region", { name: "sukuna" })).getByText("一覧", {
          exact: true,
        });
        const line = tree.posAtDOM(home);
        await act(async () => {
          tree.dispatch({ selection: { anchor: line } });
          fireEvent.keyDown(tree.contentDOM, { key: "Enter" });
        });
        expect(path()).toBe("/");
        if (oldResponse === "通常表示より先") await act(async () => releaseOldGet());
        await enterInboxRow();
      } else if (cancel === "同じURLを開く") {
        await act(async () => controller.navigate(url));
        expect(path()).toBe(url);
      } else if (cancel === "Ctrl+oを続ける") {
        await act(async () => {
          fireEvent.keyDown(tree.contentDOM, { key: "o", ctrlKey: true });
        });
        expect(path()).toBe("/");
        await enterInboxRow();
      } else {
        const traverse = async (direction: "back" | "forward", expectedPath: string) => {
          await act(async () => {
            const changed = new Promise<void>((resolve) => {
              window.addEventListener("popstate", () => resolve(), { once: true });
            });
            window.history[direction]();
            await changed;
          });
          expect(path()).toBe(expectedPath);
        };
        await traverse("back", "/issues/42");
        await traverse("forward", url);
      }

      await screen.findByText("最後の行", { exact: true });
      const cursorLine = () => main().state.doc.lineAt(main().state.selection.main.head).text;
      expect(completedGets).toEqual(oldResponse === "通常表示より先" ? [1, 2, 3] : [1, 3]);
      expect(cursorLine()).toBe(expected);
      await act(async () => releaseOldGet());
      await flush();
      expect(completedGets).toEqual(oldResponse === "通常表示より先" ? [1, 2, 3] : [1, 3, 2]);
      expect(cursorLine()).toBe(expected);
    } finally {
      await act(async () => {
        mounted.unmount();
        dispose();
        store.dispose();
        releaseOldGet();
        window.history.replaceState(previousState, "", previousUrl);
        window.sessionStorage.clear();
      });
    }
  },
  navigationTestTimeout,
);

function key(view: EditorView, key: string, extra = {}) {
  act(() => {
    fireEvent.keyDown(view.contentDOM, { key, ...extra });
  });
}
function type(view: EditorView, text: string) {
  act(() => {
    const at = view.state.selection.main.head;
    view.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length } });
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
        `${option.getAttribute("aria-selected") === "true" ? ">" : " "}${option.textContent ? [...option.children].map((child) => child.textContent).join(" ") : ""}`,
    );
}
function fakeClock() {
  const clock = {
    time: 1000,
    timers: new Set<{ at: number; fn: () => void }>(),
    schedule: (fn: () => void, ms: number) => {
      const timer = { at: clock.time + ms, fn };
      clock.timers.add(timer);
      return () => {
        clock.timers.delete(timer);
      };
    },
    async advance(ms: number) {
      const until = clock.time + ms;
      for (;;) {
        const next = [...clock.timers].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > until) break;
        clock.timers.delete(next);
        clock.time = next.at;
        await act(async () => {
          next.fn();
        });
        await act(async () => {});
      }
      clock.time = until;
    },
  };
  return clock;
}
async function flush() {
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
}
async function openToolGroups() {
  await flush();
  let text = main()
    .state.doc.toString()
    .split("\n")
    .find((line) => line.startsWith("▸ ツールの実行を表示"));
  while (text !== undefined) {
    await openLine(text);
    text = main()
      .state.doc.toString()
      .split("\n")
      .find((line) => line.startsWith("▸ ツールの実行を表示"));
  }
}

async function openLine(text: string) {
  await flush();
  const view = main();
  const line = Array.from({ length: view.state.doc.lines }, (_, i) =>
    view.state.doc.line(i + 1),
  ).find((line) => line.text === text || line.text.split("  ")[1] === text)!;
  expect(line).toBeDefined();
  act(() => view.dispatch({ selection: { anchor: line.from } }));
  key(view, "Enter");
  await flush();
}

describe("会話の画面", () => {
  it.each(
    [false, true].flatMap((closeFirst) => [false, true].map((saved) => ({ closeFirst, saved }))),
  )(
    "預けた指示の配達後も本文を保ち、明示的に送れる (先に閉じる: $closeFirst / 保存済み: $saved)",
    async ({ closeFirst, saved }) => {
      const data = structuredClone(snapshot);
      data.queue = [
        {
          id: "queued",
          text: "預けた本文",
          images: ["img-one"],
          position: 1,
          stockItemId: null,
          clientId: null,
          createdAt: 0,
        },
      ];
      const get = vi.fn(async () => structuredClone(data));
      const send = vi.fn<ConversationApi["send"]>(async () => ({
        result: "delivered",
        queueItem: null,
      }));
      const editQueue = vi.fn<ConversationApi["editQueue"]>(async () => {
        data.queue = [];
        throw new ConversationApiError(404, "not_found", "預かった指示が見つかりません");
      });
      const api = fakeApi({ get, editQueue, send });
      const { controller, session } = await mount(api);
      act(() => main().dispatch({ selection: { anchor: 0 } }));
      await act(async () => controller.run("item.edit"));
      const input = () =>
        EditorView.findFromDOM(
          screen.getByRole("textbox", { name: controller.snapshot().prompt!.label }),
        )!;
      act(() =>
        input().dispatch({
          changes: { from: 0, to: input().state.doc.length, insert: "修正本文" },
        }),
      );
      if (saved)
        await act(async () => {
          await session.saveDraft();
        });
      if (closeFirst) {
        key(input(), "Escape");
        key(input(), "Escape");
        await flush();
      }
      data.queue = [];
      if (!closeFirst) {
        await act(async () => {
          expect(await controller.submitPrompt("修正本文")).toBe(true);
        });
        await flush();
        expect({
          gets: get.mock.calls.length,
          queue: main().state.doc.toString(),
          notice: controller.snapshot().notice,
          text: input().state.doc.toString(),
          images: controller.snapshot().prompt?.images,
          calls: send.mock.calls,
        }).toEqual({
          gets: 2,
          queue: "",
          notice: {
            message: "この指示は取り消されました。直した内容を書きかけに戻しました",
            kind: "info",
          },
          text: "修正本文",
          images: 1,
          calls: [],
        });
        key(input(), "Escape");
        key(input(), "Escape");
        await flush();
      }
      key(main(), "i");
      expect(prompt().state.doc.toString()).toBe("修正本文");
      await act(async () => {
        expect(await controller.submitPrompt("修正本文")).toBe(true);
      });
      expect(api.send).toHaveBeenCalledWith("c1", {
        text: "修正本文",
        images: ["img-one"],
        mode: "send",
        clientMessageId: "message-id",
      });
      expect(editQueue.mock.calls).toEqual([
        ["c1", "queued", { text: "修正本文", images: ["img-one"] }],
      ]);
    },
  );
  it.each(
    ["send", "interrupt", "queue-edit", "queue-only"].flatMap((mode) =>
      [false, true].flatMap((imageOnly) =>
        [false, true].map((delayedGet) => ({ mode, imageOnly, delayedGet })),
      ),
    ),
  )(
    "$mode : 応答待ちに追記・画像を足しても未送信の版を残す (画像だけ: $imageOnly / 古いGET: $delayedGet)",
    async ({ mode, imageOnly, delayedGet }) => {
      let finish = () => {};
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const data = structuredClone(snapshot);
      data.draft = { text: "送る本文", images: ["img-one"], updatedAt: 10, updatedBy: "other" };
      data.queue = [
        {
          id: "queued",
          text: "送る本文",
          images: ["img-one"],
          position: 1,
          stockItemId: null,
          clientId: null,
          createdAt: 0,
        },
      ];
      const send = vi.fn<ConversationApi["send"]>(async (_id, body) => {
        if (body.text || body.images.length) data.draft = null;
        await pending;
        return { result: "delivered", queueItem: null };
      });
      const editQueue = vi.fn<ConversationApi["editQueue"]>(async () => {
        await pending;
        return {};
      });
      let releaseGet = () => {};
      const oldGet = new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      let gets = 0;
      const api = fakeApi({
        get: async () => {
          const value = structuredClone(data);
          if (++gets === 2 && delayedGet) await oldGet;
          return value;
        },
        send,
        editQueue,
        saveDraft: async (_id, body) => {
          data.draft =
            body.text || body.images.length
              ? {
                  text: body.text,
                  images: body.images,
                  updatedAt: body.editedAt,
                  updatedBy: body.clientId,
                }
              : null;
          return { draft: data.draft, applied: true };
        },
      });
      const { controller, session } = await mount(api);
      let submission: Promise<unknown>;
      if (mode === "queue-only")
        act(() => {
          submission = controller.run("conversation.queue.send");
        });
      if (mode === "queue-edit") {
        const row = main().state.doc.line(1);
        act(() => main().dispatch({ selection: { anchor: row.from } }));
        await act(async () => controller.run("item.edit"));
      } else key(main(), "i");
      const view = EditorView.findFromDOM(
        screen.getByRole("textbox", { name: controller.snapshot().prompt!.label }),
      )!;
      if (mode !== "queue-only")
        act(() => {
          submission = controller.submitPrompt(view.state.doc.toString(), mode === "interrupt");
        });
      act(() => {
        if (delayedGet)
          session.receive({
            topic: "conversation:c1",
            seq: 0,
            type: "changed",
            payload: { parts: ["draft"] },
          });
        if (!imageOnly)
          view.dispatch({ changes: { from: view.state.doc.length, insert: "に追記" } });
        fireEvent.paste(view.contentDOM, {
          clipboardData: { files: [new File(["image"], "image.png", { type: "image/png" })] },
        });
      });
      await screen.findByText("画像 2 件 (送信時に一緒に送る)", { exact: true });
      await act(async () => {
        if (delayedGet) await session.saveDraft();
        finish();
        await submission;
      });
      await act(async () => {
        releaseGet();
        await oldGet;
      });
      expect({
        text: view.state.doc.toString(),
        images: controller.snapshot().prompt?.images,
        open: controller.snapshot().prompt !== null,
      }).toEqual({ text: imageOnly ? "送る本文" : "送る本文に追記", images: 2, open: true });
      if (mode === "queue-edit") expect(editQueue.mock.calls).toEqual([]);
      else
        expect(send.mock.calls).toEqual([
          [
            "c1",
            {
              text: mode === "queue-only" ? "" : "送る本文",
              images: mode === "queue-only" ? [] : ["img-one"],
              mode: mode === "interrupt" ? "interrupt" : "send",
              clientMessageId: "message-id",
            },
          ],
        ]);
      await act(async () => {
        await session.saveDraft();
      });
      expect(data.draft).toEqual(
        mode === "queue-edit"
          ? { text: "送る本文", images: ["img-one"], updatedAt: 10, updatedBy: "other" }
          : {
              text: imageOnly ? "送る本文" : "送る本文に追記",
              images: ["img-one", "image-1"],
              updatedAt: imageOnly ? 1000 : 1001,
              updatedBy: "tab",
            },
      );
      if (mode === "queue-edit") {
        await act(async () => {
          await controller.submitPrompt(view.state.doc.toString());
        });
        expect(editQueue.mock.calls).toEqual([
          [
            "c1",
            "queued",
            { text: imageOnly ? "送る本文" : "送る本文に追記", images: ["img-one", "image-1"] },
          ],
        ]);
        expect(send.mock.calls).toEqual([]);
      }
    },
  );
  it("届く前の指示だけを送るときは通常の書きかけと画像を送らずに残す", async () => {
    const data = structuredClone(snapshot);
    data.draft = {
      text: "まだ送らない本文",
      images: ["draft-image"],
      updatedAt: 10,
      updatedBy: "other",
    };
    data.queue = [
      {
        id: "queued",
        text: "預けた本文",
        images: [],
        position: 1,
        stockItemId: null,
        clientId: null,
        createdAt: 0,
      },
    ];
    const api = fakeApi({ get: async () => structuredClone(data) });
    const { controller } = await mount(api);
    await act(async () => controller.run("conversation.queue.send"));
    expect(api.send).toHaveBeenCalledWith("c1", {
      text: "",
      images: [],
      mode: "send",
      clientMessageId: "message-id",
    });
    key(main(), "i");
    expect({
      text: prompt().state.doc.toString(),
      images: controller.snapshot().prompt?.images,
    }).toEqual({ text: "まだ送らない本文", images: 1 });
  });
  it("画像を貼ると件数を出し、指示の送信にアップロードした画像を含める", async () => {
    const { api } = await mount();
    key(main(), "i");
    act(() => {
      prompt().dispatch({ changes: { from: 0, insert: "この画像を確認して" } });
      fireEvent.paste(prompt().contentDOM, {
        clipboardData: { files: [new File(["image"], "image.png", { type: "image/png" })] },
      });
    });
    expect(
      await screen.findByText("画像 1 件 (送信時に一緒に送る)", { exact: true }),
    ).toBeInTheDocument();
    key(prompt(), "Escape");
    key(prompt(), "Enter");
    await flush();
    expect(api.send).toHaveBeenCalledWith("c1", {
      text: "この画像を確認して",
      images: ["image-1"],
      mode: "send",
      clientMessageId: "message-id",
    });
  });
  it.each(["create", "edit"] as const)(
    "25行を超える%sの差分はEnterで開き、zcで再び畳める",
    async (change) => {
      const diff: Event = {
        seq: 1,
        createdAt: 0,
        type: "diff",
        payload: {
          tool_use_id: "tool",
          path: "a.ts",
          change,
          content: Array.from({ length: 26 }, (_, index) => `line ${index + 1}`).join("\n") + "\n",
          hunks:
            change === "create"
              ? []
              : [
                  {
                    old_start: 1,
                    old_lines: 0,
                    new_start: 1,
                    new_lines: 26,
                    lines: Array.from({ length: 26 }, (_, index) => `+line ${index + 1}`),
                  },
                ],
          truncated: false,
        },
      };
      await mount(fakeApi(), [diff]);
      await openToolGroups();
      await openLine("残り 16 行 (Enter か zo で開く)");
      expect(main().state.doc.toString()).toBe(
        [
          "AI",
          "▾ ツールの実行を隠す (続き)",
          ...Array.from({ length: 26 }, (_, index) => `${index + 1} +line ${index + 1}`),
        ].join("\n"),
      );
      key(main(), "z");
      key(main(), "c");
      await flush();
      expect(main().state.doc.toString()).toBe(
        [
          "AI",
          "▾ ツールの実行を隠す (続き)",
          ...Array.from({ length: 10 }, (_, index) => `${index + 1} +line ${index + 1}`),
          "1  残り 16 行 (Enter か zo で開く)  ",
        ].join("\n"),
      );
    },
  );
  it("まとまりの要約の行で zo を押しても、中の差分を開かない", async () => {
    await mount(fakeApi(), [
      {
        seq: 1,
        createdAt: 0,
        type: "diff",
        payload: {
          tool_use_id: "tool",
          path: "a.ts",
          change: "create",
          content: Array.from({ length: 26 }, (_, index) => `line ${index + 1}`).join("\n"),
          hunks: [],
          truncated: false,
        },
      },
    ]);
    await flush();
    const view = main();
    act(() => view.dispatch({ selection: { anchor: view.state.doc.line(2).from } }));
    key(view, "z");
    key(view, "o");
    await flush();
    expect(main().state.doc.toString()).toBe(["AI", "▸ ツールの実行を表示 (続き)"].join("\n"));
    await openToolGroups();
    expect(main().state.doc.toString().split("\n").at(-1)).toBe(
      "1  残り 16 行 (Enter か zo で開く)  ",
    );
  });
  it.each(["", "\nさらに指示"])(
    "届く前の指示の取消は書きかけへ追加し、u は戻した分だけを除く (追加編集: %s)",
    async (extra) => {
      const queued = {
        id: "queue-1",
        text: "後の指示",
        images: ["queued-image"],
        position: 1,
        stockItemId: null,
        clientId: null,
        createdAt: 0,
      };
      const api = persistentQueueApi(queued, {
        text: "書きかけ",
        images: ["draft-image"],
        updatedAt: 10,
        updatedBy: "other",
      });
      const { controller } = await mount(api);
      const view = main();
      const row = Array.from({ length: view.state.doc.lines }, (_, i) =>
        view.state.doc.line(i + 1),
      ).find((line) => line.text === "届く前の指示: 後の指示")!;
      act(() => view.dispatch({ selection: { anchor: row.from } }));
      key(view, "d");
      key(view, "d");
      await flush();
      key(view, "i");
      expect(prompt().state.doc.toString()).toBe("書きかけ\n\n後の指示");
      if (extra)
        act(() =>
          prompt().dispatch({ changes: { from: prompt().state.doc.length, insert: extra } }),
        );
      key(prompt(), "Escape");
      key(prompt(), "Escape");
      await flush();
      key(view, "u");
      await flush();
      await waitFor(() =>
        expect(api.send).toHaveBeenCalledWith("c1", {
          text: "後の指示",
          images: ["queued-image"],
          mode: "send",
          clientMessageId: "message-id",
          preserveDraft: true,
          restoreDraft: {
            expected: {
              text: `書きかけ\n\n後の指示${extra}`,
              images: ["draft-image", "queued-image"],
              updatedAt: extra ? 1001 : 1000,
              updatedBy: extra ? "tab" : "other",
            },
            replacement: {
              text: `書きかけ${extra}`,
              images: ["draft-image"],
              updatedAt: extra ? 1002 : 1001,
              updatedBy: "tab",
            },
          },
        }),
      );
      expect((await api.get("c1")).draft?.text).toBe(`書きかけ${extra}`);
      expect(controller.snapshot().prompt).toBeNull();
    },
  );
  it("（US-014）Read の実行行で Enter を押すと、結果を開閉したあとも対象を開く", async () => {
    const { controller } = await mount(fakeApi(), [
      {
        seq: 1,
        createdAt: 0,
        type: "tool_use",
        payload: {
          tool_use_id: "tool",
          name: "Read",
          input: { file_path: "/project/src/a.ts" },
          parent_tool_use_id: null,
        },
      },
      {
        seq: 2,
        createdAt: 0,
        type: "tool_result",
        payload: {
          tool_use_id: "tool",
          is_error: false,
          content: "結果",
          truncated: false,
          bytes: 0,
        },
      },
    ]);
    await openToolGroups();
    await openLine("  ▸ 結果を表示 (1 行)");
    await openLine("  ▾ 結果を隠す (1 行)");
    expect(main().state.doc.toString()).toBe(
      ["AI", "▾ ツールの実行を隠す (1 件)", "● Read(src/a.ts)", "  ▸ 結果を表示 (1 行)"].join("\n"),
    );
    const navigate = vi.fn();
    controller.options.navigate = navigate;
    await openLine(main().state.doc.line(3).text);
    expect(navigate).toHaveBeenCalledWith("/conversations/c1/file?path=src%2Fa.ts&line=1");
  });
  it("（US-025）i で入力を開き、Normal の Esc で閉じても書きかけが残り、Normal の Enter で送れる", async () => {
    const { api, controller } = await mount();
    key(main(), "i");
    act(() => prompt().dispatch({ changes: { from: 0, insert: "作業を頼む" } }));
    key(prompt(), "Escape");
    key(prompt(), "Escape");
    await flush();
    expect(api.saveDraft).toHaveBeenCalledWith("c1", {
      text: "作業を頼む",
      images: [],
      clientId: "tab",
      editedAt: 1000,
    });
    expect(controller.snapshot().notice).toEqual({
      message: "書きかけを残しました。i で続きを書けます",
      kind: "info",
    });
    key(main(), "i");
    expect(prompt().state.doc.toString()).toBe("作業を頼む");
    key(prompt(), "Escape");
    key(prompt(), "Enter");
    await flush();
    expect(api.send).toHaveBeenCalledWith("c1", {
      text: "作業を頼む",
      images: [],
      mode: "send",
      clientMessageId: "message-id",
    });
    expect(controller.snapshot().prompt).toBeNull();
  });
  it("（US-046）/ の候補は名前に絞る語を含むスキルを説明の一行目と並べ、Tab で選んだスキルを書いた文字列のまま送る", async () => {
    const { api } = await mount();
    key(main(), "i");
    act(() => prompt().dispatch({ changes: { from: 0, insert: "/de" }, selection: { anchor: 3 } }));
    expect(completionRows()).toEqual([">/dev-spec 設計を進める"]);
    key(prompt(), "Tab");
    key(prompt(), "Escape");
    key(prompt(), "Enter");
    await flush();
    expect(api.send).toHaveBeenCalledWith("c1", {
      text: "/dev-spec ",
      images: [],
      mode: "send",
      clientMessageId: "message-id",
    });
  });
  it("入力欄を開いたときのスキルの一覧の問い合わせ直しが Ctrl+n の後に届いても、選んだ行のまま Enter でそのスキルを入れる", async () => {
    let release = () => {};
    let asked = 0;
    const commands = vi.fn<ConversationApi["commands"]>(async () => {
      asked += 1;
      if (asked > 1)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return { commands: skillList, loading: false };
    });
    await mount(fakeApi({ commands }));
    key(main(), "i");
    type(prompt(), "/");
    const before = completionRows();
    key(prompt(), "n", { ctrlKey: true });
    const moved = completionRows();
    await act(async () => release());
    const after = completionRows();
    key(prompt(), "Enter");
    expect({ before, moved, after, text: prompt().state.doc.toString() }).toEqual({
      before: [">/dev-spec 設計を進める", " /review レビューする"],
      moved: [" /dev-spec 設計を進める", ">/review レビューする"],
      after: [" /dev-spec 設計を進める", ">/review レビューする"],
      text: "/review ",
    });
  });
  it("本文の途中の / の語にはスキルの候補を出さず、Enter で改行する", async () => {
    await mount();
    key(main(), "i");
    type(prompt(), "直して /de");
    await flush();
    const rows = completionRows();
    key(prompt(), "Enter");
    expect({ rows, text: prompt().state.doc.toString() }).toEqual({
      rows: null,
      text: "直して /de\n",
    });
  });
  it("（US-082）@ に続けてファイルの名前の一部を打つと、作業ディレクトリのファイルが並び、Ctrl+n / Ctrl+p で選んで Enter で @<パス> を入れ、空白を含むパスは引用符で囲む", async () => {
    const files = vi.fn<ConversationApi["files"]>(async () => ({
      files: ["src/order/confirm.ts", "src/old/docs/c.ts", "docs/設計 メモ.md"],
      truncated: false,
    }));
    await mount(fakeApi({ files }));
    key(main(), "i");
    type(prompt(), "直して @odc");
    await flush();
    const listed = completionRows();
    key(prompt(), "n", { ctrlKey: true });
    const moved = completionRows();
    key(prompt(), "p", { ctrlKey: true });
    key(prompt(), "p", { ctrlKey: true });
    key(prompt(), "Enter");
    type(prompt(), "と @設計");
    key(prompt(), "Enter");
    expect({
      listed,
      moved,
      text: prompt().state.doc.toString(),
      loaded: files.mock.calls,
    }).toEqual({
      listed: [">src/old/docs/c.ts ", " src/order/confirm.ts "],
      moved: [" src/old/docs/c.ts ", ">src/order/confirm.ts "],
      text: '直して @src/order/confirm.ts と @"docs/設計 メモ.md" ',
      loaded: [["c1"]],
    });
  });
  it.each([
    {
      name: "一覧を読めないと、読み込み中の案内のあと失敗の案内を出し、次に打ったときに読み直す",
      files: [
        new ConversationApiError(503, "runner_unavailable", "サーバーにつながりません"),
        { files: ["src/a.ts"], truncated: false },
      ],
      shown: [
        "ファイルを読み込んでいます…",
        "ファイルの一覧を読み込めませんでした: サーバーにつながりません",
        ["src/a.ts"],
      ],
    },
    {
      name: "20,000 件で切れた一覧では、下の段に先頭から探していると出す",
      files: [{ files: ["src/a.ts"], truncated: true }],
      shown: [
        "ファイルを読み込んでいます…",
        "1 件　ファイルが多いため、先頭の 20,000 件から探しています",
        ["src/a.ts"],
      ],
    },
  ])("@ の語のファイルの一覧: $name", async ({ files, shown }) => {
    const responses = [...files];
    let release = () => {};
    const list = vi.fn<ConversationApi["files"]>(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      const next = responses.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    const { controller } = await mount(fakeApi({ files: list }));
    key(main(), "i");
    type(prompt(), "@");
    const loading = completionRows();
    await act(async () => release());
    const settled =
      typeof completionRows() === "string"
        ? completionRows()
        : screen.getByLabelText("補完の候補").lastElementChild!.firstElementChild!.textContent;
    type(prompt(), "a");
    await act(async () => release());
    expect({
      rows: [loading, settled, completionRows()],
      notice: controller.snapshot().notice,
    }).toEqual({
      rows: [shown[0], shown[1], (shown[2] as string[]).map((path) => `>${path} `)],
      notice: null,
    });
  });
  it("（US-082）@~/ のようにパスで書き始めると、そのディレクトリの直下が並び、ディレクトリを Enter で入れると空白を置かずに中が並び、ファイルは @<パス> で、空白を含むディレクトリは引用符で囲んで入れる", async () => {
    const listings: Record<string, Awaited<ReturnType<ConversationApi["directory"]>>> = {
      "~/": {
        entries: [
          { name: "srv.log", directory: false },
          { name: "src", directory: true },
          { name: "docs", directory: true },
        ],
        truncated: false,
        status: "listed",
      },
      "~/src/": {
        entries: [
          { name: "shop-web", directory: true },
          { name: "my notes", directory: true },
          { name: "app.ts", directory: false },
        ],
        truncated: false,
        status: "listed",
      },
    };
    const directory = vi.fn<ConversationApi["directory"]>(async (_id, path) => listings[path]!);
    const files = vi.fn<ConversationApi["files"]>(async () => ({ files: [], truncated: false }));
    await mount(fakeApi({ directory, files }));
    key(main(), "i");
    type(prompt(), "直して @~/sr");
    await flush();
    const listed = completionRows();
    key(prompt(), "Enter");
    const entered = prompt().state.doc.toString();
    await flush();
    const inside = completionRows();
    key(prompt(), "Enter");
    type(prompt(), "と @~/src/my");
    key(prompt(), "Enter");
    expect({
      listed,
      entered,
      inside,
      text: prompt().state.doc.toString(),
      loaded: directory.mock.calls,
      files: files.mock.calls,
    }).toEqual({
      listed: [">~/src/ ", " ~/srv.log "],
      entered: "直して @~/src/",
      inside: [">~/src/app.ts ", " ~/src/my notes/ ", " ~/src/shop-web/ "],
      text: '直して @~/src/app.ts と @"~/src/my notes/" ',
      loaded: [
        ["c1", "~/"],
        ["c1", "~/src/"],
      ],
      files: [],
    });
  });
  it.each([
    {
      name: "読めないと失敗の案内を出し、覚えずに次に打ったときに読み直す",
      responses: [
        new ConversationApiError(503, "runner_unavailable", "サーバーにつながりません"),
        { entries: [{ name: "a.ts", directory: false }], truncated: false, status: "listed" },
      ],
      settled: "ファイルの一覧を読み込めませんでした: サーバーにつながりません",
      after: [">~/src/a.ts "],
      calls: ["~/src/", "~/src/"],
    },
    {
      name: "5,000 件で切れた中身では、下の段に先頭から探していると出す",
      responses: [
        { entries: [{ name: "a.ts", directory: false }], truncated: true, status: "listed" },
      ],
      settled: "1 件　項目が多いため、名前の順の先頭 5,000 件から探しています",
      after: [">~/src/a.ts "],
      calls: ["~/src/"],
    },
    {
      name: "読む権限が無いか読み切れないディレクトリでは、読めない案内を出す",
      responses: [{ entries: [], truncated: false, status: "unreadable" }],
      settled: "ディレクトリを読めません: ~/src/",
      after: "ディレクトリを読めません: ~/src/",
      calls: ["~/src/"],
    },
    {
      name: "無いディレクトリでは、ウィンドウを出さない",
      responses: [{ entries: [], truncated: false, status: "missing" }],
      settled: null,
      after: null,
      calls: ["~/src/"],
    },
  ] as const)(
    "@ の語のパスのディレクトリの中: $name",
    async ({ responses, settled, after, calls }) => {
      const queue = [...responses];
      let release = () => {};
      const directory = vi.fn<ConversationApi["directory"]>(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        const next = queue.shift()!;
        if (next instanceof Error) throw next;
        return { ...next, entries: [...next.entries] };
      });
      const { controller } = await mount(fakeApi({ directory }));
      key(main(), "i");
      type(prompt(), "@~/src/");
      const loading = completionRows();
      await act(async () => release());
      const rows = completionRows();
      const shown = Array.isArray(rows)
        ? screen.getByLabelText("補完の候補").lastElementChild!.firstElementChild!.textContent
        : rows;
      type(prompt(), "a");
      await act(async () => release());
      expect({
        rows: [loading, shown, completionRows()],
        calls: directory.mock.calls.map(([, path]) => path),
        notice: controller.snapshot().notice,
      }).toEqual({
        rows: ["ファイルを読み込んでいます…", settled, after],
        calls,
        notice: null,
      });
    },
  );
  it("@ の語を打ち終えたあいだにファイルの一覧の失敗が届くと、次に @ を打ったときに読み直して候補を並べる", async () => {
    const responses: (Error | { files: string[]; truncated: boolean })[] = [
      new ConversationApiError(503, "runner_unavailable", "サーバーにつながりません"),
      { files: ["src/a.ts"], truncated: false },
    ];
    let release = () => {};
    const list = vi.fn<ConversationApi["files"]>(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      const next = responses.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    await mount(fakeApi({ files: list }));
    key(main(), "i");
    type(prompt(), "@");
    type(prompt(), " ");
    await act(async () => release());
    type(prompt(), "@");
    const reloading = completionRows();
    await act(async () => release());
    expect({ reloading, listed: completionRows(), calls: list.mock.calls.length }).toEqual({
      reloading: "ファイルを読み込んでいます…",
      listed: [">src/a.ts "],
      calls: 2,
    });
  });
  it("スキルの一覧が読み込み中のあいだは案内を出し、1 秒後の問い合わせで一覧が届くと候補を並べる", async () => {
    const clock = fakeClock();
    const commands = vi.fn<ConversationApi["commands"]>(async () =>
      clock.time < 3000 ? { commands: [], loading: true } : { commands: skillList, loading: false },
    );
    await mount(fakeApi({ commands }), [], clock.schedule, () => clock.time);
    key(main(), "i");
    type(prompt(), "/");
    await flush();
    const loading = completionRows();
    await clock.advance(1000);
    const before = completionRows();
    await clock.advance(1000);
    expect({ loading, before, after: completionRows() }).toEqual({
      loading: "スキルを読み込んでいます…",
      before: "スキルを読み込んでいます…",
      after: [">/dev-spec 設計を進める", " /review レビューする"],
    });
  });
  it("スキルの一覧が 30 秒たっても読み込み中なら、問い合わせをやめて失敗の案内を出す", async () => {
    const clock = fakeClock();
    const commands = vi.fn<ConversationApi["commands"]>(async () => ({
      commands: [],
      loading: true,
    }));
    await mount(fakeApi({ commands }), [], clock.schedule, () => clock.time);
    key(main(), "i");
    type(prompt(), "/");
    await flush();
    const asked = commands.mock.calls.length;
    await clock.advance(29_000);
    const before = completionRows();
    await clock.advance(1_000);
    const after = completionRows();
    await clock.advance(5_000);
    expect({ before, after, asked: commands.mock.calls.length - asked }).toEqual({
      before: "スキルを読み込んでいます…",
      after: "スキルの一覧を読み込めませんでした: 30 秒たっても届きませんでした",
      asked: 30,
    });
  });
  it("スキルの一覧の問い合わせが失敗したら、/ の語のウィンドウに message を出し、お知らせは出さない", async () => {
    const { controller } = await mount(
      fakeApi({
        commands: async () => {
          throw new ConversationApiError(
            500,
            "commands_failed",
            "スキルの一覧を読み込めませんでした: ログインが切れています",
          );
        },
      }),
    );
    key(main(), "i");
    type(prompt(), "/");
    await flush();
    expect({ rows: completionRows(), notice: controller.snapshot().notice }).toEqual({
      rows: "スキルの一覧を読み込めませんでした: ログインが切れています",
      notice: null,
    });
  });
  it("会話を開いたときのスキルの一覧の問い合わせが失敗しても、入力欄を開くと問い合わせ直して候補を並べる", async () => {
    let failing = true;
    await mount(
      fakeApi({
        commands: async () => {
          if (failing)
            throw new ConversationApiError(
              500,
              "commands_failed",
              "スキルの一覧を読み込めませんでした: ログインが切れています",
            );
          return { commands: skillList, loading: false };
        },
      }),
    );
    failing = false;
    key(main(), "i");
    type(prompt(), "/");
    await flush();
    expect(completionRows()).toEqual([">/dev-spec 設計を進める", " /review レビューする"]);
  });
  it("（US-015）503 の送信失敗で本文と未送信の理由が入力欄に残る", async () => {
    const api = fakeApi({
      send: createConversationApi(
        async () =>
          new Response(
            JSON.stringify({
              error: { code: "runner_unavailable", message: "ランナーにつながりません" },
            }),
            { status: 503 },
          ),
      ).send,
    });
    await mount(api);
    key(main(), "i");
    act(() => prompt().dispatch({ changes: { from: 0, insert: "残す指示" } }));
    key(prompt(), "Escape");
    key(prompt(), "Enter");
    await flush();
    expect(prompt().state.doc.toString()).toBe("残す指示");
    expect(
      screen.getByText("未送信: ランナーにつながりません", { exact: true }),
    ).toBeInTheDocument();
  });
  it.each([
    { connection: "初回の購読", later: false, expected: "one\n" },
    { connection: "最初の文字が届く前の再購読", later: true, expected: "one plus\n" },
    { connection: "ランナーだけが切断", later: true, expected: "one plus\n" },
    { connection: "切断中に前の発言が確定", later: false, expected: "one\n" },
  ])(
    "同じ節が並んで確定しても、検索して選んだ行の続きまでコピーする ($connection)",
    async ({ connection, later, expected }) => {
      const { session, controller } = await mount();
      const write = vi.fn(async (_text: string) => {});
      controller.options.clipboard = { secure: true, write, fallback: vi.fn(), notify: vi.fn() };
      const partial = "<details>\n<summary>Results</summary>\none";
      await act(async () => {
        session.expectReplay();
        await session.settleReplay();
        const runner = (connected: boolean) =>
          session.receive({ topic: "app", type: "runner", seq: 1, payload: { connected } });
        runner(true);
        if (connection === "ランナーだけが切断" || connection === "切断中に前の発言が確定") {
          runner(false);
          if (!later)
            session.receiveEvent({
              seq: 1,
              createdAt: 0,
              type: "assistant_text",
              payload: { text: "前の発言", parent_tool_use_id: null },
            });
          runner(true);
        } else if (later) {
          session.connection(true);
          session.expectReplay();
        }
        session.delta(partial);
      });
      await flush();
      const view = main();
      key(view, "/");
      const input = view.dom.querySelector(".cm-vim-panel input")!;
      fireEvent.input(input, { target: { value: "one" } });
      fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
      key(view, "V");
      act(() =>
        session.receiveEvent({
          seq: session.receivedThrough() + 1,
          createdAt: 0,
          type: "assistant_text",
          payload: {
            text: partial + "\n</details>\n\n" + partial + " plus\n</details>\nmore",
            parent_tool_use_id: null,
          },
        }),
      );
      await flush();
      const expanded = [...view.contentDOM.querySelectorAll("button[data-md-fold]")].map((button) =>
        button.getAttribute("aria-expanded"),
      );
      await act(async () => key(view, "y"));
      expect(expanded).toEqual(later ? ["false", "true"] : ["true", "false"]);
      expect(write.mock.calls).toEqual([[expected]]);
    },
  );

  it.each(["切断の表示後", "切断が表示される前"])(
    "%sに復帰し、開いた節の前に見出しも本文も同じ節が補われても、元の節だけが開く",
    async (timing) => {
      const { session } = await mount();
      const intro = "Intro\n".repeat(9);
      const section = "<details>\n<summary>Results</summary>\none\n</details>\n";
      act(() => {
        session.delta(intro);
        if (timing === "切断の表示後") session.connection(false);
        session.connection(true);
        if (timing === "切断が表示される前") session.expectReplay();
        session.delta(section);
      });
      await flush();
      fireEvent.click(main().contentDOM.querySelector("button[data-md-fold]")!);
      act(() =>
        session.receiveEvent({
          seq: 1,
          createdAt: 0,
          type: "assistant_text",
          payload: { text: intro + section + section, parent_tool_use_id: null },
        }),
      );
      await flush();
      expect(
        [...main().contentDOM.querySelectorAll("button[data-md-fold]")].map((button) =>
          button.getAttribute("aria-expanded"),
        ),
      ).toEqual(["false", "true"]);
      expect(getCM(main())?.getCursor()).toEqual({ line: 15, ch: 9 });
    },
  );

  it("（US-014）delta を末尾へ逐次追加し、保存した発言が届くと一度だけ表示し、番の終わりでも消す", async () => {
    const { session } = await mount();
    act(() => {
      session.receive({
        topic: "conversation:c1",
        seq: 0,
        type: "delta",
        payload: { text: "調べ" },
      });
      session.receive({
        topic: "conversation:c1",
        seq: 0,
        type: "delta",
        payload: { text: "ています" },
      });
    });
    await flush();
    expect(main().state.doc.toString()).toBe("AI\n調べています");
    act(() => session.delta("\n**太字**\n次"));
    await flush();
    expect(
      [...main().contentDOM.querySelectorAll(".cm-file-strong")].map((el) => el.textContent),
    ).toEqual(["太字"]);
    act(() =>
      session.receiveEvent({
        seq: 1,
        createdAt: 0,
        type: "assistant_text",
        payload: { text: "調べました", parent_tool_use_id: null },
      }),
    );
    await flush();
    expect(main().state.doc.toString()).toBe("AI\n調べました");
    act(() => session.delta("続き"));
    await flush();
    expect(main().state.doc.toString()).toBe("AI\n調べました\nAI\n続き");
    act(() =>
      session.receiveEvent({
        seq: 2,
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
      }),
    );
    await flush();
    expect(main().state.doc.toString()).toBe("AI\n調べました");
  });
  it("（US-014）ツールの結果の画像を並びに出し、読み込めない画像は見つからないと出し、2 件目の行で Enter を押すと結果の画像の並びの 2 件目からモーダルに出す", async () => {
    const urls = ["A", "B"].map(
      (id) => `/api/conversations/c1/images/01J000000000000000000000${id}0`,
    );
    const opened = vi.spyOn(window, "open").mockImplementation(() => null);
    onTestFinished(() => opened.mockRestore());
    const { controller } = await mount(
      fakeApi({
        events: async () => ({
          events: [
            {
              seq: 1,
              createdAt: 0,
              type: "tool_use",
              payload: {
                tool_use_id: "t",
                name: "take_screenshot",
                input: {},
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
                content: "Took a screenshot.",
                truncated: false,
                bytes: 18,
                images: ["A", "B"].map((id) => ({
                  id: `01J000000000000000000000${id}0`,
                  media_type: "image/png",
                })),
              },
            },
          ],
          lastSeq: 2,
          hasMore: false,
        }),
      }),
    );
    expect(screen.queryByRole("img", { name: "画像 1 / 2" })).toBeNull();
    await openToolGroups();
    await openLine("  ▸ 結果を表示 (1 行・画像 2 件)");
    const image = screen.getByRole("img", { name: "画像 1 / 2" });
    expect(image).toHaveAttribute("src", urls[0]);
    act(() => {
      fireEvent.error(image);
    });
    expect(screen.getByText("画像が見つかりません", { exact: true })).toBeVisible();
    await openLine("     画像 2 / 2");
    expect({ modal: controller.snapshot().imageModal, opened: opened.mock.calls }).toEqual({
      modal: { urls, index: 1 },
      opened: [],
    });
  });
  it("（US-047）発言の画像を本文の後の並びに畳まずに出し、画像 2 件の 2 件目の行で Enter を押すと発言の画像の並びの 2 件目からモーダルに出す", async () => {
    const urls = ["A", "B"].map(
      (id) => `/api/conversations/c1/images/01J000000000000000000000${id}0`,
    );
    const opened = vi.spyOn(window, "open").mockImplementation(() => null);
    onTestFinished(() => opened.mockRestore());
    const { controller } = await mount(
      fakeApi({
        events: async () => ({
          events: [
            {
              seq: 1,
              createdAt: 0,
              type: "user_message",
              payload: {
                text: "ここを直して",
                images: ["A", "B"].map((id) => ({
                  path: `images/c1/01J000000000000000000000${id}0.png`,
                  media_type: "image/png",
                })),
                origin: "developer",
              },
            },
          ],
          lastSeq: 1,
          hasMore: false,
        }),
      }),
    );
    await flush();
    expect(screen.getByRole("img", { name: "画像 2 / 2" })).toHaveAttribute("src", urls[1]);
    await openLine("画像 2 / 2");
    expect({ modal: controller.snapshot().imageModal, opened: opened.mock.calls }).toEqual({
      modal: { urls, index: 1 },
      opened: [],
    });
  });
  it("（US-077）画像の記法がある行で Enter を押すと、その画像が画面に重ねたモーダルに大きく出て、H / L で同じ発言かファイルのほかの画像に替わる", async () => {
    const local = (path: string) => `/api/local-images?path=${encodeURIComponent(path)}`;
    const text = (seq: number, body: string): Event => ({
      seq,
      createdAt: 0,
      type: "assistant_text",
      payload: { text: body, parent_tool_use_id: null },
    });
    const { controller } = await mount(
      fakeApi({
        events: async () => ({
          events: [
            text(
              1,
              "変更前 ![前](/tmp/before.png)\n\n| 画面 |\n| --- |\n| ![表](docs/cell.png) |\n\n変更後 ![後](/tmp/after.png)",
            ),
            text(2, "別の発言 ![別](/tmp/other.png)"),
          ],
          lastSeq: 2,
          hasMore: false,
        }),
      }),
    );
    const urls = [
      local("/tmp/before.png"),
      "/api/conversations/c1/files/image?path=docs%2Fcell.png",
      local("/tmp/after.png"),
    ];
    const view = main();
    const lineOf = (start: string) =>
      Array.from({ length: view.state.doc.lines }, (_, i) => view.state.doc.line(i + 1)).find(
        (line) => line.text.startsWith(start),
      )!;
    const frame = (alt: string) =>
      view.contentDOM.querySelector(`.cm-md-images img[alt="${alt}"]`)!.parentElement!;

    await openLine(lineOf("変更後").text);
    const entered = controller.snapshot().imageModal;
    key(view, "H");
    const previous = controller.snapshot().imageModal?.index;
    key(view, "L");
    expect({ entered, previous, next: controller.snapshot().imageModal?.index }).toEqual({
      entered: { urls, index: 2 },
      previous: 1,
      next: 2,
    });
    act(() => controller.closeImageModal());

    const cellImage = () =>
      view.contentDOM.querySelector<HTMLImageElement>('.cm-md-cell-image img[alt="表"]')!;
    Object.defineProperty(cellImage(), "naturalWidth", { value: 64 });
    Object.defineProperty(cellImage(), "naturalHeight", { value: 32 });
    act(() => {
      fireEvent.load(cellImage());
    });
    await flush();
    act(() => {
      fireEvent.doubleClick(cellImage());
    });
    expect(controller.snapshot().imageModal).toEqual({ urls, index: 1 });
    act(() => controller.closeImageModal());
    act(() => {
      fireEvent.click(cellImage());
    });
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe(
      "| ![表](docs/cell.png) |",
    );

    act(() => {
      fireEvent.click(frame("前"));
    });
    expect({
      line: view.state.doc.lineAt(view.state.selection.main.head).text,
      modal: controller.snapshot().imageModal,
    }).toEqual({ line: lineOf("変更前").text, modal: null });

    act(() => {
      fireEvent.doubleClick(frame("前"));
    });
    expect(controller.snapshot().imageModal).toEqual({ urls, index: 0 });
    act(() => controller.closeImageModal());

    act(() => {
      fireEvent.error(frame("前").querySelector("img")!);
    });
    await openLine(lineOf("変更前").text);
    const failedLine = controller.snapshot().imageModal;
    await openLine(lineOf("変更後").text);
    expect({ failedLine, after: controller.snapshot().imageModal }).toEqual({
      failedLine: null,
      after: { urls: urls.slice(1), index: 1 },
    });
  });
  it("（US-047）発言の画像の並びにもあなたの帯を付けて並びの下で角を丸め、ツールの結果の画像の並びには付けない", async () => {
    await mount(
      fakeApi({
        events: async () => ({
          events: [
            {
              seq: 1,
              createdAt: 0,
              type: "user_message",
              payload: {
                text: "ここを直して",
                images: [
                  { path: "images/c1/01J0000000000000000000000A.png", media_type: "image/png" },
                  { path: "images/c1/01J0000000000000000000000B.png", media_type: "image/png" },
                ],
                origin: "developer",
              },
            },
            {
              seq: 2,
              createdAt: 0,
              type: "tool_use",
              payload: {
                tool_use_id: "t",
                name: "take_screenshot",
                input: {},
                parent_tool_use_id: null,
              },
            },
            {
              seq: 3,
              createdAt: 0,
              type: "tool_result",
              payload: {
                tool_use_id: "t",
                is_error: false,
                content: "",
                truncated: false,
                bytes: 0,
                images: [{ id: "01J0000000000000000000000C", media_type: "image/png" }],
              },
            },
          ],
          lastSeq: 3,
          hasMore: false,
        }),
      }),
    );
    await openToolGroups();
    await openLine("  ▸ 結果を表示 (画像 1 件)");
    const row = (name: string) => screen.getByRole("img", { name }).closest(".cm-line")!;
    const bands = (name: string, classes: string[]) =>
      classes.filter((band) => row(name).classList.contains(band));
    expect({
      sent: ["画像 1 / 2", "画像 2 / 2"].map((name) =>
        bands(name, ["cm-band-you", "cm-band-last"]),
      ),
      result: bands("画像 1 / 1", ["cm-band-you", "cm-band-ai"]),
      sameRow: row("画像 1 / 2") === row("画像 2 / 2"),
    }).toEqual({
      sent: [
        ["cm-band-you", "cm-band-last"],
        ["cm-band-you", "cm-band-last"],
      ],
      result: ["cm-band-ai"],
      sameRow: true,
    });
  });
  describe("（US-014）画像の並び", () => {
    const screenshot = (seq: number, id: string): Event[] => [
      {
        seq,
        createdAt: 0,
        type: "tool_use",
        payload: { tool_use_id: id, name: "take_screenshot", input: {}, parent_tool_use_id: null },
      },
      {
        seq: seq + 1,
        createdAt: 0,
        type: "tool_result",
        payload: {
          tool_use_id: id,
          is_error: false,
          content: "",
          truncated: false,
          bytes: 0,
          images: Array.from({ length: id === "three" ? 3 : 1 }, (_, index) => ({
            id: `01J00000000000000000000${id === "three" ? "T" : "O"}0${index}`,
            media_type: "image/png",
          })),
        },
      },
    ];
    const threeUrls = [0, 1, 2].map(
      (index) => `/api/conversations/c1/images/01J00000000000000000000T0${index}`,
    );
    async function mountRows(order: ["three", "one"] | ["one", "three"] = ["three", "one"]) {
      const mounted = await mount(
        fakeApi({
          events: async () => ({
            events: [...screenshot(1, order[0]), ...screenshot(3, order[1])],
            lastSeq: 4,
            hasMore: false,
          }),
        }),
      );
      await openToolGroups();
      await openLine("  ▸ 結果を表示 (画像 3 件)");
      await openLine("  ▸ 結果を表示 (画像 1 件)");
      return mounted;
    }
    const cursorText = () => main().state.doc.lineAt(main().state.selection.main.head).text;
    const selectedImages = () =>
      Array.from(main().contentDOM.querySelectorAll(".cm-image-selected img"), (image) =>
        image.getAttribute("alt"),
      );
    function docLine(text: string) {
      const { doc } = main().state;
      return Array.from({ length: doc.lines }, (_, i) => doc.line(i + 1)).find(
        (line) => line.text === text,
      )!;
    }
    function place(text: string) {
      act(() => main().dispatch({ selection: { anchor: docLine(text).from } }));
    }
    it("l と h で同じ並びの右と左の画像の行へ移り、3 枚の並びの 1 枚目で h、3 枚目で l を押してもカーソルの行は動かない", async () => {
      await mountRows();
      place("  ⎿  画像 1 / 3");
      key(main(), "h");
      const firstH = cursorText();
      key(main(), "l");
      const firstL = cursorText();
      key(main(), "l");
      key(main(), "l");
      const lastL = cursorText();
      key(main(), "h");
      expect([firstH, firstL, lastL, cursorText()]).toEqual([
        "  ⎿  画像 1 / 3",
        "     画像 2 / 3",
        "     画像 3 / 3",
        "     画像 2 / 3",
      ]);
    });
    it("2 枚目の画像をクリックするとカーソルが 2 枚目の行へ移ってモーダルは開かず、ダブルクリックすると 3 件の並びの 2 件目からモーダルに出る", async () => {
      const { controller } = await mountRows();
      place("  ⎿  画像 1 / 1");
      fireEvent.click(screen.getByRole("img", { name: "画像 2 / 3" }), { detail: 1 });
      await act(async () => {});
      const clicked = { line: cursorText(), modal: controller.snapshot().imageModal };
      fireEvent.click(screen.getByRole("img", { name: "画像 2 / 3" }), { detail: 2 });
      fireEvent.doubleClick(screen.getByRole("img", { name: "画像 2 / 3" }));
      await act(async () => {});
      expect({ clicked, modal: controller.snapshot().imageModal }).toEqual({
        clicked: { line: "     画像 2 / 3", modal: null },
        modal: { urls: threeUrls, index: 1 },
      });
    });
    it("ビジュアルモードのあいだは画像の行で h / l を押してもカーソルの行が動かず、範囲に入った画像だけに選んだ範囲の枠が付く", async () => {
      await mountRows();
      place("     画像 2 / 3");
      key(main(), "V");
      key(main(), "l");
      key(main(), "h");
      await act(async () => {});
      expect({
        line: cursorText(),
        selected: Array.from(
          main().contentDOM.querySelectorAll(".cm-image-selected img"),
          (image) => image.getAttribute("alt"),
        ),
      }).toEqual({ line: "     画像 2 / 3", selected: ["画像 2 / 3"] });
    });
    it("矩形の選択の範囲が 1 枚目から 3 枚目の行にまたがると、主の範囲の外の行や、行の文字より右で空になった行の画像にも選んだ範囲の枠が付く", async () => {
      await mountRows();
      const [first, second, third] = ["  ⎿  画像 1 / 3", "     画像 2 / 3", "     画像 3 / 3"].map(
        docLine,
      );
      act(() =>
        main().dispatch({
          selection: EditorSelection.create(
            [
              EditorSelection.range(first.from, first.from + 2),
              EditorSelection.cursor(second.to),
              EditorSelection.range(third.from, third.from + 2),
            ],
            0,
          ),
        }),
      );
      await act(async () => {});
      expect(selectedImages()).toEqual(["画像 1 / 3", "画像 2 / 3", "画像 3 / 3"]);
    });
    function stubRunLayout() {
      const rects: Record<string, DOMRect> = {
        "画像 1 / 1": new DOMRect(0, 0, 380, 100),
        "画像 1 / 3": new DOMRect(10, 0, 130, 100),
        "画像 2 / 3": new DOMRect(150, 0, 130, 100),
        "画像 3 / 3": new DOMRect(305, 0, 130, 100),
      };
      const alt = (element: Element) =>
        element.querySelector(".cm-image-item img")?.getAttribute("alt");
      const spies = [
        vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
          this: Element,
        ) {
          return this.classList.contains("cm-image-item")
            ? rects[alt(this) ?? ""]!
            : new DOMRect(0, 0, 0, 0);
        }),
        vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
          this: HTMLElement,
        ) {
          return alt(this)?.endsWith(" / 3") ? 300 : 400;
        }),
        vi
          .spyOn(EditorView.prototype, "coordsAtPos")
          .mockReturnValue({ left: 310, right: 310, top: 0, bottom: 0 }),
      ];
      const restore = () => spies.forEach((spy) => spy.mockRestore());
      onTestFinished(restore);
      return restore;
    }
    it("j で並びに入ると、入った並びの見える範囲で見えている画像のうち、移る前の横の位置に近い画像を選び、上の別の並びの見える範囲では選ばない", async () => {
      await mountRows(["one", "three"]);
      stubRunLayout();
      act(() => main().dispatch({ selection: { anchor: docLine("  ⎿  画像 1 / 3").from - 1 } }));
      key(main(), "j");
      await flush();
      await flush();
      expect({ line: cursorText(), selected: selectedImages() }).toEqual({
        line: "     画像 2 / 3",
        selected: [],
      });
    });
    it("矩形の選択のまま j で並びに入ると、近い見えている画像の行を選び直して矩形の範囲を始まりの行から保ち、続く j でも始まりの行を残す", async () => {
      await mountRows(["one", "three"]);
      const restoreLayout = stubRunLayout();
      act(() => main().dispatch({ selection: { anchor: docLine("  ⎿  画像 1 / 3").from - 1 } }));
      key(main(), "v", { ctrlKey: true });
      key(main(), "j");
      await flush();
      await flush();
      const block = () => {
        const { doc, selection } = main().state;
        return {
          line: cursorText(),
          ranges: selection.ranges.map(({ from, to }) => {
            const line = doc.lineAt(from);
            return [line.text, from - line.from, to - line.from];
          }),
          selected: selectedImages(),
        };
      };
      const entered = block();
      restoreLayout();
      key(main(), "j");
      await flush();
      expect({ entered, next: block() }).toEqual({
        entered: {
          line: "     画像 2 / 3",
          ranges: [
            ["  ▾ 結果を隠す (画像 3 件)", 13, 18],
            ["  ⎿  画像 1 / 3", 13, 13],
            ["     画像 2 / 3", 13, 13],
          ],
          selected: ["画像 1 / 3", "画像 2 / 3"],
        },
        next: {
          line: "     画像 3 / 3",
          ranges: [
            ["  ▾ 結果を隠す (画像 3 件)", 13, 18],
            ["  ⎿  画像 1 / 3", 13, 13],
            ["     画像 2 / 3", 13, 13],
            ["     画像 3 / 3", 13, 13],
          ],
          selected: ["画像 1 / 3", "画像 2 / 3", "画像 3 / 3"],
        },
      });
    });
    it("V の範囲の始まりが並びの下にあるとき、k で並びに入ると近い見えている画像の行を選び直し、範囲を始まりの行まで保つ", async () => {
      await mountRows();
      const one = docLine("  ⎿  画像 1 / 1");
      const third = docLine("     画像 3 / 3");
      place("  ⎿  画像 1 / 1");
      key(main(), "V");
      key(main(), "k");
      await flush();
      stubRunLayout();
      act(() => main().dispatch({ selection: EditorSelection.single(one.to, third.from) }));
      await flush();
      await flush();
      expect({ line: cursorText(), selected: selectedImages() }).toEqual({
        line: "     画像 2 / 3",
        selected: ["画像 2 / 3", "画像 3 / 3", "画像 1 / 1"],
      });
    });
    it("V の範囲の始まりが並びの中にあるとき、上下の移動で並びの外から戻ると近い見えている画像の行を選び直し、始まりの行の画像を範囲に残す", async () => {
      await mountRows();
      place("     画像 3 / 3");
      key(main(), "V");
      key(main(), "j");
      await flush();
      const third = docLine("     画像 3 / 3");
      stubRunLayout();
      act(() => main().dispatch({ selection: EditorSelection.single(third.from, third.to) }));
      await flush();
      await flush();
      expect({ line: cursorText(), selected: selectedImages() }).toEqual({
        line: "     画像 2 / 3",
        selected: ["画像 2 / 3", "画像 3 / 3"],
      });
    });
    it("カーソルが並びに出入りしても、並びの画像の要素は作り直されず同じ要素のまま残る", async () => {
      await mountRows();
      const images = () =>
        ["画像 1 / 3", "画像 2 / 3", "画像 3 / 3"].map((name) => screen.getByRole("img", { name }));
      const before = images();
      place("  ⎿  画像 1 / 3");
      await flush();
      key(main(), "l");
      await flush();
      place("● take_screenshot()");
      await flush();
      expect({
        line: cursorText(),
        same: images().map((image, index) => image === before[index]),
      }).toEqual({ line: "● take_screenshot()", same: [true, true, true] });
    });
    it("各画像の左上に並びの中の番号を出す", async () => {
      await mountRows();
      expect(
        Array.from(
          main().contentDOM.querySelectorAll(".cm-image-number"),
          (number) => number.textContent,
        ),
      ).toEqual(["1", "2", "3", "1"]);
    });
    it("並びの後ろに行を追記しても、並びの画像の要素は作り直されず同じ要素のまま残る", async () => {
      const { session } = await mountRows();
      const before = ["画像 3 / 3", "画像 1 / 1"].map((name) => screen.getByRole("img", { name }));
      act(() =>
        session.receiveEvent({
          seq: 5,
          createdAt: 0,
          type: "assistant_text",
          payload: { text: "撮りました", parent_tool_use_id: null },
        }),
      );
      await flush();
      expect({
        appended: main().state.doc.toString().endsWith("撮りました"),
        same: ["画像 3 / 3", "画像 1 / 1"].map(
          (name, index) => screen.getByRole("img", { name }) === before[index],
        ),
      }).toEqual({ appended: true, same: [true, true] });
    });
  });
  it("（US-014）Agent の結果を開くと報告が AI の発言と同じく整って出て、同じ本文の Bash の結果は記号のまま出る", async () => {
    const report = "## 報告\n\n- **期限** は 30 分";
    const run = (seq: number, id: string, name: string, input: object): Event[] => [
      {
        seq,
        createdAt: 0,
        type: "tool_use",
        payload: { tool_use_id: id, name, input, parent_tool_use_id: null },
      },
      {
        seq: seq + 1,
        createdAt: 0,
        type: "tool_result",
        payload: { tool_use_id: id, is_error: false, content: report, truncated: false, bytes: 0 },
      },
    ];
    await mount(fakeApi(), [
      ...run(1, "agent", "Agent", { description: "調べる", prompt: "調べて" }),
      ...run(3, "bash", "Bash", { command: "cat report.md" }),
    ]);
    await openToolGroups();
    await openLine("  ▸ 結果を表示 (2 行)");
    await openLine("  ▸ 結果を表示 (2 行)");
    const parts = (selector: string) =>
      [...main().contentDOM.querySelectorAll(selector)].map((part) => part.textContent);

    expect(parts(".cm-file-heading-2")).toEqual(["報告"]);
    expect(parts(".cm-file-strong")).toEqual(["期限"]);
    expect(main().state.doc.toString().split("\n").slice(-3)).toEqual([
      "  ▾ 結果を隠す (2 行)",
      "  ⎿  ## 報告",
      "     - **期限** は 30 分",
    ]);
  });
  it("（US-016）質問の文は Markdown として整い、閉じていないコードの囲みは選択肢の行と次の問いに及ばない", async () => {
    if (question.type !== "question") throw new Error("質問の記録ではない");
    const [first, second] = question.payload.questions;
    await mount(fakeApi(), [
      {
        ...question,
        payload: {
          ...question.payload,
          questions: [
            { ...first, question: "戻す方法は?\n```ts\nconst a = 1;" },
            { ...second, question: "設定で変える?\n- `config.ts` を直す" },
          ],
        },
      },
    ]);
    const parts = (selector: string) =>
      [...main().contentDOM.querySelectorAll(selector)].map((part) => part.textContent);

    expect(parts(".cm-file-code-line")).toEqual(["const a = 1;"]);
    expect(parts(".cm-file-inline-code")).toEqual(["config.ts"]);
  });
  it("（US-016）選択は保存だけを行い、もう一度 Enter で外れ、未回答を残して送ると y の確認を出す", async () => {
    const { api, controller } = await mount(fakeApi(), [question]);
    await openLine("A");
    expect(api.saveAnswers).toHaveBeenLastCalledWith("c1", 1, {
      "0": { choices: ["A"], text: null },
    });
    expect(main().dom.querySelector(".cm-menu-done")?.textContent).toBe("A");
    expect(api.sendAnswers).toHaveBeenCalledTimes(0);
    await openLine("A");
    expect(api.saveAnswers).toHaveBeenLastCalledWith("c1", 1, { "0": { choices: [], text: null } });
    await openLine("B");
    await openLine("回答をまとめて送る (1 / 2 件)");
    expect(screen.getByLabelText("操作の確認").textContent).toBe(
      "答えていない質問が 1 件あります。このまま送りますか? (y / n)",
    );
    key(main(), "y");
    await flush();
    expect(api.sendAnswers).toHaveBeenCalledWith("c1", {
      questionSeq: 1,
      confirmUnanswered: true,
      confirmedAnswers: { "0": { choices: ["B"], text: null } },
    });
    expect(controller.snapshot().notice).toBeNull();
  });
  it("1 問も答えずに回答をまとめて送ろうとすると、送らずにエラーのメッセージを出す", async () => {
    const { api, controller } = await mount(fakeApi(), [question]);
    await openLine("回答をまとめて送る (0 / 2 件)");
    expect({
      sent: vi.mocked(api.sendAnswers).mock.calls,
      notice: controller.snapshot().notice,
    }).toEqual({
      sent: [],
      notice: {
        message: "回答がまだありません。選択肢を選ぶか、文章で答えてください",
        kind: "error",
      },
    });
  });
  it("文章で答えると、質問の下にまだ送っていない回答が出て、メッセージは出さない", async () => {
    const { api, controller } = await mount(fakeApi(), [question]);
    await openLine("Q1 に文章で答える");
    await act(async () => {
      await controller.submitPrompt("在庫から引く");
    });
    await flush();
    expect({
      saved: vi.mocked(api.saveAnswers).mock.lastCall,
      notice: controller.snapshot().notice,
    }).toEqual({
      saved: ["c1", 1, { "0": { choices: [], text: "在庫から引く" } }],
      notice: null,
    });
  });
  it.each([null, "stock-1"])(
    "届く前の指示を dd で取り消し、u で同じ本文か同じストック %s を預け直す",
    async (stockItemId) => {
      const queued = {
        id: "queue-1",
        text: "後の指示",
        images: [],
        position: 1,
        stockItemId,
        clientId: null,
        createdAt: 0,
      };
      const api = persistentQueueApi(queued);
      const { controller } = await mount(api);
      const view = main();
      const row = Array.from({ length: view.state.doc.lines }, (_, i) =>
        view.state.doc.line(i + 1),
      ).find((line) => line.text === "届く前の指示: 後の指示")!;
      act(() => view.dispatch({ selection: { anchor: row.from } }));
      key(view, "d");
      key(view, "d");
      await flush();
      expect(api.deleteQueue).toHaveBeenCalledWith("c1", "queue-1");
      expect(controller.snapshot().notice).toEqual({
        message: "預けた指示を取り消しました。u で戻せます",
        kind: "info",
      });
      key(view, "u");
      await flush();
      if (stockItemId)
        expect(api.sendStock).toHaveBeenCalledWith("c1", {
          kinds: "instructions",
          stockIds: ["stock-1"],
          clientRequestId: "message-id",
        });
      else
        expect(api.send).toHaveBeenCalledWith("c1", {
          text: "後の指示",
          images: [],
          mode: "send",
          clientMessageId: "message-id",
          preserveDraft: true,
          restoreDraft: {
            expected: { text: "後の指示", images: [], updatedAt: 1000, updatedBy: "other" },
            replacement: { text: "", images: [], updatedAt: 1001, updatedBy: "tab" },
          },
        });
    },
  );
  it("ストックの取消後に u を押すと、その件だけを既存の一括送信APIで送り直す", async () => {
    const requests: { url: string; method: string; body: unknown }[] = [];
    const sendStock = createConversationApi(async (url, init) => {
      requests.push({
        url: typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      return Response.json({ instructions: { count: 1, delivery: "queued" }, questions: [] });
    }).sendStock;
    const queued = {
      id: "queue-1",
      text: "この指示だけを戻す",
      images: [],
      position: 1,
      stockItemId: "stock-1",
      clientId: null,
      createdAt: 0,
    };
    await mount(fakeApi({ get: async () => ({ ...snapshot, queue: [queued] }), sendStock }));
    const view = main();
    const row = Array.from({ length: view.state.doc.lines }, (_, i) =>
      view.state.doc.line(i + 1),
    ).find((line) => line.text === "届く前の指示: この指示だけを戻す")!;
    act(() => view.dispatch({ selection: { anchor: row.from } }));
    key(view, "d");
    key(view, "d");
    await flush();
    key(view, "u");
    await flush();
    expect(requests).toEqual([
      {
        url: "/api/conversations/c1/stock/send",
        method: "POST",
        body: { kinds: "instructions", stockIds: ["stock-1"], clientRequestId: "message-id" },
      },
    ]);
  });
});

describe("（US-014）ツールの結果の開閉と結果の本文への移動", () => {
  const records = (id: string): Event[] =>
    id === "c1"
      ? [
          {
            seq: 1,
            createdAt: 0,
            type: "user_message",
            payload: { text: "テストを実行して", images: [], origin: "developer" },
          },
          {
            seq: 2,
            createdAt: 0,
            type: "tool_use",
            payload: {
              tool_use_id: "bash",
              name: "Bash",
              input: { command: "vp test --run" },
              parent_tool_use_id: null,
            },
          },
          {
            seq: 3,
            createdAt: 0,
            type: "tool_result",
            payload: {
              tool_use_id: "bash",
              is_error: false,
              content: "RUN\n\n  ✓ ok\n1 passed",
              truncated: false,
              bytes: 0,
            },
          },
          {
            seq: 4,
            createdAt: 0,
            type: "assistant_text",
            payload: { text: "最後の行", parent_tool_use_id: null },
          },
        ]
      : [
          {
            seq: 1,
            createdAt: 0,
            type: "assistant_text",
            payload: { text: "別の会話の行", parent_tool_use_id: null },
          },
        ];
  const folded = [
    "あなた",
    "テストを実行して",
    "AI",
    "▸ ツールの実行を表示 (1 件)",
    "AI",
    "最後の行",
  ].join("\n");
  const collapsed = [
    "あなた",
    "テストを実行して",
    "AI",
    "▾ ツールの実行を隠す (1 件)",
    "● Bash(vp test --run)",
    "  ▸ 結果を表示 (3 行)",
    "AI",
    "最後の行",
  ].join("\n");
  const opened = [
    "あなた",
    "テストを実行して",
    "AI",
    "▾ ツールの実行を隠す (1 件)",
    "● Bash(vp test --run)",
    "  ▾ 結果を隠す (3 行)",
    "  ⎿  RUN",
    "       ✓ ok",
    "     1 passed",
    "AI",
    "最後の行",
  ].join("\n");
  function conversationApp() {
    const api = fakeApi({
      get: async (id) => ({
        ...structuredClone(snapshot),
        conversation: {
          ...snapshot.conversation,
          id,
          title: id === "c1" ? "予約 API" : "別の会話",
          lastSeq: records(id).length,
        },
      }),
      events: async (id, after) => ({
        events: records(id).filter((record) => record.seq > after),
        lastSeq: records(id).length,
        hasMore: false,
      }),
    });
    const navigation = createNavigation({ kind: "home" }, () => {});
    const controller = new BufferController({ navigate: navigation.navigate });
    const workspace = createConversationWorkspace(
      api,
      controller,
      { clientId: "tab", id: () => "id", now: () => 0, schedule: () => () => {} },
      () => {
        throw new Error("このテストでは配信へ接続しない");
      },
    );
    const mounted = render(
      <SWRConfig value={{ provider: () => new Map(), revalidateOnFocus: false }}>
        <App
          controller={controller}
          navigation={navigation}
          loadScreen={workspace.loadScreen}
          connection={{ snapshot: () => false, subscribe: () => () => {} }}
        />
      </SWRConfig>,
    );
    const open = async (url: string, text: string) => {
      await act(() => controller.navigate(url));
      await screen.findByText(text, { exact: true });
      await flush();
    };
    return { controller, open, unmount: mounted.unmount };
  }
  it(
    "結果を開いて別の会話へ移って戻ると畳まれ、戻ったあとも要約の行の Enter で開閉でき、同じ会話を選び直しても開いたまま残る",
    async () => {
      const app = conversationApp();
      try {
        await app.open("/conversations/c1", "最後の行");
        expect(main().state.doc.toString()).toBe(folded);
        await openToolGroups();
        expect(main().state.doc.toString()).toBe(collapsed);
        expect(app.controller.currentLine()?.text).toBe("▾ ツールの実行を隠す (1 件)");
        await openLine("  ▸ 結果を表示 (3 行)");
        expect(main().state.doc.toString()).toBe(opened);
        expect(app.controller.currentLine()?.text).toBe("  ▾ 結果を隠す (3 行)");
        await app.open("/conversations/c1", "最後の行");
        expect(main().state.doc.toString()).toBe(opened);
        await openLine("  ▾ 結果を隠す (3 行)");
        expect(main().state.doc.toString()).toBe(collapsed);
        await openLine("  ▸ 結果を表示 (3 行)");
        await app.open("/conversations/c2", "別の会話の行");
        await app.open("/conversations/c1", "最後の行");
        expect(main().state.doc.toString()).toBe(folded);
        await openToolGroups();
        expect(main().state.doc.toString()).toBe(collapsed);
        await openLine("  ▸ 結果を表示 (3 行)");
        expect(main().state.doc.toString()).toBe(opened);
      } finally {
        app.unmount();
      }
    },
    navigationTestTimeout,
  );
  it(
    "URL で畳んだ結果の本文の行を指定して開くと、別の会話から戻ったときも結果を開いてその行と桁に移り、表示しない空白行なら要約の行に移る",
    async () => {
      const app = conversationApp();
      try {
        await app.open("/conversations/c1?seq=3&quoteLine=2&quoteColumn=7", "最後の行");
        expect(main().state.doc.toString()).toBe(opened);
        expect(app.controller.currentLine()?.text).toBe("       ✓ ok");
        expect(app.controller.currentColumn()).toBe(7);
        await app.open("/conversations/c2", "別の会話の行");
        await app.open("/conversations/c1?seq=3&quoteLine=1&quoteColumn=0", "最後の行");
        expect(main().state.doc.toString()).toBe(opened);
        expect(app.controller.currentLine()?.text).toBe("  ▾ 結果を隠す (3 行)");
      } finally {
        app.unmount();
      }
    },
    navigationTestTimeout,
  );
  it(
    "同じ会話を開いたまま引用の位置へ移ると、畳んだ結果を開いてその行に移り、別の会話から戻ったあとも同じに移る",
    async () => {
      const app = conversationApp();
      try {
        await app.open("/conversations/c1", "最後の行");
        let placed = false;
        act(() => {
          placed = app.controller.placeRecord("main", 3, 3, 6);
        });
        expect(placed).toBe(true);
        await flush();
        expect(main().state.doc.toString()).toBe(opened);
        expect(app.controller.currentLine()?.text).toBe("     1 passed");
        expect(app.controller.currentColumn()).toBe(6);
        await app.open("/conversations/c2", "別の会話の行");
        await app.open("/conversations/c1", "最後の行");
        expect(main().state.doc.toString()).toBe(folded);
        placed = false;
        act(() => {
          placed = app.controller.placeRecord("main", 3, 1, 0);
        });
        expect(placed).toBe(true);
        await flush();
        expect(main().state.doc.toString()).toBe(opened);
        expect(app.controller.currentLine()?.text).toBe("  ▾ 結果を隠す (3 行)");
      } finally {
        app.unmount();
      }
    },
    navigationTestTimeout,
  );
  const selectLine = (text: string) => {
    const view = main();
    const line = Array.from({ length: view.state.doc.lines }, (_, i) =>
      view.state.doc.line(i + 1),
    ).find((line) => line.text === text)!;
    act(() => view.dispatch({ selection: { anchor: line.from } }));
    return line.number - 1;
  };
  it(
    "結果の要約の行へ Ctrl+o で戻ると、畳んだまとまりだけが開いてその行に置かれる",
    async () => {
      const app = conversationApp();
      try {
        await app.open("/conversations/c1", "最後の行");
        await openToolGroups();
        const summary = selectLine("  ▸ 結果を表示 (3 行)");
        act(() => app.controller.pushJump("main", summary));
        selectLine("最後の行");
        await app.open("/conversations/c2", "別の会話の行");
        await act(() => app.controller.jumpBack());
        await screen.findByText("最後の行", { exact: true });
        await flush();
        expect(main().state.doc.toString()).toBe(collapsed);
        expect(app.controller.currentLine()?.text).toBe("  ▸ 結果を表示 (3 行)");
      } finally {
        app.unmount();
      }
    },
    navigationTestTimeout,
  );
  it(
    "覚えた位置の行が畳んだまとまりの中にあると、開き直したときにまとまりを開かずに要約の行に置かれる",
    async () => {
      const app = conversationApp();
      try {
        await app.open("/conversations/c1", "最後の行");
        await openToolGroups();
        selectLine("  ▸ 結果を表示 (3 行)");
        await app.open("/conversations/c2", "別の会話の行");
        await app.open("/conversations/c1", "最後の行");
        expect(main().state.doc.toString()).toBe(folded);
        expect(app.controller.currentLine()?.text).toBe("▸ ツールの実行を表示 (1 件)");
      } finally {
        app.unmount();
      }
    },
    navigationTestTimeout,
  );
});

it(
  "通常の会話購読で届くdelta一件を一度表示し、保存済みイベントへ重複せず置き換える",
  async () => {
    const controller = new BufferController({ url: "/conversations/c1" });
    const navigation = createNavigation({ kind: "conversation", id: "c1" }, () => {});
    const socket: RealtimeSocket = {
      onopen: null,
      onclose: null,
      onmessage: null,
      onerror: null,
      send: () => {},
      close: () => {},
    };
    const settingsChanged = vi.fn<() => void>();
    const workspace = createConversationWorkspace(
      fakeApi(),
      controller,
      { clientId: "tab", id: () => "id", now: () => 0, schedule: () => () => {} },
      () => socket,
      { settingsChanged },
    );
    const stop = workspace.start();
    socket.onopen?.();
    const mounted = render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <App controller={controller} navigation={navigation} loadScreen={workspace.loadScreen} />
      </SWRConfig>,
    );
    const receive = async (message: unknown) => {
      act(() => socket.onmessage?.({ data: JSON.stringify(message) }));
      await flush();
    };
    const expected = "AI\n独立試験の途中出力";
    try {
      await screen.findByRole("region", { name: "会話: 予約 API" });
      await receive({
        topic: "conversation:c1",
        seq: 0,
        type: "delta",
        payload: { text: "独立試験の途中出力" },
      });
      await waitFor(() => expect(main().state.doc.lines).toBe(2));
      const interim = main().state.doc.toString();
      await receive({
        topic: "conversation:c1",
        seq: 1,
        type: "event",
        payload: {
          type: "assistant_text",
          payload: { text: "独立試験の途中出力", parent_tool_use_id: null },
          conversation_id: "c1",
          seq: 1,
          created_at: 1,
          sdk_uuid: null,
        },
      });
      await waitFor(() => expect(main().state.doc.toString()).toBe(expected));
      expect([interim, main().state.doc.toString()]).toEqual([expected, expected]);
      const before = settingsChanged.mock.calls.length;
      await receive({
        topic: "app",
        seq: 0,
        type: "settings_changed",
        payload: { keymap: "updated" },
      });
      expect(settingsChanged).toHaveBeenCalledTimes(before + 1);
    } finally {
      mounted.unmount();
      stop();
    }
  },
  navigationTestTimeout,
);

describe("入力欄の画像の段", () => {
  const imageUrl = (id: string) => `/api/conversations/c1/images/${id}`;
  function withDraft(images: string[], overrides: Partial<ConversationApi> = {}) {
    const data = structuredClone(snapshot);
    data.draft = { text: "本文", images, updatedAt: 10, updatedBy: "other" };
    return { data, api: fakeApi({ get: async () => structuredClone(data), ...overrides }) };
  }
  function press(key: string, extra = {}) {
    act(() => {
      fireEvent.keyDown(document.activeElement!, { key, ...extra });
    });
  }
  function thumbnails() {
    return within(screen.getByRole("listbox", { name: "貼った画像" }))
      .getAllByRole("option")
      .map((option) => ({
        number: option.textContent,
        src: option.querySelector("img")?.getAttribute("src") ?? null,
        selected: option.getAttribute("aria-selected") === "true",
      }));
  }
  async function openImages(images: string[], overrides: Partial<ConversationApi> = {}) {
    const { data, api } = withDraft(images, overrides);
    const mounted = await mount(api, []);
    key(main(), "i");
    key(prompt(), "Escape");
    press("w", { ctrlKey: true });
    press("j");
    return { ...mounted, data };
  }
  const selected = () => thumbnails().findIndex((image) => image.selected) + 1;
  it("縮小を貼った順に番号付きで並べ、Ctrl+w j で最後の画像を選び、h と l は端で止まる", async () => {
    const { api } = withDraft(["img-a", "img-b", "img-c"]);
    const { controller } = await mount(api);
    key(main(), "i");
    key(prompt(), "Escape");
    const hint = () => screen.getByText(/^Enter 送る|^h l 選ぶ/).textContent;
    expect({ thumbnails: thumbnails(), hint: hint() }).toEqual({
      thumbnails: [
        { number: "1", src: imageUrl("img-a"), selected: false },
        { number: "2", src: imageUrl("img-b"), selected: false },
        { number: "3", src: imageUrl("img-c"), selected: false },
      ],
      hint: "Enter 送る　Ctrl+Enter 送る　Esc 閉じる (書きかけは残る)画像 3 件 (送信時に一緒に送る)Ctrl+w j 画像を選ぶ",
    });
    press("w", { ctrlKey: true });
    press("j");
    expect({
      selected: selected(),
      mode: within(screen.getByRole("status")).getByText("IMAGE").textContent,
      hint: hint(),
      status: screen.getByRole("status").textContent,
    }).toEqual({
      selected: 3,
      mode: "IMAGE",
      hint: "h l 選ぶ　d 外す　Enter 開く　Ctrl+w k 本文へ画像 3 件 (送信時に一緒に送る)",
      status: "IMAGE",
    });
    press("l");
    expect(selected()).toBe(3);
    press("h");
    press("h");
    press("h");
    expect(selected()).toBe(1);
    act(() => {
      fireEvent.error(screen.getByRole("img", { name: "画像 2" }));
    });
    expect(
      within(screen.getByRole("option", { name: "画像 2" })).getByText("見つかりません", {
        exact: true,
      }),
    ).toBeVisible();
    expect(controller.snapshot().prompt?.label).toBe("指示");
  });
  it("d で選んだ画像を外して番号を振り直し、同じ位置か 1 つ左を選び、すぐに書きかけを保存する", async () => {
    const { api, controller } = await openImages(["img-a", "img-b", "img-c"]);
    press("h");
    press("d");
    await act(async () => {});
    expect({
      thumbnails: thumbnails(),
      notice: controller.snapshot().notice,
      saved: vi.mocked(api.saveDraft).mock.calls.map(([, body]) => body.images),
    }).toEqual({
      thumbnails: [
        { number: "1", src: imageUrl("img-a"), selected: false },
        { number: "2", src: imageUrl("img-c"), selected: true },
      ],
      notice: null,
      saved: [["img-a", "img-c"]],
    });
    press("d");
    await act(async () => {});
    expect(thumbnails()).toEqual([{ number: "1", src: imageUrl("img-a"), selected: true }]);
    press("Escape");
    press("Enter");
    await flush();
    expect(api.send).toHaveBeenCalledWith("c1", {
      text: "本文",
      images: ["img-a"],
      mode: "send",
      clientMessageId: "message-id",
    });
  });
  it("最後の 1 枚を外すと縮小が消え、本文の Normal へ戻る", async () => {
    const { api, controller } = await openImages(["img-a"]);
    expect(controller.snapshot().mode).toBe("IMAGE");
    press("d");
    await act(async () => {});
    expect({
      images: screen.queryByRole("listbox", { name: "貼った画像" }),
      saved: vi.mocked(api.saveDraft).mock.calls.map(([, body]) => body.images),
      mode: controller.snapshot().mode,
      focused: document.activeElement === prompt().contentDOM,
      insert: getCM(prompt())?.state.vim?.insertMode,
    }).toEqual({ images: null, saved: [[]], mode: "NORMAL", focused: true, insert: false });
  });
  it("（US-047）2 枚目を選んで Enter を押すとモーダルに 2 枚目が出て L で 3 枚目に替わり、Esc で閉じると画像の段に戻って 2 枚目が選ばれている", async () => {
    const { controller } = await openImages(["img-a", "img-b", "img-c"]);
    press("h");
    press("Enter");
    const modal = () => {
      const dialog = screen.getByRole("dialog");
      return {
        name: dialog.getAttribute("aria-label"),
        src: within(dialog).getByRole("img").getAttribute("src"),
      };
    };
    const opened = modal();
    press("L");
    const next = modal();
    press("Escape");
    expect({
      opened,
      next,
      dialog: screen.queryByRole("dialog"),
      mode: controller.snapshot().mode,
      selected: selected(),
      focused: document.activeElement === screen.getByRole("listbox", { name: "貼った画像" }),
    }).toEqual({
      opened: { name: "画像 2 / 3", src: imageUrl("img-b") },
      next: { name: "画像 3 / 3", src: imageUrl("img-c") },
      dialog: null,
      mode: "IMAGE",
      selected: 2,
      focused: true,
    });
  });
  it("画像の段の Esc か Ctrl+w k で本文の Normal、i で本文の Insert へ戻る", async () => {
    const { controller } = await openImages(["img-a", "img-b"]);
    const body = () => ({
      mode: controller.snapshot().mode,
      selected: selected(),
      focused: document.activeElement === prompt().contentDOM,
    });
    press("Escape");
    expect(body()).toEqual({ mode: "NORMAL", selected: 0, focused: true });
    press("w", { ctrlKey: true });
    press("j");
    press("w", { ctrlKey: true });
    press("k");
    expect(body()).toEqual({ mode: "NORMAL", selected: 0, focused: true });
    press("w", { ctrlKey: true });
    press("j");
    press("i");
    expect({
      mode: controller.snapshot().mode,
      focused: document.activeElement === prompt().contentDOM,
      insert: getCM(prompt())?.state.vim?.insertMode,
    }).toEqual({ mode: "INSERT", focused: true, insert: true });
  });
  it("入力欄の外へ移るかコマンド行を開くと画像の段を抜け、戻ると本文の Normal になる", async () => {
    const { controller } = await openImages(["img-a", "img-b"]);
    let passed = false;
    act(() => {
      passed = fireEvent.keyDown(document.activeElement!, { key: "r", metaKey: true });
    });
    press(":");
    expect({ passed, command: controller.snapshot().command, selected: selected() }).toEqual({
      passed: true,
      command: "",
      selected: 2,
    });
    act(() => controller.closeCommand());
    expect({
      mode: controller.snapshot().mode,
      focused: document.activeElement === prompt().contentDOM,
      selected: selected(),
    }).toEqual({ mode: "NORMAL", focused: true, selected: 0 });
    press("w", { ctrlKey: true });
    press("j");
    press("w", { ctrlKey: true });
    press("h");
    const hint = () =>
      screen.getByText("画像 2 件 (送信時に一緒に送る)", { exact: true }).parentElement!
        .textContent;
    const onMain = hint();
    expect({ active: controller.snapshot().active, selected: selected() }).toEqual({
      active: "main",
      selected: 0,
    });
    press("w", { ctrlKey: true });
    press("j");
    expect({
      active: controller.snapshot().active,
      mode: controller.snapshot().mode,
      focused: document.activeElement === prompt().contentDOM,
      selected: selected(),
    }).toEqual({ active: "prompt", mode: "NORMAL", focused: true, selected: 0 });
    press("w", { ctrlKey: true });
    press("j");
    act(() => main().contentDOM.focus());
    const clicked = {
      active: controller.snapshot().active,
      mode: controller.snapshot().mode,
      selected: selected(),
      hint: hint(),
    };
    press("w", { ctrlKey: true });
    press("k");
    expect({ clicked, afterUp: controller.snapshot().active }).toEqual({
      clicked: { active: "main", mode: "NORMAL", selected: 0, hint: onMain },
      afterUp: "main",
    });
  });
  it("別の端末の保存で画像が変わっても選んだ画像を選び続け、消えたら同じ位置の画像を選ぶ", async () => {
    const { session, data } = await openImages(["img-a", "img-b", "img-c"]);
    press("h");
    const remote = async (images: string[], updatedAt: number) => {
      data.draft = { text: "本文", images, updatedAt, updatedBy: "other" };
      await act(async () => {
        session.receive({
          topic: "conversation:c1",
          seq: 0,
          type: "changed",
          payload: { parts: ["draft"] },
        });
      });
      await flush();
    };
    await remote(["img-x", "img-a", "img-b", "img-c"], 20);
    expect(thumbnails().map(({ number, selected }) => ({ number, selected }))).toEqual([
      { number: "1", selected: false },
      { number: "2", selected: false },
      { number: "3", selected: true },
      { number: "4", selected: false },
    ]);
    await remote(["img-x", "img-a", "img-c"], 30);
    expect(thumbnails()).toEqual([
      { number: "1", src: imageUrl("img-x"), selected: false },
      { number: "2", src: imageUrl("img-a"), selected: false },
      { number: "3", src: imageUrl("img-c"), selected: true },
    ]);
  });
  it.each([
    {
      operation: "d",
      remove: async () => {
        press("w", { ctrlKey: true });
        press("j");
        press("d");
        await act(async () => {});
        press("Escape");
      },
      images: ["img-q1"],
    },
    {
      operation: ":images clear",
      remove: async (controller: BufferController) => {
        await act(async () => controller.command("images clear"));
      },
      images: [],
    },
  ])(
    "届く前の指示を直している入力欄では、$operation がその指示の画像を外し、書きかけを保存しない",
    async ({ remove, images }) => {
      const data = structuredClone(snapshot);
      data.draft = { text: "書きかけ", images: ["draft-image"], updatedAt: 10, updatedBy: "other" };
      data.queue = [
        {
          id: "queued",
          text: "預けた本文",
          images: ["img-q1", "img-q2"],
          position: 1,
          stockItemId: null,
          clientId: null,
          createdAt: 0,
        },
      ];
      const editQueue = vi.fn<ConversationApi["editQueue"]>(async () => ({}));
      const api = fakeApi({ get: async () => structuredClone(data), editQueue });
      const scheduled = new Set<() => void>();
      const { controller } = await mount(api, [], (fn) => {
        scheduled.add(fn);
        return () => scheduled.delete(fn);
      });
      act(() => main().dispatch({ selection: { anchor: 0 } }));
      await act(async () => controller.run("item.edit"));
      const input = EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "預けた指示を直す (1 / 1 件目)" }),
      )!;
      key(input, "Escape");
      await remove(controller);
      await act(async () => {
        [...scheduled].forEach((fn) => {
          scheduled.delete(fn);
          fn();
        });
      });
      const savedBeforeSubmit = vi.mocked(api.saveDraft).mock.calls.map(([, body]) => body);
      key(input, "Enter");
      await flush();
      expect({ savedBeforeSubmit, edited: editQueue.mock.calls }).toEqual({
        savedBeforeSubmit: [],
        edited: [["c1", "queued", { text: "預けた本文", images }]],
      });
    },
  );
  it(":images clear は、入力欄を開いていなければエラーを出し、開いた入力欄の画像をすべて外す", async () => {
    const { api } = withDraft(["img-a", "img-b"]);
    const { controller } = await mount(api);
    await act(async () => controller.command("images clear"));
    expect(controller.snapshot().notice).toEqual({
      message: "画像を貼れる入力欄を開いてから使ってください",
      kind: "error",
    });
    key(main(), "i");
    await act(async () => controller.command("images clear"));
    expect({
      images: screen.queryByRole("listbox", { name: "貼った画像" }),
      saved: vi.mocked(api.saveDraft).mock.calls.map(([, body]) => body.images),
    }).toEqual({ images: null, saved: [[]] });
  });
});

describe("届く前の指示を入力欄で直す", () => {
  const queued = (id: string, text: string, position: number): Snapshot["queue"][number] => ({
    id,
    text,
    images: [],
    position,
    stockItemId: null,
    clientId: null,
    createdAt: position,
  });
  function workingApi() {
    const data = structuredClone(snapshot);
    data.conversation.runState = "working";
    data.queue = [
      queued("q1", "BOM 付きのときも確かめて", 1),
      queued("q2", "終わったらテストの件数を教えて", 2),
    ];
    const saveDraft = vi.fn<ConversationApi["saveDraft"]>(async (_id, body) => {
      data.draft = {
        text: body.text,
        images: body.images,
        updatedAt: body.editedAt,
        updatedBy: body.clientId,
      };
      return { draft: data.draft, applied: true };
    });
    const editQueue = vi.fn<ConversationApi["editQueue"]>(async () => ({}));
    return { data, api: fakeApi({ get: async () => structuredClone(data), saveDraft, editQueue }) };
  }
  const input = (controller: BufferController) =>
    EditorView.findFromDOM(
      screen.getByRole("textbox", { name: controller.snapshot().prompt!.label }),
    )!;

  it("↑ で届く前の指示を新しい順に呼び出し、↓ で書きかけに戻ると、書きかけが元のまま残っている", async () => {
    const { api } = workingApi();
    const { controller } = await mount(api);
    key(main(), "i");
    act(() => prompt().dispatch({ changes: { from: 0, insert: "書きかけの文" } }));
    const shown = () => ({
      label: controller.snapshot().prompt?.label,
      text: input(controller).state.doc.toString(),
    });
    const press = async (arrow: string) => {
      key(input(controller), arrow);
      await flush();
      return shown();
    };
    expect([
      await press("ArrowUp"),
      await press("ArrowUp"),
      await press("ArrowDown"),
      await press("ArrowDown"),
    ]).toEqual([
      { label: "預けた指示を直す (2 / 2 件目)", text: "終わったらテストの件数を教えて" },
      { label: "預けた指示を直す (1 / 2 件目)", text: "BOM 付きのときも確かめて" },
      { label: "預けた指示を直す (2 / 2 件目)", text: "終わったらテストの件数を教えて" },
      { label: "指示", text: "書きかけの文" },
    ]);
    expect(vi.mocked(api.saveDraft).mock.calls.map(([, body]) => body.text)).toEqual([
      "書きかけの文",
    ]);
    expect(vi.mocked(api.editQueue).mock.calls).toEqual([]);
  });

  it("Insert のまま Ctrl+Enter を押すと、AI が作業中なら止めてすぐに送る", async () => {
    const { api, data } = workingApi();
    data.queue = [];
    const { controller } = await mount(api);
    key(main(), "i");
    act(() => prompt().dispatch({ changes: { from: 0, insert: "急ぎの指示" } }));
    key(prompt(), "Enter", { ctrlKey: true });
    await flush();
    expect({
      sent: vi.mocked(api.send).mock.calls,
      notice: controller.snapshot().notice,
      prompt: controller.snapshot().prompt,
    }).toEqual({
      sent: [
        [
          "c1",
          { text: "急ぎの指示", images: [], mode: "interrupt", clientMessageId: "message-id" },
        ],
      ],
      notice: null,
      prompt: null,
    });
  });
});

describe("（US-015）送った発言の取り消し", () => {
  const sent: Event = {
    seq: 1,
    createdAt: 1000,
    type: "user_message",
    payload: {
      text: "直して",
      images: [],
      origin: "developer",
      client_ids: ["message-id"],
      client_receipts: [{ client_id: "message-id", result: "delivered", received_at: 1000 }],
      retract: {
        sdk_uuid: "u1",
        resume_at: null,
        first: true,
        before: { run_state: "idle", stop_reason: null, resets_at: null },
      },
    },
  };
  const restored = { text: "直して", images: [], updatedAt: 2000, updatedBy: "tab" };
  async function sendRetractable() {
    const retract = vi.fn<ConversationApi["retract"]>(async () => ({ draft: restored }));
    const { controller, session } = await mount(fakeApi({ retract }));
    key(main(), "i");
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent(sent));
    await flush();
    return { controller, session, retract };
  }

  it("取り消せる発言を送ると「送りました。u で取り消せます」を出し、u を押すとその発言を取り消して、戻った文で入力欄を開く", async () => {
    const { controller, retract } = await sendRetractable();
    const notice = controller.snapshot().notice;
    act(() => controller.closePrompt());

    key(main(), "u");
    await flush();

    expect({
      notice,
      retracted: retract.mock.calls,
      prompt: prompt().state.doc.toString(),
    }).toEqual({
      notice: { message: "送りました。u で取り消せます", kind: "info" },
      retracted: [["c1", "message-id", sent.seq]],
      prompt: "直して",
    });
  });

  it.each([
    { order: ["dd", "send"], undone: "送った発言を取り消す" },
    { order: ["send", "dd"], undone: "預けた指示を預け直す" },
  ] as const)(
    "$order の順に操作して u を押すと、あとの操作を戻して$undone",
    async ({ order, undone }) => {
      const api = persistentQueueApi({
        id: "queue-1",
        text: "後の指示",
        images: [],
        position: 1,
        stockItemId: null,
        clientId: null,
        createdAt: 0,
      });
      const retract = vi.fn<ConversationApi["retract"]>(async () => ({ draft: restored }));
      api.retract = retract;
      const { controller, session } = await mount(api);
      const operations = {
        dd: async () => {
          const view = main();
          const row = Array.from({ length: view.state.doc.lines }, (_, i) =>
            view.state.doc.line(i + 1),
          ).find((line) => line.text === "届く前の指示: 後の指示")!;
          act(() => view.dispatch({ selection: { anchor: row.from } }));
          key(view, "d");
          key(view, "d");
          await flush();
        },
        send: async () => {
          key(main(), "i");
          await act(async () => {
            await controller.submitPrompt("直して");
          });
          act(() => session.receiveEvent(sent));
          act(() => controller.closePrompt());
        },
      };
      for (const operation of order) await operations[operation]();

      key(main(), "u");
      await flush();

      expect({
        retracted: retract.mock.calls.length > 0,
        requeued: vi.mocked(api.send).mock.calls.some(([, body]) => body.restoreDraft),
      }).toEqual(
        undone === "送った発言を取り消す"
          ? { retracted: true, requeued: false }
          : { retracted: false, requeued: true },
      );
    },
  );

  it("送ったあとに入力欄に書いた文は、u で取り消す前に書きかけとして保存する", async () => {
    const calls: string[] = [];
    const retract = vi.fn<ConversationApi["retract"]>(async () => {
      calls.push("retract");
      return { draft: restored };
    });
    let saved = () => {};
    const saveDraft = vi.fn<ConversationApi["saveDraft"]>(async (_id, body) => {
      calls.push(`save:${body.text}`);
      await new Promise<void>((resolve) => {
        saved = resolve;
      });
      calls.push("saved");
      return {
        draft: { ...body, updatedAt: body.editedAt, updatedBy: body.clientId },
        applied: true,
      };
    });
    const { controller, session } = await mount(fakeApi({ retract, saveDraft }));
    key(main(), "i");
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent(sent));
    type(prompt(), "書き足す");
    act(() => controller.closePrompt());

    key(main(), "u");
    await flush();
    await act(async () => saved());
    await flush();

    expect(calls).toEqual(["save:書き足す", "saved", "retract"]);
  });

  const retractPending = "送った発言を取り消しています。入力欄は、取り消しの結果が出てから使えます";
  function pendingRetract(draft: Draft | null) {
    let respond = () => {};
    let refuse = () => {};
    const retract = vi.fn<ConversationApi["retract"]>(
      () =>
        new Promise((resolve, reject) => {
          respond = () => resolve({ draft });
          refuse = () =>
            reject(new ConversationApiError(409, "conflict", "取り消せる時間を過ぎました"));
        }),
    );
    return { retract, respond: () => respond(), refuse: () => refuse() };
  }

  it("u の応答を待つあいだは、i を押しても入力欄を開かずに取り消し中の案内を出し、応答が届くと戻った文で入力欄を開く", async () => {
    const pending = pendingRetract(restored);
    const { controller, session } = await mount(fakeApi({ retract: pending.retract }));
    key(main(), "i");
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent(sent));
    act(() => controller.closePrompt());
    key(main(), "u");
    await flush();

    key(main(), "i");
    const waiting = {
      prompt: controller.snapshot().prompt?.label ?? null,
      notice: controller.snapshot().notice,
    };
    await act(async () => pending.respond());
    await flush();

    expect({ waiting, prompt: prompt().state.doc.toString() }).toEqual({
      waiting: { prompt: null, notice: { message: retractPending, kind: "error" } },
      prompt: "直して",
    });
  });

  it("u の応答を待つあいだは、確定事項の入力欄を開かずに取り消し中の案内を出す", async () => {
    const pending = pendingRetract(restored);
    const { controller, session } = await mount(fakeApi({ retract: pending.retract }));
    key(main(), "i");
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent(sent));
    act(() => controller.closePrompt());
    key(main(), "u");
    await flush();

    act(() => session.proposeFinish("確定事項の案", async () => {}));
    const waiting = {
      prompt: controller.snapshot().prompt?.label ?? null,
      notice: controller.snapshot().notice,
    };
    await act(async () => pending.respond());
    await flush();

    expect(waiting).toEqual({ prompt: null, notice: { message: retractPending, kind: "error" } });
  });

  it("u を押してから応答が届くまでは、取り消す前の書きかけの保存の最中も含めて、開いたままの入力欄に書けず、書きかけの文を送れない", async () => {
    const pending = pendingRetract({ ...restored, text: "書き足す\n\n直して" });
    let saved = () => {};
    const saveDraft = vi.fn<ConversationApi["saveDraft"]>(async (_id, body) => {
      await new Promise<void>((resolve) => {
        saved = resolve;
      });
      return {
        draft: { ...body, updatedAt: body.editedAt, updatedBy: body.clientId },
        applied: true,
      };
    });
    const api = fakeApi({ retract: pending.retract, saveDraft });
    const { controller, session } = await mount(api);
    key(main(), "i");
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent(sent));
    type(prompt(), "書き足す");
    act(() => controller.focus("main"));
    key(main(), "u");
    await flush();

    type(prompt(), "、途中");
    const typed = prompt().state.doc.toString();
    await act(async () => {
      await controller.submitPrompt("書き足す");
    });
    const notice = controller.snapshot().notice;
    await act(async () => saved());
    await flush();
    await act(async () => pending.respond());
    await flush();

    expect({
      typed,
      notice,
      sent: vi.mocked(api.send).mock.calls.map(([, body]) => body.text),
      prompt: prompt().state.doc.toString(),
    }).toEqual({
      typed: "書き足す",
      notice: { message: retractPending, kind: "error" },
      sent: ["直して"],
      prompt: "書き足す\n\n直して",
    });
  });

  it("まとめて貼った画像を貼り終える前に u を押すと、まだ送り始めていない画像も送って書きかけに入れ、すべて届いてから書きかけを保存し、そのあとで取り消しを送る", async () => {
    const calls: string[] = [];
    const uploaded = new Map<string, () => void>();
    const upload = vi.fn<ConversationApi["upload"]>(
      (_id, file) =>
        new Promise((resolve) => {
          uploaded.set(file.name, () => resolve({ image: { id: file.name.replace(".png", "") } }));
        }),
    );
    const saveDraft = vi.fn<ConversationApi["saveDraft"]>(async (_id, body) => {
      calls.push(`save:${body.text}:${body.images.join(",")}`);
      return {
        draft: { ...body, updatedAt: body.editedAt, updatedBy: body.clientId },
        applied: true,
      };
    });
    const retract = vi.fn<ConversationApi["retract"]>(async () => {
      calls.push("retract");
      return { draft: restored };
    });
    const { controller, session } = await mount(fakeApi({ upload, saveDraft, retract }));
    key(main(), "i");
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent(sent));
    act(() => {
      fireEvent.paste(prompt().contentDOM, {
        clipboardData: {
          files: [
            new File(["image"], "image-1.png", { type: "image/png" }),
            new File(["image"], "image-2.png", { type: "image/png" }),
          ],
        },
      });
    });
    act(() => controller.focus("main"));

    key(main(), "u");
    await flush();
    await act(async () => uploaded.get("image-1.png")?.());
    await flush();
    const first = { uploads: upload.mock.calls.map(([, file]) => file.name), calls: [...calls] };
    await act(async () => uploaded.get("image-2.png")?.());
    await flush();

    expect({ first, calls }).toEqual({
      first: { uploads: ["image-1.png", "image-2.png"], calls: [] },
      calls: ["save::image-1,image-2", "retract"],
    });
  });

  it("画像を貼り終える前に u を押すと、画像が届くまでのあいだも、開いたままの入力欄に書けず、書きかけを送れず、新しく貼った画像を送らない", async () => {
    let uploaded = () => {};
    const upload = vi
      .fn<ConversationApi["upload"]>(async () => ({ image: { id: "image-2" } }))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            uploaded = () => resolve({ image: { id: "image-1" } });
          }),
      );
    const retract = vi.fn<ConversationApi["retract"]>(async () => ({ draft: restored }));
    const api = fakeApi({ upload, retract });
    const { controller, session } = await mount(api);
    key(main(), "i");
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent(sent));
    const paste = (name: string) =>
      act(() => {
        fireEvent.paste(prompt().contentDOM, {
          clipboardData: { files: [new File(["image"], name, { type: "image/png" })] },
        });
      });
    paste("image-1.png");
    act(() => controller.focus("main"));
    key(main(), "u");
    await flush();

    type(prompt(), "途中");
    const typed = prompt().state.doc.toString();
    await act(async () => {
      await controller.submitPrompt("書き換え");
    });
    paste("image-2.png");
    await flush();
    const notice = controller.snapshot().notice;
    await act(async () => uploaded());
    await flush();

    expect({
      typed,
      notice,
      sent: vi.mocked(api.send).mock.calls.map(([, body]) => body.text),
      uploads: upload.mock.calls.map(([, file]) => file.name),
      retracted: retract.mock.calls,
    }).toEqual({
      typed: "",
      notice: { message: retractPending, kind: "error" },
      sent: ["直して"],
      uploads: ["image-1.png"],
      retracted: [["c1", "message-id", sent.seq]],
    });
  });

  it("u で取り消せなかったら、入力欄を開いて書けるように戻す", async () => {
    const pending = pendingRetract(null);
    const { controller, session } = await mount(fakeApi({ retract: pending.retract }));
    key(main(), "i");
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent(sent));
    act(() => controller.closePrompt());
    key(main(), "u");
    await flush();
    await act(async () => pending.refuse());
    await flush();

    key(main(), "i");
    type(prompt(), "書き直す");

    expect(prompt().state.doc.toString()).toBe("書き直す");
  });

  it("書きかけを保存できずに u で取り消せなかったあと、もう一度 u を押すと取り消しを送る", async () => {
    const saveDraft = vi
      .fn<ConversationApi["saveDraft"]>()
      .mockRejectedValueOnce(
        new ConversationApiError(503, "runner_unavailable", "サーバーにつながりません"),
      )
      .mockImplementation(async (_id, body) => ({
        draft: { ...body, updatedAt: body.editedAt, updatedBy: body.clientId },
        applied: true,
      }));
    const retract = vi.fn<ConversationApi["retract"]>(async () => ({ draft: restored }));
    const { controller, session } = await mount(fakeApi({ saveDraft, retract }));
    key(main(), "i");
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent(sent));
    type(prompt(), "書き足す");
    act(() => controller.focus("main"));
    key(main(), "u");
    await flush();
    const refused = retract.mock.calls.length;

    key(main(), "u");
    await flush();

    expect({ refused, retracted: retract.mock.calls }).toEqual({
      refused: 0,
      retracted: [["c1", "message-id", sent.seq]],
    });
  });

  it("u の応答を待つあいだにもう一度 u を押しても、取り消しを 2 度送らない", async () => {
    const pending = pendingRetract(restored);
    const { controller, session } = await mount(fakeApi({ retract: pending.retract }));
    key(main(), "i");
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent(sent));
    act(() => controller.closePrompt());
    key(main(), "u");
    await flush();

    key(main(), "u");
    await flush();
    await act(async () => pending.respond());
    await flush();

    expect({
      retracted: pending.retract.mock.calls,
      prompt: prompt().state.doc.toString(),
    }).toEqual({ retracted: [["c1", "message-id", sent.seq]], prompt: "直して" });
  });

  it("AI の最初の記録が届くと「送りました。u で取り消せます」を消す", async () => {
    const { controller, session } = await sendRetractable();
    const before = controller.snapshot().notice?.message;

    act(() =>
      session.receiveEvent({
        seq: 2,
        createdAt: 2000,
        type: "assistant_text",
        payload: { text: "見ます", parent_tool_use_id: null },
      }),
    );

    expect({ before, after: controller.snapshot().notice }).toEqual({
      before: "送りました。u で取り消せます",
      after: null,
    });
  });

  it("取り消してから送り直すと、送り直した発言の案内を送り直しから 5 秒まで出す", async () => {
    const clock = fakeClock();
    const retract = vi.fn<ConversationApi["retract"]>(async () => ({ draft: restored }));
    const { controller, session } = await mount(
      fakeApi({ retract }),
      [],
      clock.schedule,
      () => clock.time,
    );
    key(main(), "i");
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent(sent));
    await clock.advance(1000);
    act(() => controller.closePrompt());
    key(main(), "u");
    await flush();
    act(() =>
      session.receiveEvent({
        seq: 2,
        createdAt: 2000,
        type: "retracted",
        payload: { seq: 1, client_id: "message-id" },
      }),
    );
    await act(async () => {
      await controller.submitPrompt("直して");
    });
    act(() => session.receiveEvent({ ...sent, seq: 3, createdAt: 2000 }));

    await clock.advance(4999);
    const before = controller.snapshot().notice?.message;
    await clock.advance(1);

    expect({
      retracted: retract.mock.calls.length,
      before,
      after: controller.snapshot().notice,
    }).toEqual({ retracted: 1, before: "送りました。u で取り消せます", after: null });
  });

  it("取り消しの記録が届くと、取り消した発言とその番の書きかけの返事を会話に出さない", async () => {
    const { session } = await sendRetractable();
    act(() => session.delta("書きかけの返事"));
    await flush();
    const before = main().state.doc.toString();

    act(() =>
      session.receiveEvent({
        seq: 2,
        createdAt: 2000,
        type: "retracted",
        payload: { seq: 1, client_id: "message-id" },
      }),
    );
    await flush();

    expect({ before, after: main().state.doc.toString() }).toEqual({
      before: "あなた\n直して\nAI\n書きかけの返事",
      after: "",
    });
  });
});

it("切り替え先を選ぶと自動で渡す上限と同じ会話の古い発言も検索できることを知らせる", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "会話の設定" }));
  const dialog = within(screen.getByRole("dialog", { name: "会話の設定" }));
  const select = dialog.getByRole("combobox", { name: "プロバイダー" });
  fireEvent.change(select, { target: { value: "codex" } });
  const guidance = dialog.getByText(
    "あなたと AI の直近の発言を、テキストで合計 24,000 文字まで自動で引き継ぎます。新しい AI は必要に応じて、この会話の古い発言も検索できます。",
  );
  expect(guidance).toBeVisible();
  fireEvent.change(select, { target: { value: "claude" } });
  expect(guidance).not.toBeInTheDocument();
});

it.each([{ key: "Escape" }, { key: "[", ctrlKey: true }])(
  "会話の設定は $key で閉じ、開く前のウィンドウに戻る",
  async (key) => {
    await mount();
    const view = main();
    view.focus();
    fireEvent.click(screen.getByRole("button", { name: "会話の設定" }));
    const dialog = screen.getByRole("dialog", { name: "会話の設定" });
    const close = within(dialog).getByRole("button", { name: "閉じる" });
    const select = within(dialog).getByRole("combobox", { name: "プロバイダー" });
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(select).toHaveFocus();
    await act(async () => fireEvent.keyDown(select, key));
    expect(dialog).not.toBeInTheDocument();
    expect(view.contentDOM).toHaveFocus();
  },
);

it("閉じた未読の会話をプレビューして Esc で戻っても、表示中の購読と既読更新は通常の会話を開くまで起きない", async () => {
  const target = {
    ...snapshot.conversation,
    id: "archived",
    title: "閉じた履歴",
    closedAt: 500,
    lastReadSeq: 0,
    lastSeq: 1,
  };
  const record: Event = {
    seq: 1,
    createdAt: 400,
    type: "assistant_text",
    payload: { text: "閉じた会話の未読の発言", parent_tool_use_id: null },
  };
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    requests.push(`${method} ${path}`);
    if (path === "/api/projects/p1/conversations")
      return Response.json({
        conversations: [{ ...target, lastActivityAt: 500, threads: [] }],
        issueThreads: [],
      });
    if (path.includes("/cli-sessions/")) return Response.json({ sessions: [], nextCursor: null });
    if (path === "/api/conversations/archived") return Response.json({ conversation: target });
    if (path.startsWith("/api/conversations/archived/events?"))
      return Response.json({ events: [record], hasMore: false });
    if (path === "/api/conversations/archived/read" && method === "POST") {
      if (typeof init?.body !== "string") throw new Error("既読更新には JSON の本文が必要です");
      const { readSeq } = JSON.parse(init.body) as { readSeq?: number };
      if (readSeq !== undefined) target.lastReadSeq = readSeq;
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/recap"))
      return Response.json({
        questions: [],
        pendingPermission: null,
        draft: { exists: false },
        counts: { stock: 0, threads: 0, activeThreads: 0, queue: 0 },
        lastReadSeq: target.lastReadSeq,
        lastPosition: null,
      });
    throw new Error("Unexpected route " + path);
  };
  const sent: ClientMessage[] = [];
  const socket: RealtimeSocket = {
    onopen: null,
    onclose: null,
    onmessage: null,
    onerror: null,
    close: () => {},
    send: (message) => sent.push(JSON.parse(message) as ClientMessage),
  };
  const navigation = createNavigation({ kind: "conversation", id: "c1" }, () => {});
  const controller = new BufferController({
    url: "/conversations/c1",
    navigate: navigation.navigate,
  });
  const api = fakeApi({
    get: async (id) =>
      id === target.id
        ? { ...structuredClone(snapshot), conversation: { ...target } }
        : structuredClone(snapshot),
    events: async (id, after) => ({
      events: id === target.id && after < record.seq ? [record] : [],
      lastSeq: id === target.id ? record.seq : 0,
      hasMore: false,
    }),
  });
  const workspace = createConversationWorkspace(
    api,
    controller,
    { clientId: "tab", id: () => "id", now: () => 1000, schedule: () => () => {} },
    () => socket,
    {
      resumeApi: createResumeApi(fetcher),
      recap: { api: createRecapApi(fetcher), storage: window.sessionStorage },
    },
  );
  const stop = workspace.start();
  socket.onopen?.();
  const mounted = render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <App controller={controller} navigation={navigation} loadScreen={workspace.loadScreen} />
    </SWRConfig>,
  );
  const targetTopic = "conversation:archived";
  const targetMessages = () =>
    sent.filter(
      (message) =>
        (message.op === "subscribe" && message.topic === targetTopic) ||
        (message.op === "shown" && message.topics.includes(targetTopic)),
    );

  try {
    const original = within(
      await screen.findByRole("region", { name: "会話: 予約 API" }),
    ).getByRole("textbox", { name: "バッファ" });
    await act(async () => {
      original.focus();
      await controller.command(":resume");
    });
    const dialog = within(screen.getByRole("dialog", { name: "会話を探す" }));
    expect(await dialog.findByText(record.payload.text, { exact: true })).toBeVisible();
    await act(async () => fireEvent.keyDown(dialog.getByRole("combobox"), { key: "Escape" }));

    expect(original).toHaveFocus();
    expect(targetMessages()).toEqual([]);
    expect(requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
    expect(api.send).not.toHaveBeenCalled();
    expect(target).toMatchObject({ lastReadSeq: 0, closedAt: 500 });

    await act(async () => controller.navigate("/conversations/archived"));
    await screen.findByRole("region", { name: "会話: 閉じた履歴" });
    await waitFor(() => expect(target.lastReadSeq).toBe(1));
    expect(target.closedAt).toBe(500);
    expect(targetMessages()).toEqual([
      { op: "subscribe", topic: targetTopic, after: 1 },
      { op: "shown", topics: [targetTopic] },
    ]);
  } finally {
    mounted.unmount();
    stop();
    window.sessionStorage.removeItem("sukuna:recap:archived");
    window.sessionStorage.removeItem("sukuna:recap:c1");
  }
});

async function menuKeys(
  view: "conversation" | "stock-thread",
  api: ConversationApi,
  keys: Record<string, string>,
  initial: Event[] = [],
) {
  let config: KeymapConfig = {
    version: 1,
    entries: Object.entries(keys).map(([keys, action]) => ({
      keys,
      context: "normal",
      to: { action },
    })),
  };
  const loadLatest = vi.fn(async () => config);
  const replace = vi.fn(async (entries: KeymapConfig["entries"]) => {
    config = { ...config, entries };
    return config;
  });
  const controller = new BufferController({
    keymap: { load: async () => config, loadLatest, replace, subscribe: () => () => {} },
  });
  controller.actions.declareHelp(conversationActionHelp([], true, true));
  const session = new ConversationSession(
    "c1",
    api,
    controller,
    { clientId: "tab", id: () => "id", now: () => 0, schedule: () => () => {} },
    { view },
  );
  await session.load();
  initial.forEach((event) => session.receiveEvent(event));
  onTestFinished(session.connect());
  const side = view === "conversation" ? "main" : "right";
  const pane = <Buffer side={side} viewName={view} lines={[]} onReady={session.bind} />;
  await act(async () => {
    render(
      <Layout
        controller={controller}
        main={side === "main" ? pane : null}
        right={side === "right" ? pane : null}
      />,
    );
  });
  act(() => controller.focus(side));
  const editor = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
  const press = async (...tokens: string[]) => {
    await act(async () => {
      for (const token of tokens) key(editor, token);
    });
  };
  return { controller, session, press, editor, loadLatest, replace };
}

it.each(["conversation", "stock-thread"] as const)(
  "%s の許可操作は先頭の打鍵で見えた同じ依頼だけに答える",
  async (view) => {
    const permission = vi.fn<ConversationApi["permission"]>(async () => {});
    const data = structuredClone(snapshot);
    const api = fakeApi({ get: async () => structuredClone(data), permission });
    const { session, press } = await menuKeys(view, api, {
      "<Leader><F4>": "conversation.permission.allow",
      "<Leader><F5>": "conversation.permission.deny",
    });
    await press(" ");
    data.pendingPermission = { seq: 1, requestId: "a", toolName: "Read", summary: "A.txt" };
    await act(() => session.refresh());
    await press("F4", " ");
    data.pendingPermission = { ...data.pendingPermission, requestId: "b" };
    await act(() => session.refresh());
    await press("F5", " ");
    data.pendingPermission = { ...data.pendingPermission, seq: 2 };
    await act(() => session.refresh());
    await press("F4", " ");
    await act(() => session.refresh());
    await press("F5");
    expect(permission.mock.calls).toEqual([["c1", "b", "deny"]]);
  },
);

it("スレッドで質問が替わったら前の打鍵で文章回答を開かず、同じ質問のままなら開く", async () => {
  const { controller, session, press } = await menuKeys(
    "stock-thread",
    fakeApi(),
    { "<Leader>Qx": "conversation.answer.0" },
    [question],
  );
  await press(" ");
  act(() => session.receiveEvent({ ...question, seq: 2 }));
  await press("Q", "x");
  expect(controller.snapshot().prompt).toBeNull();
  await press(" ", "Q", "x");
  expect(controller.snapshot().prompt?.label).toBe("Q1 への回答");
});

it("会話で質問が替わったら前の打鍵で新しい選択肢を保存しない", async () => {
  const api = fakeApi();
  const { session, press } = await menuKeys(
    "conversation",
    api,
    { "<Leader><F1>": "conversation.choice.0.0" },
    [question],
  );
  await press(" ");
  act(() => session.receiveEvent({ ...question, seq: 2 }));
  await press("F1", " ", "F1");
  expect(vi.mocked(api.saveAnswers).mock.calls).toEqual([
    ["c1", 2, { 0: { choices: ["A"], text: null } }],
  ]);
});

it.each(["send", "confirm"])(
  "回答の %s では質問が替わる前に押したキーで次の回答を送らない",
  async (action) => {
    const api = fakeApi();
    const { session, press } = await menuKeys(
      "conversation",
      api,
      { "<Leader><F1>": "conversation.answers." + action },
      [question],
    );
    await press(" ");
    act(() => session.receiveEvent({ ...question, seq: 2 }));
    api.get = async () => ({
      ...snapshot,
      pendingAnswers: {
        questionSeq: 2,
        answers: { 0: { choices: ["B"], text: null }, 1: { choices: ["はい"], text: null } },
      },
    });
    await act(() => session.refresh());
    await press("F1", " ", "F1");
    expect(vi.mocked(api.sendAnswers).mock.calls).toEqual([
      ["c1", { confirmUnanswered: false, questionSeq: 2 }],
    ]);
  },
);

it("途中で届いた差分を前のプレフィックスでは開かず、押し直せば展開できる", async () => {
  const { session, press } = await menuKeys("conversation", fakeApi(), {
    "<Leader><F6>": "conversation.diff.1",
  });
  await press(" ");
  act(() =>
    session.receiveEvent({
      type: "diff",
      seq: 1,
      createdAt: 1,
      payload: {
        tool_use_id: "t",
        change: "create",
        path: "x",
        hunks: [],
        content: Array.from({ length: 26 }, (_, i) => "line" + (i + 1)).join("\n"),
        truncated: false,
      },
    }),
  );
  act(() => {
    session.openRecord(1);
  });
  const expanded = () => session.bodyLines().some((line) => line.text === "26 +line26");
  await press("F6");
  expect(expanded()).toBe(false);
  await press(" ", "F6");
  expect(expanded()).toBe(true);
});

it("会話の選択肢の直通キーで保存する間、番号・クリック・別の直通キーで回答を重ねない", async () => {
  const saving = deferred<void>();
  const saveAnswers = vi.fn<ConversationApi["saveAnswers"]>(async (_id, questionSeq, answers) => {
    await saving.promise;
    return { pendingAnswers: { questionSeq, answers } };
  });
  const api = fakeApi({ saveAnswers });
  const { controller, press } = await menuKeys(
    "conversation",
    api,
    {
      "<F1>": "conversation.choice.0.0",
      "<F2>": "conversation.choice.0.1",
      "<F3>": "conversation.answer.0",
    },
    [
      {
        ...question,
        payload: {
          ...question.payload,
          questions: [{ ...question.payload.questions[0], multi_select: true }],
        },
      },
    ],
  );
  await press("F1", "2", "Enter");
  act(() =>
    controller.openFromPointer(
      "main",
      controller.windowLines().findIndex((line) => line.action === "conversation.choice.0.1"),
    ),
  );
  await press("F2", "F3");
  expect(controller.snapshot().prompt).toBeNull();
  await act(async () => saving.resolve());
  await press("F2");
  expect(saveAnswers.mock.calls).toEqual([
    ["c1", 1, { 0: { choices: ["A"], text: null } }],
    ["c1", 1, { 0: { choices: ["A", "B"], text: null } }],
  ]);
});

it("右スレッドで番号から許可を処理している間は拒否のキーを止め、失敗後は受け付ける", async () => {
  const saving = deferred<void>();
  const permission = vi
    .fn<ConversationApi["permission"]>()
    .mockReturnValueOnce(saving.promise)
    .mockResolvedValue(undefined);
  const api = fakeApi({
    get: async () => ({
      ...snapshot,
      pendingPermission: { seq: 1, requestId: "req", toolName: "Read", summary: "a" },
    }),
    permission,
  });
  const { press } = await menuKeys("stock-thread", api, { "<F1>": "conversation.permission.deny" });
  await press("1", "Enter", "F1");
  await act(async () => saving.reject(new Error("失敗")));
  await press("F1");
  expect(permission.mock.calls).toEqual([
    ["c1", "req", "allow"],
    ["c1", "req", "deny"],
  ]);
});

it("文章回答の確定を保存中に会話へ戻っても、更新前の回答を送信しない", async () => {
  const saving = deferred<void>();
  const answer = {
    questionSeq: 1,
    answers: { 0: { choices: ["A"], text: null }, 1: { choices: ["はい"], text: null } },
  };
  const api = fakeApi({
    get: async () => ({ ...snapshot, pendingAnswers: answer }),
    saveAnswers: async (_id, questionSeq, answers) => {
      await saving.promise;
      return { pendingAnswers: { questionSeq, answers } };
    },
  });
  const { press, controller } = await menuKeys(
    "conversation",
    api,
    { "<F1>": "conversation.answer.0", "<F2>": "conversation.answers.confirm" },
    [question],
  );
  await press("F1");
  let submission: Promise<boolean>;
  act(() => {
    controller.setPromptDraft("文章");
    submission = controller.submitPrompt("文章");
    controller.focus("main");
  });
  await press("F2");
  await act(async () => {
    saving.resolve();
    await submission;
  });
  await press("F2");
  expect(vi.mocked(api.sendAnswers).mock.calls).toEqual([
    ["c1", { confirmUnanswered: false, questionSeq: 1 }],
  ]);
});

it.each(["queue.send", "resume"])(
  "会話で %s の直通キーと番号を続けて押しても処理を重ねない",
  async (action) => {
    const saving = deferred<void>();
    const started = vi.fn(async () => {
      await saving.promise;
      return { result: "delivered" as const, queueItem: null };
    });
    const api = fakeApi({
      get: async () =>
        action === "resume"
          ? { ...snapshot, conversation: { ...snapshot.conversation, runState: "failed" } }
          : {
              ...snapshot,
              queue: [
                {
                  id: "q1",
                  text: "続ける",
                  images: [],
                  position: 1,
                  stockItemId: null,
                  clientId: null,
                  createdAt: 0,
                },
              ],
            },
      send: started,
      resume: started,
    });
    const { press } = await menuKeys("conversation", api, { "<F1>": "conversation." + action });
    await press("F1", "1", "Enter");
    await act(async () => saving.resolve());
    expect(started).toHaveBeenCalledTimes(1);
    await press("1", "Enter");
    expect(started).toHaveBeenCalledTimes(2);
  },
);

it("許可を押してから離す間に同じ記録番号の依頼IDが変わったら、新しい依頼には答えない", async () => {
  const permission = vi.fn<ConversationApi["permission"]>(async () => {});
  const data = {
    ...snapshot,
    pendingPermission: { seq: 1, requestId: "a", toolName: "Read", summary: "a" },
  };
  const { session, editor } = await menuKeys(
    "conversation",
    fakeApi({ get: async () => structuredClone(data), permission }),
    {},
  );
  const button = () => editor.contentDOM.querySelector(".cm-menu-button")!;
  fireEvent.mouseDown(button());
  data.pendingPermission.requestId = "b";
  await act(async () => {
    await session.refresh();
    fireEvent.mouseUp(button());
    fireEvent.click(button());
  });
  expect(permission).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.mouseDown(button());
    fireEvent.mouseUp(button());
    fireEvent.click(button());
  });
  expect(permission.mock.calls).toEqual([["c1", "b", "allow"]]);
});

function permissionSetup() {
  const permission = vi.fn<ConversationApi["permission"]>(async () => {});
  const request = { seq: 1, requestId: "a", toolName: "Read", summary: "A.txt" };
  const api = fakeApi({
    get: async () => ({ ...snapshot, pendingPermission: { ...request } }),
    permission,
  });
  return { api, request, permission };
}

it("会話で許可の行を開く複数打は同じ依頼の再取得だけを引き継ぐ", async () => {
  const { api, request, permission } = permissionSetup();
  const { controller, session, press } = await menuKeys("conversation", api, {
    "<Leader><F5>": "open",
  });
  act(() =>
    controller.place(
      "main",
      controller.windowLines().findIndex((line) => line.action === "conversation.permission.allow"),
      0,
    ),
  );
  await press(" ");
  request.requestId = "b";
  await act(() => session.refresh());
  await flush();
  await press("F5");
  await press(" ");
  await act(() => session.refresh());
  await flush();
  await press("F5");
  expect(permission.mock.calls).toEqual([["c1", "b", "allow"]]);
});

it("スレッドで番号を押した時点の依頼が替わったら、Enter で番号の行もカーソル行も実行しない", async () => {
  const { api, request, permission } = permissionSetup();
  const { controller, session, press } = await menuKeys("stock-thread", api, {});
  act(() =>
    controller.place(
      "right",
      controller.windowLines().findIndex((line) => line.action === "conversation.permission.deny"),
      0,
    ),
  );
  await press("1");
  request.seq++;
  await act(() => session.refresh());
  await flush();
  await press("Enter");
  await press("Enter");
  expect(permission.mock.calls).toEqual([["c1", "a", "deny"]]);
});

it("番号入力の後で届いた質問に、続けて打った複数打で答えない", async () => {
  const api = fakeApi();
  const { session, press } = await menuKeys("conversation", api, { "<Leader><F5>": "open" });
  await press("2");
  act(() => session.receiveEvent(question));
  await flush();
  await press(" ", "F5");
  await press("1", " ", "F5");
  expect(vi.mocked(api.saveAnswers).mock.calls).toEqual([
    ["c1", 1, { 0: { choices: ["A"], text: null } }],
  ]);
});

it("質問が替わったら前の番号では文章回答を開けず、番号を押し直せば開ける", async () => {
  const { controller, session, press } = await menuKeys("stock-thread", fakeApi(), {}, [question]);
  await press("3");
  act(() => session.receiveEvent({ ...question, seq: 2 }));
  await flush();
  await press("Enter");
  expect(controller.snapshot().prompt).toBeNull();
  await press("3", "Enter");
  expect(controller.snapshot().prompt?.label).toBe("Q1 への回答");
});

it("新しい依頼の描画前に押した先頭キー・単打・クリックでは新しい依頼を許可しない", async () => {
  const { api, request, permission } = permissionSetup();
  const { session, editor, press } = await menuKeys("stock-thread", api, {
    "<Leader><F4>": "conversation.permission.allow",
    "<F6>": "conversation.permission.allow",
  });
  await act(async () => {
    request.requestId = "b";
    await session.refresh();
    key(editor, " ");
  });
  await flush();
  await press("F4");
  await act(async () => {
    request.requestId = "c";
    await session.refresh();
    key(editor, "F6");
  });
  await flush();
  await act(async () => {
    request.requestId = "d";
    await session.refresh();
    const button = editor.contentDOM.querySelector(".cm-menu-button")!;
    fireEvent.mouseDown(button);
    fireEvent.mouseUp(button);
    fireEvent.click(button);
  });
  await press("F6");
  expect(permission.mock.calls).toEqual([["c1", "d", "allow"]]);
});

it("依頼が替わると候補から許可と拒否の組だけが消え、打ちかけの続きでは単打も実行しない", async () => {
  const { api, request, permission } = permissionSetup();
  const { controller, session, press } = await menuKeys("conversation", api, {
    "<Leader><F4>y": "conversation.permission.allow",
    "<Leader><F4>n": "conversation.permission.deny",
    "<F4>": "tree.toggle",
  });
  const choices = () => within(screen.getByLabelText("続けて押せるキー"));
  await press(" ");
  expect(choices().getByText("F4")).toBeVisible();
  request.requestId = "b";
  await act(() => session.refresh());
  await flush();
  expect(choices().queryByText("F4")).toBeNull();
  await press("F4");
  expect(controller.snapshot().treeOpen).toBe(true);
  await press(" ");
  await act(() => session.refresh());
  await flush();
  await press("F4", "n");
  expect(permission.mock.calls).toEqual([["c1", "b", "deny"]]);
});

it("質問が替わると続きの候補から古い選択肢が消え、同じ組の別の操作は使える", async () => {
  const { controller, session, press } = await menuKeys(
    "stock-thread",
    fakeApi(),
    {
      "<Leader>Qx": "conversation.choice.0.0",
      "<Leader>Qm": "tree.toggle",
    },
    [question],
  );
  await press(" ", "Q");
  const choices = () => screen.getByLabelText("続けて押せるキー").textContent;
  expect(choices()).toBe("Space Qx 質問 1 の選択肢 1 を選ぶm ツリーを開く・閉じる");
  act(() => session.receiveEvent({ ...question, seq: 2 }));
  await flush();
  expect(choices()).toBe("Space Qm ツリーを開く・閉じる");
  await press("m");
  expect(controller.snapshot().treeOpen).toBe(false);
});

it("選択肢の保存中にキー変更を承認しても、先の保存が終わるまで次の選択肢を保存しない", async () => {
  const first = deferred<void>();
  const saveAnswers = vi.fn<ConversationApi["saveAnswers"]>(async (_id, questionSeq, answers) => {
    await first.promise;
    return { pendingAnswers: { questionSeq, answers } };
  });
  const { controller, press, editor, replace } = await menuKeys(
    "conversation",
    fakeApi({ saveAnswers }),
    {
      "<F1>": "conversation.choice.0.0",
      "<F2>": "conversation.choice.0.1",
    },
    [
      {
        ...question,
        payload: {
          ...question.payload,
          questions: [{ ...question.payload.questions[0], multi_select: true }],
        },
      },
    ],
  );
  await press("F1");
  await press(":");
  await act(() => controller.command("map j back"));
  await press("y");
  expect(replace).toHaveBeenCalledOnce();
  await press("F2");
  await press("2", "Enter");
  await act(async () => fireEvent.click(editor.contentDOM.querySelectorAll(".cm-menu-button")[1]));
  await act(async () => first.resolve());
  await press("F2");
  expect(saveAnswers.mock.calls).toEqual([
    ["c1", 1, { 0: { choices: ["A"], text: null } }],
    ["c1", 1, { 0: { choices: ["A", "B"], text: null } }],
  ]);
});

it("依頼への応答とキー変更が順に失敗しても、最後の失敗後だけスレッドのメニューを再実行できる", async () => {
  const responding = deferred<void>();
  const saving = deferred<KeymapConfig>();
  const { api, permission } = permissionSetup();
  permission.mockReturnValueOnce(responding.promise);
  const { controller, press, replace } = await menuKeys("stock-thread", api, {
    "<F1>": "conversation.permission.allow",
  });
  replace.mockReturnValueOnce(saving.promise);
  await press("F1");
  await press(":");
  await act(() => controller.command("map j back"));
  await press("y");
  expect(replace).toHaveBeenCalledOnce();
  await act(async () => responding.reject(new Error("応答失敗")));
  await press("1", "Enter");
  await act(async () => saving.reject(new Error("保存失敗")));
  expect(controller.snapshot().notice).toEqual({ message: "保存失敗", kind: "error" });
  await press("2", "Enter");
  expect(permission.mock.calls).toEqual([
    ["c1", "a", "allow"],
    ["c1", "a", "deny"],
  ]);
});

it("回答の保存中に押した番号は保存直後の Enter に渡さず、移動には回数を使える", async () => {
  const responding = deferred<void>();
  const { api, permission } = permissionSetup();
  permission.mockReturnValueOnce(responding.promise);
  const { controller, press } = await menuKeys("conversation", api, {
    "<F1>": "conversation.permission.allow",
  });
  await press("F1", "2");
  await act(async () => responding.resolve());
  await press("Enter");
  expect(permission.mock.calls).toEqual([["c1", "a", "allow"]]);
  await press("2", "G");
  expect(controller.currentLine()?.text).toBe("許可の確認: Read(A.txt)");
});

it("割り当ての確認が遅れて届いても、未回答を含む送信の確認で y を押すと回答だけを送る", async () => {
  const answers = { 0: { choices: ["A"], text: null } };
  const api = fakeApi({
    get: async () => ({ ...snapshot, pendingAnswers: { questionSeq: 1, answers } }),
  });
  const { controller, loadLatest, replace, press } = await menuKeys(
    "stock-thread",
    api,
    {
      "<F1>": "conversation.answers.send",
    },
    [question],
  );
  const read = deferred<KeymapConfig>();
  const current = await loadLatest();
  loadLatest.mockReturnValueOnce(read.promise);
  await press(":");
  let command: Promise<void>;
  await act(async () => {
    command = controller.command("map j back");
  });
  await press("F1");
  expect(screen.getByLabelText("操作の確認").textContent).toBe(
    "答えていない質問が 1 件あります。このまま送りますか? (y / n)",
  );
  await act(async () => {
    read.resolve(current);
    await command;
  });
  await press("y");
  expect(vi.mocked(api.sendAnswers).mock.calls).toEqual([
    ["c1", { questionSeq: 1, confirmUnanswered: true, confirmedAnswers: answers }],
  ]);
  expect(replace.mock.calls).toEqual([]);
});

it("会話の許可を押してから離すまでに同じ依頼が再配信されても、その依頼に一度だけ答える", async () => {
  const { api, permission } = permissionSetup();
  const { session, editor, press } = await menuKeys("conversation", api, {});
  const button = () => editor.contentDOM.querySelector(".cm-menu-button")!;
  await press("2");
  fireEvent.mouseDown(button());
  await act(() => session.refresh());
  await flush();
  await act(async () => {
    fireEvent.mouseUp(button());
    fireEvent.click(button());
  });
  expect(permission.mock.calls).toEqual([["c1", "a", "allow"]]);
});
