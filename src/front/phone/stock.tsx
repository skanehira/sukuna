import { useState, useSyncExternalStore } from "react";
import useSWR from "swr";
import type { ConversationStore } from "../lib/conversation/conversation-store";
import type { Quote, StockItem, StockSendInput, Thread } from "../../shared/stock";
import type { ServerMessage } from "../../shared/ws";
import type { StockApi } from "../lib/stock/api";
import { quoteSummary } from "../lib/stock/quote";
import { label, StockSession, type StockHost, type StockPrompt } from "../lib/stock/session";
import { Sheet } from "./parts";
import type { PhoneNavigation } from "./routes";
import { quoteBetween, selectionPoints, type QuoteLines } from "./quote";

export type PhoneSelection = {
  current(this: void): Range | null;
  subscribe(this: void, listener: () => void): () => void;
};
export type PhoneStockServices = {
  api: StockApi;
  id(this: void): string;
  watch(this: void, id: string, receive: (message?: ServerMessage) => void): () => void;
};
export function documentSelection(document: Document): PhoneSelection {
  return {
    current: () => {
      const selection = document.getSelection();
      return selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    },
    subscribe: (listener) => {
      document.addEventListener("selectionchange", listener);
      return () => document.removeEventListener("selectionchange", listener);
    },
  };
}

type Listeners = Set<() => void>;
const emit = (listeners: Listeners) => listeners.forEach((listener) => listener());
const subscribeTo = (listeners: Listeners) => (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const reason = (error: unknown) => (error instanceof Error ? error.message : "操作に失敗しました");
const firstLine = (text: string) => text.split("\n", 1)[0];

export class PhoneStockHost implements StockHost {
  private readonly listeners: Listeners = new Set();
  private state: {
    prompt: StockPrompt | null;
    promptId: number;
    text: string;
    pending: boolean;
  } = { prompt: null, promptId: 0, text: "", pending: false };
  private readonly message: (text: string) => void;
  private readonly sheet: Pick<PhoneNavigation, "sheet" | "openSheet" | "closeSheet">;
  constructor(
    message: (text: string) => void,
    sheet: Pick<PhoneNavigation, "sheet" | "openSheet" | "closeSheet">,
  ) {
    this.message = message;
    this.sheet = sheet;
  }
  subscribe = subscribeTo(this.listeners);
  snapshot = () => this.state;
  promptText = () => this.state.text;
  notify = (message: string) => this.message(message);
  private update(patch: Partial<PhoneStockHost["state"]>) {
    this.state = { ...this.state, ...patch };
    emit(this.listeners);
  }
  openPrompt(prompt: StockPrompt): void {
    this.update({
      prompt,
      promptId: this.state.promptId + 1,
      text: prompt.initialText ?? "",
      pending: false,
    });
    this.sheet.openSheet("prompt");
  }
  private hide(): void {
    this.update({ prompt: null });
    if (this.sheet.sheet() === "prompt") this.sheet.closeSheet();
  }
  closeWhenLeft = () => {
    if (this.state.prompt && this.sheet.sheet() !== "prompt") this.close();
  };
  edit(text: string): void {
    this.update({ text });
  }
  async submit(): Promise<boolean> {
    const { prompt, promptId, text, pending } = this.state;
    if (!prompt || pending) return false;
    this.update({ pending: true });
    try {
      const result = await prompt.submit(text);
      if (result === false) return false;
      if (this.state.promptId === promptId) this.hide();
      return true;
    } catch (error) {
      this.notify(reason(error));
      return false;
    } finally {
      if (this.state.pending) this.update({ pending: false });
    }
  }
  close(): void {
    const { prompt, text } = this.state;
    if (!prompt) return;
    this.hide();
    prompt.close(text);
  }
}

type Area = { root: Element; lines: () => QuoteLines };

export class SelectionTracker {
  private readonly listeners: Listeners = new Set();
  private readonly areas = new Set<Area>();
  private chosen: Quote | null = null;
  private stop: (() => void) | null = null;
  private readonly selection: PhoneSelection;
  constructor(selection: PhoneSelection) {
    this.selection = selection;
  }
  snapshot = () => this.chosen;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    this.stop ??= this.selection.subscribe(this.update);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0) return;
      this.stop?.();
      this.stop = null;
    };
  };
  area = (lines: () => QuoteLines) => (root: Element | null) => {
    if (!root) return;
    const area = { root, lines };
    this.areas.add(area);
    return () => {
      this.areas.delete(area);
    };
  };
  clear = () => {
    if (this.chosen === null) return;
    this.chosen = null;
    emit(this.listeners);
  };
  clearOnTap = () => {
    const range = this.selection.current();
    if (!range || range.collapsed) this.clear();
  };
  private update = () => {
    const range = this.selection.current();
    if (!range || range.collapsed) return;
    const areas = [...this.areas].sort((a, b) =>
      a.root.compareDocumentPosition(b.root) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    );
    for (const { root, lines } of areas) {
      if (!range.intersectsNode(root)) continue;
      const points = selectionPoints(range, root);
      const quote = points && quoteBetween({ lines: lines(), ...points });
      if (!quote) continue;
      this.chosen = quote;
      emit(this.listeners);
      return;
    }
    this.clear();
  };
}

