import { useState, useSyncExternalStore, type ReactNode } from "react";
import useSWR, { SWRConfig, useSWRConfig, type Cache } from "swr";
import {
  BufferController,
  BufferControllerContext,
  ScreenOpeningContext,
} from "./buffer/controller";
import { ItemWindow } from "./items/ItemWindow";
import { Frame } from "./buffer/Frame";
import { Layout } from "./buffer/Layout";
import type { LineInfo } from "./buffer/line";
import { requestsConversationTail, screenKey, type Route } from "./lib/routes";
import type { NavigationPort, StorePort } from "./shell/navigation";
import { createNavigation } from "./shell/navigation";
import { ShellBoundary, WindowError } from "./shell/ShellBoundary";
import { Skeleton } from "./shell/loading";
import type { ServerRecovery } from "./shell/ServerConnectionGate";
import type { RightView } from "./buffer/right-window";
import { useStatusLine, type StatusLineSource } from "./lib/status-line/use-status-line";

const empty: LineInfo[] = [];
const initial: LineInfo[] = [{ kind: "note", text: "表示する項目はありません。" }];
const noScope: StorePort<string> = { snapshot: () => "", subscribe: () => () => undefined };
const online: StorePort<boolean> = { snapshot: () => true, subscribe: () => () => undefined };
const isolatedVisit = {
  provider: () => new Map(),
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
};
const missing = {
  code: "not_found",
  message: "開いた対象が見つかりません。一覧から選び直してください。",
};

export type ReadyScreen = {
  kind: "ready";
  title: string;
  content: ReactNode;
  fullWindow?: boolean;
};
type ScreenFailure = {
  kind: "error";
  error: { code: string; message: string };
  cached?: ReadyScreen;
  recovery?: StorePort<ReadyScreen | undefined>;
};
export type ScreenContent = ReadyScreen | ScreenFailure;
export type ScreenLoader = (route: Route) => Promise<ScreenContent>;

const noRecovery: StorePort<undefined> = { snapshot: () => undefined, subscribe: online.subscribe };
const openingCache = { provider: () => new Map() };
const opensFile = (route: Route) =>
  route.view === "file" && (route.kind === "conversation" || route.kind === "project");
class ScreenNetworkError extends Error {
  readonly failure: ScreenFailure;
  constructor(failure: ScreenFailure) {
    super(failure.error.message);
    this.failure = failure;
  }
}

type AppProps = {
  controller?: BufferController;
  navigation?: NavigationPort;
  connection?: StorePort<boolean>;
  notifications?: ReactNode;
  serverRecovery?: ServerRecovery;
  loadScreen?: ScreenLoader;
  usageScope?: StorePort<string>;
  main?: ReactNode;
  right?: ReactNode;
  renderRight?: (view: RightView) => ReactNode;
  renderTree?: (route: Route) => ReactNode;
  statusLine?: StatusLineSource;
  working?: ReactNode;
};

export function App({
  controller: supplied,
  navigation: suppliedNavigation,
  connection = online,
  notifications,
  loadScreen,
  usageScope = noScope,
  serverRecovery,
  main,
  right,
  renderRight,
  renderTree,
  statusLine,
  working,
}: AppProps = {}) {
  const [localNavigation] = useState(() => createNavigation({ kind: "home" }, () => undefined));
  const navigation = suppliedNavigation ?? localNavigation;
  const [local] = useState(() => new BufferController({ navigate: navigation.navigate }));
  const controller = supplied ?? local;
  const route = useSyncExternalStore(navigation.subscribe, navigation.snapshot);
  const scope = route.kind === "usage" ? usageScope : noScope;
  const projects = useSyncExternalStore(scope.subscribe, scope.snapshot);
  const opening = controller.screenOpening();
  const connected = useSyncExternalStore(connection.subscribe, connection.snapshot);
  const statusText = useStatusLine(statusLine);
  const { cache: appCache } = useSWRConfig();
  const cache = requestsConversationTail(route)
    ? openingCache
    : opensFile(route) || route.kind === "settings"
      ? isolatedVisit
      : undefined;
  const screen = (
    <MainWindow
      route={route}
      contentCache={route.kind === "settings" ? appCache : undefined}
      usageProjects={projects}
      connected={connected}
      loadScreen={loadScreen}
      serverRecovery={serverRecovery}
      main={main}
      onHome={() => {
        void navigation.navigate("/");
      }}
      onReload={navigation.reload}
    />
  );
  return (
    <div className="relative h-full">
      <Layout
        controller={controller}
        disconnected={!connected}
        statusText={statusText}
        working={working}
        notifications={notifications}
        renderRight={renderRight}
        tree={
          <ShellBoundary>
            {renderTree ? (
              renderTree(route)
            ) : (
              <Frame title="sukuna" side="tree">
                <ItemWindow side="tree" lines={empty} onReady={() => undefined} />
              </Frame>
            )}
          </ShellBoundary>
        }
        main={
          <>
            <div className="min-h-0 flex flex-1 flex-col">
              <ShellBoundary key={`${screenKey(route)}:${opening}`}>
                <ScreenOpeningContext value={opening}>
                  {cache ? <SWRConfig value={cache}>{screen}</SWRConfig> : screen}
                </ScreenOpeningContext>
              </ShellBoundary>
            </div>
          </>
        }
        right={
          right === undefined ? undefined : (
            <Frame title="関連情報" side="right">
              <ShellBoundary>{right}</ShellBoundary>
            </Frame>
          )
        }
      />
    </div>
  );
}

