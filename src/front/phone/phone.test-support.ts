import { emptyUsageWindowsResponse } from "../../shared/status-line";
import { vi } from "vite-plus/test";
import { fullMotion } from "../components/working-line";
import { createConversationActions } from "../lib/conversation/actions";
import { ConversationStore } from "../lib/conversation/conversation-store";
import type { ConversationApi, Event, Snapshot } from "../lib/conversation/types";
import type { PhoneConversationServices } from "./screens/ConversationScreen";
import { createUnsentStore } from "./unsent-store";
import { documentSelection } from "./stock";
import type { AddStockInput, StockItem, Thread } from "../../shared/stock";
import type { StockApi } from "../lib/stock/api";
import type { LifecycleApi } from "../lib/lifecycle/api";
import { createHistoryNavigation, type PhoneNavigation } from "./routes";

export function memoryWindow(initial: string) {
  const entries: { url: string; state: unknown }[] = [{ url: initial, state: null }];
  let index = 0;
  const listeners = new Set<() => void>();
  const location = () => new URL(entries[index].url, "http://localhost");
  const go = (delta: number) => {
    index = Math.min(entries.length - 1, Math.max(0, index + delta));
    listeners.forEach((listener) => listener());
  };
  return {
    location: {
      get pathname() {
        return location().pathname;
      },
      get search() {
        return location().search;
      },
    },
    history: {
      get state() {
        return entries[index].state;
      },
      pushState(next: unknown, _title: string, to: string) {
        entries.splice(index + 1);
        entries.push({ url: to, state: structuredClone(next) });
        index++;
      },
      replaceState(next: unknown, _title: string, to: string) {
        entries[index] = { url: to, state: structuredClone(next) };
      },
      back: () => go(-1),
      go,
    },
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  } as unknown as Parameters<typeof createHistoryNavigation>[0];
}

export function createMemoryNavigation(
  initial: string,
): PhoneNavigation & { browserBack(this: void): void } {
  const browser = memoryWindow(initial);
  return { ...createHistoryNavigation(browser, "test"), browserBack: () => browser.history.back() };
}

export function snapshot(patch: Partial<Snapshot["conversation"]> = {}): Snapshot {
  return {
    conversation: {
      id: "c1",
      projectId: "p1",
      projectName: "shop-api",
      title: "期限を決める",
      kind: "chat",
      issueId: null,
      provider: "claude",
      parentConversationId: null,
      cwd: "/project",
      worktree: null,
      runState: "idle",
      stopReason: null,
      resetsAt: null,
      lastSeq: 0,
      lastReadSeq: 0,
      lastPosition: null,
      closedAt: null,
      ...patch,
    },
    draft: null,
    queue: [],
    pendingAnswers: null,
    pendingPermission: null,
    backgroundWait: null,
  };
}

export function userMessage(seq: number, text: string): Event {
  return {
    type: "user_message",
    payload: { text, images: [], origin: "developer" },
    seq,
    createdAt: seq * 1000,
  } as Event;
}

export function assistantText(seq: number, text: string): Event {
  return {
    type: "assistant_text",
    payload: { text, parent_tool_use_id: null },
    seq,
    createdAt: seq * 1000,
  } as Event;
}

export function question(seq: number, labels: string[]): Event {
  return {
    type: "question",
    payload: {
      request_id: `q${seq}`,
      questions: [
        {
          question: "期限はどうしますか?",
          header: "期限",
          multi_select: false,
          options: labels.map((label) => ({ label, description: "" })),
        },
      ],
    },
    seq,
    createdAt: seq * 1000,
  } as Event;
}

export function scheduler() {
  const timers: { at: number; run: () => void }[] = [];
  let now = 100_000;
  return {
    now: () => now,
    schedule: (run: () => void, ms: number) => {
      const timer = { at: now + ms, run };
      timers.push(timer);
      return () => {
        const index = timers.indexOf(timer);
        if (index >= 0) timers.splice(index, 1);
      };
    },
    advance(ms: number) {
      now += ms;
      for (const timer of timers.filter((item) => item.at <= now)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.run();
      }
    },
  };
}

