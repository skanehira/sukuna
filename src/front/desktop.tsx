import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { createBrowserController } from "./lib/browser";
import { createBuildCheck } from "./lib/build-check";
import { parseRoute } from "./lib/routes";
import { ServerConnectionGate, createServerStateLoader } from "./shell/ServerConnectionGate";
import { createNavigation } from "./shell/navigation";
import { createMessages } from "./shell/messages";
import { registerMessagesCommand, renderMessagesRight } from "./shell/MessagesWindow";
import { NotificationCenter, createNotificationArea } from "./shell/NotificationCenter";
import { ShellBoundary } from "./shell/ShellBoundary";
import { createRecapApi } from "./lib/recap/api";
import { createResumeApi } from "./lib/conversation/resume-api";
import { createConversationApi } from "./lib/conversation/api";
import { createLifecycleApi } from "./lib/lifecycle/api";
import { createProgressApi } from "./lib/conversation/work-monitor";
import { reducedMotionPreference } from "./components/working-line";
import { createConversationWorkspace } from "./lib/conversation/workspace";
import { createStockApi } from "./lib/stock/api";
import { createFilesApi } from "./lib/files/api";
import type { RealtimeSocket } from "./lib/realtime";
import { createProjectSettingsApi } from "./lib/project-settings-api";
import { createSettingsApi, createSettingsStore } from "./lib/settings-store";
import { loadSettingsScreen, registerSettingsCommands } from "./lib/settings-workspace";
import { createProjectUsageApi } from "./lib/project-usage-api";
import { loadProjectUsageScreen, registerUsageCommand } from "./lib/project-usage-workspace";
import { ulid } from "ulid";
import { createInboxApi, InboxStore } from "./lib/inbox-store";
import { InboxPage } from "./pages/inbox";
import { registerBoardActions } from "./components/board/Board";
import { ProjectPage, shownProject } from "./pages/project";
import { settingsProject } from "./pages/settings";
import { Tree, registerInboxNavigation, registerTreeActions } from "./components/tree";
import type { ScreenLoader } from "./App";
import {
  createBrowserNotifications,
  createNotificationCenter,
  createNotificationsApi,
} from "./lib/notifications";
import { createRestoreWorkspace, getRestoreResult, postRestore } from "./lib/settings-restore";
import { createRestoreConnection } from "./lib/restore-connection";
import { createDesignApi } from "./pages/issue/design-api";
import { createIssueApi } from "./pages/issue/issue-api";
import { createIssueWorkspace } from "./pages/issue/issue-workspace";
import { createPrApi } from "./pages/issue/pr-api";
import { createWorktreeApi } from "./lib/worktree-api";
import { createWorktreeWorkspace } from "./lib/worktree-workspace";
import { watchVisibility } from "./lib/visibility";
import { createUsageWindowsApi } from "./lib/status-line/api";
import { createStatusLineSource } from "./lib/status-line/use-status-line";
import { ShownWorking } from "./lib/conversation/work-monitor";
import { createImeEngine } from "./ime/engine";
import { loadAnthyWasm } from "./ime/anthy-wasm";

