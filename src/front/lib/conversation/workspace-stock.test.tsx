import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { SWRConfig } from "swr";
import { afterEach, expect, it } from "vite-plus/test";
import { App } from "../../App";
import { BufferController } from "../../buffer/controller";
import { createNavigation } from "../../shell/navigation";
import type { RealtimeSocket } from "../realtime";
import { parseRoute } from "../routes";
import type { StockApi } from "../stock/api";
import { createConversationApi } from "./api";
import type { Snapshot } from "./types";
import { createConversationWorkspace } from "./workspace";

const stops: (() => void)[] = [];
afterEach(() => {
  cleanup();
  stops.splice(0).forEach((stop) => stop());
});

const snapshot: Snapshot = {
  conversation: {
    id: "c",
    projectId: "p",
    projectName: "p",
    title: "決済",
    kind: "chat",
    issueId: null,
    provider: "claude",
    parentConversationId: null,
    cwd: "/p",
    worktree: null,
    runState: "idle",
    stopReason: null,
    resetsAt: null,
    lastSeq: 1,
    lastReadSeq: 1,
    lastPosition: null,
    closedAt: null,
  },
  draft: null,
  queue: [],
  pendingAnswers: null,
  pendingPermission: null,
  backgroundWait: null,
};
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

async function reopenAfterLeaving(failure: { status: number; code: string; message: string }) {
  let failing = false;
  const api = createConversationApi(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (failing)
      return Response.json(
        { error: { code: failure.code, message: failure.message } },
        { status: failure.status },
      );
    return Response.json(
      url.includes("/events")
        ? {
            events: [
              {
                seq: 1,
                createdAt: 1,
                type: "assistant_text",
                payload: { text: "調べました", parent_tool_use_id: null },
              },
            ],
            hasMore: false,
            lastSeq: 1,
          }
        : structuredClone(snapshot),
    );
  });
  const navigation = createNavigation({ kind: "home" }, () => {});
  const controller = new BufferController({ navigate: navigation.navigate });
  const realtime = socket();
  const workspace = createConversationWorkspace(
    api,
    controller,
    { clientId: "tab", id: () => "id", now: () => 0, schedule: () => () => {} },
    () => realtime,
    { stock: stockApi },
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
  await act(async () => controller.navigate("/terminals/t"));
  failing = true;

  await act(async () => {
    controller.changeScreen("/conversations/c", "e2");
    navigation.open({ ...parseRoute("/conversations/c"), entry: "e2" });
    controller.update({});
  });
  await screen.findByText(failure.message, { exact: true });
  await act(async () => controller.actions.get("stock.list")!.run(controller.context()));
  return controller;
}

it("外の画面にいるあいだに削除された会話を新しく開き直すと、読み込みが失敗した画面でストックの一覧を開かず、会話を開くよう知らせる", async () => {
  const controller = await reopenAfterLeaving({
    status: 404,
    code: "not_found",
    message: "ありません",
  });

  expect(controller.snapshot().notice?.message).toBe("会話を開いてから使えます");
  expect(controller.right.current).toBeNull();
});

it("外の画面から会話を新しく開き直してサーバーにつながらなかったときは、ストックの一覧を開ける", async () => {
  await reopenAfterLeaving({ status: 503, code: "network_error", message: "つながりません" });

  expect(await screen.findByRole("region", { name: "ストック: 決済" })).toBeVisible();
});

it("会話の表示で受け取ったスキルの一覧は、同じ会話のストックの入力欄でも、問い合わせ直しの応答を待たずに候補に並ぶ", async () => {
  let asked = 0;
  const api = createConversationApi(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/commands")) {
      asked += 1;
      return asked === 1
        ? Response.json({
            commands: [{ name: "dev-spec", description: "設計を進める" }],
            loading: false,
          })
        : new Promise<Response>(() => {});
    }
    return Response.json(
      url.includes("/events")
        ? {
            events: [
              {
                seq: 1,
                createdAt: 1,
                type: "assistant_text",
                payload: { text: "調べました", parent_tool_use_id: null },
              },
            ],
            hasMore: false,
            lastSeq: 1,
          }
        : structuredClone(snapshot),
    );
  });
  const navigation = createNavigation({ kind: "home" }, () => {});
  const controller = new BufferController({ navigate: navigation.navigate });
  const realtime = socket();
  const workspace = createConversationWorkspace(
    api,
    controller,
    { clientId: "tab", id: () => "id", now: () => 0, schedule: () => () => {} },
    () => realtime,
    { stock: stockApi },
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
  const line = controller.windowLines("main").findIndex((entry) => entry.text === "調べました");
  await act(async () => controller.run("stock.instruct", { ...controller.context("main"), line }));
  const prompt = EditorView.findFromDOM(await screen.findByRole("textbox", { name: "指示" }))!;
  act(() => prompt.dispatch({ changes: { from: 0, insert: "/" }, selection: { anchor: 1 } }));

  expect({
    asked,
    rows: within(screen.getByLabelText("補完の候補"))
      .getAllByRole("option")
      .map((option) => option.textContent),
  }).toEqual({ asked: 2, rows: ["/dev-spec設計を進める"] });
});
