import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { App } from "../../App";
import { BufferController } from "../../buffer/controller";
import { lineView } from "../../items/item-window.test-support";
import { tabStorage } from "../../pages/issue/issue.test-support";
import { createNavigation } from "../../shell/navigation";
import type { RealtimeSocket } from "../realtime";
import { createRecapApi, type RecapApi } from "../recap/api";
import type { StockApi } from "../stock/api";
import { createConversationApi } from "./api";
import type { Event, Snapshot } from "./types";
import { createConversationWorkspace } from "./workspace";

const stops: (() => void)[] = [];
afterEach(() => {
  cleanup();
  stops.splice(0).forEach((stop) => stop());
});

const said = (seq: number, type: "user_message" | "assistant_text", text: string): Event =>
  type === "user_message"
    ? { seq, createdAt: seq, type, payload: { text, images: [], origin: "stock" } }
    : { seq, createdAt: seq, type, payload: { text, parent_tool_use_id: null } };
const records: Record<string, Event[]> = {
  c: [said(1, "user_message", "調べて"), said(2, "assistant_text", "調べました")],
  t1: [said(1, "user_message", "この前提は?"), said(2, "assistant_text", "前提の答え")],
};
const conversation = (id: string, title: string, parent: string | null): Snapshot => ({
  conversation: {
    id,
    projectId: "p",
    projectName: "p",
    title,
    kind: parent ? "thread" : "chat",
    issueId: null,
    provider: "claude",
    parentConversationId: parent,
    cwd: "/p",
    worktree: null,
    runState: "idle",
    stopReason: null,
    resetsAt: null,
    lastSeq: records[id].length,
    lastReadSeq: parent ? 0 : records[id].length,
    lastPosition: null,
    closedAt: null,
  },
  draft: null,
  queue: [],
  pendingAnswers: null,
  pendingPermission: null,
  backgroundWait: null,
});
const snapshots: Record<string, Snapshot> = {
  c: conversation("c", "決済", null),
  t1: conversation("t1", "前提のスレッド", "c"),
};
const api = createConversationApi(async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const [, id, events] = /\/conversations\/([^/?]+)(\/events)?/.exec(url) ?? [];
  if (!id || !snapshots[id])
    return Response.json({ error: { code: "not_found", message: "ありません" } }, { status: 404 });
  return Response.json(
    events
      ? { events: records[id], hasMore: false, lastSeq: records[id].length }
      : structuredClone(snapshots[id]),
  );
});
const stockApi = {
  list: async () => [],
  threads: async () => [],
  add: async () => {
    throw new Error("使いません");
  },
  edit: async () => {
    throw new Error("使いません");
  },
  cancel: async () => {
    throw new Error("使いません");
  },
  restore: async () => {
    throw new Error("使いません");
  },
  send: async () => ({ instructions: { count: 0, delivery: null }, questions: [] }),
  propose: async () => null,
  close: async () => ({ id: "t1", closedAt: 0 }),
  finish: async () => {
    throw new Error("使いません");
  },
} satisfies StockApi;

function socket(): RealtimeSocket {
  return { onopen: null, onclose: null, onmessage: null, onerror: null, send() {}, close() {} };
}
async function openConversation() {
  const timers = new Set<{ run: () => void; ms: number }>();
  const read = vi.fn<RecapApi["read"]>(async () => {});
  const navigation = createNavigation({ kind: "home" }, () => {});
  const controller = new BufferController({ navigate: navigation.navigate });
  const realtime = socket();
  const workspace = createConversationWorkspace(
    api,
    controller,
    {
      clientId: "tab",
      id: () => "id",
      now: () => 0,
      schedule(run, ms) {
        const timer = { run, ms };
        timers.add(timer);
        return () => {
          timers.delete(timer);
        };
      },
    },
    () => realtime,
    {
      stock: stockApi,
      recap: {
        api: {
          ...createRecapApi(async () => new Response(null, { status: 404 })),
          read,
        },
        storage: tabStorage(),
      },
    },
  );
  stops.push(workspace.start());
  realtime.onopen?.();
  render(
    <SWRConfig value={{ provider: () => new Map(), revalidateOnFocus: false }}>
      <App
        controller={controller}
        navigation={navigation}
        loadScreen={workspace.loadScreen}
        renderRight={workspace.renderRight}
        connection={workspace.connection}
      />
    </SWRConfig>,
  );
  await act(async () => controller.navigate("/conversations/c"));
  await waitFor(() =>
    expect(controller.windowLines("main").map((line) => line.text)).toContain("調べました"),
  );
  const threadReads = () => read.mock.calls.filter(([id]) => id === "t1").map(([, body]) => body);
  const openThread = async () => {
    act(() => controller.openRight({ view: "stock-thread", target: "t1", parent: "c" }));
    await waitFor(() =>
      expect(controller.windowLines("right").map((line) => line.text)).toContain("前提の答え"),
    );
    await act(async () => {});
  };
  const receive = async (event: Event) => {
    await act(async () =>
      realtime.onmessage?.({
        data: JSON.stringify({
          topic: "conversation:t1",
          seq: event.seq,
          type: "event",
          payload: {
            type: event.type,
            seq: event.seq,
            conversation_id: "t1",
            sdk_uuid: null,
            created_at: event.createdAt,
            payload: event.payload,
          },
        }),
      }),
    );
  };
  const runTimers = () =>
    act(() => {
      [...timers].forEach((timer) => {
        timers.delete(timer);
        timer.run();
      });
    });
  return { controller, workspace, threadReads, openThread, receive, runTimers, realtime, timers };
}

