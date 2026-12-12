import useSWR from "swr";
import { z } from "zod";
import type { ScreenContent } from "../App";
import type { BufferController } from "../buffer/controller";
import { Frame } from "../buffer/Frame";
import { ItemWindow } from "../items/ItemWindow";
import type { RightView } from "../buffer/right-window";
import { WorktreeWindow, worktreeView } from "../components/worktree-window";
import { Skeleton } from "../shell/loading";
import type { Conversation, ConversationApi } from "./conversation/types";
import type { ConversationCompletion } from "./conversation/completion";
import { ConversationApiError } from "./conversation/api";
import { parseRoute, type Route } from "./routes";
import type { StockApi } from "./stock/api";
import type { StartProject } from "./conversation/start-modal";
import {
  openTerminalSchema,
  terminalOpenedSchema,
  type OpenTerminalInput,
} from "../../shared/api/terminal";
import type { WorktreeApi } from "./worktree-api";
import { createWorktreeLocation, worktreeSelection } from "./worktree-location";
import {
  createTerminalComposer,
  registerTerminalOpen,
  TerminalPage,
  type TerminalMode,
  type TerminalRecord,
} from "../pages/terminal/terminal-page";
import { connectBrowserTerminal } from "../pages/terminal/terminal-client";

const recordSchema = z.object({
  opened: terminalOpenedSchema,
  input: openTerminalSchema,
  projectName: z.string().nullable(),
});
const missing = "ターミナルを開いたタブから操作してください。";

const homeKey = (id: string) => "sukuna:terminal:home:" + id;
export function homeTerminalRecord(storage: Pick<Storage, "getItem">, id: string) {
  const text = storage.getItem(homeKey(id));
  if (!text) return;
  try {
    const record = recordSchema.safeParse(JSON.parse(text)).data;
    if (
      record?.opened.id === id &&
      record.input.projectId === null &&
      record.projectName === null &&
      record.opened.conversationId === null
    )
      return record;
  } catch {
    return;
  }
}

