import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { EditorView } from "@codemirror/view";
import { SWRConfig } from "swr";
import { afterEach, expect, it } from "vite-plus/test";
import type { StockItem } from "../../../shared/stock";
import { App } from "../../App";
import { BufferController } from "../../buffer/controller";
import { Layout } from "../../buffer/Layout";
import { lineView } from "../../items/item-window.test-support";
import { ConversationPage } from "../../pages/conversation/ConversationPage";
import { createNavigation } from "../../shell/navigation";
import type { RealtimeSocket } from "../realtime";
import type { StockApi } from "../stock/api";
import { createConversationApi } from "./api";
import type { Event, Snapshot } from "./types";
import { createConversationWorkspace } from "./workspace";

const stops: (() => void)[] = [];
afterEach(() => {
  cleanup();
  stops.splice(0).forEach((stop) => stop());
});

const at = new Date(2026, 11, 1, 14, 2).getTime();
const launch = (seq: number, id: string, description: string): Event => ({
  seq,
  createdAt: at,
  type: "tool_use",
  payload: {
    tool_use_id: id,
    name: "Agent",
    input: { description, prompt: `${description}の依頼` },
    parent_tool_use_id: null,
  },
});
const started = (seq: number, id: string): Event => ({
  seq,
  createdAt: at,
  type: "subagent_started",
  payload: {
    task_id: id,
    run_id: null,
    agent_tool_use_id: id,
    tool_use_id: id,
    background: true,
    description: "",
    subagent_type: null,
    prompt: null,
    prompt_truncated: false,
  },
});
const asked = (text: string): Event => ({
  seq: 1,
  createdAt: at,
  type: "user_message",
  payload: { text, images: [], origin: "developer" },
});
const records: Record<string, Event[]> = {
  c: [
    asked("調べて"),
    launch(2, "agent", "期限を調べる"),
    started(3, "agent"),
    {
      seq: 4,
      createdAt: at,
      type: "tool_use",
      payload: {
        tool_use_id: "read",
        name: "Read",
        input: { file_path: "/p/a.ts" },
        parent_tool_use_id: "agent",
      },
    },
  ],
  t1: [asked("在庫も"), launch(2, "inner", "在庫を調べる"), started(3, "inner")],
};
const conversation = (id: string, title: string, parent: string | null): Snapshot => ({
  conversation: {
    id,
    projectId: "p",
    projectName: "p",
    title,
    kind: parent ? "thread" : "chat",
    issueId: null,
    parentConversationId: parent,
    cwd: "/p",
    worktree: null,
    runState: "idle",
    stopReason: null,
    resetsAt: null,
    lastSeq: records[id].length,
    lastReadSeq: records[id].length,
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
  t1: conversation("t1", "在庫のスレッド", "c"),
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
const stockApi = (items: StockItem[]) =>
  ({
    list: async () => items,
    threads: async () => [],
    add: async () => items[0],
    edit: async () => items[0],
    cancel: async () => items[0],
    restore: async () => items[0],
    send: async () => ({ instructions: { count: 0, delivery: null }, questions: [] }),
    propose: async () => null,
    close: async () => ({ id: "t1", closedAt: 0 }),
    finish: async () => ({ item: items[0], thread: { id: "t1", closedAt: 0 } }),
  }) satisfies StockApi;
const env = { clientId: "tab", id: () => "id", now: () => at, schedule: () => () => {} };

function socket(): RealtimeSocket {
  return { onopen: null, onclose: null, onmessage: null, onerror: null, send() {}, close() {} };
}
async function openConversation(items: StockItem[] = []) {
  const navigation = createNavigation({ kind: "home" }, () => {});
  const controller = new BufferController({ navigate: navigation.navigate });
  const realtime = socket();
  const workspace = createConversationWorkspace(api, controller, env, () => realtime, {
    stock: stockApi(items),
  });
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
  await screen.findByText("▸ ツールの実行を表示 (1 件)", { exact: true });
  return { controller, realtime };
}
const text = (view: EditorView) => view.state.doc.toString().split("\n");
async function press(
  controller: BufferController,
  side: "main" | "right",
  line: string,
  key: string,
) {
  await flush();
  const index = controller.windowLines(side).findIndex((entry) => entry.text === line);
  expect(index).toBeGreaterThanOrEqual(0);
  act(() => {
    controller.focus(side);
    controller.place(side, index, 0);
  });
  await act(async () => {
    fireEvent.keyDown(document.activeElement!, { key });
  });
  await flush();
}
async function flush() {
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
}

it("会話の画面で、まとまりを開いて起動の行で Enter を押すと、右にそのサブエージェントの表示が開く", async () => {
  const { controller } = await openConversation();

  await press(controller, "main", "▸ ツールの実行を表示 (1 件)", "Enter");
  await press(controller, "main", "● Agent(期限を調べる)", "Enter");

  const shown = await screen.findByRole("region", { name: "サブエージェント: 期限を調べる" });
  expect(text(lineView(shown)).slice(4, 6)).toEqual(["依頼", "期限を調べるの依頼"]);
});

it("サブエージェントのツールの行を引用した質問の印は、会話の本文で起動の行に付き、次の印へでそこへ移る", async () => {
  const quoted: StockItem = {
    id: "q",
    conversationId: "c",
    kind: "question",
    text: "なぜ読む?",
    quote: {
      kind: "conversation",
      mode: "line",
      text: "● Read(a.ts)",
      start: { seq: 4, line: 0, col: 0 },
      end: { seq: 4, line: 0, col: 12 },
    },
    state: "stocked",
    stale: false,
    sentAt: null,
    sentSeq: null,
    thread: null,
    githubCommentUrl: null,
  };
  const { controller } = await openConversation([quoted]);
  await press(controller, "main", "▸ ツールの実行を表示 (1 件)", "Enter");
  const main = screen.getByRole("region", { name: "会話: 決済" });

  const marks = () =>
    [...main.querySelectorAll(".cm-mark-gutter .cm-gutterElement")].map((node) => node.textContent);

  await waitFor(() =>
    expect(controller.windowLines("main").map((line) => line.text)).toEqual([
      "あなた",
      "調べて",
      "AI",
      "▾ ツールの実行を隠す (1 件)",
      "● Agent(期限を調べる)",
    ]),
  );
  await waitFor(() => expect(marks()).toEqual(["", "", "", "", "?"]));
  act(() => controller.place("main", 0, 0));
  await act(async () => controller.run("mark.next"));

  expect(controller.currentLine()?.text).toBe("● Agent(期限を調べる)");
});

it("右のスレッドで、起動の行の Enter でそのサブエージェントの表示が開き、Space a の一覧はスレッドの会話の状況を届くたびに映す", async () => {
  const { controller, realtime } = await openConversation();
  act(() => controller.openRight({ view: "stock-thread", target: "t1", parent: "c" }));
  await waitFor(() =>
    expect(controller.windowLines("right").map((line) => line.text)).toContain(
      "▸ ツールの実行を表示 (1 件)",
    ),
  );

  await press(controller, "right", "▸ ツールの実行を表示 (1 件)", "Enter");
  await press(controller, "right", "● Agent(在庫を調べる)", "Enter");
  await screen.findByRole("region", { name: "サブエージェント: 在庫を調べる" });
  await act(async () => controller.run("back"));
  act(() => controller.focus("right"));
  await act(async () => controller.run("subagent.list"));
  const list = await screen.findByRole("region", { name: "サブエージェント: 在庫のスレッド" });
  expect(text(lineView(list))).toEqual(["在庫を調べる  動作中  ツール 0 回  14:02"]);

  await act(async () =>
    realtime.onmessage?.({
      data: JSON.stringify({
        topic: "conversation:t1",
        seq: 4,
        type: "event",
        payload: {
          type: "subagent_ended",
          seq: 4,
          conversation_id: "t1",
          sdk_uuid: null,
          created_at: at,
          payload: {
            task_id: "inner",
            run_id: null,
            agent_tool_use_id: "inner",
            status: "completed",
            summary: "在庫は 3 個",
            truncated: false,
            usage: null,
          },
        },
      }),
    }),
  );

  await waitFor(() =>
    expect(text(lineView(list))).toEqual(["在庫を調べる  完了  ツール 0 回  14:02"]),
  );
});

it("issue の会話の表示で Space a を押すと、右にその会話のサブエージェントの一覧が開く", async () => {
  const controller = new BufferController({ url: "/issues/i1" });
  const workspace = createConversationWorkspace(api, controller, env, () => socket(), {});
  stops.push(workspace.start());
  const session = await workspace.loadConversation("c");
  render(
    <Layout
      controller={controller}
      main={<ConversationPage session={session} subscribe={workspace.subscribeIssueConversation} />}
      renderRight={workspace.renderRight}
    />,
  );
  await screen.findByText("▸ ツールの実行を表示 (1 件)", { exact: true });

  await act(async () => controller.run("subagent.list"));

  const list = await screen.findByRole("region", { name: "サブエージェント: 決済" });
  expect(text(lineView(list))).toEqual(["期限を調べる  動作中  ツール 1 回  14:02"]);
});
