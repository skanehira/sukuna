import { Component, StrictMode, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import useSWR from "swr";
import { ulid } from "ulid";
import { meResponseSchema } from "../../shared/api";
import type { WorktreeItem } from "../../shared/api/worktree";
import type { LifecycleFeed } from "../components/lifecycle/use-lifecycle";
import { reducedMotionPreference } from "../components/working-line";
import { createBuildCheck } from "../lib/build-check";
import { createConversationActions } from "../lib/conversation/actions";
import { createConversationApi, createConversationRequest } from "../lib/conversation/api";
import type { Conversation } from "../lib/conversation/types";
import type { ConversationWorkspaceChoice } from "../../shared/conversation/api";
import { ConversationStore } from "../lib/conversation/conversation-store";
import { createProgressApi } from "../lib/conversation/work-monitor";
import { createInboxApi, InboxStore } from "../lib/inbox-store";
import { createLifecycleApi, type SearchResult } from "../lib/lifecycle/api";
import type { RealtimeSocket } from "../lib/realtime";
import { createRealtimeRouting } from "../lib/realtime-routing";
import { createRecapApi } from "../lib/recap/api";
import { createRestoreConnection } from "../lib/restore-connection";
import { createUsageWindowsApi } from "../lib/status-line/api";
import { formatStatusLine } from "../lib/status-line/format";
import { createStatusLineSource } from "../lib/status-line/use-status-line";
import { createDesignApi, type DesignApi } from "../pages/issue/design-api";
import { createIssueApi, type IssueApi } from "../pages/issue/issue-api";
import { createPrApi, type PrApi } from "../pages/issue/pr-api";
import { createFilesApi } from "../lib/files/api";
import { createStockApi } from "../lib/stock/api";
import { createWorktreeApi } from "../lib/worktree-api";
import { ImageViewer, type Orientation } from "./images";
import { createFlash, FlashLine, TabBar, type Flash } from "./parts";
import {
  createHistoryNavigation,
  issuePage,
  phoneScreen,
  type FileScope,
  type PhoneNavigation,
  type PhoneOverlay,
  type PhoneTab,
} from "./routes";
import { documentSelection } from "./stock";
import {
  CreateButton,
  IssueNewScreen,
  StartButton,
  StartConversationScreen,
} from "./screens/CreateScreens";
import { IssueScreen } from "./screens/IssueScreens";
import {
  ConversationScreen,
  threadTitle,
  type PhoneConversationServices,
} from "./screens/ConversationScreen";
import {
  inboxSections,
  InboxScreen,
  ProjectScreen,
  ProjectsScreen,
  SearchScreen,
} from "./screens/ListScreens";
import {
  FileScreen,
  FilesScreen,
  TimelineScreen,
  UnavailableScreen,
  type PhoneFilesApi,
} from "./screens/ReadScreens";
import { StatusRow } from "./StatusRow";
import { createUnsentStore } from "./unsent-store";

type Flag = {
  snapshot(this: void): boolean;
  subscribe(this: void, listener: () => void): () => void;
};
export type PhoneServices = {
  navigation: PhoneNavigation;
  inbox: InboxStore;
  search: (query: string) => Promise<{ results: SearchResult[] }>;
  issues: Pick<IssueApi, "get" | "project" | "create" | "update" | "confirm">;
  design: Pick<DesignApi, "get" | "approve" | "reject">;
  pr: Pick<PrApi, "get" | "allowMerge">;
  files: (collection: FileScope["collection"]) => PhoneFilesApi;
  worktrees: (project: string) => Promise<WorktreeItem[]>;
  watchIssue: (id: string, changed: () => void) => () => void;
  watchTimeline: LifecycleFeed;
  startConversation: (
    projectId: string,
    workspace: ConversationWorkspaceChoice,
  ) => Promise<{ conversation: Conversation; notice: string | null }>;
  conversations: PhoneConversationServices;
  flash: Flash;
  orientation: Orientation;
  update: Flag;
  reload: () => void;
};

const unavailable = "サーバーの状態を確認できませんでした。再読み込みしてください。";

class PhoneBoundary extends Component<
  { children: ReactNode; onReload: () => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="flex flex-col items-start gap-3 p-6">
        <p className="text-[15px]">画面を表示できませんでした。再読み込みしてください。</p>
        <button
          type="button"
          className="h-11 rounded border border-line bg-surface px-4 text-accent"
          onClick={this.props.onReload}
        >
          再読み込み
        </button>
      </div>
    );
  }
}