export function createWorktreeWorkspace({
  browser,
  space,
  controller,
  api,
  conversations,
  stock,
  completion,
  id,
}: {
  browser: Window;
  space?: { id: string; projectIds: string[] };
  controller: BufferController;
  api: WorktreeApi;
  conversations: Pick<ConversationApi, "get" | "projects">;
  stock: StockApi;
  completion: ConversationCompletion;
  id(this: void): string;
}) {
  const storage = browser.sessionStorage;
  const selection = worktreeSelection(storage);
  const locate = createWorktreeLocation({
    conversation: conversations.get,
    projects: conversations.projects,
    issue: api.issue,
    selection,
  });
  const key = (id: string, home: boolean) =>
    space && home ? homeKey(id) : "sukuna:terminal:" + (space ? space.id + ":" : "") + id;
  function readStored(id: string) {
    const text = storage.getItem(key(id, false));
    if (!text) return;
    try {
      const record = recordSchema.safeParse(JSON.parse(text)).data;
      if (!record || record.opened.id !== id) return;
      if (!space) return record;
      if (record.input.projectId && space.projectIds.includes(record.input.projectId))
        return record;
    } catch {
      return;
    }
  }
  const read = (id: string) => readStored(id) ?? homeTerminalRecord(storage, id);
  function remember(record: TerminalRecord) {
    const { id } = record.opened;
    const home = record.input.projectId === null;
    if (space && home) storage.removeItem(key(id, false));
    storage.setItem(key(id, home), JSON.stringify(record));
  }

  const findDestination = (id: string) =>
    conversations.get(id).then(
      ({ conversation }) => conversation,
      (error: unknown) => {
        if (error instanceof ConversationApiError && error.status === 404) return null;
        throw error;
      },
    );

  const terminal = {
    connect: connectBrowserTerminal(browser),
    exists: api.terminalExists,
    restart: createTerminalRestart(api, findDestination),
  };

  function Worktrees({ source, opening }: { source: string; opening: number }) {
    const { data, error } = useSWR(["worktree-location", source, opening] as const, ([, url]) =>
      locate(parseRoute(url), "worktree"),
    );
    if (data)
      return (
        <WorktreeWindow
          api={api}
          controller={controller}
          location={data}
          selection={selection}
          opening={opening}
        />
      );
    if (error || data === null)
      return (
        <Frame title="worktree" side="right">
          <ItemWindow
            side="right"
            lines={[{ kind: "note", text: error?.message ?? "プロジェクトを開いてから使えます" }]}
            onReady={() => {}}
          />
        </Frame>
      );
    return (
      <Frame title="worktree" side="right">
        <Skeleton side="right" />
      </Frame>
    );
  }

  const compose = createTerminalComposer(controller, findDestination, stock, completion, id);
  const openTerminal = async (input: OpenTerminalInput) => {
    const opened = await api.openTerminal(input);
    if (input.conversationId || !opened.conversationId) return opened;
    const destination = await findDestination(opened.conversationId).catch(() => undefined);
    return destination === null ? { ...opened, conversationId: null } : opened;
  };
  const showTerminal = (record: TerminalRecord) => {
    remember(record);
    return controller.navigate(`/terminals/${encodeURIComponent(record.opened.id)}`);
  };

  return {
    selection,
    openFromTree: async (
      target: {
        projectId: string | null;
        projectName: string | null;
        worktreeId: string | null;
      },
      beforeShow: () => void,
    ) => {
      const opening = controller.screenOpening();
      const input = {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        conversationId: null,
        cols: 120,
        rows: 40,
      };
      const opened = await openTerminal(input);
      if (controller.screenOpening() !== opening) return;
      beforeShow();
      await showTerminal({ opened, input, projectName: target.projectName });
    },
    start() {
      const terminalOpen = registerTerminalOpen(
        controller,
        locate,
        openTerminal,
        showTerminal,
        read,
      );
      const worktreeList = controller.actions.register({
        name: "worktree.list",
        label: "worktree の一覧",
        group: "そのほか",
        where: "会話・issue・プロジェクト",
        async run() {
          const opening = controller.screenOpening();
          const intent = controller.interactionRevision();
          const route = parseRoute(controller.options.url ?? "/");
          const found = await locate(route, "worktree");
          if (controller.screenOpening() !== opening || controller.interactionRevision() !== intent)
            return;
          if (!found) {
            controller.notify("プロジェクトを開いてから使えます", "error");
            return;
          }
          controller.openRight({ view: worktreeView, target: route.id ?? found.projectId });
        },
      });
      return () => {
        terminalOpen();
        worktreeList();
      };
    },
    loadScreen(route: Route): Promise<ScreenContent> | undefined {
      if (route.kind !== "terminal" || !route.id) return;
      const id = route.id;
      const record = read(id);
      if (!record)
        return Promise.resolve({ kind: "error", error: { code: "not_found", message: missing } });
      const modeKey = key(id, record.input.projectId === null) + ":mode";
      const initialMode: TerminalMode = storage.getItem(modeKey) === "normal" ? "normal" : "input";
      return import("../pages/terminal/terminal-surface").then(
        ({ createTerminalSurface }): ScreenContent => ({
          kind: "ready",
          title: "ターミナル",
          fullWindow: true,
          content: (
            <TerminalPage
              key={id}
              initial={record}
              initialMode={initialMode}
              terminal={{ ...terminal, createSurface: createTerminalSurface }}
              controller={controller}
              remember={remember}
              rememberMode={(mode) => storage.setItem(modeKey, mode)}
              compose={compose}
            />
          ),
        }),
      );
    },
    screenProject(route: Route): StartProject | null {
      const record = route.kind === "terminal" && route.id ? read(route.id) : undefined;
      if (!record || record.input.projectId === null || record.projectName === null) return null;
      return { id: record.input.projectId, name: record.projectName };
    },
    renderRight(view: RightView) {
      if (view.view !== worktreeView) return null;
      const source = controller.options.url ?? "/";
      const opening = controller.right.openingRevision();
      return <Worktrees key={`${source}:${opening}`} source={source} opening={opening} />;
    },
  };
}

export function createTerminalRestart(
  api: Pick<WorktreeApi, "list" | "openTerminal">,
  findDestination: (id: string) => Promise<Pick<Conversation, "id"> | null>,
) {
  return async function restart(record: TerminalRecord): Promise<TerminalRecord> {
    const { projectId } = record.input;
    if (projectId === null) return { ...record, opened: await api.openTerminal(record.input) };
    const trees = await api.list(projectId);
    const item = trees.find(({ path }) => path === record.opened.cwd);
    if (!item || item.missing) throw new Error("ターミナルの作業ディレクトリが見つかりません");
    const previous = record.opened.conversationId;
    const destination = previous ? await findDestination(previous) : null;
    const conversationId = item.id === null ? null : (destination?.id ?? null);
    const input = { ...record.input, worktreeId: item.id, conversationId };
    try {
      const opened = await api.openTerminal(input);
      return { ...record, input, opened: { ...opened, conversationId: destination?.id ?? null } };
    } catch (error) {
      if (
        !conversationId ||
        !(error instanceof ConversationApiError) ||
        error.status !== 404 ||
        (await findDestination(conversationId))
      )
        throw error;
      const withoutDestination = { ...input, conversationId: null };
      const reopened = await api.openTerminal(withoutDestination);
      return {
        ...record,
        input: withoutDestination,
        opened: { ...reopened, conversationId: null },
      };
    }
  };
}