it("右のウィンドウにスレッドを開くと、スレッドの最後の記録まで既読を送る", async () => {
  const { threadReads, openThread } = await openConversation();

  await openThread();

  expect(threadReads()).toEqual([{ readSeq: 2 }]);
});

it("スレッドを右に出しているあいだに届いた回答は、まとめて既読に送る", async () => {
  const { threadReads, openThread, receive, runTimers } = await openConversation();
  await openThread();

  await receive(said(3, "assistant_text", "続きの答え"));
  runTimers();

  expect(threadReads()).toEqual([{ readSeq: 2 }, { readSeq: 3 }]);
});

it("タブが隠れているあいだはスレッドを右に開いても既読を送らず、見えるようになると送る", async () => {
  const { workspace, threadReads, openThread, runTimers } = await openConversation();
  act(() => workspace.visibility(false));

  await openThread();
  runTimers();
  expect(threadReads()).toEqual([]);

  await act(async () => workspace.visibility(true));
  runTimers();
  expect(threadReads()).toEqual([{ readSeq: 2 }]);
});

it("右のウィンドウからスレッドを外したあとに届いた回答は、既読に送らない", async () => {
  const { controller, threadReads, openThread, receive, runTimers } = await openConversation();
  await openThread();

  act(() => controller.closeRight());
  await receive(said(3, "assistant_text", "続きの答え"));
  runTimers();

  expect(threadReads()).toEqual([{ readSeq: 2 }]);
});

it.each([
  { connection: "初回の購読", expanded: ["true", "false"], copied: "one\n" },
  { connection: "ランナーの再接続", expanded: ["false", "true"], copied: "one plus\n" },
  { connection: "画面の再接続", expanded: ["false", "true"], copied: "one plus\n" },
])(
  "右のスレッドで回答を検索して行を選ぶと、同じ節が並んで確定しても元の節が開き、続きまでコピーできる ($connection)",
  async ({ connection, expanded, copied }) => {
    const { controller, openThread, receive, realtime, timers } = await openConversation();
    const write = vi.fn(async (_text: string) => {});
    controller.options.clipboard = { secure: true, write, fallback: vi.fn(), notify: vi.fn() };
    await openThread();
    const pane = screen.getByRole("region", { name: "スレッド: 前提のスレッド" });
    const view = lineView(pane);
    const partial = "<details>\n<summary>Results</summary>\none";
    const runner = (connected: boolean) =>
      realtime.onmessage?.({
        data: JSON.stringify({ topic: "app", type: "runner", seq: 1, payload: { connected } }),
      });
    await act(async () => {
      runner(true);
      if (connection === "ランナーの再接続") {
        runner(false);
        runner(true);
      } else if (connection === "画面の再接続") {
        realtime.onclose?.();
        const retry = [...timers].find(({ ms }) => ms === 500)!;
        timers.delete(retry);
        retry.run();
        realtime.onopen?.();
      }
    });
    act(() => {
      realtime.onmessage?.({
        data: JSON.stringify({
          topic: "conversation:t1",
          type: "delta",
          seq: 2,
          payload: { text: partial },
        }),
      });
    });
    await waitFor(() =>
      expect(
        controller
          .windowLines("right")
          .filter((line) => line.markdown)
          .map((line) => line.text),
      ).toEqual(["前提の答え", ...partial.split("\n")]),
    );
    fireEvent.keyDown(view.contentDOM, { key: "/" });
    const input = view.dom.querySelector(".cm-vim-panel input")!;
    fireEvent.input(input, { target: { value: "one" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    fireEvent.keyDown(view.contentDOM, { key: "V" });

    await receive(
      said(3, "assistant_text", partial + "\n</details>\n\n" + partial + " plus\n</details>\nmore"),
    );
    await waitFor(() => expect(pane.querySelectorAll("button[data-md-fold]")).toHaveLength(2));
    expect(
      [...pane.querySelectorAll("button[data-md-fold]")].map((button) =>
        button.getAttribute("aria-expanded"),
      ),
    ).toEqual(expanded);
    await act(async () => {
      fireEvent.keyDown(view.contentDOM, { key: "y" });
    });
    expect(write.mock.calls).toEqual([[copied]]);
  },
);
