import { useState, useSyncExternalStore, type ReactNode } from "react";
import useSWR from "swr";
import type { Answers } from "../../../shared/events";
import { formatElapsed } from "../../../shared/inbox/elapsed";
import { isSubagentRecord, recordOwners } from "../../../shared/conversation/subagents";
import type { UsageWindows } from "../../../shared/status-line";
import type { MotionPreference } from "../../components/working-line";
import type { ConversationActions } from "../../lib/conversation/actions";
import { ConversationApiError } from "../../lib/conversation/api";
import type {
  ConversationEnvironment,
  ConversationStore,
  QuestionEvent,
} from "../../lib/conversation/conversation-store";
import { DraftSync } from "../../lib/conversation/draft-sync";
import { eventLines, stoppedText, type ConversationLine } from "../../lib/conversation/lines";
import type { ConversationApi, Event } from "../../lib/conversation/types";
import type { ProgressApi } from "../../lib/conversation/work-monitor";
import type { RecapApi } from "../../lib/recap/api";
import { openPosition } from "../../lib/recap/open-position";
import {
  forgetOpening,
  ReadTracking,
  rememberOpening,
  type TabStorage,
} from "../../lib/recap/read-tracking";
import { formatStatusLine, statusLineElements } from "../../lib/status-line/format";
import type { ClosingSummary, LifecycleApi } from "../../lib/lifecycle/api";
import { stockMarks, type StockMark } from "../../lib/stock/marks";
import { completedProposal } from "../../lib/stock/proposal";
import type { StockSession } from "../../lib/stock/session";
import { Markdown } from "../Markdown";
import { quoteLineAttribute, type QuoteLines } from "../quote";
import {
  openThreads,
  SelectionBar,
  stockCount,
  StockPromptSheet,
  StockSheet,
  ThreadSheet,
  usePhoneStock,
  type PhoneSelection,
  type PhoneStockServices,
  type SelectionTracker,
} from "../stock";
import { notFoundMessage, ScreenMessage, Sheet, SheetButton, TopBar } from "../parts";
import type { PhoneNavigation } from "../routes";
import { ConversationWorking, StatusRow, StatusSheet } from "../StatusRow";
import { UndoBar, UndoController } from "../undo-bar/UndoBar";
import type { UnsentStore } from "../unsent-store";

export type PhoneConversationServices = {
  store(this: void, id: string): ConversationStore;
  show(this: void, store: ConversationStore): () => void;
  actions: ConversationActions;
  api: Pick<ConversationApi, "upload" | "commands">;
  recap: Pick<RecapApi, "read" | "recent">;
  progress?: ProgressApi;
  unsent: UnsentStore;
  env: ConversationEnvironment;
  storage: TabStorage;
  visibility: { subscribe(this: void, listener: (visible: boolean) => void): () => void };
  pagehide: { subscribe(this: void, listener: () => void): () => void };
  connection: {
    snapshot(this: void): boolean;
    subscribe(this: void, listener: () => void): () => void;
  };
  windows: {
    snapshot(this: void): UsageWindows | null;
    subscribe(this: void, listener: () => void): () => void;
  };
  motion: MotionPreference;
  flash: (text: string) => void;
  stock: PhoneStockServices;
  selection: PhoneSelection;
  lifecycle: Pick<LifecycleApi, "closingSummary" | "close">;
};
type Opening = ReturnType<typeof openPosition>;
type Item = { kind: "event"; event: Event } | { kind: "tools"; events: Event[] };
type Prepared = { item: Item; lines: ConversationLine[]; indexes: (number | undefined)[] };
type EventPrepared = Prepared & { item: Extract<Item, { kind: "event" }> };
type Quoting = {
  marks: ReadonlyMap<number, StockMark>;
  expanded: ReadonlySet<string>;
  toggle: (key: string) => void;
};

const toolTypes = new Set(["tool_use", "tool_result", "permission_decision"]);
const messageMs = 3000;
const reason = (error: unknown) => (error instanceof Error ? error.message : "操作に失敗しました");