function AppStatusRow({ services }: { services: PhoneConversationServices }) {
  const connected = useSyncExternalStore(
    services.connection.subscribe,
    services.connection.snapshot,
  );
  const { usage, now } = useSyncExternalStore(
    services.windows.subscribe,
    services.windows.snapshot,
  );
  return (
    <StatusRow
      connected={connected}
      working={null}
      text={formatStatusLine({ conversation: null, ...usage, now })}
    />
  );
}

function TabScreen({
  tab,
  services,
  children,
}: {
  tab: PhoneTab;
  services: PhoneServices;
  children: ReactNode;
}) {
  const inbox = useSyncExternalStore(services.inbox.inbox.subscribe, services.inbox.inbox.snapshot);
  return (
    <>
      {children}
      <AppStatusRow services={services.conversations} />
      <TabBar
        current={tab}
        navigation={services.navigation}
        decisions={inboxSections(inbox.data).decision.length}
      />
    </>
  );
}

function Screen({
  url,
  overlay,
  services,
}: {
  url: string;
  overlay: PhoneOverlay | null;
  services: PhoneServices;
}) {
  const { navigation, inbox } = services;
  if (overlay?.kind === "start")
    return <StartConversationScreen project={overlay.project} services={services} />;
  if (overlay?.kind === "issue-new") return <IssueNewScreen project={null} services={services} />;
  if (overlay?.kind === "timeline")
    return (
      <TimelineScreen
        target={overlay.target}
        progress={services.conversations.progress}
        subscribe={services.watchTimeline}
        navigation={navigation}
      />
    );
  const screen = phoneScreen(url);
  switch (screen.kind) {
    case "inbox":
      return (
        <TabScreen tab="inbox" services={services}>
          <InboxScreen
            inbox={inbox}
            navigation={navigation}
            actions={<CreateButton navigation={navigation} />}
          />
        </TabScreen>
      );
    case "projects":
      return (
        <TabScreen tab="projects" services={services}>
          <ProjectsScreen
            inbox={inbox}
            navigation={navigation}
            actions={<CreateButton navigation={navigation} />}
          />
        </TabScreen>
      );
    case "search":
      return (
        <TabScreen tab="search" services={services}>
          <SearchScreen
            query={screen.query}
            search={services.search}
            inbox={inbox}
            navigation={navigation}
            now={() => services.conversations.env.now()}
          />
        </TabScreen>
      );
    case "project":
      return (
        <>
          <ProjectScreen
            inbox={inbox}
            id={screen.id}
            navigation={navigation}
            actions={<StartButton navigation={navigation} project={screen.id} />}
          />
          <AppStatusRow services={services.conversations} />
        </>
      );
    case "conversation":
      return (
        <ConversationScreen
          id={screen.thread ?? screen.id}
          tail={screen.tail}
          services={services.conversations}
          navigation={navigation}
          {...(screen.thread ? { title: threadTitle, parent: screen.id } : {})}
        />
      );
    case "issue":
      return (
        <IssueScreen id={screen.id} page={issuePage(url)} tail={screen.tail} services={services} />
      );
    case "issue-new":
      return <IssueNewScreen project={screen.project} services={services} />;
    case "files":
      return (
        <FilesScreen
          scope={screen.scope}
          query={screen.query}
          files={services.files(screen.scope.collection)}
          navigation={navigation}
        />
      );
    case "file":
      return (
        <FileScreen
          scope={screen.scope}
          path={screen.path}
          line={screen.line}
          files={services.files(screen.scope.collection)}
          stock={services.conversations.stock}
          selection={services.conversations.selection}
          notify={services.flash.show}
          navigation={navigation}
        />
      );
    case "unavailable":
      return <UnavailableScreen navigation={navigation} />;
  }
}

function ViewerLayer({
  navigation,
  orientation,
}: {
  navigation: PhoneNavigation;
  orientation: Orientation;
}) {
  const opening = useSyncExternalStore(navigation.subscribe, navigation.viewer);
  return opening ? (
    <ImageViewer opening={opening} orientation={orientation} onClose={navigation.closeViewer} />
  ) : null;
}

