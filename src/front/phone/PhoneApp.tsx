import { Component, StrictMode, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import useSWR from "swr";
import { ulid } from "ulid";
import { meResponseSchema } from "../../shared/api";
import type { IssueView } from "../../shared/issue/schema";
import type { UsageWindows } from "../../shared/status-line";
import { reducedMotionPreference } from "../components/working-line";
import { createBuildCheck } from "../lib/build-check";
import { createConversationActions } from "../lib/conversation/actions";
import { createConversationApi } from "../lib/conversation/api";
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
import { assignedIssueConversation } from "../pages/issue/issue-head-lines";
import { createIssueApi, IssueApiError } from "../pages/issue/issue-api";
import { notFoundMessage, ScreenMessage, TabBar, TopBar } from "./parts";
import {
  createHistoryNavigation,
  phoneScreen,
  type PhoneNavigation,
  type PhoneTab,
} from "./routes";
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
import { UnavailableScreen } from "./screens/ReadScreens";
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
  issues: { get(this: void, id: string): Promise<IssueView> };
  conversations: PhoneConversationServices;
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

function IssueConversation({
  id,
  tail,
  services,
}: {
  id: string;
  tail: boolean;
  services: PhoneServices;
}) {
  const { data: issue, error } = useSWR(["phone-issue", id], () => services.issues.get(id));
  if (error)
    return (
      <>
        <TopBar title="issue" onBack={services.navigation.back} />
        <ScreenMessage
          message={
            error instanceof IssueApiError && error.code === "not_found"
              ? notFoundMessage
              : (error as Error).message
          }
          navigation={services.navigation}
          onReload={services.reload}
        />
      </>
    );
  if (!issue)
    return (
      <>
        <TopBar title="issue" onBack={services.navigation.back} />
        <p role="status" className="flex-1 p-4 text-[13px] text-muted">
          読み込んでいます
        </p>
      </>
    );
  const conversation = assignedIssueConversation(issue);
  if (!conversation) return <UnavailableScreen navigation={services.navigation} />;
  return (
    <ConversationScreen
      key={conversation.id}
      id={conversation.id}
      tail={tail}
      services={services.conversations}
      navigation={services.navigation}
      title={() => `#${issue.number} ${issue.title}`}
    />
  );
}

function AppStatusRow({ services }: { services: PhoneConversationServices }) {
  const connected = useSyncExternalStore(
    services.connection.subscribe,
    services.connection.snapshot,
  );
  const windows = useSyncExternalStore(services.windows.subscribe, services.windows.snapshot);
  return (
    <StatusRow
      connected={connected}
      working={null}
      text={formatStatusLine({ conversation: null, windows, now: services.env.now() })}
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

function Screen({ url, services }: { url: string; services: PhoneServices }) {
  const screen = phoneScreen(url);
  const { navigation, inbox } = services;
  switch (screen.kind) {
    case "inbox":
      return (
        <TabScreen tab="inbox" services={services}>
          <InboxScreen inbox={inbox} navigation={navigation} />
        </TabScreen>
      );
    case "projects":
      return (
        <TabScreen tab="projects" services={services}>
          <ProjectsScreen inbox={inbox} navigation={navigation} />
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
          <ProjectScreen inbox={inbox} id={screen.id} navigation={navigation} />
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
          {...(screen.thread ? { title: threadTitle } : {})}
        />
      );
    case "issue":
      return <IssueConversation id={screen.id} tail={screen.tail} services={services} />;
    case "unavailable":
      return <UnavailableScreen navigation={navigation} />;
  }
}

const screenKey = (url: string) => (phoneScreen(url).kind === "search" ? "search" : url);

export function PhoneApp({ services }: { services: PhoneServices }) {
  const url = useSyncExternalStore(services.navigation.subscribe, services.navigation.current);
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
      <Screen key={screenKey(url)} url={url} services={services} />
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
  const env = { clientId: ulid(), id: ulid, now, schedule };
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
    windows: {
      snapshot: (): UsageWindows | null => statusLine.snapshot().windows,
      subscribe: statusLine.subscribe,
    },
    motion: reducedMotionPreference(window),
  };
  const lifecycle = createLifecycleApi(request);
  const issues = createIssueApi(request);
  const services: PhoneServices = {
    navigation: createHistoryNavigation(window),
    inbox,
    search: lifecycle.search,
    issues: { get: issues.get },
    conversations,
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
