import { useState, useSyncExternalStore, type ReactNode } from "react";
import useSWR, { SWRConfig } from "swr";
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
import { Notices, type NoticePort } from "./shell/notices";
import { ShellBoundary, WindowError } from "./shell/ShellBoundary";
import { Skeleton } from "./shell/loading";
import type { ServerRecovery } from "./shell/ServerConnectionGate";
import type { RightView } from "./buffer/right-window";
import { useStatusLine, type StatusLineSource } from "./lib/status-line/use-status-line";

const empty: LineInfo[] = [];
const initial: LineInfo[] = [{ kind: "note", text: "表示する項目はありません。" }];
const online: StorePort<boolean> = { snapshot: () => true, subscribe: () => () => undefined };
const fileVisit = {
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
export type ScreenContent =
  | ReadyScreen
  | { kind: "error"; error: { code: string; message: string }; cached?: ReadyScreen };
export type ScreenLoader = (route: Route) => Promise<ScreenContent>;

const openingCache = { provider: () => new Map() };
class ScreenNetworkError extends Error {
  readonly cached: ReadyScreen | undefined;
  constructor(message: string, cached?: ReadyScreen) {
    super(message);
    this.cached = cached;
  }
}

type AppProps = {
  controller?: BufferController;
  navigation?: NavigationPort;
  connection?: StorePort<boolean>;
  notices?: NoticePort;
  serverRecovery?: ServerRecovery;
  loadScreen?: ScreenLoader;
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
  notices,
  loadScreen,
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
  const opening = controller.screenOpening();
  const connected = useSyncExternalStore(connection.subscribe, connection.snapshot);
  const statusText = useStatusLine(statusLine);
  const cache = requestsConversationTail(route)
    ? openingCache
    : route.kind === "conversation" && route.view === "file"
      ? fileVisit
      : undefined;
  const screen = (
    <MainWindow
      route={route}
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
    <div
      className="relative h-full"
      onKeyDownCapture={(event) => {
        const { imageModal, modal } = controller.snapshot();
        if (event.key === "Escape" && !imageModal && !modal) notices?.dismissError();
      }}
    >
      <Layout
        controller={controller}
        disconnected={!connected}
        statusText={statusText}
        working={working}
        notices={
          notices ? (
            <Notices notices={notices} open={(url) => void navigation.navigate(url)} />
          ) : undefined
        }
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
  connected,
  loadScreen,
  serverRecovery,
  main,
  onHome,
  onReload,
}: {
  route: Route;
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
    loadScreen ? ["screen", screenKey(route)] : null,
    async () => {
      const result = await loadScreen!(route);
      if (result.kind === "error" && result.error.code === "network_error")
        throw new ScreenNetworkError(result.error.message, result.cached);
      return result;
    },
    { shouldRetryOnError: false },
  );
  const data = loaded ?? (error instanceof ScreenNetworkError ? error.cached : undefined);
  const networkFailure = error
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
        {data.content}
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
            keyboardBuffer={route.kind === "conversation" && route.view === "file"}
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
