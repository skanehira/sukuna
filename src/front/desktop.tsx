import { SWRConfig } from "swr";
import {
  createWorkspaceStore,
  type WorkspaceDisplay,
  type WorkspaceStore,
} from "./lib/workspaces/store";
import { createWorkspaceApi, scopedRequest } from "./lib/workspaces/api";
import {
  ChooseWorkspace,
  registerWorkspaceControls,
  type WorkspaceInputs,
} from "./components/WorkspacePicker";
import { StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { createBrowserController, watchWorkspaceHistory } from "./lib/browser";
import { createBuildCheck } from "./lib/build-check";
import { parseRoute } from "./lib/routes";
import { ServerConnectionGate, createServerStateLoader } from "./shell/ServerConnectionGate";
import { createNavigation } from "./shell/navigation";
import {
  attachScreenMessages,
  renderMessagesRight,
  type MessageHistory,
} from "./shell/MessagesWindow";
import { NotificationCenter, createNotificationArea } from "./shell/NotificationCenter";
import { ShellBoundary } from "./shell/ShellBoundary";
import { createRecapApi } from "./lib/recap/api";
import { createResumeApi } from "./lib/conversation/resume-api";
import { createConversationApi } from "./lib/conversation/api";
import { createLifecycleApi } from "./lib/lifecycle/api";
import { createCloseRunner } from "./lib/lifecycle/workspace";
import { createProgressApi } from "./lib/conversation/work-monitor";
import { reducedMotionPreference } from "./components/working-line";
import { createConversationWorkspace } from "./lib/conversation/workspace";
import { createStockApi } from "./lib/stock/api";
import { createFilesApi } from "./lib/files/api";
import { Realtime, type RealtimeSocket } from "./lib/realtime";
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
import { SettingsSaves } from "./components/settings/field-saves";
import { fieldProjectId } from "./components/settings/project-setting-values";
import { settingsProject } from "./pages/settings";
import { Tree, registerInboxNavigation, registerTreeActions } from "./components/tree";
import type { ScreenLoader } from "./App";
import {
  createBrowserNotifications,
  createNotificationCenter,
  createNotificationsApi,
  type CenterItem,
} from "./lib/notifications";
import {
  createRestoreMonitor,
  createRestoreWorkspace,
  getRestoreResult,
  postRestore,
} from "./lib/settings-restore";
import { createRestoreConnection } from "./lib/restore-connection";
import { createDesignApi } from "./pages/issue/design-api";
import { createIssueApi } from "./pages/issue/issue-api";
import { createIssueWorkspace } from "./pages/issue/issue-workspace";
import { createPrApi } from "./pages/issue/pr-api";
import { createWorktreeApi } from "./lib/worktree-api";
import { createWorktreeWorkspace, homeTerminalRecord } from "./lib/worktree-workspace";
import { watchVisibility } from "./lib/visibility";
import { createUsageWindowsApi } from "./lib/status-line/api";
import { createStatusLineSource } from "./lib/status-line/use-status-line";
import { ShownWorking } from "./lib/conversation/work-monitor";
import { createImeEngine } from "./ime/engine";
import { loadAnthyWasm } from "./ime/anthy-wasm";

export function mountDesktop(): () => void {
  const reload = () => window.location.reload();
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  let active: ReturnType<typeof startDesktop> | undefined;
  let generation = 0;
  let began = false;
  const restoreConnection = createRestoreConnection({
    fetcher: window.fetch.bind(window),
    origin: window.location.origin,
    storage: window.sessionStorage,
    reload: (requestId) => {
      monitor.prepareReload(requestId);
      reload();
    },
  });
  const timer = {
    schedule: (fn: () => void, ms: number) => {
      const id = window.setTimeout(fn, ms);
      return () => window.clearTimeout(id);
    },
  };
  const timeFormat = new Intl.DateTimeFormat("ja-JP", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const formatTime = (at: number) => timeFormat.format(at);
  const locals = new Map<string, CenterItem>();
  type TabNotice = Parameters<ReturnType<typeof createNotificationCenter>["addLocal"]>[1];
  const delayed = new Map<"update" | "restore", TabNotice>();
  function notifyTab(kind: "update" | "restore", content: TabNotice) {
    if (active) active.center.addLocal(kind, content);
    else delayed.set(kind, content);
  }
  const monitor = createRestoreMonitor({
    formatTime,
    post: (id) => postRestore(restoreConnection.request, id),
    getResult: (id) => getRestoreResult(restoreConnection.request, id),
    schedule: timer.schedule,
    finish: (message, kind) =>
      notifyTab("restore", { title: "sukuna", body: message, level: kind, url: null }),
    storage: window.sessionStorage,
  });
  const buildCheck = createBuildCheck({
    build: __SUKUNA_BUILD_ID__,
    show: () =>
      notifyTab("update", {
        title: "sukuna",
        body: "アプリが更新されました。選ぶと読み直して新しい版にします",
        level: "info",
        url: null,
      }),
  });
  const stopWatchingChunks = buildCheck.watchChunks(window);
  let workspaceId: string | undefined;
  let previousMessages: MessageHistory | undefined;
  const closing = createCloseRunner();
  const settings = createSettingsStore(createSettingsApi(restoreConnection.request), (error) =>
    active?.reportSettingsError(error),
  );
  const tab = { locals, timer, formatTime, monitor, buildCheck, closing, settings };
  const waitingFeed = new Realtime({
    connect: connectSocket,
    verifyConnection: (signal) => restoreConnection.verify(signal, buildCheck.observe),
    setTimeout: timer.schedule,
    unavailable: () => {},
    gap: () => void workspaces.receive(),
    reload: () => void workspaces.receive(),
    message: (message) => void workspaces.receive(message),
  });
  waitingFeed.subscribe("inbox");
  const loadServerState = createServerStateLoader(restoreConnection.readServerState);
  const workspaces = createWorkspaceStore({
    api: createWorkspaceApi(
      restoreConnection.request,
      (id) => !!homeTerminalRecord(window.sessionStorage, id),
    ),
    storage: window.sessionStorage,
    suspend: () => active?.suspend(host),
    verified: closing.resume,
    reportMoveFailure: (message) => active?.props.controller?.notify(message, "error"),
    display(next, temporary) {
      const keepWorkspace = next ? workspaceId === next.space.id : temporary;
      if (!temporary) workspaceId = next?.space.id;
      if (active) previousMessages = active.history();
      if (!keepWorkspace) previousMessages = undefined;
      const inputs = next?.sameScreen ? active?.takeInputs() : undefined;
      active?.stop();
      active = undefined;
      closing.retain(keepWorkspace ? next?.space.projectIds : [], !!next?.sameScreen);
      document.title = "sukuna";
      if (next) {
        waitingFeed.stop();
        active = startDesktop(
          next,
          workspaces,
          restoreConnection,
          reload,
          tab,
          previousMessages,
          inputs,
        );
        previousMessages = undefined;
        delayed.forEach((content, kind) => notifyTab(kind, content));
        delayed.clear();
      } else waitingFeed.start();
      generation++;
      if (host.style.clipPath) {
        reveal(host);
        flushSync(render);
      } else render();
    },
  });
  const history = watchWorkspaceHistory(window, workspaces, () => began && !active);
  const open = () => void history.open();
  const initialize = async () => {
    const ready = await loadServerState();
    if (!began) {
      began = true;
      open();
    }
    return ready;
  };
  function render() {
    const current = active;
    root.render(
      <StrictMode>
        <ShellBoundary onReload={reload}>
          <ServerConnectionGate load={initialize} onReload={reload}>
            {(serverRecovery) =>
              current ? (
                <SWRConfig key={generation} value={{ provider: () => new Map() }}>
                  <App {...current.props} serverRecovery={serverRecovery} />
                </SWRConfig>
              ) : began &&
                !workspaces.snapshot().selected &&
                (workspaces.snapshot().failed || workspaces.snapshot().spaces.length > 0) ? (
                <ChooseWorkspace store={workspaces} retry={open} />
              ) : null
            }
          </ServerConnectionGate>
        </ShellBoundary>
      </StrictMode>,
    );
  }
  render();
  const dispose = () => {
    history.stop();
    stopWatchingChunks();
    monitor.stop();
    workspaces.close();
    waitingFeed.stop();
    root.unmount();
  };
  import.meta.hot?.dispose(dispose);
  return dispose;
}

function reveal(host: HTMLElement) {
  host.removeAttribute("aria-hidden");
  host.removeAttribute("inert");
  host.style.clipPath = "";
}

function connectSocket() {
  return new WebSocket(
    (window.location.protocol === "https:" ? "wss:" : "ws:") + "//" + window.location.host + "/ws",
  ) as unknown as RealtimeSocket;
}

function startDesktop(
  initial: WorkspaceDisplay,
  workspaces: WorkspaceStore,
  restoreConnection: ReturnType<typeof createRestoreConnection>,
  reload: () => void,
  {
    locals,
    timer,
    formatTime,
    monitor,
    buildCheck,
    closing,
    settings,
  }: {
    locals: Map<string, CenterItem>;
    timer: { schedule: (fn: () => void, ms: number) => () => void };
    formatTime: (at: number) => string;
    monitor: ReturnType<typeof createRestoreMonitor>;
    buildCheck: ReturnType<typeof createBuildCheck>;
    closing: ReturnType<typeof createCloseRunner>;
    settings: ReturnType<typeof createSettingsStore>;
  },
  previousMessages?: MessageHistory,
  inputs?: WorkspaceInputs,
) {
  const { space, reset, url, revision } = initial;
  let running = true;
  const request = scopedRequest(restoreConnection.request, space.id);
  const navigation = createNavigation(parseRoute(url), reload, (url) => controller.navigate(url));
  const { controller, dispose } = createBrowserController(window, navigation.open, {
    id: space.id,
    reset,
    revision,
    initial,
    navigate: workspaces.navigate,
    rememberView: workspaces.rememberView,
  });
  const {
    messages,
    history,
    stop: stopMessagesCommand,
  } = attachScreenMessages(controller, () => Date.now(), initial, previousMessages);
  const projectIds = [...space.projectIds];
  const center = createNotificationCenter({
    scoped: true,
    workspaceId: space.id,
    projectIds,
    locals,
    api: createNotificationsApi(request),
    report: (message) => controller.notify(message, "error"),
    schedule: timer.schedule,
    now: () => Date.now(),
    id: ulid,
  });
  controller.options.notifyTab = (kind, content) => {
    const id = content.url && parseRoute(content.url).id;
    const owner = kind === "proposal" && id ? conversations.projectForConversation(id) : undefined;
    if (running) center.addLocal(kind, content, owner);
  };
  const notificationArea = createNotificationArea(controller, center, {
    navigate: (url) => void navigation.navigate(url),
    reload,
  });
  const stopNotificationArea = notificationArea.register();
  const ime = createImeEngine({
    request,
    load: loadAnthyWasm,
    notify: (message, kind) => controller.notify(message, kind),
    schedule: timer.schedule,
  });
  controller.options.ime = ime;
  let suspended = false;
  let title = "sukuna";
  const notifications = createBrowserNotifications({
    title: (value) => {
      title = value;
      if (running && !suspended) document.title = value;
    },
  });
  const reportSettingsError = (error: unknown) => {
    if (!running) return;
    controller.notify(
      error instanceof Error ? error.message : "設定を読み込めませんでした。",
      "error",
    );
  };
  controller.options.keymap = settings.keymap;
  if (settings.snapshot()) void settings.refresh().catch(reportSettingsError);
  const stopUsageCommand = registerUsageCommand(controller);
  const projectUsage = createProjectUsageApi(request);
  const inboxApi = createInboxApi(request);
  const inbox = new InboxStore(
    inboxApi,
    { ...timer, now: () => Date.now(), storage: window.sessionStorage },
    notifications.updateTitle,
  );
  const stopInboxNavigation = registerInboxNavigation(controller, inbox);
  const restore = createRestoreWorkspace({ controller, store: settings, formatTime, monitor });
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
    connectSocket,
    {
      inbox,
      files: createFilesApi(request),
      projectFiles: createFilesApi(request, "projects"),
      verifyConnection: async (signal): Promise<boolean> => {
        const verify = () => restoreConnection.verify(signal, buildCheck.observe);
        const verified = await workspaces.reconnect(verify, {
          signal,
          subscribe: () => conversations.subscribeInboxDuringCheck(signal, workspaces.receive),
        });
        return verified && running && !signal.aborted;
      },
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
      lifecycle: { api: createLifecycleApi(request), closing },
      resumeApi: createResumeApi(request),
      notifications: center,
      settingsChanged: settings.refreshInBackground,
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
    space: { id: space.id, projectIds },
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
  const saves = inputs?.saves ?? new SettingsSaves();
  const stopSaves = controller.onLeave(saves.clear);
  const projectSettings = {
    saves,
    workspaces,
    api: createProjectSettingsApi(request, () => running),
    projects: inbox.projects,
    subscribeInbox: (receive: Parameters<typeof conversations.subscribeChanges>[1]) =>
      conversations.subscribeChanges("inbox", receive),
    projectForConversation: conversations.projectForConversation,
  };
  const stopControls = registerWorkspaceControls(
    controller,
    workspaces,
    projectSettings.api,
    inputs,
  );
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
    workspaceId: space.id,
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
  const stopMembership = conversations.subscribeChanges("inbox", (message) => {
    if (message) void workspaces.receive(message);
  });
  const stopProjects = workspaces.subscribe(() => {
    const selected = workspaces.snapshot().selected;
    if (selected?.id !== space.id || selected.projectIds.length <= projectIds.length) return;
    projectIds.splice(0, projectIds.length, ...selected.projectIds);
    void center.reload();
    void inbox.reload();
  });
  const stopConversations = conversations.start();
  const pagehide = () => {
    if (!restoreConnection.reloading()) conversations.pagehide();
    ime.pagehide();
  };
  window.addEventListener("pagehide", pagehide);
  const stopVisibility = watchVisibility(document, { conversations, notifications: center });
  const stopCenter = center.start();
  const stop = () => {
    running = false;
    controller.closePrompt();
    conversations.visibility(false);
    stopMembership();
    stopProjects();
    stopControls();
    stopCenter();
    stopNotificationArea();
    stopMessagesCommand();
    window.removeEventListener("pagehide", pagehide);
    stopSaves();
    saves.clear();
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
  };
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
  const props: Parameters<typeof App>[0] = {
    controller,
    navigation,
    connection,
    loadScreen,
    usageScope: {
      subscribe: workspaces.subscribe,
      snapshot: () => JSON.stringify(workspaces.snapshot().selected?.projectIds ?? []),
    },
    statusLine,
    notifications: <NotificationCenter center={center} area={notificationArea} />,
    renderTree: (route) => (
      <Tree
        store={inbox}
        route={route}
        terminals={treeTerminals}
        motion={motion}
        schedule={timer.schedule}
      />
    ),
    renderRight: (view) =>
      renderMessagesRight(view, messages) ??
      restore.right(view) ??
      worktrees.renderRight(view) ??
      conversations.renderRight(view),
    working: <ShownWorking source={conversations.working} />,
  };
  let field: WorkspaceInputs["field"];
  function suspend(host: HTMLElement) {
    suspended = true;
    closing.suspend();
    const keys = controller.holdKeys();
    const releaseSaves = saves.hold();
    const current = document.activeElement;
    const focus = current instanceof HTMLElement && host.contains(current) ? current : undefined;
    const opening = controller.screenOpening();
    const origin = controller.snapshot().active;
    const input =
      parseRoute(controller.options.url ?? "/").kind === "settings"
        ? host.querySelector<HTMLInputElement>("input[name]")
        : null;
    if (input) {
      field = {
        name: input.name,
        text: input.value,
        start: input.selectionStart ?? input.value.length,
        end: input.selectionEnd ?? input.value.length,
        background: input !== current,
      };
    }
    host.style.clipPath = "inset(100%)";
    host.setAttribute("inert", "");
    focus?.blur();
    host.setAttribute("aria-hidden", "true");
    document.title = "sukuna";
    return () => {
      releaseSaves();
      keys.end(running);
      if (!running) return;
      suspended = false;
      document.title = title;
      reveal(host);
      if (controller.screenOpening() === opening && document.activeElement === document.body) {
        if (focus && host.contains(focus) && controller.snapshot().active === origin) {
          focus.focus();
          if (field && input && focus === input) input.setSelectionRange(field.start, field.end);
        } else controller.restoreWindowFocus();
      }
      field = undefined;
    };
  }
  return {
    props,
    center,
    stop,
    suspend,
    history,
    reportSettingsError,
    takeInputs: () => {
      controller.flushSettings();
      const draft = field ?? controller.resumableField();
      const owner = draft && fieldProjectId(draft.name);
      const keep = !owner || workspaces.snapshot().selected?.projectIds.includes(owner);
      return {
        ...stopControls.take(),
        field: keep ? draft : undefined,
        saves: saves.take(workspaces.snapshot().selected?.projectIds ?? []),
      };
    },
  };
}