class PhoneConversation {
  readonly undo: UndoController;
  readonly nonce: string;
  loaded = false;
  message: string | null = null;
  unsent: string | null = null;
  imagesLost = false;
  sending = false;
  private messageId: string | null = null;
  private localAnswers: { seq: number; answers: Answers } | null = null;
  private answerSaving: Promise<boolean> | null = null;
  private cancelAnswerSave: (() => void) | null = null;
  private cancelSave: (() => void) | null = null;
  private cancelMessage: (() => void) | null = null;
  private visible = true;
  private heldMessage: string | null = null;
  private scrolled = false;
  private following = false;
  private stopShow: (() => void) | null = null;
  private version = 0;
  private view = { store: 0, own: 0 };
  private readonly listeners = new Set<() => void>();
  private readonly tracking: ReadTracking;
  readonly store: ConversationStore;
  readonly services: PhoneConversationServices;
  constructor(store: ConversationStore, services: PhoneConversationServices) {
    this.store = store;
    this.services = services;
    this.nonce = services.env.id();
    const { actions, env } = services;
    this.undo = new UndoController(
      {
        send: {
          stop: async () => {
            await actions.stop(store.id);
            void store.refresh().catch(() => {});
          },
        },
        undo: {
          resume: async () => {
            await actions.resume(store.id);
            void store.refresh().catch(() => {});
          },
        },
      },
      (callback, ms) => env.schedule(callback, ms),
    );
    this.tracking = new ReadTracking(
      (body, keepalive) => services.recap.read(store.id, body, keepalive),
      (callback, ms) => env.schedule(callback, ms),
    );
  }
  snapshot = () => {
    const store = this.store.snapshot().version;
    if (store !== this.view.store || this.version !== this.view.own)
      this.view = { store, own: this.version };
    return this.view;
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    const stopStore = this.store.subscribe(() => {
      this.tracking.received(this.store.receivedThrough());
      listener();
    });
    const stopDraftNotice = this.store.subscribeDraftNotice((notice) => {
      if (this.loaded) this.notify(notice);
    });
    const stopConnection = this.services.connection.subscribe(() => {
      if (this.services.connection.snapshot()) this.saveUnsaved();
    });
    const stopVisibility = this.services.visibility.subscribe((visible) => {
      this.tracking.visibility(visible);
      this.undo.visibility(visible);
      if (!visible) this.undo.dispatch({ type: "hidden" });
      this.visible = visible;
      const held = this.heldMessage;
      if (visible && held !== null) {
        this.heldMessage = null;
        this.notify(held);
      }
    });
    const stopPagehide = this.services.pagehide.subscribe(() => this.tracking.leave());
    if (this.loaded) this.tracking.open(this.store.receivedThrough());
    this.showWhenLoaded();
    return () => {
      this.listeners.delete(listener);
      stopStore();
      stopDraftNotice();
      this.stopShow?.();
      this.stopShow = null;
      stopConnection();
      stopVisibility();
      stopPagehide();
      this.flushAnswers();
      this.tracking.leave();
      forgetOpening(this.services.storage, this.store.id);
      this.undo.dispatch({ type: "navigate" });
    };
  };
  private showWhenLoaded(): void {
    if (this.stopShow || !this.loaded || this.listeners.size === 0) return;
    this.stopShow = this.services.show(this.store);
  }
  private changed(): void {
    this.version++;
    this.listeners.forEach((listener) => listener());
  }
  async load(tail: boolean): Promise<Opening> {
    await this.store.load();
    const conversation = this.store.state.data!.conversation;
    const opening = rememberOpening(
      this.services.storage,
      this.store.id,
      conversation.lastReadSeq,
      conversation.lastPosition,
    );
    this.restoreUnsent();
    this.restoreUnsentAnswers();
    this.loaded = true;
    this.showWhenLoaded();
    if (this.services.connection.snapshot()) this.saveUnsaved();
    this.tracking.open(this.store.receivedThrough());
    const position = openPosition(
      this.store.events,
      opening.lastReadSeq,
      tail || conversation.runState === "working",
    );
    this.following = position.tail;
    return position;
  }
  private restoreUnsent(): void {
    const entry = this.services.unsent.get(this.store.id);
    if (!entry || (entry.text === "" && entry.reason === null)) return;
    const server = this.store.state.data?.draft;
    if (server && server.updatedAt > entry.editedAt) {
      this.services.unsent.keepText(this.store.id, { text: "", reason: null, images: false });
      return;
    }
    this.store.draft.edit({ text: entry.text, images: [] }, this.services.env.now());
    this.unsent = entry.reason;
    this.imagesLost = entry.images;
  }
  private restoreUnsentAnswers(): void {
    const entry = this.services.unsent.get(this.store.id)?.answers;
    if (!entry || this.store.question?.seq !== entry.questionSeq) return;
    this.localAnswers = { seq: entry.questionSeq, answers: entry.answers };
  }
  private saveUnsaved(): void {
    if (this.store.draft.dirty()) void this.saveDraft();
    if (this.localAnswers) void this.saveAnswers();
  }
  scrolledBy = (element: HTMLElement) => {
    this.following = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
  };
  followTail = (element: HTMLElement | null) => {
    if (element && this.following) element.scrollIntoView?.({ block: "end" });
  };
  scrollOnce = (element: HTMLElement | null) => {
    if (!element || this.scrolled) return;
    this.scrolled = true;
    element.scrollIntoView?.({ block: "start" });
  };
  notify(text: string): void {
    if (!this.visible) {
      this.heldMessage = text;
      return;
    }
    this.cancelMessage?.();
    this.message = text;
    this.cancelMessage = this.services.env.schedule(() => {
      this.message = null;
      this.changed();
    }, messageMs);
    this.changed();
  }
  edit(text: string): void {
    const draft = this.store.draft;
    draft.edit({ ...draft.content(), text }, this.services.env.now());
    this.messageId = null;
    if (text === "" && draft.content().images.length === 0) {
      this.unsent = null;
      this.imagesLost = false;
    }
    this.store.emit();
    this.cancelSave?.();
    this.cancelSave = this.services.env.schedule(() => void this.saveDraft(), 500);
  }
  addImage(id: string): void {
    const draft = this.store.draft;
    draft.edit(
      { ...draft.content(), images: [...draft.content().images, id] },
      this.services.env.now(),
    );
    this.messageId = null;
    this.store.emit();
    void this.saveDraft();
  }
  private async saveDraft(): Promise<void> {
    this.cancelSave = null;
    const content = this.store.draft.content();
    const { editedAt } = this.store.draft.request();
    try {
      await this.store.saveDraft();
      this.services.unsent.keepText(
        this.store.id,
        this.unsent === null
          ? { text: "", reason: null, images: false }
          : {
              text: content.text,
              reason: this.unsent,
              images: content.images.length > 0 || this.imagesLost,
            },
        editedAt,
      );
    } catch {
      this.services.unsent.keepText(this.store.id, {
        text: content.text,
        reason: this.unsent,
        images: content.images.length > 0 || this.imagesLost,
      });
    }
  }
  async send(interrupt: boolean): Promise<void> {
    const content = this.store.draft.content();
    const queue = this.store.state.data?.queue ?? [];
    if (!content.text.trim() && !content.images.length && !(interrupt && queue.length)) return;
    this.cancelSave?.();
    this.cancelSave = null;
    this.sending = true;
    this.following = true;
    this.changed();
    const draft = this.store.draft;
    const version = draft.version();
    try {
      if (!this.services.connection.snapshot()) throw new Error("サーバーにつながりません");
      this.messageId ??= this.services.env.id();
      const sentMessageId = this.messageId;
      await this.services.actions.send(this.store.id, content, {
        interrupt,
        clientMessageId: sentMessageId,
      });
      if (this.messageId === sentMessageId) this.messageId = null;
      this.unsent = null;
      this.imagesLost = false;
      if (this.store.draft === draft && draft.version() === version) {
        this.store.draft = new DraftSync(this.services.env.clientId, null);
        this.services.unsent.keepText(this.store.id, { text: "", reason: null, images: false });
      } else await this.saveDraft();
      void this.store.refresh().catch(() => {});
    } catch (error) {
      this.unsent = reason(error);
      const current = this.store.draft.content();
      this.services.unsent.keepText(this.store.id, {
        text: current.text,
        reason: this.unsent,
        images: current.images.length > 0 || this.imagesLost,
      });
    } finally {
      this.sending = false;
      this.changed();
      this.store.emit();
    }
  }
  async run(operation: () => Promise<unknown>): Promise<void> {
    try {
      await operation();
      await this.store.refresh();
    } catch (error) {
      this.notify(reason(error));
    }
  }
  answers(question: QuestionEvent): Answers {
    return this.localAnswers?.seq === question.seq
      ? this.localAnswers.answers
      : this.store.pendingAnswers();
  }
  private changeAnswers(question: QuestionEvent, change: (answers: Answers) => Answers): void {
    this.localAnswers = { seq: question.seq, answers: change(this.answers(question)) };
    this.changed();
  }
  choose(question: QuestionEvent, index: number, label: string, multi: boolean): void {
    this.changeAnswers(question, (answers) => toggle(answers, index, label, multi));
    void this.saveAnswers();
  }
  writeAnswer(question: QuestionEvent, index: number, text: string): void {
    this.changeAnswers(question, (answers) => withText(answers, index, text));
    this.cancelAnswerSave?.();
    this.cancelAnswerSave = this.services.env.schedule(() => {
      this.cancelAnswerSave = null;
      void this.saveAnswers();
    }, 500);
  }
  private flushAnswers(): void {
    if (!this.cancelAnswerSave) return;
    this.cancelAnswerSave();
    this.cancelAnswerSave = null;
    void this.saveAnswers();
  }
  private saveAnswers(): Promise<boolean> {
    this.answerSaving ??= this.saveLocalAnswers().finally(() => {
      this.answerSaving = null;
    });
    return this.answerSaving;
  }
  private async saveLocalAnswers(): Promise<boolean> {
    for (;;) {
      const sent = this.localAnswers;
      if (!sent) return true;
      if (this.store.question?.seq !== sent.seq) {
        this.localAnswers = null;
        return true;
      }
      try {
        const pendingAnswers = await this.services.actions.saveAnswers(
          this.store.id,
          sent.seq,
          sent.answers,
        );
        this.services.unsent.keepAnswers(this.store.id, null);
        const data = this.store.state.data;
        if (data && this.store.question?.seq === sent.seq)
          this.store.state.data = { ...data, pendingAnswers };
        if (this.localAnswers === sent) {
          this.localAnswers = null;
          return true;
        }
      } catch (error) {
        const latest = this.localAnswers ?? sent;
        this.services.unsent.keepAnswers(this.store.id, {
          questionSeq: latest.seq,
          answers: latest.answers,
        });
        this.notify(reason(error));
        return false;
      }
    }
  }
  async sendAnswers(question: QuestionEvent): Promise<void> {
    this.cancelAnswerSave?.();
    this.cancelAnswerSave = null;
    this.sending = true;
    this.changed();
    try {
      if (!(await this.saveAnswers())) return;
      const answers = this.answers(question);
      const count = answeredCount(answers);
      if (count === 0) {
        this.notify("回答がまだありません。選択肢を選ぶか、文章で答えてください");
        return;
      }
      await this.services.actions.sendAnswers(
        this.store.id,
        question.seq,
        count < question.payload.questions.length ? answers : undefined,
      );
      await this.store.refresh();
    } catch (error) {
      this.notify(reason(error));
    } finally {
      this.sending = false;
      this.changed();
    }
  }
}

