import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, expect, it } from "vite-plus/test";
import { App } from "../../App";
import { Buffer } from "../../buffer/Buffer";
import { BufferController } from "../../buffer/controller";
import { createIssueWorkspace } from "../../pages/issue/issue-workspace";
import { issueApi, issueView, tabStorage } from "../../pages/issue/issue.test-support";
import { shownProject } from "../../pages/project";
import { createNavigation } from "../../shell/navigation";
import { inboxFixture } from "../inbox.test-support";
import type { RealtimeSocket } from "../realtime";
import type { Route } from "../routes";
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
    projectId: "p1",
    projectName: "booking-web",
    title: "決済",
    kind: "chat",
    issueId: null,
    provider: "claude",
    parentConversationId: null,
    cwd: "/booking-web",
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
const api = createConversationApi(async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("/events")) return Response.json({ events: [], hasMore: false, lastSeq: 0 });
  if (url.endsWith("/api/projects")) return Response.json({ projects: [] });
  return Response.json(structuredClone(snapshot));
});
const socket = (): RealtimeSocket => ({
  onopen: null,
  onclose: null,
  onmessage: null,
  onerror: null,
  send() {},
  close() {},
});

async function openScreen(url: string) {
  const navigation = createNavigation({ kind: "home" }, () => {});
  const controller = new BufferController({ navigate: navigation.navigate });
  const inbox = inboxFixture();
  await inbox.store.projects.load();
  const issues = createIssueWorkspace({
    controller,
    api: issueApi(issueView()),
    storage: tabStorage(),
    id: () => "id",
    subscribe: () => () => {},
    schedule: () => () => {},
    subscribeConversation: () => () => {},
    loadConversation: () => Promise.reject(new Error("使いません")),
    stopConversation: async () => {},
    projectForConversation: () => undefined,
    refreshListings: () => {},
  });
  const workspace = createConversationWorkspace(
    api,
    controller,
    { clientId: "tab", id: () => "id", now: () => 0, schedule: () => () => {} },
    socket,
    {
      screenProject: (route: Route) =>
        shownProject(inbox.store, route) ?? issues.screenProject(route),
    },
  );
  stops.push(workspace.start(), () => inbox.store.dispose());
  const sample = {
    kind: "ready" as const,
    title: "画面",
    content: <Buffer side="main" lines={[{ kind: "text", text: "画面" }]} onReady={() => {}} />,
  };
  render(
    <SWRConfig value={{ provider: () => new Map(), revalidateOnFocus: false }}>
      <App
        controller={controller}
        navigation={navigation}
        loadScreen={async (route) =>
          route.kind === "conversation"
            ? workspace.loadScreen(route)
            : route.kind === "issue"
              ? (await issues.loadScreen(route), sample)
              : sample
        }
        connection={workspace.connection}
      />
    </SWRConfig>,
  );
  await act(async () => controller.navigate(url));
  await waitFor(() => expect(controller.windowLines("main").length).toBeGreaterThan(0));
  return controller;
}

it.each([
  { screen: "会話", url: "/conversations/c", name: "booking-web" },
  { screen: "プロジェクト", url: "/projects/p", name: "shop-api" },
  { screen: "issue", url: "/issues/i", name: "reservation-api" },
])(
  "（US-018）$screen の画面で Space n を押すと、その画面のプロジェクトが欄に入り「worktree を作って始める」が選ばれている",
  async ({ url, name }) => {
    const controller = await openScreen(url);

    await act(async () => controller.run("conversation.new"));

    const dialog = screen.getByRole("dialog", { name: "会話を始める" });
    expect(within(dialog).getByRole("combobox", { name: "プロジェクト" })).toHaveValue(name);
    expect(
      within(dialog).getByRole("button", { name: "worktree を作って始める" }),
    ).toHaveAccessibleDescription(
      "worktree を作って始める: 新しい worktree を作り、その中で会話を始める",
    );
  },
);