export function mountDesktop(): void {
  const reload = () => window.location.reload();
  const restoreConnection = createRestoreConnection({
    fetcher: window.fetch.bind(window),
    origin: window.location.origin,
    storage: window.sessionStorage,
    reload: (requestId) => {
      restore.prepareReload(requestId);
      reload();
    },
  });
  const request = restoreConnection.request;
  const navigation = createNavigation(
    parseRoute(`${window.location.pathname}${window.location.search}`),
    reload,
    (url) => controller.navigate(url),
  );
  const { controller, dispose } = createBrowserController(window, navigation.open);
  const timer = {
    schedule: (fn: () => void, ms: number) => {
      const id = window.setTimeout(fn, ms);
      return () => window.clearTimeout(id);
    },
  };
  const messages = createMessages(() => Date.now());
  controller.options.notify = messages.record;
  const stopMessagesCommand = registerMessagesCommand(controller, messages);
  const center = createNotificationCenter({
    api: createNotificationsApi(request),
    report: (message) => controller.notify(message, "error"),
    schedule: timer.schedule,
    now: () => Date.now(),
    id: ulid,
  });
  controller.options.notifyTab = center.addLocal;
  const notificationArea = createNotificationArea(controller, center, {
    navigate: (url) => void navigation.navigate(url),
    reload,
  });
  const stopNotificationArea = notificationArea.register();
  const buildCheck = createBuildCheck({
    build: __SUKUNA_BUILD_ID__,
    show: () =>
      center.addLocal("update", {
        title: "sukuna",
        body: "アプリが更新されました。選ぶと読み直して新しい版にします",
        level: "info",
        url: null,
      }),
  });
  const stopWatchingChunks = buildCheck.watchChunks(window);
  const ime = createImeEngine({
    request,
    load: loadAnthyWasm,
    notify: (message, kind) => controller.notify(message, kind),
    schedule: timer.schedule,
  });
  controller.options.ime = ime;
  const notifications = createBrowserNotifications({
    title: (value) => {
      document.title = value;
    },
  });
  const reportSettingsError = (error: unknown) => {
    controller.notify(
      error instanceof Error ? error.message : "設定を読み込めませんでした。",
      "error",
    );
  };
  const settings = createSettingsStore(createSettingsApi(request), reportSettingsError);
  controller.options.keymap = settings.keymap;
  const stopUsageCommand = registerUsageCommand(controller);
  const projectUsage = createProjectUsageApi(request);
  const timeFormat = new Intl.DateTimeFormat("ja-JP", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const formatTime = (at: number) => timeFormat.format(at);
  const inboxApi = createInboxApi(request);
  const inbox = new InboxStore(
    inboxApi,
    { ...timer, now: () => Date.now(), storage: window.sessionStorage },
    notifications.updateTitle,
  );
  const stopInboxNavigation = registerInboxNavigation(controller, inbox);
  const restore = createRestoreWorkspace({
    controller,
    store: settings,
    formatTime,
    post: (id) => postRestore(request, id),
    getResult: (id) => getRestoreResult(request, id),
    schedule: timer.schedule,
    finish: (message, kind) =>
      center.addLocal("restore", { title: "sukuna", body: message, level: kind, url: null }),
    storage: window.sessionStorage,
  });
  const stopRestore = restore.start();
  const conversationApi = createConversationApi(request);
  const stockApi = createStockApi(request);
  const conversations = createConversationWorkspace(
    conversationApi,
    controller,
    {
      clientId: ulid(),
      id: ulid,
      now: () => Date.now(),
      monotonicNow: () => performance.now(),
      schedule: (fn, ms) => {
        const id = window.setTimeout(fn, ms);
        return () => window.clearTimeout(id);
      },
    },
    () =>
      new WebSocket(
        `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws`,
      ) as unknown as RealtimeSocket,
    {
      inbox,
      files: createFilesApi(request),
      projectFiles: createFilesApi(request, "projects"),
      verifyConnection: (signal) => restoreConnection.verify(signal, buildCheck.observe),
      recap: { api: createRecapApi(request), storage: window.sessionStorage },
      progress: {
        api: createProgressApi(request),
        storage: window.sessionStorage,
        motion: reducedMotionPreference(window),
      },
      stock: stockApi,
      screenProject: (route) =>
        shownProject(inbox, route) ??
        issues.screenProject(route) ??
        worktrees.screenProject(route) ??
        settingsProject(inbox.projects, route),
      lifecycle: { api: createLifecycleApi(request) },
      resumeApi: createResumeApi(request),
      notifications: center,
      settingsChanged: () => {
        void settings.refresh().catch(reportSettingsError);
      },
    },
  );
  const rowActions = {
    closeConversation: conversations.closeConversation,
    withdraw: inboxApi.withdraw,
  };
  const stopBoardActions = registerBoardActions(controller, ["inbox", "project"]);
  const motion = reducedMotionPreference(window);
  const worktreeApi = createWorktreeApi(request);
  const worktrees = createWorktreeWorkspace({
    browser: window,
    controller,
    api: worktreeApi,
    conversations: conversationApi,
    stock: stockApi,
    completion: conversations.completion,
    id: ulid,
  });
  const treeTerminals = { open: worktrees.openFromTree, end: worktreeApi.endTerminal };
  const stopTreeActions = registerTreeActions(controller, inbox, rowActions, treeTerminals);
  const stopWorktrees = worktrees.start();
  const projectSettings = {
    api: createProjectSettingsApi(request),
    projects: inbox.projects,
    subscribeInbox: (receive: Parameters<typeof conversations.subscribeChanges>[1]) =>
      conversations.subscribeChanges("inbox", receive),
    projectForConversation: conversations.projectForConversation,
  };
  const stopSettingsCommands = registerSettingsCommands(controller, projectSettings, settings);
  const issues = createIssueWorkspace({
    controller,
    api: createIssueApi(request),
    design: {
      api: createDesignApi(request),
      enterStock: conversations.enterIssueStock,
      stockSession: conversations.stockSession,
    },
    prReview: {
      api: createPrApi(request),
      schedule: timer.schedule,
      stock: conversations.reviewStock,
      trackDraft: conversations.trackReviewDraft,
      watchDraft: conversations.watchReviewDraft,
      openExternal: (url) => {
        window.open(url, "_blank", "noopener,noreferrer");
      },
    },
    id: ulid,
    storage: window.sessionStorage,
    subscribe: conversations.subscribeChanges,
    schedule: timer.schedule,
    subscribeConversation: conversations.subscribeIssueConversation,
    loadConversation: conversations.loadConversation,
    monitorConversation: conversations.issueMonitor,
    stopConversation: conversations.stopConversation,
    projectForConversation: conversations.projectForConversation,
    refreshListings: (id) => {
      void inbox.board(id).refresh();
    },
  });
  const stopIssues = issues.start();
  const loadScreen: ScreenLoader = async (route) => {
    if (route.kind === "home")
      return {
        kind: "ready",
        title: "一覧",
        fullWindow: true,
        content: (
          <InboxPage
            store={inbox}
            controller={controller}
            rows={rowActions}
            removeWorktree={worktreeApi.remove}
            worktreeSelection={worktrees.selection}
            motion={motion}
            schedule={timer.schedule}
          />
        ),
      };
    if (route.kind === "project" && route.id && !route.view) {
      return {
        kind: "ready",
        title: "プロジェクト",
        fullWindow: true,
        content: (
          <ProjectPage
            key={route.id}
            store={inbox}
            id={route.id}
            controller={controller}
            rows={rowActions}
            startConversation={conversationApi.start}
            removeWorktree={worktreeApi.remove}
            worktreeSelection={worktrees.selection}
            motion={motion}
            schedule={timer.schedule}
            onProjectShown={issues.rememberProject}
          />
        ),
      };
    }
    const issue = await issues.loadScreen(route);
    if (issue) return issue;
    return (
      loadSettingsScreen(route, controller, settings, formatTime, projectSettings) ??
      loadProjectUsageScreen(route, controller, projectUsage, formatTime) ??
      worktrees.loadScreen(route) ??
      conversations.loadScreen(route)
    );
  };
  const statusLine = createStatusLineSource({
    conversation: conversations.statusLine,
    subscribeApp: (receive) => conversations.subscribeChanges("app", receive),
    fetchWindows: createUsageWindowsApi(request),
    now: () => Date.now(),
    schedule: timer.schedule,
  });
  const stopStatusLine = statusLine.start();
  const stopConversations = conversations.start();
  const pagehide = () => {
    if (!restoreConnection.reloading()) conversations.pagehide();
    ime.pagehide();
  };
  window.addEventListener("pagehide", pagehide);
  const stopVisibility = watchVisibility(document, { conversations, notifications: center });
  const stopCenter = center.start();
  import.meta.hot?.dispose(() => {
    stopWatchingChunks();
    stopCenter();
    stopNotificationArea();
    stopMessagesCommand();
    window.removeEventListener("pagehide", pagehide);
    stopSettingsCommands();
    stopUsageCommand();
    stopRestore();
    stopIssues();
    stopConversations();
    stopStatusLine();
    stopWorktrees();
    stopInboxNavigation();
    stopBoardActions();
    stopTreeActions();
    inbox.dispose();
    stopVisibility();
    dispose();
  });
  const connection = {
    snapshot: () => conversations.connection.snapshot() && !restore.restarting.snapshot(),
    subscribe(callback: () => void) {
      const dispose = [
        conversations.connection.subscribe(callback),
        restore.restarting.subscribe(callback),
      ];
      return () => dispose.forEach((unregister) => unregister());
    },
  };
  const loadServerState = createServerStateLoader(restoreConnection.readServerState);

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ShellBoundary onReload={reload}>
        <ServerConnectionGate load={loadServerState} onReload={reload}>
          {(serverRecovery) => (
            <App
              controller={controller}
              navigation={navigation}
              notifications={<NotificationCenter center={center} area={notificationArea} />}
              serverRecovery={serverRecovery}
              loadScreen={loadScreen}
              renderTree={(route) => (
                <Tree
                  store={inbox}
                  route={route}
                  terminals={treeTerminals}
                  motion={motion}
                  schedule={timer.schedule}
                />
              )}
              renderRight={(view) =>
                renderMessagesRight(view, messages) ??
                restore.right(view) ??
                worktrees.renderRight(view) ??
                conversations.renderRight(view)
              }
              connection={connection}
              statusLine={statusLine}
              working={<ShownWorking source={conversations.working} />}
            />
          )}
        </ServerConnectionGate>
      </ShellBoundary>
    </StrictMode>,
  );
}
