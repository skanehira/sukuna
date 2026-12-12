import { queuedStockIds } from "../../../shared/conversation/api";
import { conversationActionHelp, conversationCommands } from "./keymap";
import type { ReadyScreen, ScreenLoader } from "../../App";
import type { ServerMessage } from "../../../shared/ws";
import { isTimelineView, projectFileTreeView, type RightView } from "../../buffer/right-window";
import { listDeleteAction } from "../../components/lifecycle/ConversationList";
import type { LifecycleFeed } from "../../components/lifecycle/use-lifecycle";
import { createLifecycleWorkspace, type LifecycleOptions } from "../lifecycle/workspace";
import { ItemWindow } from "../../items/ItemWindow";
import type { BufferController } from "../../buffer/controller";
import { registerConversationStart } from "../../components/conversation/ConversationStart";
import { registerConversationResume } from "../../components/conversation/ConversationResume";
import type { ResumeApi } from "./resume-api";
import type { StartProject } from "./start-modal";
import { ConversationPage } from "../../pages/conversation/ConversationPage";
import { RecapPanel } from "../../components/recap/RecapPanel";
import { RecapSession } from "../recap/session";
import { ShownRead } from "../recap/shown-read";
import { recapActions, recapItemActions } from "../recap/keymap";
import type { RecapApi } from "../recap/api";
import type { TabStorage } from "../recap/read-tracking";
import type { FilesApi } from "../files/api";
import { createFileRealtime } from "../files/realtime";
import { createFilesWorkspace, filesRouteViews } from "../files/workspace";
import type { RealtimeSocket } from "../realtime";
import { createRealtimeRouting } from "../realtime-routing";
import { parseRoute, requestsConversationTail, screenKey, type Route } from "../routes";
import { ConversationApiError } from "./api";
import { ConversationSession, type ConversationEnvironment } from "./session";
import { ConversationCompletion } from "./completion";
import type { ConversationApi, Conversation, Snapshot } from "./types";
import type { StockApi } from "../stock/api";
import { conversationSource } from "../stock/quote";
import { createStockWorkspace } from "../stock/workspace";
import type { InboxStore } from "../inbox-store";
import {
  MonitorPane,
  WaitingActivity,
  WorkMonitor,
  type ShownWork,
  type ShownWorkSource,
  type WorkMonitorOptions,
} from "./work-monitor";
import { timelineActions } from "../work-actions";
import { createSubagentWorkspace } from "../subagent/workspace";