export function conversationFixture(data: Snapshot, events: Event[] = []) {
  const clock = scheduler();
  const windows = { usage: emptyUsageWindowsResponse, now: clock.now() };
  let ids = 0;
  const api = {
    get: vi.fn(async () => structuredClone(data)),
    events: vi.fn(async (_id: string, after: number) => ({
      events: events.filter((event) => event.seq > after),
      lastSeq: events.at(-1)?.seq ?? 0,
      hasMore: false,
    })),
    projects: vi.fn(async () => []),
    start: vi.fn(async () => ({ conversation: data.conversation })),
    switchProvider: async (_id, provider, revision) => ({
      provider,
      providerRevision: revision + 1,
    }),
    send: vi.fn<ConversationApi["send"]>(async () => {
      data.draft = null;
      return { result: "delivered", queueItem: null };
    }),
    retract: vi.fn<ConversationApi["retract"]>(async () => ({ draft: null })),
    saveDraft: vi.fn<ConversationApi["saveDraft"]>(async (_id, body) => {
      if (data.draft && data.draft.updatedAt >= body.editedAt)
        return { draft: structuredClone(data.draft), applied: false };
      data.draft = {
        text: body.text,
        images: body.images,
        updatedAt: body.editedAt,
        updatedBy: body.clientId,
      };
      return { draft: structuredClone(data.draft), applied: true };
    }),
    saveAnswers: vi.fn<ConversationApi["saveAnswers"]>(async (_id, questionSeq, answers) => {
      data.pendingAnswers = { questionSeq, answers };
      return { pendingAnswers: structuredClone(data.pendingAnswers) };
    }),
    sendAnswers: vi.fn(async () => ({})),
    permission: vi.fn(async () => ({})),
    stop: vi.fn(async () => ({})),
    resume: vi.fn(async () => ({})),
    editQueue: vi.fn(async () => ({})),
    deleteQueue: vi.fn(async () => {}),
    sendStock: vi.fn(async () => ({})),
    upload: vi.fn<ConversationApi["upload"]>(async () => ({ image: { id: "img" } })),
    commands: vi.fn<ConversationApi["commands"]>(async () => ({ commands: [], loading: false })),
    files: vi.fn(async () => ({ files: [], truncated: false })),
    directory: vi.fn(async () => ({ entries: [] }) as never),
  } satisfies ConversationApi;
  const env = {
    clientId: "phone-tab",
    id: () => `id-${++ids}`,
    now: clock.now,
    schedule: clock.schedule,
  };
  const stores = new Map<string, ConversationStore>();
  let connected = true;
  const connectionListeners = new Set<() => void>();
  const visibilityListeners = new Set<(visible: boolean) => void>();
  const pagehideListeners = new Set<() => void>();
  const stockItems: StockItem[] = [];
  const addStock = async (conversationId: string, input: AddStockInput): Promise<StockItem> => {
    const item: StockItem = {
      id: `stock-${stockItems.length + 1}`,
      conversationId,
      ...input,
      state: "stocked",
      stale: false,
      sentAt: null,
      sentSeq: null,
      thread: null,
      githubCommentUrl: null,
    };
    stockItems.push(item);
    return structuredClone(item);
  };
  const stockApi = {
    list: vi.fn(async () => structuredClone(stockItems)),
    threads: vi.fn(async (): Promise<Thread[]> => []),
    add: vi.fn(addStock),
    edit: vi.fn(async (id: string, text: string) => {
      const item = stockItems.find((entry) => entry.id === id)!;
      item.text = text;
      return structuredClone(item);
    }),
    cancel: vi.fn(async (id: string) => {
      const item = stockItems.find((entry) => entry.id === id)!;
      item.state = "cancelled";
      return structuredClone(item);
    }),
    restore: vi.fn(async (id: string) =>
      structuredClone(stockItems.find((entry) => entry.id === id)!),
    ),
    send: vi.fn(async () => {
      for (const item of stockItems) if (item.state === "stocked") item.state = "sent";
      return { instructions: { count: 0, delivery: null }, questions: [] };
    }),
    propose: vi.fn(async () => null),
    close: vi.fn(async (id: string) => ({ id, closedAt: 1 })),
    finish: vi.fn<StockApi["finish"]>(async (id, text) => {
      const item = await addStock("c1", {
        kind: "instruction",
        text,
        quote: { kind: "terminal", mode: "line", text: "" },
      });
      return { item, thread: { id, closedAt: 1 } };
    }),
  } satisfies StockApi;
  const lifecycle = {
    closingSummary: vi.fn<LifecycleApi["closingSummary"]>(async () => ({
      runState: "idle",
      remaining: { stock: { questions: 0, instructions: 0 }, runningThreads: [] },
      git: false,
    })),
    close: vi.fn<LifecycleApi["close"]>(async () => ({}) as never),
  };
  const services: PhoneConversationServices = {
    store: (id) => {
      const existing = stores.get(id);
      if (existing) return existing;
      const created = new ConversationStore(id, api, env);
      stores.set(id, created);
      return created;
    },
    show: () => () => {},
    actions: createConversationActions(api),
    api,
    recap: {
      read: vi.fn(async () => {}),
      recent: vi.fn(async () => ({
        questions: [],
        pendingPermission: null,
        draft: { exists: false },
        counts: { stock: 0, threads: 0, activeThreads: 0, queue: 0 },
        lastReadSeq: 0,
        lastPosition: null,
      })),
    },
    unsent: createUnsentStore(window.localStorage, clock),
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
    connection: {
      snapshot: () => connected,
      subscribe: (listener) => {
        connectionListeners.add(listener);
        return () => {
          connectionListeners.delete(listener);
        };
      },
    },
    windows: { snapshot: () => windows, subscribe: () => () => {} },
    motion: fullMotion,
    flash: vi.fn(),
    stock: { api: stockApi, id: env.id, watch: () => () => {} },
    selection: documentSelection(document),
    lifecycle,
  };
  return {
    api,
    stockApi,
    stockItems,
    lifecycle,
    clock,
    services,
    stores,
    events,
    setConnected(value: boolean) {
      connected = value;
      connectionListeners.forEach((listener) => listener());
    },
    setVisible(value: boolean) {
      visibilityListeners.forEach((listener) => listener(value));
    },
    pagehide() {
      pagehideListeners.forEach((listener) => listener());
    },
    forgetStores: () => stores.clear(),
  };
}