function screenKey(url: string, overlay: PhoneOverlay | null): string {
  if (overlay) return overlay.kind === "issue-new" ? "issue-new" : `overlay:${overlay.kind}`;
  const screen = phoneScreen(url);
  if (screen.kind === "search" || screen.kind === "issue-new") return screen.kind;
  if (screen.kind === "files") return `files:${screen.scope.collection}:${screen.scope.id}`;
  return url;
}

export function PhoneApp({ services }: { services: PhoneServices }) {
  const url = useSyncExternalStore(services.navigation.subscribe, services.navigation.current);
  const overlay = useSyncExternalStore(services.navigation.subscribe, services.navigation.overlay);
  const updated = useSyncExternalStore(services.update.subscribe, services.update.snapshot);
  return (
    <div className="flex h-full flex-col bg-ground text-ink">
      {updated ? (
        <div
          role="alert"
          className="flex shrink-0 items-center gap-2 bg-ink px-4 text-[13px] text-surface"
        >
          <span className="flex-1 py-2">新しい版があります。再読み込みしてください</span>
          <button type="button" className="h-11 font-bold text-sel" onClick={services.reload}>
            再読み込み
          </button>
        </div>
      ) : null}
      <Screen key={screenKey(url, overlay)} url={url} overlay={overlay} services={services} />
      <ViewerLayer navigation={services.navigation} orientation={services.orientation} />
      <FlashLine flash={services.flash} />
    </div>
  );
}

function ServerGate({
  load,
  onReload,
  children,
}: {
  load: () => Promise<true>;
  onReload: () => void;
  children: ReactNode;
}) {
  const { data, error } = useSWR("/api/me", load, { shouldRetryOnError: false });
  if (error && !data)
    return (
      <div className="flex flex-col items-start gap-3 p-6">
        <p className="text-[15px]">{unavailable}</p>
        <button
          type="button"
          className="h-11 rounded border border-line bg-surface px-4 text-accent"
          onClick={onReload}
        >
          再読み込み
        </button>
      </div>
    );
  if (!data)
    return (
      <p role="status" className="p-6 text-muted">
        サーバーにつないでいます
      </p>
    );
  return children;
}

function createFlag() {
  let value = false;
  const listeners = new Set<() => void>();
  return {
    snapshot: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    raise: () => {
      value = true;
      listeners.forEach((listener) => listener());
    },
  };
}