export function createConversationWorkspace(
  api: ConversationApi,
  controller: BufferController,
  env: ConversationEnvironment,
  socket: () => RealtimeSocket,
  {
    recap,
    files: filesApi,
    projectFiles,
    lifecycle: lifecycleOptions,
    settingsChanged,
    inbox,
    notifications,
    verifyConnection,
    progress,
    stock: stockApi,
    screenProject,
    resumeApi,
  }: {
    progress?: Pick<WorkMonitorOptions, "api" | "storage" | "motion">;
    recap?: { api: RecapApi; storage: TabStorage };
    lifecycle?: LifecycleOptions;
    settingsChanged?: () => void;
    inbox?: Pick<InboxStore, "reload" | "receive">;
    notifications?: { receive(message: ServerMessage): void; reload(): Promise<void> };
    files?: FilesApi;
    projectFiles?: FilesApi;
    verifyConnection?: (signal: AbortSignal) => Promise<boolean>;
    stock?: StockApi;
    screenProject?: (route: Route) => StartProject | null;
    resumeApi?: ResumeApi;
  } = {},
) {
  const completion = new ConversationCompletion(api, env);
  const sessions = new Map<string, ConversationSession>();
  const loadedSessions = new WeakSet<ConversationSession>();
  const active = new Map<ConversationSession, () => void>();
  const reviewDrafts = new Set<ConversationSession>();
  let stopReviewDraftFeed: (() => void) | undefined;
  const rightTimelines = new Set<ConversationSession>();
  let visible = true;
  const threadReads = new Set<ShownRead>();
  let currentSession: ConversationSession | null = null;
  let issueSession: ConversationSession | null = null;
  const statusListeners = new Set<() => void>();
  const statusChanged = () => statusListeners.forEach((listener) => listener());
  let currentIssueMonitor: WorkMonitor | undefined;
  const issueMonitors = new WeakMap<ConversationSession, WorkMonitor>();
  let resolvedFile: { opening: number; id: string; available: boolean } | undefined;
  const releaseUnavailableFileFocus = () => {
    if (resolvedFile?.opening !== controller.screenOpening()) return;
    const right = controller.right.current;
    if (
      right &&
      isTimelineView(right.view) &&
      (!resolvedFile.available || right.target !== resolvedFile.id)
    )
      controller.focusMainFromRight();
  };
  const draftChanged = (message?: ServerMessage) =>
    !message ||
    (message.type === "changed" &&
      (!message.payload.parts || message.payload.parts.includes("draft")));
  const reload = (topic: string) => {
    if (topic === "app") {
      settingsChanged?.();
      void notifications?.reload();
    }
    if (topic === "inbox") void inbox?.reload();
    fileRealtime?.reload(topic);
    for (const [session, refresh] of active) if (topic === `conversation:${session.id}`) refresh();
  };
  let socketOpened = false;
  let runnerOffline = false;
  const routing = createRealtimeRouting({
    connect: socket,
    verifyConnection,
    schedule: (callback, ms) => env.schedule(callback, ms),
    unavailable: (value) => {
      if (!value) fileRealtime?.connected();
      for (const session of new Set([...active.keys(), ...rightTimelines, ...reviewDrafts]))
        session.connection(!value);
      if (!value) {
        for (const session of active.keys()) session.expectReplay(socketOpened);
        socketOpened = true;
      }
    },
    reload,
    message: (message) => {
      if (message.topic === "app" && message.type === "runner")
        runnerOffline = !message.payload.connected;
      inbox?.receive(message);
      notifications?.receive(message);
      if (message.topic === "app" && message.type === "settings_changed") settingsChanged?.();
      for (const session of active.keys()) session.receive(message);
      fileRealtime?.receive(message);
    },
    receivedThrough: (topic) =>
      sessions.get(topic.slice("conversation:".length))?.receivedThrough(),
  });
  const realtime = routing.realtime;
  const connected = () => routing.connected();
  const projectForConversation = (id: string) => storedConversation(id)?.projectId;
  const subscribeChanges: LifecycleFeed = routing.subscribe;
  const showConversation = (id: string) => routing.show(`conversation:${id}`);
  type OpenFile = (id: string, path: string, line: number, col: number) => void | Promise<void>;
  let openStockFile: OpenFile | undefined;
  const stock =
    stockApi &&
    createStockWorkspace({
      api: stockApi,
      controller,
      conversations: api,
      env,
      completion,
      subscribe: subscribeChanges,
      subscribeThread: subscribe,
      lookup: (id) => storedConversation(id),
      syncProvider: async (id, error) => {
        const session = sessions.get(id);
        if (session) await session.store.syncProviderOnConflict(error);
        else if (error instanceof ConversationApiError && error.status === 409)
          await getConversation(id).catch(() => {});
      },
      refreshProvider: async (id, revision) => {
        const session = sessions.get(id);
        if (session && active.has(session)) return;
        if (revision === undefined || (storedConversation(id)?.providerRevision ?? 0) < revision)
          await getSnapshot(id);
      },
      openFile: (id, path, line, col) => openStockFile?.(id, path, line, col),
      queuedId: (id, item) =>
        sessions
          .get(id)
          ?.snapshot()
          .data?.queue.find((queued) => queuedStockIds(queued).includes(item))?.id,
      prepareThread: (thread, parent) => {
        subagents.attach(thread, parent);
        if (!recap) return;
        thread.shownRead = new ShownRead(
          (body, keepalive) => recap.api.read(thread.id, body, keepalive),
          (fn, ms) => env.schedule(fn, ms),
          () => visible,
        );
        threadReads.add(thread.shownRead);
      },
      launchSeq: (id, seq) => sessions.get(id)?.launchSeqInBody(seq) ?? null,
    });
  const subagents = createSubagentWorkspace({
    controller,
    now: () => env.now(),
    session: (id) => sessions.get(id) ?? stock?.threadSession(id),
    mainSession: () => {
      const route = parseRoute(controller.options.url ?? "/");
      if (!currentSession || !active.has(currentSession) || !route.id) return undefined;
      const shown =
        route.kind === "issue" ||
        (route.kind === "conversation" && !route.view && currentSession.id === route.id);
      return shown ? { session: currentSession, parent: route.id } : undefined;
    },
    follow: (session) => (active.has(session) ? () => {} : subscribe(session)),
  });
  const lifecycle =
    lifecycleOptions &&
    createLifecycleWorkspace({
      ...lifecycleOptions,
      controller,
      conversations: api,
      clock: env,
      showConversation,
      subscribe: subscribeChanges,
      lookup: (id) => sessions.get(id)?.snapshot().data?.conversation,
      reloadListings: inbox?.reload,
    });
  const fileScopes = new Map<string, Conversation>();
  const storedConversation = (id: string) => {
    const session = sessions.get(id)?.snapshot().data?.conversation;
    const file = fileScopes.get(id);
    if ((file?.providerRevision ?? 0) > (session?.providerRevision ?? 0)) return file;
    return session ?? file;
  };
  const getSnapshot = async (id: string) => {
    const snapshot = await api.get(id);
    if (
      (snapshot.conversation.providerRevision ?? 0) >= (fileScopes.get(id)?.providerRevision ?? 0)
    )
      fileScopes.set(id, snapshot.conversation);
    const stored = storedConversation(id);
    if (stored) stock?.updateDestination(id, stored);
    return snapshot;
  };
  const getConversation = async (id: string) => (await getSnapshot(id)).conversation;
  const fileRealtime =
    filesApi &&
    createFileRealtime(
      realtime,
      filesApi,
      getConversation,
      (id, after) => api.events(id, after),
      (message) => controller.notify(message, "error"),
      (id) => [...active.keys()].find((session) => session.id === id)?.receivedThrough(),
    );
  const files =
    filesApi &&
    fileRealtime &&
    createFilesWorkspace({
      api: filesApi,
      projectApi: projectFiles,
      controller,
      scope: (id) => {
        const conversation = storedConversation(id);
        const root = conversation?.parentConversationId
          ? storedConversation(conversation.parentConversationId)
          : conversation;
        if (!root) return undefined;
        return {
          id: root.id,
          cwd: root.cwd,
          lastSeq: Math.max(root.lastSeq, sessions.get(root.id)?.receivedThrough() ?? 0),
        };
      },
      schedule: (callback, ms) => env.schedule(callback, ms),
      watch: (scope, listener, replaySignal) =>
        fileRealtime.subscribe(scope, listener, replaySignal),
      prepare: (scope, signal) => fileRealtime.prepare(scope, signal),
      readStart: fileRealtime.readStart,
      refreshScope: getConversation,
      entryId: () => env.id(),
      stock: stock?.session,
    });
  openStockFile = files?.openFile;
  const connection = routing.connection;
  const reloadConversation = (session: ConversationSession) => {
    void session
      .load()
      .catch((error: unknown) =>
        controller.notify(
          error instanceof Error ? error.message : "会話を取得できませんでした",
          "error",
        ),
      );
  };
  function subscribe(session: ConversationSession, refresh = () => reloadConversation(session)) {
    active.set(session, refresh);
    session.connection(connected());
    session.expectReplay(runnerOffline);
    const unsubscribe = realtime.subscribe(`conversation:${session.id}`, session.receivedThrough());
    void session.settleReplay().catch(() => {});
    const unshow = showConversation(session.id);
    return () => {
      active.delete(session);
      unsubscribe();
      unshow();
    };
  }
  const subscribeConversation = (session: ConversationSession) => {
    const stop = subscribe(session);
    return () => {
      stop();
      const next = parseRoute(controller.options.url ?? "/");
      if (next.kind !== "conversation" || next.id !== session.id || next.view) {
        session.recap?.leave();
        queueMicrotask(() => session.collapseResults());
      }
    };
  };
  const loadConversation = async (
    id: string,
    current?: () => boolean,
  ): Promise<ConversationSession> => {
    const session = sessionFor(id);
    session.recap?.visibility(visible);
    await session.load(current);
    return session;
  };
  const issueMonitor = (session: ConversationSession, id: string) => {
    if (!progress) return undefined;
    const found = issueMonitors.get(session);
    if (found?.target.id === id) return found;
    const monitor = new WorkMonitor(
      session,
      { ...progress, now: () => env.now(), schedule: (fn, ms) => env.schedule(fn, ms) },
      { kind: "issue", id },
    );
    issueMonitors.set(session, monitor);
    return monitor;
  };
  const subscribeIssueConversation = (session: ConversationSession, monitor?: WorkMonitor) => {
    currentSession = session;
    issueSession = session;
    currentIssueMonitor = monitor;
    const conversation = session.snapshot().data?.conversation;
    const leaveStock =
      conversation?.kind === "design" && conversation.issueId
        ? stock?.enterIssue(conversation, conversation.issueId)
        : undefined;
    if (!leaveStock) stock?.leave();
    const stop = subscribe(session);
    controller.update({});
    return () => {
      stop();
      leaveStock?.();
      if (issueSession === session) {
        issueSession = null;
        statusChanged();
      }
      if (monitor && currentIssueMonitor === monitor) {
        currentIssueMonitor = undefined;
        controller.update({});
      }
      queueMicrotask(() => {
        if (active.has(session)) return;
        session.recap?.leave();
        session.collapseResults();
        if (currentSession === session) currentSession = null;
      });
    };
  };
  const subscribeTimeline = (monitor: WorkMonitor) => {
    const id = monitor.conversationId;
    const session = sessions.get(id);
    const disconnect = monitor.connect();
    if (session) {
      rightTimelines.add(session);
      if (!active.has(session)) session.connection(connected());
    }
    const unsubscribe = subscribeChanges(`conversation:${id}`, (message) => {
      if (session && active.has(session)) return;
      if (message) monitor.receive(message);
      else monitor.loaded();
    });
    const unshow = showConversation(id);
    return () => {
      if (session) rightTimelines.delete(session);
      unshow();
      unsubscribe();
      disconnect();
    };
  };
  const sessionFor = (id: string, initial?: Snapshot) => {
    const existing = sessions.get(id);
    if (existing) return existing;
    const session = new ConversationSession(id, api, controller, env, { initial, completion });
    if (recap)
      session.recap = new RecapSession(session, recap.api, recap.storage, (fn, ms) =>
        env.schedule(fn, ms),
      );
    if (progress)
      session.monitor = new WorkMonitor(session, {
        ...progress,
        now: () => env.now(),
        schedule: (fn, ms) => env.schedule(fn, ms),
      });
    subagents.attach(session, id);
    session.subscribe(() => {
      const stored = storedConversation(id);
      if (stored) stock?.updateDestination(id, stored);
      statusChanged();
    });
    sessions.set(id, session);
    return session;
  };
  const hasSavedTimeline = (id: string) => {
    const { current, stack } = controller.right.state();
    return [current, ...stack].some((view) => view?.target === id && isTimelineView(view.view));
  };
  const conversationScreen = (
    session: ConversationSession,
    route: Route,
    openAtTail = requestsConversationTail(route),
  ): ReadyScreen => {
    const params = new URLSearchParams(route.query);
    const seq = Number(params.get("seq"));
    const nonnegative = (name: string) => {
      const value = params.get(name);
      const n = Number(value);
      return value !== null && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
    };
    return {
      kind: "ready",
      title: `会話: ${session.snapshot().data!.conversation.title}`,
      fullWindow: true,
      content: (
        <ConversationPage
          key={session.id}
          session={session}
          subscribe={subscribeConversation}
          openAtTail={openAtTail}
          recordSeq={Number.isSafeInteger(seq) && seq > 0 ? seq : undefined}
          recordLine={nonnegative("quoteLine")}
          recordColumn={nonnegative("quoteColumn")}
          queuedStockId={params.get("stock") || undefined}
          marks={stock
            ?.session(session.id)
            .bufferMarks((lines) =>
              conversationSource(lines, (seq) => session.launchSeqInBody(seq)),
            )}
          positionKey={`${screenKey(route)}:main`}
          activity={
            session.monitor ? (
              <WaitingActivity monitor={session.monitor} session={session} />
            ) : undefined
          }
        />
      ),
    };
  };
  const loadScreen: ScreenLoader = async (route) => {
    const openingId = controller.screenOpening();
    const onScreen = () => controller.screenOpening() === openingId;
    if (route.kind !== "conversation") stock?.leave();
    if (
      currentSession &&
      (route.kind !== "conversation" || route.id !== currentSession.id || route.view)
    ) {
      currentSession.recap?.leave();
      currentSession = null;
    }
    const openAtTail = requestsConversationTail(route);
    const lifecycleScreen = lifecycle?.screen(route);
    if (lifecycleScreen) return lifecycleScreen;
    if (route.kind === "home")
      return {
        kind: "ready",
        title: "一覧",
        content: (
          <ItemWindow
            side="main"
            lines={[{ kind: "note", text: "表示する項目はありません。" }]}
            onReady={() => {}}
          />
        ),
      };
    const projectFiles = files?.renderProject(route);
    if (projectFiles) return projectFiles;
    if (
      route.kind !== "conversation" ||
      !route.id ||
      (route.view && (!files || !filesRouteViews.has(route.view)))
    )
      return {
        kind: "error",
        error: {
          code: "not_found",
          message: "開いた対象が見つかりません。一覧から選び直してください。",
        },
      };
    const openingRevision = controller.screenOpening();
    const hasTimelineFile = progress !== undefined && route.view === "file";
    const id = route.id;
    const resolveFile = (available: boolean, initial?: Snapshot) => {
      if (!hasTimelineFile) return;
      const current = parseRoute(controller.options.url ?? "/");
      if (
        openingRevision !== controller.screenOpening() ||
        screenKey(route) !== screenKey({ ...current, entry: controller.options.entry }) ||
        (openingRevision === resolvedFile?.opening && available === resolvedFile.available)
      )
        return;
      resolvedFile = { opening: openingRevision, id, available };
      if (available && initial && hasSavedTimeline(id)) sessionFor(id, initial);
      releaseUnavailableFileFocus();
      controller.update({});
    };
    try {
      if (route.view && files) {
        const opening = files.takePrepared(route);
        const restoreTimeline = hasTimelineFile && hasSavedTimeline(id);
        const fileResolved = (initial?: Snapshot) =>
          hasTimelineFile ? (available: boolean) => resolveFile(available, initial) : undefined;
        if (opening && (!restoreTimeline || sessions.has(id))) {
          const root = storedConversation(opening.scope.id);
          if (root && onScreen()) stock?.enter(root);
          return files.render(route, opening.scope, opening, fileResolved());
        }
        const initial = await getSnapshot(id);
        const conversation = initial.conversation;
        const root = conversation.parentConversationId
          ? await getConversation(conversation.parentConversationId)
          : conversation;
        if (onScreen()) stock?.enter(root);
        controller.update({});
        return files.render(route, root, opening, fileResolved(initial));
      }
      const session = await loadConversation(route.id);
      if (onScreen()) currentSession = session;
      const parent = session.snapshot().data?.conversation.parentConversationId;
      if (files && parent && !storedConversation(parent)) await getConversation(parent);
      if (files) controller.update({});
      if (onScreen()) {
        const conversation = session.snapshot().data!.conversation;
        if (conversation.kind !== "thread") stock?.enter(conversation);
        else stock?.leave();
      }
      loadedSessions.add(session);
      return conversationScreen(session, route);
    } catch (error) {
      resolveFile(false);
      const code = error instanceof ConversationApiError ? error.code : "network_error";
      if (code === "not_found") stock?.forget(route.id);
      const cachedSession = sessions.get(route.id);
      return {
        kind: "error",
        error: {
          code,
          message: error instanceof Error ? error.message : "会話を取得できませんでした",
        },
        ...(code === "network_error" &&
        openAtTail &&
        cachedSession &&
        loadedSessions.has(cachedSession)
          ? { cached: conversationScreen(cachedSession, route, false) }
          : {}),
      };
    }
  };
  const shownSession = (route: Route) =>
    route.kind === "issue"
      ? issueSession
      : route.kind === "conversation" && !route.view && currentSession?.id === route.id
        ? currentSession
        : null;
  const statusLine = {
    subscribe(this: void, listener: () => void) {
      statusListeners.add(listener);
      const stop = controller.subscribe(listener);
      return () => {
        statusListeners.delete(listener);
        stop();
      };
    },
    snapshot(this: void): Snapshot | null {
      return shownSession(parseRoute(controller.options.url ?? "/"))?.snapshot().data ?? null;
    },
  };
  let shownWork: ShownWork | null = null;
  const working: ShownWorkSource = {
    subscribe: statusLine.subscribe,
    snapshot() {
      const route = parseRoute(controller.options.url ?? "/");
      const session = shownSession(route);
      const monitor = route.kind === "issue" ? currentIssueMonitor : session?.monitor;
      if (!session || !monitor) shownWork = null;
      else if (shownWork?.session !== session || shownWork.monitor !== monitor)
        shownWork = { session, monitor };
      return shownWork;
    },
  };
  return {
    completion,
    statusLine,
    working,
    loadScreen,
    loadConversation,
    enterIssueStock: stock?.enterIssue,
    stockSession: stock?.session,
    stopConversation: api.stop,
    issueMonitor,
    subscribeIssueConversation,
    reviewStock: stock,
    watchReviewDraft(this: void, id: string, current: () => boolean) {
      const session = sessionFor(id);
      return subscribeChanges(`conversation:${id}`, (message) => {
        if (!current() || active.has(session) || !draftChanged(message)) return;
        void session.refresh(false, current).catch(() => {});
      });
    },
    trackReviewDraft(this: void, session: ConversationSession) {
      if (!reviewDrafts.has(session)) {
        reviewDrafts.add(session);
        if (!active.has(session) && !rightTimelines.has(session)) session.connection(connected());
      }
      const { promptId } = controller.snapshot();
      const opening = controller.screenOpening();
      let watching = true;
      const current = () => {
        const state = controller.snapshot();
        return (
          watching &&
          opening === controller.screenOpening() &&
          state.promptId === promptId &&
          state.prompt?.scope === session.id
        );
      };
      if (!current()) return;
      stopReviewDraftFeed?.();
      const unsubscribe = subscribeChanges(`conversation:${session.id}`, (message) => {
        if (!current() || active.has(session) || !draftChanged(message)) return;
        void session.refresh(false, current).catch((error: unknown) => {
          if (current())
            controller.notify(
              error instanceof Error ? error.message : "書きかけを取得できませんでした",
              "error",
            );
        });
      });
      const stopWatching = controller.subscribe(() => {
        if (!current()) stop();
      });
      const stop = () => {
        if (!watching) return;
        watching = false;
        stopWatching();
        unsubscribe();
        if (stopReviewDraftFeed === stop) stopReviewDraftFeed = undefined;
      };
      stopReviewDraftFeed = stop;
      return stop;
    },
    connection,
    renderRight: (view: RightView) => {
      const stockPanel = stock?.right(view);
      if (stockPanel) return stockPanel;
      const subagentPanel = subagents.right(view);
      if (subagentPanel) return subagentPanel;
      if (view.view === "file-tree" || view.view === projectFileTreeView)
        return files?.tree(view) ?? null;
      if (isTimelineView(view.view)) {
        const route = parseRoute(controller.options.url ?? "/");
        if (route.kind === "issue") {
          const monitor = currentIssueMonitor;
          return monitor && route.id === view.target && monitor.target.id === view.target ? (
            <MonitorPane
              key={monitor.conversationId}
              monitor={monitor}
              view={view.view}
              subscribe={subscribeTimeline}
            />
          ) : null;
        }
        if (
          route.kind !== "conversation" ||
          route.id !== view.target ||
          (route.view &&
            (route.view !== "file" ||
              resolvedFile?.opening !== controller.screenOpening() ||
              !resolvedFile.available))
        )
          return null;
        const monitor = sessions.get(view.target)?.monitor;
        return monitor ? (
          <MonitorPane
            key={view.target}
            monitor={monitor}
            view={view.view}
            subscribe={subscribeTimeline}
          />
        ) : null;
      }
      if (view.view === "recent") {
        const recap = sessions.get(view.target)?.recap;
        return recap ? <RecapPanel key={view.target} recap={recap} /> : null;
      }
      return lifecycle?.right(view) ?? null;
    },
    projectForConversation,
    subscribeChanges,
    subscribeInboxDuringCheck: realtime.subscribeInboxDuringCheck.bind(realtime),
    closeConversation: (id: string, title: string, projectId: string) =>
      lifecycle?.closeFromRow(id, title, projectId),
    start() {
      const currentProject = () => {
        const route = parseRoute(controller.options.url ?? "/");
        if (route.kind !== "conversation") return screenProject?.(route) ?? null;
        const conversation = storedConversation(route.id ?? "");
        return conversation ? { id: conversation.projectId, name: conversation.projectName } : null;
      };
      const unregister = registerConversationStart(controller, api, currentProject);
      const unregisterResume =
        resumeApi &&
        registerConversationResume(controller, resumeApi, () => env.now(), currentProject);
      const unregisterLifecycle = lifecycle?.start();
      const unsubscribeFileFocus = progress && controller.subscribe(releaseUnavailableFileFocus);
      const unregisterTimeline = progress
        ? controller.actions.register({
            ...timelineActions.open,
            group: "そのほか",
            run: () => {
              const route = parseRoute(controller.options.url ?? "/");
              if (
                currentIssueMonitor &&
                route.kind === "issue" &&
                route.id === currentIssueMonitor.target.id
              )
                currentIssueMonitor.open();
              else if (
                currentSession?.monitor &&
                route.kind === "conversation" &&
                route.id === currentSession.id &&
                !route.view
              )
                currentSession.monitor.open();
              else controller.notify("会話か issue を開くと、タイムラインを使えます。", "error");
            },
          })
        : undefined;
      const removeActionHelp = controller.actions.declareHelp([
        ...conversationActionHelp(
          [
            ...(recap ? Object.values(recapItemActions) : []),
            ...(lifecycle ? [listDeleteAction] : []),
          ],
          progress !== undefined,
          !!stock,
        ),
        ...(progress ? Object.values(timelineActions) : []),
        ...(recap ? Object.values(recapActions) : []),
      ]);
      const removeCommandHelp = controller.commands.declareHelp(
        Object.values(conversationCommands),
      );
      const unsubscribeApp = realtime.subscribe("app");
      const unsubscribeInbox = inbox ? realtime.subscribe("inbox") : undefined;
      const stopFiles = files?.start();
      const stopStock = stock?.start();
      const stopSubagents = subagents.start();
      routing.start();
      return () => {
        unregister();
        unregisterResume?.();
        unregisterTimeline?.();
        unregisterLifecycle?.();
        unsubscribeFileFocus?.();
        removeActionHelp();
        removeCommandHelp();
        unsubscribeApp();
        unsubscribeInbox?.();
        stopFiles?.();
        stopStock?.();
        stopSubagents();
        stopReviewDraftFeed?.();
        routing.stop();
      };
    },
    pagehide: () => {
      currentSession?.recap?.pagehide();
      threadReads.forEach((read) => read.pagehide());
    },
    visibility: (value: boolean) => {
      visible = value;
      currentSession?.recap?.visibility(value);
      threadReads.forEach((read) => read.visibility(value));
      routing.visibility(value);
    },
  };
}
