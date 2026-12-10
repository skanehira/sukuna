import { vi } from "vite-plus/test";
import type { BufferController } from "../buffer/controller";
import { fullMotion } from "../components/working-line";
import type { BoardPageOptions } from "../pages/inbox";
import { worktreeSelection } from "./worktree-location";
import { InboxStore, type InboxApi } from "./inbox-store";
import type {
  ColumnName,
  InboxCard,
  InboxResponse,
  ProjectsResponse,
} from "../../shared/inbox/schema";
export function card(patch: Partial<InboxCard> = {}): InboxCard {
  return {
    key: "conversation:c",
    kind: "conversation",
    id: "c",
    project: { id: "p", name: "shop-api" },
    title: "会話: 予約 API の壁打ち",
    sign: "decision",
    section: "decision",
    reason: "question",
    status: "質問 1 件: 期限は?",
    notice: "期限は?",
    stage: "応答",
    unread: true,
    priority: null,
    lastActivityAt: 60000,
    closedAt: null,
    threadAnswers: 0,
    activity: null,
    progress: null,
    tree: null,
    waitingAlive: null,
    children: null,
    keptWorktree: null,
    issue: null,
    ...patch,
  };
}
const homeColumns: ColumnName[] = ["urgent", "reply", "prepare", "waiting", "implementing", "done"];
export function board(
  columns: Partial<Record<ColumnName, InboxCard[]>>,
  options: { draft?: boolean; totals?: Partial<Record<ColumnName, number>> } = {},
): InboxResponse {
  return {
    columns: [...(options.draft ? (["draft"] as const) : []), ...homeColumns].map((name) => ({
      name,
      total: options.totals?.[name] ?? columns[name]?.length ?? 0,
      cards: columns[name] ?? [],
    })),
  };
}
export function inboxFixture(data = board({ urgent: [card()] })) {
  const projects: ProjectsResponse = {
    homeTerminals: [],
    urgent: [],
    projects: [
      {
        id: "p",
        name: "shop-api",
        flowPaused: false,
        counts: { decision: 1, instruction: 0, working: 0 },
        conversations: [{ id: "c", title: "予約 API の壁打ち", sign: "decision", unread: true }],
        issues: [],
        terminals: [],
      },
    ],
  };
  const api = {
    inbox: vi.fn(async (_query: Parameters<InboxApi["inbox"]>[0]) => data),
    projects: vi.fn(async () => projects),
  } satisfies InboxApi;
  const values = new Map<string, string>();
  const store = new InboxStore(api, {
    now: () => 120000,
    schedule: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    storage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
    },
  });
  return { store, api };
}
export function pageOptions(store: InboxStore, controller: BufferController): BoardPageOptions {
  return {
    store,
    controller,
    rows: {
      closeConversation: () => {
        throw Error("not used");
      },
      withdraw: async () => {
        throw Error("not used");
      },
    },
    removeWorktree: async () => {
      throw Error("not used");
    },
    worktreeSelection: worktreeSelection(window.sessionStorage),
    motion: fullMotion,
    schedule: () => () => {},
  };
}