export function usePhoneStock(
  id: string | null,
  services: { stock: PhoneStockServices; selection: PhoneSelection },
  notify: (text: string) => void,
  navigation: PhoneNavigation,
  conversation?: ConversationStore,
) {
  const [value] = useState(() => {
    const host = new PhoneStockHost(notify, navigation);
    const session = id
      ? new StockSession(id, services.stock.api, host, services.stock.id, undefined, {
          current: () => conversation?.snapshot().data?.conversation,
          sync: (error) => conversation?.syncProviderOnConflict(error),
        })
      : null;
    const subscribe = (listener: () => void) => {
      if (!session) return () => {};
      const stopSession = session.subscribe(listener);
      const stopWatch = services.stock.watch(session.id, (message) => session.receive(message));
      const stopNavigation = navigation.subscribe(host.closeWhenLeft);
      void session.load();
      return () => {
        stopSession();
        stopWatch();
        stopNavigation();
      };
    };
    const snapshot = () => session?.snapshot() ?? null;
    return {
      host,
      tracker: new SelectionTracker(services.selection),
      session,
      subscribe,
      snapshot,
    };
  });
  useSyncExternalStore(value.subscribe, value.snapshot);
  return value;
}

const keepSelection = (event: { preventDefault(): void }) => event.preventDefault();

export function SelectionBar({
  tracker,
  onCompose,
}: {
  tracker: SelectionTracker;
  onCompose: ((kind: StockItem["kind"], quote: Quote) => void) | null;
}) {
  const quote = useSyncExternalStore(tracker.subscribe, tracker.snapshot);
  if (!quote || !onCompose) return null;
  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-line bg-raised px-3 py-1 text-[13px]">
      <span className="min-w-0 flex-1 truncate text-muted">
        選んだ範囲: {firstLine(quote.text)}
      </span>
      {(["question", "instruction"] as const).map((kind) => (
        <button
          key={kind}
          type="button"
          className="h-11 rounded border border-line bg-surface px-3 font-bold"
          onPointerDown={keepSelection}
          onMouseDown={keepSelection}
          onClick={() => onCompose(kind, quote)}
        >
          {label(kind)}
        </button>
      ))}
    </div>
  );
}

export function StockPromptSheet({
  host,
  onStocked,
}: {
  host: PhoneStockHost;
  onStocked: () => void;
}) {
  const { prompt, text, pending } = useSyncExternalStore(host.subscribe, host.snapshot);
  if (!prompt) return null;
  return (
    <Sheet title={prompt.label} onClose={() => host.close()}>
      <div className="flex flex-col gap-2 px-4 py-2">
        <p className="text-xs text-muted">{prompt.target}</p>
        <blockquote className="max-h-24 overflow-y-auto border-l-2 border-line pl-2 text-[13px] whitespace-pre-wrap text-muted">
          {prompt.quote.join("\n")}
        </blockquote>
        <textarea
          aria-label={prompt.label}
          rows={3}
          value={text}
          className="rounded border border-line p-2 text-base"
          onChange={(event) => host.edit(event.target.value)}
        />
        <button
          type="button"
          disabled={pending}
          className="h-11 rounded bg-accent px-3 text-[15px] font-bold text-surface disabled:opacity-50"
          onClick={() =>
            void host.submit().then((stocked) => {
              if (stocked) onStocked();
            })
          }
        >
          {prompt.verb}
        </button>
      </div>
    </Sheet>
  );
}

export function stockCount(session: StockSession | null): number {
  return session?.snapshot().items.filter((item) => item.state === "stocked").length ?? 0;
}

export function openThreads(session: StockSession | null): Thread[] {
  return session?.snapshot().threads.filter((thread) => thread.closedAt === null) ?? [];
}