function MainWindow({
  route,
  contentCache,
  usageProjects,
  connected,
  loadScreen,
  serverRecovery,
  main,
  onHome,
  onReload,
}: {
  route: Route;
  contentCache?: Cache;
  usageProjects: string;
  connected: boolean;
  serverRecovery?: ServerRecovery;
  loadScreen?: ScreenLoader;
  main?: ReactNode;
  onHome: () => void;
  onReload: () => void;
}) {
  const {
    data: loaded,
    error,
    isLoading,
    mutate,
  } = useSWR(
    loadScreen ? ["screen", screenKey(route), usageProjects] : null,
    async () => {
      const result = await loadScreen!(route);
      if (result.kind === "error" && result.error.code === "network_error")
        throw new ScreenNetworkError(result);
      return result;
    },
    { shouldRetryOnError: false },
  );
  const failed = error instanceof ScreenNetworkError ? error.failure : undefined;
  const retry = failed?.recovery ?? noRecovery;
  const recovered = useSyncExternalStore(retry.subscribe, retry.snapshot);
  const data = recovered ?? loaded ?? failed?.cached;
  const networkFailure =
    error && !recovered
      ? {
          code: "network_error",
          message:
            error instanceof ScreenNetworkError
              ? error.message
              : "取得できませんでした。再読み込みしてください。",
        }
      : undefined;
  const failure =
    networkFailure && data?.kind !== "ready"
      ? networkFailure
      : data?.kind === "error"
        ? data.error
        : !loadScreen && route.kind !== "home"
          ? missing
          : undefined;
  const recovery =
    !failure && (!connected || networkFailure !== undefined || serverRecovery !== undefined);
  const reload = () => {
    if (serverRecovery) serverRecovery.onReload();
    else if (loadScreen) void mutate().catch(() => undefined);
    else onReload();
  };
  const recoveryNode = recovery ? (
    <div className="shrink-0 border-t border-line bg-ground">
      <WindowError
        message={
          serverRecovery?.message ??
          networkFailure?.message ??
          "サーバーにつながりません。最後に取得した内容を表示しています。"
        }
        onHome={onHome}
        onReload={reload}
      />
    </div>
  ) : null;
  const title = failure
    ? failure.code === "not_found"
      ? "見つかりません"
      : "表示できません"
    : data?.kind === "ready"
      ? data.title
      : "一覧";
  if (!failure && data?.kind === "ready" && data.fullWindow)
    return (
      <>
        {contentCache ? (
          <SWRConfig value={{ provider: () => contentCache }}>{data.content}</SWRConfig>
        ) : (
          data.content
        )}
        {recoveryNode}
      </>
    );
  return (
    <Frame title={title} side="main" active>
      <ShellBoundary key={screenKey(route)}>
        {failure ? (
          <WindowError
            message={serverRecovery?.message ?? failure.message}
            onHome={onHome}
            onReload={reload}
            keyboardBuffer={opensFile(route)}
          />
        ) : isLoading ? (
          requestsConversationTail(route) ? (
            <BufferControllerContext.Provider value={null}>
              <Skeleton side="main" />
            </BufferControllerContext.Provider>
          ) : (
            <Skeleton side="main" />
          )
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {main ??
              (data?.kind === "ready" ? (
                data.content
              ) : (
                <ItemWindow side="main" lines={initial} onReady={() => undefined} />
              ))}
          </div>
        )}
        {recoveryNode}
      </ShellBoundary>
    </Frame>
  );
}