export function mountPhone(): void {
  const reload = () => window.location.reload();
  const schedule = (callback: () => void, ms: number) => {
    const id = window.setTimeout(callback, ms);
    return () => window.clearTimeout(id);
  };
  const now = () => Date.now();
  const restore = createRestoreConnection({
    fetcher: window.fetch.bind(window),
    origin: window.location.origin,
    storage: window.sessionStorage,
    reload,
  });
  const request = restore.request;
  const update = createFlag();
  const buildCheck = createBuildCheck({ build: __SUKUNA_BUILD_ID__, show: update.raise });
  buildCheck.watchChunks(window);
  const inbox = new InboxStore(createInboxApi(request), {
    now,
    schedule,
    storage: window.sessionStorage,
  });
  const api = createConversationApi(request);
  const env = { clientId: ulid(), id: ulid, now, monotonicNow: () => performance.now(), schedule };
  const stores = new Map<string, ConversationStore>();
  const shown = new Set<ConversationStore>();
  const routing = createRealtimeRouting({
    connect: () =>
      new WebSocket(
        `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws`,
      ) as unknown as RealtimeSocket,
    verifyConnection: (signal) => restore.verify(signal, buildCheck.observe),
    schedule,
    message: (message) => inbox.receive(message),
    reload: (topic) => {
      if (topic === "inbox") void inbox.reload();
    },
    unavailable: (value) => {
      for (const store of shown) {
        store.connection(!value);
        if (!value) store.expectReplay();
      }
    },
    receivedThrough: (topic) => stores.get(topic.slice("conversation:".length))?.receivedThrough(),
  });
  const statusLine = createStatusLineSource({
    conversation: { subscribe: () => () => {}, snapshot: () => null },
    subscribeApp: (receive) => routing.subscribe("app", receive),
    fetchWindows: createUsageWindowsApi(request),
    now,
    schedule,
  });
  const visibilityListeners = new Set<(visible: boolean) => void>();
  const reportVisibility = () => {
    const visible = document.visibilityState === "visible";
    routing.visibility(visible);
    visibilityListeners.forEach((listener) => listener(visible));
  };
  document.addEventListener("visibilitychange", reportVisibility);
  const pagehideListeners = new Set<() => void>();
  window.addEventListener("pagehide", () => {
    if (!restore.reloading()) pagehideListeners.forEach((listener) => listener());
  });
  const unsent = createUnsentStore(window.localStorage, { now });
  unsent.prune();
  const flash = createFlash(schedule);
  const lifecycle = createLifecycleApi(request);
  const conversations: PhoneConversationServices = {
    store: (id) => {
      const existing = stores.get(id);
      if (existing) return existing;
      const created = new ConversationStore(id, api, env);
      stores.set(id, created);
      return created;
    },
    show: (store) => {
      shown.add(store);
      store.connection(routing.connected());
      store.expectReplay();
      const topic = `conversation:${store.id}`;
      const unsubscribe = routing.subscribe(topic, (message) => {
        if (message) store.receive(message);
        else void store.load().catch(() => {});
      });
      void store.settleReplay().catch(() => {});
      const unshow = routing.show(topic);
      return () => {
        shown.delete(store);
        unsubscribe();
        unshow();
      };
    },
    actions: createConversationActions(api),
    api,
    recap: createRecapApi(request),
    progress: createProgressApi(request),
    unsent,
    env,
    storage: window.sessionStorage,
    visibility: {
      subscribe: (listener) => {
        visibilityListeners.add(listener);
        return () => {
          visibilityListeners.delete(listener);
        };
      },
    },
    pagehide: {
      subscribe: (listener) => {
        pagehideListeners.add(listener);
        return () => {
          pagehideListeners.delete(listener);
        };
      },
    },
    connection: routing.connection,
    windows: statusLine,
    motion: reducedMotionPreference(window),
    flash: flash.show,
    stock: {
      api: createStockApi(request),
      id: env.id,
      watch: (id, receive) => routing.subscribe(`conversation:${id}`, receive),
    },
    selection: documentSelection(document),
    lifecycle,
  };
  const issues = createIssueApi(request);
  const files = {
    conversations: createFilesApi(request, "conversations"),
    projects: createFilesApi(request, "projects"),
  };
  const worktrees = createWorktreeApi(request);
  const services: PhoneServices = {
    navigation: createHistoryNavigation(window, ulid()),
    inbox,
    search: lifecycle.search,
    issues,
    design: createDesignApi(request),
    pr: createPrApi(request),
    files: (collection) => files[collection],
    worktrees: worktrees.list,
    watchTimeline: routing.subscribe,
    watchIssue: (id, changed) => {
      const topic = `issue:${id}`;
      const unsubscribe = routing.subscribe(topic, (message) => {
        if (!message || message.type === "event" || message.type === "changed") changed();
      });
      const unshow = routing.show(topic);
      return () => {
        unsubscribe();
        unshow();
      };
    },
    startConversation: (projectId, workspace) =>
      createConversationRequest(request)<{ conversation: Conversation; notice: string | null }>(
        "/conversations",
        "POST",
        { projectId, workspace },
      ),
    conversations,
    flash,
    orientation: {
      snapshot: () => (window.innerWidth > window.innerHeight ? "landscape" : "portrait"),
      subscribe: (listener) => {
        window.addEventListener("resize", listener);
        return () => window.removeEventListener("resize", listener);
      },
    },
    update,
    reload,
  };
  routing.subscribe("inbox", () => {});
  statusLine.start();
  routing.start();
  const loadServerState = async (): Promise<true> => {
    const response = await restore.readServerState("/api/me");
    if (!response.ok) throw new Error(unavailable);
    meResponseSchema.parse(await response.json());
    return true;
  };
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <PhoneBoundary onReload={reload}>
        <ServerGate load={loadServerState} onReload={reload}>
          <PhoneApp services={services} />
        </ServerGate>
      </PhoneBoundary>
    </StrictMode>,
  );
}