const sendLabels: [StockSendInput["kinds"], string][] = [
  ["questions", "質問だけ"],
  ["instructions", "指示だけ"],
  ["all", "全部送る"],
];

export function StockSheet({
  session,
  title,
  providerRevision,
  onClose,
  notify,
}: {
  session: StockSession;
  title: string;
  providerRevision?: number;
  onClose: () => void;
  notify: (text: string) => void;
}) {
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const [sending, setSending] = useState(false);
  const items = state.items.filter((item) => item.state === "stocked");
  const run = async (operation: () => Promise<unknown>) => {
    try {
      await operation();
    } catch (error) {
      notify(reason(error));
    }
  };
  return (
    <Sheet title={`ストック ${items.length} 件`} onClose={onClose}>
      {state.errors.stock ? (
        <p className="px-4 py-2 text-[13px] text-wait">{state.errors.stock}</p>
      ) : null}
      {items.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-muted">
          ストックはありません。AI の発言の文字を長押しで選んで、質問か指示を書きます。
        </p>
      ) : (
        items.map((item) => (
          <div key={item.id} className="border-b border-line px-4 py-2 text-[14px]">
            <p className="truncate text-xs text-muted">
              {item.kind === "instruction" ? "!" : "?"} {quoteSummary(item.quote)} &gt;{" "}
              {firstLine(item.quote.text)}
            </p>
            <p className="whitespace-pre-wrap break-words">{item.text}</p>
            <div className="flex gap-2">
              <button
                type="button"
                className="h-11 px-2 text-[13px] text-accent"
                onClick={() => session.compose(item.kind, title, item.quote, item)}
              >
                直す
              </button>
              <button
                type="button"
                className="h-11 px-2 text-[13px] text-accent"
                onClick={() => void run(() => session.withdraw(item))}
              >
                取り消す
              </button>
            </div>
          </div>
        ))
      )}
      <div className="flex gap-2 px-4 pt-2">
        {sendLabels.map(([kinds, text]) => (
          <button
            key={kinds}
            type="button"
            disabled={sending}
            className="h-11 flex-1 rounded border border-line text-[13px] font-bold disabled:opacity-50"
            onClick={() => {
              setSending(true);
              void run(() => session.send(kinds, { providerRevision })).finally(() =>
                setSending(false),
              );
            }}
          >
            {text}
          </button>
        ))}
      </div>
    </Sheet>
  );
}

const threadStates: Record<Thread["runState"], string> = {
  idle: "指示待ち",
  working: "作業中",
  waiting_answer: "判断待ち",
  waiting_permission: "判断待ち",
  stopped: "止まった",
  failed: "失敗",
  usage_limited: "利用枠切れ",
};

function ThreadRow({
  thread,
  latestAnswer,
  onOpen,
}: {
  thread: Thread;
  latestAnswer: (id: string) => Promise<string | null>;
  onOpen: (thread: Thread) => void;
}) {
  const { data: answer } = useSWR(["phone-thread-answer", thread.id], () =>
    latestAnswer(thread.id),
  );
  return (
    <button
      type="button"
      className="block min-h-11 w-full border-b border-line px-4 py-2 text-left text-[14px] active:bg-sel"
      onClick={() => onOpen(thread)}
    >
      <span className="block truncate text-xs text-muted">&gt; {firstLine(thread.quote.text)}</span>
      <span className="block truncate font-bold">{thread.title ?? ""}</span>
      <span className="block truncate text-[13px]">
        {answer ? `AI: ${answer}` : threadStates[thread.runState]}
      </span>
    </button>
  );
}

export function ThreadSheet({
  session,
  latestAnswer,
  onOpen,
  onClose,
}: {
  session: StockSession;
  latestAnswer: (id: string) => Promise<string | null>;
  onOpen: (thread: Thread) => void;
  onClose: () => void;
}) {
  const state = useSyncExternalStore(session.subscribe, session.snapshot);
  const threads = state.threads
    .filter((thread) => thread.closedAt === null)
    .sort((a, b) => b.id.localeCompare(a.id));
  return (
    <Sheet title={`スレッド ${threads.length} 件`} onClose={onClose}>
      {threads.length === 0 ? (
        <p className="px-4 py-3 text-[13px] text-muted">
          スレッドはありません。質問をストックして送ると、質問ごとに始まります。
        </p>
      ) : (
        threads.map((thread) => (
          <ThreadRow key={thread.id} thread={thread} latestAnswer={latestAnswer} onOpen={onOpen} />
        ))
      )}
    </Sheet>
  );
}
