import { firstKeys } from "../../buffer/hints";
import type { KeymapEntry } from "../../buffer/keymap/registry";
import { providerNames, type Provider } from "../../../shared/provider";
import { staleProviderMessage } from "../../../shared/conversation/provider-switch";
import { ConversationApiError } from "../conversation/api";
import {
  expiredStockSendMessage,
  unresolvedStockSendMessage,
  type Quote,
  type StockItem,
  type StockSendInput,
  type Thread,
} from "../../../shared/stock";
import type { ServerMessage } from "../../../shared/ws";
import type { ConversationCompletion } from "../conversation/completion";
import type { LineInfo } from "../../buffer/line";
import type { BufferMarks } from "../../buffer/marks";
import type { StockApi } from "./api";
import { stockMarks, type StockMark } from "./marks";
import type { QuoteSource } from "./quote";

type StockKind = StockItem["kind"];
type ChangeArea = "stock" | "threads";
type Destination = { provider?: Provider; providerRevision?: number };
export type QuoteSources = (lines: readonly LineInfo[]) => QuoteSource | readonly QuoteSource[];
type State = {
  items: StockItem[];
  destination?: Destination;
  threads: Thread[];
  draft?: { quote: Quote; token: object };
  placement?: { id: string };
  loaded: { stock: boolean; threads: boolean };
  errors: { stock?: string; threads?: string };
};
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "ストックとスレッドを読み込めませんでした";

export const label = (kind: StockKind) => (kind === "question" ? "質問" : "指示");

export type StockPrompt = {
  label: string;
  target: string;
  verb: string;
  initialText?: string;
  quote: string[];
  completion?: ReturnType<ConversationCompletion["spec"]>;
  discardOnClose: boolean;
  allowEmpty: boolean;
  submit(text: string): Promise<void | boolean>;
  close(this: void, text: string): void;
};
export type StockHost = {
  entries?(): KeymapEntry[];
  openPrompt(spec: StockPrompt): void;
  snapshot(): { promptId: number; prompt: unknown };
  promptText(): string;
  notify(message: string, kind?: "error" | "info"): void;
};

export class StockSession {
  private state: State = {
    items: [],
    threads: [],
    loaded: { stock: false, threads: false },
    errors: {},
  };
  private readonly listeners = new Set<() => void>();
  private stockRevision = 0;
  private threadsRevision = 0;
  private readonly expiredSends = new Set<StockSendInput>();
  private reloadBeforeSend: string | undefined;
  private readonly sends = new Map<
    StockSendInput["kinds"],
    {
      input: StockSendInput;
      selection: Set<string>;
      needsReconciliation?: true;
    }
  >();

  readonly id: string;
  readonly api: StockApi;
  private readonly controller: StockHost;
  private readonly requestId: () => string;
  private readonly completion?: ConversationCompletion;

  private readonly provider?: {
    current(): Destination | null | undefined;
    sync(error: unknown): Promise<unknown> | undefined;
  };

