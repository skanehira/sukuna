import { vi } from "vite-plus/test";
import { fullMotion } from "../components/working-line";
import { createConversationActions } from "../lib/conversation/actions";
import { ConversationStore } from "../lib/conversation/conversation-store";
import type { ConversationApi, Event, Snapshot } from "../lib/conversation/types";
import type { PhoneConversationServices } from "./screens/ConversationScreen";
import { createUnsentStore } from "./unsent-store";
import type { PhoneNavigation } from "./routes";

export function createMemoryNavigation(initial: string): PhoneNavigation & { history: string[] } {
  const history = [initial];
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    history,
    current: () => history.at(-1)!,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open: (url) => {
      history.push(url);
      notify();
    },
    replace: (url) => {
      history[history.length - 1] = url;
      notify();
    },
    back: () => {
      if (history.length > 1) history.pop();
      notify();
    },
  };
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
    send: vi.fn<ConversationApi["send"]>(async () => {
      data.draft = null;
      return { result: "delivered", queueItem: null };
    }),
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
    upload: vi.fn(async () => ({ image: { id: "img" } })),
    commands: vi.fn(async () => ({ commands: [], loading: false })),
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
    windows: { snapshot: () => null, subscribe: () => () => {} },
    motion: fullMotion,
  };
  return {
    api,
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