function withText(answers: Answers, index: number, text: string): Answers {
  return { ...answers, [index]: { choices: answers[index]?.choices ?? [], text } };
}

function answeredCount(answers: Answers): number {
  return Object.values(answers).filter((answer) => answer.choices.length || answer.text?.trim())
    .length;
}

function toggle(answers: Answers, index: number, label: string, multi: boolean): Answers {
  const answer = answers[index] ?? { choices: [], text: null };
  const choices = answer.choices.includes(label)
    ? answer.choices.filter((choice) => choice !== label)
    : multi
      ? [...answer.choices, label]
      : [label];
  return { ...answers, [index]: { ...answer, choices } };
}

function QuestionBlock({
  question,
  state,
  answers,
  conversation,
}: {
  question: QuestionEvent;
  state: "pending" | "answered" | "retired";
  answers: Answers;
  conversation: PhoneConversation;
}) {
  const pending = state === "pending";
  const count = answeredCount(answers);
  const total = question.payload.questions.length;
  return (
    <div id={`event-${question.seq}`} className="flex flex-col gap-2 px-4 py-2">
      {state === "answered" ? <p className="text-xs font-bold text-done">回答済み</p> : null}
      {question.payload.questions.map((item, index) => (
        <fieldset
          key={index}
          aria-label={`Q${index + 1}`}
          className="rounded-lg border border-line bg-surface p-3"
        >
          <legend className="px-1 text-[15px] font-bold">
            Q{index + 1}. {item.question}
          </legend>
          <div className="mt-2 flex flex-col gap-2">
            {item.options.map((option) => {
              const selected = answers[index]?.choices.includes(option.label) ?? false;
              return (
                <button
                  key={option.label}
                  type="button"
                  aria-pressed={selected}
                  disabled={!pending}
                  className={`min-h-11 rounded border px-3 text-left text-[15px] ${selected ? "border-accent bg-sel font-bold" : "border-line bg-surface"} disabled:text-muted`}
                  onClick={() =>
                    conversation.choose(question, index, option.label, item.multi_select)
                  }
                >
                  {selected ? "✓ " : ""}
                  {option.label}
                  {/推奨|recommended/i.test(`${option.label} ${option.description ?? ""}`) &&
                  !option.label.includes("推奨") ? (
                    <span className="ml-2 text-xs text-accent">推奨</span>
                  ) : null}
                </button>
              );
            })}
            {pending ? (
              <textarea
                aria-label={`Q${index + 1} に文章で答える`}
                placeholder="文章で答える"
                rows={1}
                defaultValue={answers[index]?.text ?? ""}
                className="rounded border border-line p-2 text-base"
                onChange={(event) => conversation.writeAnswer(question, index, event.target.value)}
              />
            ) : answers[index]?.text ? (
              <p className="text-[13px]">→ あなたの回答: {answers[index].text}</p>
            ) : null}
          </div>
        </fieldset>
      ))}
      {pending ? (
        <>
          <button
            type="button"
            disabled={conversation.sending}
            className="min-h-11 rounded bg-accent px-3 text-[15px] font-bold text-surface disabled:opacity-50"
            onClick={() => void conversation.sendAnswers(question)}
          >
            回答をまとめて送る ({count} / {total} 件)
          </button>
          {count > 0 && count < total ? (
            <p className="text-[13px] text-muted">
              答えていない質問が {total - count} 件あります。このまま送ることもできます。
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function Separator({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-1 px-4 py-2 text-center text-xs text-muted">
      <span>{text}</span>
      {children}
    </div>
  );
}

function Speaker({
  who,
  at,
  now,
  hint,
}: {
  who: string;
  at: number;
  now: () => number;
  hint?: string;
}) {
  return (
    <p className="text-xs text-muted select-none">
      {who} · {formatElapsed(at, { now })}
      {hint ? ` · ${hint}` : ""}
    </p>
  );
}

const itemKey = (item: Item) =>
  item.kind === "tools" ? `tools:${item.events[0].seq}` : `event:${item.event.seq}`;

function itemLines(item: Item, id: string, cwd: string, expanded: ReadonlySet<string>) {
  if (item.kind === "tools")
    return expanded.has(itemKey(item))
      ? item.events.flatMap((event) => eventLines(event, id, cwd))
      : [];
  const { event } = item;
  if (event.type === "assistant_text") return eventLines(event, id, cwd);
  if (event.type !== "diff") return [];
  const lines = eventLines(event, id, cwd, null, true);
  return lines.length > 25 && !expanded.has(itemKey(item))
    ? [...lines.slice(0, 10), { kind: "menu" as const, text: `残り ${lines.length - 10} 行` }]
    : lines;
}

const quotableKinds = new Set(["text", "tool", "add", "del", "code"]);
const quotable = (line: ConversationLine) =>
  line.seq !== undefined &&
  line.seqLine !== undefined &&
  line.noQuote !== true &&
  quotableKinds.has(line.kind);

function QuotedLine({
  line,
  index,
  mark,
  number,
}: {
  line: ConversationLine;
  index: number | undefined;
  mark: string | undefined;
  number: boolean;
}) {
  const split = number ? line.text.indexOf(" ") + 1 : 0;
  return (
    <div className="relative" {...(index === undefined ? {} : { [quoteLineAttribute]: index })}>
      {mark ? <span className="absolute -left-3 select-none text-accent">{mark}</span> : null}
      {split > 0 ? (
        <span data-col={0} data-col-end={split} className="select-none text-muted">
          {line.text.slice(0, split)}
        </span>
      ) : null}
      <span data-col={split}>{line.text.slice(split)}</span>
    </div>
  );
}

function ToolGroup({
  prepared: { item, lines, indexes },
  quoting,
  id,
  cwd,
}: {
  prepared: Prepared;
  quoting: Quoting;
  id: string;
  cwd: string;
}) {
  if (item.kind !== "tools") return null;
  const open = quoting.expanded.has(itemKey(item));
  const uses = item.events.filter((event) => event.type === "tool_use");
  const first = uses[0] ? (eventLines(uses[0], id, cwd)[0]?.text ?? "") : "";
  const label = `${first || "● ツールの結果"}${uses.length > 1 ? ` ほか ${uses.length - 1} 件` : ""}`;
  return (
    <div className="px-4 py-1">
      <button
        type="button"
        aria-expanded={open}
        className="min-h-11 w-full truncate text-left font-mono text-[13px] text-muted select-none"
        onClick={() => quoting.toggle(itemKey(item))}
      >
        {label}
      </button>
      {open ? (
        <div className="overflow-x-auto font-mono text-xs whitespace-pre text-muted">
          {lines.map((line, index) => (
            <QuotedLine
              key={index}
              line={line}
              index={indexes[index]}
              mark={quoteMark(quoting, indexes[index])}
              number={false}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

const quoteMark = (quoting: Quoting, index: number | undefined) =>
  index === undefined ? undefined : quoting.marks.get(index)?.symbol;

function DiffBlock({
  prepared: { item, lines, indexes },
  quoting,
}: {
  prepared: Prepared;
  quoting: Quoting;
}) {
  if (item.kind !== "event" || item.event.type !== "diff") return null;
  const tone = { add: "bg-add", del: "bg-del" } as Record<string, string>;
  return (
    <div className="px-4 py-1">
      <p className="truncate font-mono text-xs font-bold select-none">{item.event.payload.path}</p>
      <div className="overflow-x-auto font-mono text-xs whitespace-pre">
        {lines.map((line, index) =>
          line.kind === "menu" ? (
            <button
              key={index}
              type="button"
              className="min-h-11 font-sans text-[13px] text-accent select-none"
              onClick={() => quoting.toggle(itemKey(item))}
            >
              {line.text}
            </button>
          ) : (
            <div key={index} className={tone[line.kind] ?? ""}>
              <QuotedLine
                line={line}
                index={indexes[index]}
                mark={quoteMark(quoting, indexes[index])}
                number
              />
            </div>
          ),
        )}
      </div>
    </div>
  );
}

function eventItems(events: readonly Event[]): Item[] {
  const owners = recordOwners(events);
  const items: Item[] = [];
  for (const event of events) {
    if (isSubagentRecord(event, owners.get(event.seq) ?? null)) continue;
    const last = items.at(-1);
    if (toolTypes.has(event.type)) {
      if (last?.kind === "tools") last.events.push(event);
      else items.push({ kind: "tools", events: [event] });
    } else items.push({ kind: "event", event });
  }
  return items;
}

function EventView({
  prepared,
  quoting,
  conversation,
  now,
  answered,
  firstUnread,
}: {
  prepared: EventPrepared;
  quoting: Quoting;
  conversation: PhoneConversation;
  now: () => number;
  answered: Map<string, Answers>;
  firstUnread: boolean;
}) {
  const event = prepared.item.event;
  const store = conversation.store;
  const { id } = store;
  const cwd = store.state.data?.conversation.cwd ?? "";
  const bodyIndex = (line: number) => prepared.indexes[line + 1];
  if (event.type === "assistant_text")
    return (
      <div id={`event-${event.seq}`} className="mx-4 my-2 border-l-2 border-line pl-3">
        <Speaker
          who="AI"
          at={event.createdAt}
          now={now}
          {...(firstUnread ? { hint: "文字を長押しで選ぶと質問・指示を書けます" } : {})}
        />
        <Markdown
          text={event.payload.text}
          quoteLine={bodyIndex}
          markOf={(line) => quoteMark(quoting, bodyIndex(line))}
        />
      </div>
    );
  if (event.type === "question") {
    const answers = answered.get(event.payload.request_id);
    const pending = store.question?.seq === event.seq;
    return (
      <QuestionBlock
        question={event}
        state={pending ? "pending" : answers ? "answered" : "retired"}
        answers={pending ? conversation.answers(event) : (answers ?? {})}
        conversation={conversation}
      />
    );
  }
  if (event.type === "diff") return <DiffBlock prepared={prepared} quoting={quoting} />;
  const lines = eventLines(event, id, cwd);
  if (lines.length === 0) return null;
  if (lines[0].kind === "separator") return <Separator text={lines[0].text} />;
  if (lines[0].kind === "speaker")
    return (
      <div id={`event-${event.seq}`} className="flex flex-col items-end px-4 py-2">
        <Speaker who="あなた" at={event.createdAt} now={now} />
        <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-lg bg-sel px-3 py-2 text-[15px]">
          {lines
            .slice(1)
            .map((line) => line.text)
            .join("\n")}
        </p>
      </div>
    );
  return <Separator text={lines.map((line) => line.text).join(" ")} />;
}

function ResumeRow({ conversation }: { conversation: PhoneConversation }) {
  const data = conversation.store.state.data;
  if (!data) return null;
  const { runState, stopReason, resetsAt, closedAt } = data.conversation;
  const resumable =
    runState === "failed" ||
    runState === "usage_limited" ||
    (runState === "stopped" && stopReason === "restarted");
  if (!resumable) return null;
  const recorded = conversation.store.events.some((event) => event.type === "stopped");
  return (
    <Separator
      text={
        recorded ? "" : stoppedText(stopReason ?? "error", undefined, resetsAt, closedAt !== null)
      }
    >
      <button
        type="button"
        className="min-h-11 rounded border border-line bg-surface px-4 text-[15px] text-accent"
        onClick={() =>
          void conversation.run(() => conversation.services.actions.resume(conversation.store.id))
        }
      >
        {runState === "usage_limited" && closedAt === null ? "いま再開する" : "再開する"}
      </button>
    </Separator>
  );
}

function Composer({
  conversation,
  navigation,
}: {
  conversation: PhoneConversation;
  navigation: PhoneNavigation;
}) {
  const store = conversation.store;
  const sheet = useSyncExternalStore(navigation.subscribe, navigation.sheet);
  const content = store.draft.content();
  const working = store.working();
  const lines = content.text.split("\n").length;
  const upload = async (files: FileList | null) => {
    navigation.closeSheet();
    for (const file of files ?? [])
      try {
        const { image } = await conversation.services.api.upload(store.id, file);
        conversation.addImage(image.id);
      } catch (error) {
        conversation.notify(reason(error));
      }
  };
  return (
    <div className="shrink-0 border-t border-line bg-surface p-2">
      {content.images.length ? (
        <p className="px-1 pb-1 text-xs text-muted">
          画像 {content.images.length} 件 (送信時に一緒に送る)
        </p>
      ) : null}
      <div className="flex items-end gap-1">
        <button
          type="button"
          aria-label="足す"
          className="h-11 min-w-11 text-xl text-accent"
          onClick={() => navigation.openSheet("add")}
        >
          +
        </button>
        <textarea
          aria-label="返事"
          placeholder="返事を書く"
          rows={Math.min(6, Math.max(1, lines))}
          value={content.text}
          className="min-h-11 flex-1 resize-none rounded border border-line px-2 py-2 text-base"
          onChange={(event) => conversation.edit(event.target.value)}
        />
        <div className="flex flex-col gap-1">
          {working ? (
            <button
              type="button"
              disabled={conversation.sending}
              className="h-11 rounded border border-line px-2 text-[13px] text-wait disabled:opacity-50"
              onClick={() => void conversation.send(true)}
            >
              止めて送る
            </button>
          ) : null}
          <button
            type="button"
            disabled={conversation.sending}
            className="h-11 rounded bg-accent px-3 text-[15px] font-bold text-surface disabled:opacity-50"
            onClick={() => void conversation.send(false)}
          >
            送る
          </button>
        </div>
      </div>
      {conversation.unsent ? (
        <p role="alert" className="px-1 pt-1 text-[13px] text-wait">
          未送信: {conversation.unsent}
        </p>
      ) : null}
      {conversation.imagesLost ? (
        <p className="px-1 pt-1 text-[13px] text-muted">画像は添え直してください</p>
      ) : null}
      {sheet === "add" ? (
        <Sheet title="足す" onClose={navigation.closeSheet}>
          <label className="block min-h-11 border-b border-line px-4 py-3 text-[15px]">
            画像
            <input
              type="file"
              accept="image/*"
              multiple
              className="sr-only"
              onChange={(event) => void upload(event.target.files)}
            />
          </label>
          <SheetButton label="スキル" onPress={() => navigation.openSheet("skills")} />
        </Sheet>
      ) : null}
      {sheet === "skills" ? (
        <SkillSheet conversation={conversation} onClose={navigation.closeSheet} />
      ) : null}
    </div>
  );
}

function SkillSheet({
  conversation,
  onClose,
}: {
  conversation: PhoneConversation;
  onClose: () => void;
}) {
  const { id } = conversation.store;
  const { data, error } = useSWR(["phone-skills", id], () =>
    conversation.services.api.commands(id),
  );
  return (
    <Sheet title="スキル" onClose={onClose}>
      {error ? <p className="px-4 py-3 text-[13px] text-wait">{reason(error)}</p> : null}
      {data?.commands.map((command) => (
        <SheetButton
          key={command.name}
          label={`/${command.name}`}
          onPress={() => {
            const text = conversation.store.draft.content().text;
            conversation.edit(`/${command.name} ${text}`);
            onClose();
          }}
        />
      ))}
    </Sheet>
  );
}

function QuestionBand({
  conversation,
  stocked,
}: {
  conversation: PhoneConversation;
  stocked: number;
}) {
  const store = conversation.store;
  const [open, setOpen] = useState(false);
  const lastSeq = store.receivedThrough();
  const { data } = useSWR(["phone-recap", store.id, lastSeq], () =>
    conversation.services.recap.recent(store.id),
  );
  const questions = data?.questions ?? [];
  const drafting = store.draft.content().text.trim() !== "";
  if (questions.length === 0 && stocked === 0 && !drafting) return null;
  const label = [
    questions.length ? `判断すること ${questions.length}` : null,
    stocked ? `ストック ${stocked}` : null,
    drafting ? "書きかけあり" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="shrink-0 border-b border-line bg-[color-mix(in_srgb,var(--color-wait)_9%,white)]">
      <button
        type="button"
        aria-expanded={open}
        className="min-h-11 w-full px-4 text-left text-[13px] font-bold text-wait"
        onClick={() => setOpen(!open)}
      >
        {label}
      </button>
      {open
        ? questions.map((question) => (
            <SheetButton
              key={question.id}
              label={question.text.split("\n")[0]}
              onPress={() => {
                setOpen(false);
                document
                  .getElementById(`event-${question.seq}`)
                  ?.scrollIntoView?.({ block: "start" });
              }}
            />
          ))
        : null}
    </div>
  );
}

function ConversationStatus({
  conversation,
  connected,
}: {
  conversation: PhoneConversation;
  connected: boolean;
}) {
  const { services, store } = conversation;
  const windows = useSyncExternalStore(services.windows.subscribe, services.windows.snapshot);
  const { data: progress } = useSWR(
    services.progress && store.working() ? ["phone-progress", store.id] : null,
    () => services.progress!({ kind: "conversation", id: store.id }),
  );
  const activity = progress?.activity;
  return (
    <StatusRow
      connected={connected}
      working={
        store.working() ? (
          <ConversationWorking
            store={store}
            stage={
              activity && activity.stage !== "reply"
                ? { label: activity.stageLabel, startedAt: activity.stageStartedAt }
                : null
            }
            motion={services.motion}
            now={() => services.env.now()}
            schedule={(callback, ms) => services.env.schedule(callback, ms)}
          />
        ) : null
      }
      text={formatStatusLine({
        conversation: store.state.data?.statusLine ?? null,
        windows,
        now: services.env.now(),
      })}
    />
  );
}

function Timeline({
  conversation,
  opening,
  stock,
  tracker,
}: {
  conversation: PhoneConversation;
  opening: Opening;
  stock: StockSession;
  tracker: SelectionTracker;
}) {
  const store = conversation.store;
  const data = store.state.data!;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const stockState = useSyncExternalStore(stock.subscribe, stock.snapshot);
  const now = () => conversation.services.env.now();
  const answered = new Map<string, Answers>();
  for (const event of store.events)
    if (event.type === "answer") answered.set(event.payload.request_id, event.payload.answers);
  const lastUser = store.events.findLast((event) => event.type === "user_message")?.seq;
  const scrollTo = opening.tail ? null : opening.recent ? "unread" : lastUser;
  const queue = [...data.queue].sort((a, b) => a.position - b.position);
  const items = eventItems(store.events);
  const texts: string[] = [];
  const positions: { seq: number; line: number }[] = [];
  const prepared = items.map((item): Prepared => {
    const lines = itemLines(item, store.id, data.conversation.cwd, expanded);
    const indexes = lines.map((line) => {
      if (!quotable(line)) return undefined;
      texts.push(line.text);
      positions.push({ seq: line.seq!, line: line.seqLine! });
      return texts.length - 1;
    });
    return { item, lines, indexes };
  });
  const lines: QuoteLines = { source: { kind: "conversation", positions }, texts, mode: "char" };
  const quoting: Quoting = {
    marks: stockMarks(lines.source, texts, stockState.items, stockState.draft?.quote),
    expanded,
    toggle: (key) =>
      setExpanded((current) => {
        const next = new Set(current);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
  };
  const unreadSeq = opening.tail ? null : opening.unreadSeq;
  const unreadIndex =
    unreadSeq === null
      ? -1
      : items.findIndex((item) =>
          (item.kind === "tools" ? item.events : [item.event]).some(
            (event) => event.seq >= unreadSeq,
          ),
        );
  const hintSeq =
    unreadIndex < 0
      ? null
      : (items.slice(unreadIndex).find((item) => item.kind === "event")?.event.seq ?? null);
  return (
    <>
      <div ref={tracker.area(() => lines)}>
        {prepared.map((entry, index) => {
          const { item } = entry;
          const unread = index === unreadIndex;
          const seq = item.kind === "event" ? item.event.seq : null;
          return (
            <div
              key={itemKey(item)}
              ref={
                !unread && seq !== null && scrollTo === seq ? conversation.scrollOnce : undefined
              }
            >
              {unread ? (
                <div
                  ref={scrollTo === "unread" ? conversation.scrollOnce : undefined}
                  className="mx-4 my-2 border-t border-accent pt-1 text-center text-xs font-bold text-accent select-none"
                >
                  ここから未読
                </div>
              ) : null}
              {item.kind === "tools" ? (
                <ToolGroup
                  prepared={entry}
                  quoting={quoting}
                  id={store.id}
                  cwd={data.conversation.cwd}
                />
              ) : (
                <EventView
                  prepared={entry as EventPrepared}
                  quoting={quoting}
                  conversation={conversation}
                  now={now}
                  answered={answered}
                  firstUnread={item.event.seq === hintSeq}
                />
              )}
            </div>
          );
        })}
      </div>
      {store.reply ? (
        <div className="mx-4 my-2 border-l-2 border-doing pl-3">
          <p className="text-xs text-muted">AI · 書いています</p>
          <Markdown text={store.reply} />
        </div>
      ) : null}
      {data.pendingPermission ? (
        <div className="mx-4 my-2 flex flex-col gap-2 rounded-lg border border-line bg-surface p-3">
          <p className="text-[15px] font-bold">
            許可の確認: {data.pendingPermission.toolName}({data.pendingPermission.summary})
          </p>
          {(
            [
              ["allow", "許可する"],
              ["deny", "拒否する"],
            ] as const
          ).map(([decision, label]) => (
            <button
              key={decision}
              type="button"
              className="min-h-11 rounded border border-line px-3 text-left text-[15px]"
              onClick={() =>
                void conversation.run(() =>
                  conversation.services.actions.answerPermission(
                    store.id,
                    data.pendingPermission!.requestId,
                    decision,
                  ),
                )
              }
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}
      <ResumeRow conversation={conversation} />
      {queue.map((item) => (
        <div
          key={item.id}
          className="mx-4 my-2 flex items-start gap-2 rounded-lg border border-dashed border-line p-2"
        >
          <span className="shrink-0 rounded bg-raised px-1 text-xs text-muted">
            届いていない指示
          </span>
          <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[15px]">{item.text}</p>
          <button
            type="button"
            className="h-11 shrink-0 px-2 text-[13px] text-accent"
            onClick={() =>
              void conversation.run(() =>
                conversation.services.actions.deleteQueue(store.id, item.id),
              )
            }
          >
            取り消す
          </button>
        </div>
      ))}
      <div
        ref={(element) => {
          if (opening.tail) conversation.scrollOnce(element);
          conversation.followTail(element);
        }}
      />
    </>
  );
}

export type ClosingRow = { name: string; value: string };

const counted = (count: number, first: string | undefined) =>
  `${count} 件${first === undefined ? "" : ` (${first}${count > 1 ? ` ほか ${count - 1} 件` : ""})`}`;
const unchecked = (error: string) => `確かめられませんでした (${error})`;

export function closingRows(summary: ClosingSummary, runState: string): ClosingRow[] {
  const rows: ClosingRow[] = [];
  const { remaining } = summary;
  if (summary.working)
    rows.push({
      name: "AI の作業",
      value:
        runState === "working"
          ? "作業中です。閉じると止めます"
          : "判断を待っています。閉じると止めます",
    });
  const uncommitted = summary.git ? remaining.uncommitted : undefined;
  if (uncommitted && !uncommitted.ok)
    rows.push({ name: "未コミットの変更", value: unchecked(uncommitted.error) });
  else if (uncommitted && uncommitted.items.length > 0)
    rows.push({
      name: "未コミットの変更",
      value: counted(uncommitted.items.length + (uncommitted.more ?? 0), uncommitted.items[0]),
    });
  const unpushed = summary.git ? remaining.unpushed : undefined;
  if (unpushed && !unpushed.ok)
    rows.push({ name: "未 push のコミット", value: unchecked(unpushed.error) });
  else if (unpushed && unpushed.count > 0)
    rows.push({
      name: "未 push のコミット",
      value: `${unpushed.count} 件${unpushed.upstream ? "" : " (上流のブランチなし)"}`,
    });
  const { questions, instructions } = remaining.stock;
  if (questions + instructions > 0)
    rows.push({
      name: "未送信のストック",
      value: [
        questions ? `質問 ${questions} 件` : null,
        instructions ? `指示 ${instructions} 件` : null,
      ]
        .filter(Boolean)
        .join("、"),
    });
  const threads = remaining.runningThreads;
  if (threads.length > 0)
    rows.push({
      name: "動いているスレッド",
      value: `${counted(threads.length, threads[0].title)}。閉じると止めます`,
    });
  return rows;
}

const closedMessage = "会話を閉じました。検索から開き直せます";

function ConversationView({
  conversation,
  opening,
  navigation,
  title,
  parent,
}: {
  conversation: PhoneConversation;
  opening: Opening;
  navigation: PhoneNavigation;
  title: (data: NonNullable<ConversationStore["state"]["data"]>) => string;
  parent: string | null;
}) {
  const { store, services } = conversation;
  const sheet = useSyncExternalStore(navigation.subscribe, navigation.sheet);
  const [closing, setClosing] = useState<ClosingRow[]>([]);
  const [busy, setBusy] = useState(false);
  const notify = (text: string) => conversation.notify(text);
  const { session, host, tracker } = usePhoneStock(store.id, services, notify, navigation);
  const stock = session!;
  const connected = useSyncExternalStore(
    services.connection.subscribe,
    services.connection.snapshot,
  );
  const windows = useSyncExternalStore(services.windows.subscribe, services.windows.snapshot);
  const data = store.state.data!;
  const heading = title(data);
  const working = store.working();
  const proposal = parent ? completedProposal(store.events)?.text : undefined;
  const act = async (operation: () => Promise<void>) => {
    setBusy(true);
    try {
      await operation();
    } catch (error) {
      notify(reason(error));
    } finally {
      setBusy(false);
    }
  };
  const close = (stop: boolean) =>
    act(async () => {
      await services.lifecycle.close(store.id, stop);
      services.flash(closedMessage);
      navigation.home();
    });
  const conclude = () =>
    act(async () => {
      try {
        const rows = closingRows(
          await services.lifecycle.closingSummary(store.id),
          data.conversation.runState,
        );
        if (rows.length === 0) {
          await services.lifecycle.close(store.id, false);
          services.flash(closedMessage);
          navigation.home();
          return;
        }
        setClosing(rows);
        navigation.openSheet("close");
      } catch (error) {
        navigation.closeSheet();
        throw error;
      }
    });
  const leaveThread = (operation: () => Promise<unknown>, message: string | null) =>
    act(async () => {
      await operation();
      if (message) services.flash(message);
      navigation.back();
    });
  const more = parent
    ? [
        {
          label: "確定事項の案を求める",
          press: () =>
            void act(async () => {
              navigation.closeSheet();
              await services.stock.api.propose(store.id);
              await store.refresh();
            }),
        },
        ...(proposal
          ? [
              {
                label: "案をストックに入れて終える",
                press: () =>
                  void leaveThread(() => services.stock.api.finish(store.id, proposal), null),
              },
            ]
          : []),
        {
          label: "閉じるだけ",
          press: () =>
            void leaveThread(
              () => services.stock.api.close(store.id),
              "スレッドを閉じました。元の箇所の印から開けます",
            ),
        },
        { label: "状況", press: () => navigation.openSheet("status") },
      ]
    : [
        {
          label: "タイムライン",
          press: () =>
            navigation.openOverlay({
              kind: "timeline",
              target: { kind: "conversation", id: store.id },
            }),
        },
        {
          label: "ファイル",
          press: () => navigation.open(`/conversations/${encodeURIComponent(store.id)}/files`),
        },
        { label: `ストック (${stockCount(stock)} 件)`, press: () => navigation.openSheet("stock") },
        {
          label: `スレッド (${openThreads(stock).length} 件)`,
          press: () => navigation.openSheet("threads"),
        },
        { label: "状況", press: () => navigation.openSheet("status") },
        ...(data.conversation.kind === "chat"
          ? [
              {
                label: "会話を締めくくる",
                press: () => {
                  if (!busy) void conclude();
                },
              },
            ]
          : []),
      ];
  return (
    <>
      <TopBar
        title={heading}
        onBack={navigation.back}
        actions={
          <>
            {working ? (
              <button
                type="button"
                className="h-11 min-w-11 px-2 text-[15px] font-bold text-wait"
                onClick={() => conversation.undo.dispatch({ type: "request", operation: "stop" })}
              >
                止める
              </button>
            ) : null}
            <button
              type="button"
              aria-label="この会話"
              className="h-11 min-w-11 text-xl"
              onClick={() => navigation.openSheet("more")}
            >
              …
            </button>
          </>
        }
      />
      <QuestionBand conversation={conversation} stocked={stockCount(stock)} />
      <main
        className="flex-1 overflow-y-auto"
        onScroll={(event) => conversation.scrolledBy(event.currentTarget)}
        onClick={tracker.clearOnTap}
      >
        <Timeline conversation={conversation} opening={opening} stock={stock} tracker={tracker} />
      </main>
      {conversation.message ? (
        <p role="alert" className="shrink-0 bg-ink px-4 py-2 text-[13px] text-surface">
          {conversation.message}
        </p>
      ) : null}
      <ConversationStatus conversation={conversation} connected={connected} />
      <UndoBar controller={conversation.undo} />
      <SelectionBar
        tracker={tracker}
        onCompose={parent ? null : (kind, quote) => stock.compose(kind, heading, quote)}
      />
      <Composer conversation={conversation} navigation={navigation} />
      <StockPromptSheet host={host} onStocked={tracker.clear} />
      {sheet === "more" ? (
        <Sheet title={parent ? "このスレッド" : "この会話"} onClose={navigation.closeSheet}>
          {more.map((item) => (
            <SheetButton key={item.label} label={item.label} onPress={item.press} />
          ))}
        </Sheet>
      ) : null}
      {sheet === "status" ? (
        <StatusSheet
          elements={statusLineElements({
            conversation: data.statusLine ?? null,
            windows,
            now: services.env.now(),
          })}
          onClose={navigation.closeSheet}
        />
      ) : null}
      {sheet === "stock" ? (
        <StockSheet
          session={stock}
          title={heading}
          notify={notify}
          onClose={navigation.closeSheet}
        />
      ) : null}
      {sheet === "threads" ? (
        <ThreadSheet
          session={stock}
          latestAnswer={async (id) => {
            const thread = services.store(id);
            await thread.load();
            const answer = thread.events.findLast((event) => event.type === "assistant_text");
            return answer?.type === "assistant_text" ? answer.payload.text.split("\n", 1)[0] : null;
          }}
          onClose={navigation.closeSheet}
          onOpen={(thread) =>
            navigation.open(
              `/conversations/${encodeURIComponent(store.id)}?thread=${encodeURIComponent(thread.id)}`,
            )
          }
        />
      ) : null}
      {sheet === "close" ? (
        <Sheet title="会話を閉じますか?" closeLabel="やめる" onClose={navigation.closeSheet}>
          <div className="flex flex-col gap-1 px-4 py-2 text-[14px]">
            <p>残っているものがあります。</p>
            <ul aria-label="残っているもの">
              {closing.map((row) => (
                <li key={row.name} className="flex justify-between gap-2">
                  <span className="text-muted">{row.name}</span>
                  <span className="text-right">{row.value}</span>
                </li>
              ))}
            </ul>
            <p className="pt-2 text-xs text-muted">
              閉じても、会話の内容と未送信のストックは残ります。
            </p>
            <button
              type="button"
              disabled={busy}
              className="h-12 rounded bg-accent font-bold text-surface disabled:opacity-50"
              onClick={() => void close(working)}
            >
              {working ? "AI を止めて、この会話を閉じる" : "この会話を閉じる"}
            </button>
          </div>
        </Sheet>
      ) : null}
    </>
  );
}

const conversationTitle = (data: NonNullable<ConversationStore["state"]["data"]>) =>
  data.conversation.title;

export function ConversationScreen({
  id,
  tail,
  services,
  navigation,
  title = conversationTitle,
  parent = null,
}: {
  id: string;
  tail: boolean;
  services: PhoneConversationServices;
  navigation: PhoneNavigation;
  title?: (data: NonNullable<ConversationStore["state"]["data"]>) => string;
  parent?: string | null;
}) {
  const [conversation] = useState(() => new PhoneConversation(services.store(id), services));
  useSyncExternalStore(conversation.subscribe, conversation.snapshot);
  const {
    data: opening,
    error,
    mutate,
  } = useSWR(["phone-conversation", id, conversation.nonce], () => conversation.load(tail), {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
  });
  if (error && !opening)
    return (
      <>
        <TopBar title="会話" onBack={navigation.back} />
        <ScreenMessage
          message={
            error instanceof ConversationApiError && error.code === "not_found"
              ? notFoundMessage
              : reason(error)
          }
          navigation={navigation}
          onReload={() => void mutate()}
        />
      </>
    );
  if (!opening || !conversation.store.state.data)
    return (
      <>
        <TopBar title="会話" onBack={navigation.back} />
        <p role="status" className="flex-1 p-4 text-[13px] text-muted">
          読み込んでいます
        </p>
      </>
    );
  return (
    <ConversationView
      conversation={conversation}
      opening={opening}
      navigation={navigation}
      title={title}
      parent={parent}
    />
  );
}

export const threadTitle = (data: NonNullable<ConversationStore["state"]["data"]>) =>
  `スレッド: ${data.conversation.title.split("\n")[0]}`;