  constructor(
    id: string,
    api: StockApi,
    controller: StockHost,
    requestId: () => string,
    completion?: ConversationCompletion,
    provider?: StockSession["provider"],
  ) {
    this.id = id;
    this.api = api;
    this.controller = controller;
    this.requestId = requestId;
    this.completion = completion;
    this.provider = provider;
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish(fields: Partial<State>) {
    this.state = { ...this.state, ...fields };
    this.listeners.forEach((listener) => listener());
  }

  async load(area?: ChangeArea): Promise<void> {
    await Promise.all([
      ...(area !== "threads" ? [this.loadItems()] : []),
      ...(area !== "stock" ? [this.loadThreads()] : []),
    ]);
  }

  private async loadItems() {
    const revision = ++this.stockRevision;
    try {
      const items = await this.api.list(this.id);
      if (revision === this.stockRevision) {
        for (const [kind, pending] of this.sends)
          if (this.expiredSends.has(pending.input)) this.sends.delete(kind);
        this.expiredSends.clear();
        this.reloadBeforeSend = undefined;
        this.publish({
          items,
          loaded: { ...this.state.loaded, stock: true },
          errors: { ...this.state.errors, stock: undefined },
        });
      }
    } catch (error) {
      if (revision === this.stockRevision)
        this.publish({ errors: { ...this.state.errors, stock: errorMessage(error) } });
    }
  }

  private async loadThreads() {
    const revision = ++this.threadsRevision;
    try {
      const threads = await this.api.threads(this.id);
      if (revision === this.threadsRevision)
        this.publish({
          threads,
          loaded: { ...this.state.loaded, threads: true },
          errors: { ...this.state.errors, threads: undefined },
        });
    } catch (error) {
      if (revision === this.threadsRevision)
        this.publish({ errors: { ...this.state.errors, threads: errorMessage(error) } });
    }
  }

  receive(message?: ServerMessage) {
    if (!message || message.type === "resync") void this.load();
    else if (message.type === "changed") {
      const parts = message.payload.parts;
      if (!parts || parts.includes("stock")) void this.load("stock");
      if (!parts || parts.includes("threads")) {
        void this.load("threads");
        if (parts && !parts.includes("stock")) void this.load("stock");
      }
    }
  }

  setPlacement(id: string) {
    this.publish({ placement: { id } });
  }

  marks(source: QuoteSources, lines: readonly LineInfo[]): ReadonlyMap<number, StockMark> {
    if (this.state.items.length === 0 && !this.state.draft) return new Map();
    const value = source(lines);
    const text = lines.map((line) => line.text);
    const sources = "kind" in value ? [value] : value;
    return new Map(
      sources.flatMap((entry) => [
        ...stockMarks(entry, text, this.state.items, this.state.draft?.quote),
      ]),
    );
  }

  bufferMarks(source: QuoteSources): BufferMarks {
    return {
      read: (lines) =>
        new Map([...this.marks(source, lines)].map(([index, mark]) => [index, mark.symbol])),
      subscribe: this.subscribe,
    };
  }

  private adopt(item: StockItem) {
    this.stockRevision++;
    const items = this.state.items.filter(({ id }) => id !== item.id);
    if (item.state !== "cancelled") items.push(item);
    items.sort((a, b) => a.id.localeCompare(b.id));
    this.publish({ items });
    void this.load("stock");
  }

  compose(kind: StockKind, title: string, quote: Quote, original?: StockItem) {
    const token = {};
    let editing = original;
    let pending = false;
    const name = label(kind);
    const clear = () => {
      if (this.state.draft?.token === token) this.publish({ draft: undefined });
    };
    this.controller.openPrompt({
      label: name,
      target: `会話: ${title}`,
      verb: "ストックする",
      initialText: original?.text,
      quote: quote.text.split("\n"),
      completion: this.completion?.spec(this.id),
      discardOnClose: true,
      allowEmpty: true,
      submit: async (text) => {
        if (pending) return false;
        if (!text.trim()) throw new Error("内容が空です。書いてからストックしてください");
        const prompt = this.controller.snapshot().promptId;
        pending = true;
        try {
          const saved = editing
            ? await this.api.edit(editing.id, text)
            : await this.api.add(this.id, { kind, text, quote });
          editing = saved;
          this.adopt(saved);
          const current = this.controller.snapshot();
          if (
            current.promptId === prompt &&
            current.prompt &&
            this.controller.promptText() === text
          )
            clear();
        } finally {
          pending = false;
        }
      },
      close: () => clear(),
    });
    if (!original?.stale) this.publish({ draft: { token, quote } });
  }

  async withdraw(item: StockItem) {
    this.adopt(await this.api.cancel(item.id));
  }

  async cancel(item: StockItem) {
    await this.withdraw(item);
    const undo = this.controller.entries
      ? firstKeys(this.controller.entries(), "normal", "item.undo")
      : "u";
    this.controller.notify(
      `${label(item.kind)}を取り消しました。` + (undo ? `${undo} で戻せます` : ""),
    );
  }

  async restore(id: string) {
    this.adopt(await this.api.restore(id));
  }

  adoptDestination({ provider, providerRevision }: Destination) {
    const previous = this.state.destination;
    if ((providerRevision ?? 0) < (previous?.providerRevision ?? 0)) return;
    if (
      previous &&
      previous.provider === provider &&
      previous.providerRevision === providerRevision
    )
      return;
    this.publish({ destination: { provider, providerRevision } });
  }

  async send(
    kinds: StockSendInput["kinds"],
    displayed = this.state.destination ?? this.provider?.current(),
  ) {
    const reloadReason = this.reloadBeforeSend;
    if (reloadReason) {
      await this.load("stock");
      throw new Error(reloadReason);
    }
    const selection = this.state.items
      .filter(
        (item) =>
          item.state === "stocked" &&
          (kinds === "all" ||
            (kinds === "questions" ? item.kind === "question" : item.kind === "instruction")),
      )
      .map(({ id, text }) => JSON.stringify([id, text]));
    let pending = this.sends.get(kinds);
    if (
      !pending ||
      (!pending.needsReconciliation && !selection.every((item) => pending!.selection.has(item)))
    ) {
      const expectedProviderRevision = displayed?.providerRevision;
      pending = {
        input: {
          kinds,
          clientRequestId: this.requestId(),
          ...(expectedProviderRevision === undefined ? {} : { expectedProviderRevision }),
        },
        selection: new Set(selection),
      };
      this.sends.set(kinds, pending);
    }
    const forget = () => {
      if (this.sends.get(kinds) === pending) this.sends.delete(kinds);
    };
    const result = await this.api.send(this.id, pending.input).catch(async (error: unknown) => {
      if (
        error instanceof ConversationApiError &&
        error.code === "internal" &&
        (error.message === expiredStockSendMessage || error.message === unresolvedStockSendMessage)
      ) {
        this.reloadBeforeSend = error.message;
        if (error.message === expiredStockSendMessage) this.expiredSends.add(pending.input);
        else pending.needsReconciliation = true;
        await this.load();
      } else if (
        error instanceof ConversationApiError &&
        (error.status < 500 || error.code === "worktree_failed")
      ) {
        forget();
        if (error.status === 409 && error.message === staleProviderMessage) {
          await this.provider?.sync(error);
          this.publish({});
          const current = this.provider?.current();
          const updated =
            (current?.providerRevision ?? 0) > (pending.input.expectedProviderRevision ?? 0);
          if (updated && current?.provider)
            throw new Error(
              `${error.message} 現在の送り先は ${providerNames[current.provider]} です。`,
            );
        }
      }
      throw error;
    });
    forget();
    await this.load();
    const opened = result.questions.filter((question) => question.ok).length;
    const failed = result.questions.filter((question) => !question.ok);
    const sent = opened + result.instructions.count;
    if (failed.length) {
      const reasons = [...new Set(failed.map(({ error }) => error.message))].join("、");
      this.controller.notify(
        `質問 ${failed.length} 件はスレッドを始められませんでした。ストックに残しています: ${reasons}`,
        "error",
      );
    }
    if (!sent && !failed.length)
      this.controller.notify(
        kinds === "questions"
          ? "送る質問がありません"
          : kinds === "instructions"
            ? "送る指示がありません"
            : "この会話のストックはありません",
      );
  }

  finished(item?: StockItem) {
    if (item) this.adopt(item);
    void this.load();
  }
}
