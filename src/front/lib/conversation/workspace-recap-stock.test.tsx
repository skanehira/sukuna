import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, expect, it } from "vite-plus/test";
import type { RecapResponse } from "../../../shared/recap/api";
import type { Quote, StockItem, Thread } from "../../../shared/stock";
import { App } from "../../App";
import { BufferController } from "../../buffer/controller";
import { cursorText, itemTexts, itemWindow, lineView } from "../../items/item-window.test-support";
import { tabStorage } from "../../pages/issue/issue.test-support";
import { createNavigation } from "../../shell/navigation";
import type { RealtimeSocket } from "../realtime";
import { createRecapApi } from "../recap/api";
import type { StockApi } from "../stock/api";
import { createConversationApi } from "./api";
import type { Event, Snapshot } from "./types";
import { createConversationWorkspace } from "./workspace";

const stops: (() => void)[] = [];
afterEach(() => {
  cleanup();
  stops.splice(0).forEach((stop) => stop());
});

const said = (seq: number, text: string): Event => ({
  seq,
  createdAt: seq,
  type: "assistant_text",
  payload: { text, parent_tool_use_id: null },
});
const records: Record<string, Event[]> = {
  c: [said(1, "調べました")],
  t1: [said(1, "前提の答え")],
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
const recent: RecapResponse = {
  questions: [],
  pendingPermission: null,
  draft: { exists: false },
  counts: { stock: 2, threads: 2, activeThreads: 1, queue: 0 },
  lastReadSeq: 1,
  lastPosition: null,
};
const quote = (text: string): Quote => ({ kind: "terminal", mode: "line", text });
const item = (id: string, kind: StockItem["kind"], text: string): StockItem => ({
  id,
  conversationId: "c",
  kind,
  text,
  quote: quote(`${text}の箇所`),
  state: "stocked",
  stale: false,
  sentAt: null,
  sentSeq: null,
  thread: null,
  githubCommentUrl: null,
});
const thread = (id: string, title: string, closedAt: number | null): Thread => ({
  id,
  title,
  stockId: `stock-${id}`,
  quote: quote(`${title}の箇所`),
  runState: "working",
  closedAt,
  lastActivityAt: null,
});
const stockApi = {
  list: async () => [item("s1", "question", "期限は?"), item("s2", "instruction", "直して")],
  threads: async () => [thread("t1", "前提のスレッド", null), thread("t2", "別の問い", 1)],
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
async function openRecent(path: string, body: string) {
  const navigation = createNavigation({ kind: "home" }, () => {});
  const controller = new BufferController({ navigate: navigation.navigate });
  const realtime = socket();
  const workspace = createConversationWorkspace(
    api,
    controller,
    { clientId: "tab", id: () => "id", now: () => 0, schedule: () => () => {} },
    () => realtime,
    {
      stock: stockApi,
      recap: {
        api: {
          ...createRecapApi(async () => new Response(null, { status: 404 })),
          read: async () => {},
          recent: async () => recent,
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
  await act(async () => controller.navigate(path));
  await waitFor(() =>
    expect(controller.windowLines("main").map((line) => line.text)).toContain(body),
  );
  await act(() => controller.run("recap.recent"));
  await waitFor(() =>
    expect(controller.windowLines("right").map((line) => line.text)).toContain("ストック 2 件"),
  );
  return controller;
}
async function enterOn(text: string) {
  const view = lineView(screen.getByRole("region", { name: "直近" }));
  const line = Array.from({ length: view.state.doc.lines }, (_, index) =>
    view.state.doc.line(index + 1),
  ).find((line) => line.text === text)!;
  act(() => {
    view.focus();
    view.dispatch({ selection: { anchor: line.from } });
  });
  await act(async () => {
    fireEvent.keyDown(view.contentDOM, { key: "Enter" });
  });
}
async function pressOnActive(key: string) {
  await act(async () => {
    fireEvent.keyDown(document.activeElement!, { key });
  });
}

it.each([
  {
    row: "ストック 2 件",
    view: "stock-list",
    list: "ストック: 決済",
    texts: [
      "? ターミナル 期限は?",
      "    > 期限は?の箇所",
      "! ターミナル 直して",
      "    > 直しての箇所",
      "送る (送り先: 決済 / Claude Code)",
      "1  全部送る (2 件)",
      "2  質問だけ送る (1 件)",
      "3  指示だけ送る (1 件)",
    ],
    cursor: ["? ターミナル 期限は?", "    > 期限は?の箇所"],
  },
  {
    row: "スレッド 2 件 (動いているもの 1 件)",
    view: "stock-thread-list",
    list: "スレッド: 決済",
    texts: [
      "» 前提のスレッド  作業中",
      "    > 前提のスレッドの箇所",
      "✓ 別の問い  終了",
      "    > 別の問いの箇所",
    ],
    cursor: ["» 前提のスレッド  作業中", "    > 前提のスレッドの箇所"],
  },
])(
  "直近の「$row」の行で Enter を押すと、右にその一覧が開き、続けて j で一覧の行を移れる",
  async ({ row, view, list, texts, cursor }) => {
    const controller = await openRecent("/conversations/c", "調べました");

    await enterOn(row);
    const window = await waitFor(() => {
      const found = itemWindow(list);
      expect(itemTexts(found)).toEqual(texts);
      return found;
    });
    const before = cursorText(window);
    await pressOnActive("j");

    expect({ right: controller.right.current, before, after: cursorText(window) }).toEqual({
      right: { view, target: "c" },
      before: cursor[0],
      after: cursor[1],
    });
  },
);

it("スレッドの会話を主のウィンドウに開いて直近の「ストック 2 件」の行で Enter を押すと、会話を開くよう知らせ、右は直近のまま残る", async () => {
  const controller = await openRecent("/conversations/t1", "前提の答え");

  await enterOn("ストック 2 件");

  expect({
    notice: controller.snapshot().notice?.message,
    right: controller.right.current,
  }).toEqual({ notice: "会話を開いてから使えます", right: { view: "recent", target: "t1" } });
});
