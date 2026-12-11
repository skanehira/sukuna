import { act, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { BufferController, BufferControllerContext } from "../buffer/controller";
import { ConversationSession } from "../lib/conversation/session";
import { MonitorPane, WorkMonitor } from "../lib/conversation/work-monitor";
import type { ConversationApi, Snapshot } from "../lib/conversation/types";
import type { ProgressResponse, Timeline } from "../../shared/progress/schema";
import { lineView } from "../items/item-window.test-support";

const state: Snapshot = {
  conversation: {
    id: "chat",
    projectId: "p",
    projectName: "shop",
    title: "会話",
    kind: "chat",
    issueId: null,
    provider: "claude",
    parentConversationId: null,
    cwd: "/work",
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
const root = (id: string, title: string): Timeline["trees"][number] => ({
  id,
  title,
  status: "pending",
  completed: 0,
  startedAt: null,
  parts: { pending: 1, in_progress: 0, blocked: 0, completed: 0 },
  leaves: { pending: 1, in_progress: 0, blocked: 0, completed: 0, total: 1 },
});
const task = (id: string, parent: string | null, title: string): Timeline["tasks"][number] => ({
  id,
  parent,
  title,
  status: "pending",
  completed: 0,
  weight: 1,
  units: "0 / 1",
});
it("報告の本文を報告ごとに Markdown として整え、閉じていないコードの囲みは隣の報告と時刻の行に及ばない", async () => {
  const controller = new BufferController({ url: "/conversations/chat" });
  const session = new ConversationSession(
    "chat",
    {
      get: async () => state,
      events: async () => ({ events: [], lastSeq: 0, hasMore: false }),
    } as Partial<ConversationApi> as ConversationApi,
    controller,
    { clientId: "one", id: () => "one", now: () => 1000, schedule: () => () => {} },
  );
  await session.load();
  const monitor = new WorkMonitor(session, {
    api: async () => ({
      conversationId: "chat",
      activity: null,
      readError: null,
      timeline: {
        defaultTreeId: null,
        trees: [],
        tasks: [],
        history: [],
        reports: [
          { at: 2000, text: "新しい報告\n```ts\nconst a = 1;" },
          {
            at: 1000,
            text: [
              "## 古い報告",
              "- 正常系のテストが通った",
              "- 次は BOM 付きのとき",
              "",
              "**太字** と `origin/main`",
              "| 列 | 値 |",
              "| --- | --- |",
              "| 行 | 1 |",
            ].join("\n"),
          },
        ],
        comments: [],
        unresolvedComments: [],
      },
    }),
    now: () => 1000,
    schedule: () => () => {},
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  });
  const disconnect = monitor.connect();
  try {
    monitor.open();
    const { unmount } = render(
      <BufferControllerContext value={controller}>
        <MonitorPane monitor={monitor} view="timeline" />
      </BufferControllerContext>,
    );
    const frame = screen.getByRole("region", { name: "タイムライン" });
    const window = await within(frame).findByRole("listbox");
    const texts = (selector: string) =>
      [...window.querySelectorAll(selector)].map((element) => element.textContent);
    await waitFor(() => expect(window).toHaveTextContent("古い報告"));

    expect(texts("pre")).toEqual(["const a = 1;"]);
    expect(texts("h2")).toEqual(["古い報告"]);
    expect(texts("li")).toEqual(["正常系のテストが通った", "次は BOM 付きのとき"]);
    expect(texts("strong")).toEqual(["太字"]);
    expect(texts(":not(pre) > code")).toEqual(["origin/main"]);
    expect(texts("th, td")).toEqual(["列", "値", "行", "1"]);
    expect(window.textContent).not.toMatch(/```|\*\*|\||##/);
    expect(window.querySelectorAll(".cm-editor")).toHaveLength(0);
    unmount();
  } finally {
    disconnect();
  }
});
it("次と前の木に移り、配信で行が増えても同じタスクを選び続ける", async () => {
  const controller = new BufferController({ url: "/conversations/chat" });
  const session = new ConversationSession(
    "chat",
    {
      get: async () => state,
      events: async () => ({ events: [], lastSeq: 0, hasMore: false }),
    } as Partial<ConversationApi> as ConversationApi,
    controller,
    {
      clientId: "one",
      id: () => "one",
      now: () => 1000,
      schedule: () => () => {},
    },
  );
  await session.load();
  const values = new Map<string, string>();
  let online: ProgressResponse = {
    conversationId: "chat",
    activity: null,
    readError: null,
    timeline: {
      defaultTreeId: "A",
      trees: [root("A", "木 A"), root("B", "木 B")],
      tasks: [task("A", null, "木 A"), task("a", "A", "維持する行"), task("B", null, "木 B")],
      history: [],
      reports: [],
      comments: [],
      unresolvedComments: [],
    },
  };
  const api = vi.fn(async () => online);
  const monitor = new WorkMonitor(session, {
    api,
    now: () => 1000,
    schedule: () => () => {},
    storage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
  });
  const disconnect = monitor.connect();
  try {
    monitor.open();
    const { unmount } = render(
      <BufferControllerContext value={controller}>
        <MonitorPane monitor={monitor} view="timeline" />
      </BufferControllerContext>,
    );
    const frame = screen.getByRole("region", { name: "タイムライン" });
    await within(frame).findByRole("listbox");
    const view = lineView(frame);
    await waitFor(() => expect(view.state.doc.toString()).toContain("維持する行"));
    await act(() =>
      controller.run("timeline.next", { window: "right", view: "timeline", line: 0 }),
    );
    await waitFor(() => expect(view.state.doc.toString()).toContain("2 / 2  木 B"));
    await act(() =>
      controller.run("timeline.prev", { window: "right", view: "timeline", line: 0 }),
    );
    await waitFor(() => expect(view.state.doc.toString()).toContain("維持する行"));
    const previous = view.state.doc.lineAt(view.state.doc.toString().indexOf("維持する行"));
    act(() => view.dispatch({ selection: { anchor: previous.from } }));
    online = {
      ...online,
      timeline: {
        ...online.timeline!,
        defaultTreeId: "B",
        tasks: [
          task("A", null, "木 A"),
          task("new", "A", "追加の行"),
          task("a", "A", "維持する行"),
          task("B", null, "木 B"),
        ],
      },
    };
    await act(async () =>
      monitor.receive({
        type: "changed",
        topic: "conversation:chat",
        seq: 1,
        payload: { parts: ["timeline"] },
      }),
    );
    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("追加の行");
      expect(view.state.doc.lineAt(view.state.selection.main.head).text).toContain("維持する行");
    });
    online = { ...online, timeline: null, readError: "読めません" };
    await act(async () =>
      monitor.receive({
        type: "changed",
        topic: "conversation:chat",
        seq: 1,
        payload: { parts: ["timeline"] },
      }),
    );
    await waitFor(() => {
      expect(view.state.doc.toString()).toContain("前に読めた内容を出しています");
      expect(view.state.doc.toString()).toContain("維持する行");
    });
    const beforeRestore = api.mock.calls.length;
    act(() => controller.openRight({ view: "toc", target: "chat" }));
    online = {
      ...online,
      readError: null,
      timeline: {
        defaultTreeId: "A",
        trees: [root("A", "木 A")],
        tasks: [task("A", null, "隠れている間に変わったタスク")],
        history: [],
        reports: [],
        comments: [],
        unresolvedComments: [],
      },
    };
    act(() =>
      monitor.receive({
        type: "changed",
        topic: "conversation:chat",
        seq: 2,
        payload: { parts: ["timeline"] },
      }),
    );
    expect(api).toHaveBeenCalledTimes(beforeRestore);
    await act(() => controller.run("view.prev"));
    await waitFor(() =>
      expect(view.state.doc.toString()).toContain("隠れている間に変わったタスク"),
    );
    expect(api).toHaveBeenCalledTimes(beforeRestore + 1);
    unmount();
  } finally {
    disconnect();
  }
});
