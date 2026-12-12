import { foldOpen, retainFolds, setFold, type FoldStates } from "../../lib/files/markdown-fold";
import { endsPartialReply } from "../../../shared/events";
import { messageRetractionWindowMs } from "../../../shared/conversation/api";
import { staleProviderMessage } from "../../../shared/conversation/provider-switch";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { providerNames } from "../../../shared/provider";
import { ConversationSettings } from "../../components/conversation/ConversationSettings";
import useSWR from "swr";
import { publicAnswers } from "../../../shared/conversation/answers";
import type { Answers } from "../../../shared/events";
import { formatElapsed } from "../../../shared/inbox/elapsed";
import { isSubagentRecord, recordOwners } from "../../../shared/conversation/subagents";
import type { MotionPreference } from "../../components/working-line";
import type { ConversationActions } from "../../lib/conversation/actions";
import { ConversationApiError } from "../../lib/conversation/api";
import { matchSkills } from "../../lib/conversation/completion-sources";
import type {
  ConversationEnvironment,
  ConversationStore,
  QuestionEvent,
  MessageAttempt,
} from "../../lib/conversation/conversation-store";
import { DraftSync } from "../../lib/conversation/draft-sync";
import {
  askedLines,
  askedTexts,
  conversationImageUrl,
  eventLines,
  retiredPermissionRequests,
  retiredPermissionText,
  stoppedText,
  type ConversationLine,
} from "../../lib/conversation/lines";
import type { Commands, ConversationApi, Event, Snapshot } from "../../lib/conversation/types";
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
import type { StatusLineSource, StatusLineValues } from "../../lib/status-line/use-status-line";
import type { LifecycleApi } from "../../lib/lifecycle/api";
import { remainingRows, type RemainingRow } from "../../lib/lifecycle/remaining-rows";
import { stockMarks, type StockMark } from "../../lib/stock/marks";
import { completedProposal } from "../../lib/stock/proposal";
import type { StockSession } from "../../lib/stock/session";
import { AttachedImages, ImageStrip, useViewerScope } from "../images";
import { Markdown, MarkdownContent, useMarkdownDocument, type OpenImages } from "../Markdown";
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
  windows: Pick<StatusLineSource, "subscribe"> & {
    snapshot(this: void): Pick<StatusLineValues, "usage" | "now">;
  };
  motion: MotionPreference;
  flash: (text: string) => void;
  stock: PhoneStockServices;
  selection: PhoneSelection;
  lifecycle: Pick<LifecycleApi, "closingSummary" | "close">;
};
type Opening = ReturnType<typeof openPosition>;
type Item = { kind: "event"; event: Event; asked?: string[] } | { kind: "tools"; events: Event[] };
type Prepared = { item: Item; lines: ConversationLine[]; indexes: (number | undefined)[] };
type EventPrepared = Prepared & { item: Extract<Item, { kind: "event" }> };
type Quoting = {
  marks: ReadonlyMap<number, StockMark>;
  expanded: ReadonlySet<string>;
  toggle: (key: string) => void;
};
type Reply = {
  attempt?: MessageAttempt;
  delivery: Promise<{ queued: boolean } | undefined>;
  providerRevision: number;
  retried: boolean;
  accepted?: {
    seq?: number;
    retractable?: boolean;
    responseDate?: number;
    responseReceivedAt: number;
  };
  targetSeq?: number;
};

const toolTypes = new Set(["tool_use", "tool_result", "permission_decision"]);
const messageMs = 3000;
const retractPending = "送った発言を取り消しています。入力欄は、取り消しの結果が出てから使えます";
const reason = (error: unknown) => (error instanceof Error ? error.message : "操作に失敗しました");
const skillsTimeoutMs = 30_000;
const skillsRetryMs = 1_000;
const firstInstructionHint =
  "指示を書いて送ると、AI が作業を始めます。入力欄の左の + で、画像とスキルを添えられます。";

type SkillList = { commands: Commands["commands"] | null; failure: string | null };

class PhoneSkills {
  private list: SkillList = { commands: null, failure: null };
  private request = 0;
  private cancelRetry: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly id: string;
  private readonly api: Pick<ConversationApi, "commands">;
  private readonly clock: Pick<ConversationEnvironment, "now" | "schedule">;
  constructor(
    id: string,
    api: Pick<ConversationApi, "commands">,
    clock: Pick<ConversationEnvironment, "now" | "schedule">,
  ) {
    this.id = id;
    this.api = api;
    this.clock = clock;
  }
  snapshot = (): SkillList => this.list;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.load();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  };
  providerChanged(): void {
    this.stop();
    this.settle({ commands: null, failure: null });
    if (this.listeners.size > 0) this.load();
  }
  private stop(): void {
    this.request += 1;
    this.cancelRetry?.();
    this.cancelRetry = null;
  }
  private settle(list: SkillList): void {
    this.list = list;
    this.listeners.forEach((listener) => listener());
  }
  private load(): void {
    this.stop();
    const request = this.request;
    const started = this.clock.now();
    this.list = { ...this.list, failure: null };
    const ask = () => {
      this.api.commands(this.id).then(
        (response) => {
          if (request !== this.request) return;
          if (!response.loading) this.settle({ commands: response.commands, failure: null });
          else if (this.clock.now() - started >= skillsTimeoutMs)
            this.settle({
              ...this.list,
              failure: "スキルの一覧を読み込めませんでした: 30 秒たっても届きませんでした",
            });
          else this.cancelRetry = this.clock.schedule(ask, skillsRetryMs);
        },
        (error: unknown) => {
          if (request !== this.request) return;
          this.settle({ ...this.list, failure: reason(error) });
        },
      );
    };
    ask();
  }
}

class PhoneConversation {
  readonly undo: UndoController;
  readonly skills: PhoneSkills;
  readonly nonce: string;
  loaded = false;
  message: string | null = null;
  unsent: string | null = null;
  imagesLost = false;
  uploading = 0;
  sending = false;
  sendingNow = false;
  retracting = false;
  resuming = false;
  private messageAttempt: MessageAttempt | null = null;
  private reply: Reply | null = null;
  private queueDelivery: Promise<{ queued: boolean }> | null = null;
  private readonly uploads = new Set<Promise<void>>();
  private seenSeq = 0;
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
    this.skills = new PhoneSkills(store.id, services.api, env);
    this.undo = new UndoController(
      {
        send: {
          stop: async () => {
            await actions.stop(store.id);
            void store.refresh().catch(() => {});
          },
          reply: () => this.reply?.delivery ?? this.queueDelivery ?? Promise.resolve(undefined),
        },
        undo: {
          resume: async () => {
            this.resuming = true;
            this.changed();
            try {
              await actions.resume(store.id);
            } finally {
              this.resuming = false;
              this.changed();
            }
            void store.refresh().catch(() => {});
          },
          retract: async () => {
            const reply = this.reply;
            if (!reply?.attempt) return;
            const { targetSeq } = reply;
            this.retracting = true;
            this.changed();
            try {
              while (this.uploads.size) await Promise.allSettled(this.uploads);
              this.cancelSave?.();
              if (!(await this.saveDraft())) throw new Error("書きかけを保存できませんでした");
              const { draft } = await actions.retract(store.id, reply.attempt.clientId, targetSeq);
              this.store.draft = new DraftSync(env.clientId, draft);
            } finally {
              this.retracting = false;
              this.changed();
            }
            this.store.emit();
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
      this.dispatchUpdates();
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
      shownEvents(this.store.events, this.store.id, this.store.state.data!),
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
    const saved =
      entry.reason === staleProviderMessage &&
      server?.updatedAt === entry.editedAt &&
      server.text === entry.text;
    if (!saved) this.store.draft.edit({ text: entry.text, images: [] }, this.services.env.now());
    this.unsent = entry.reason;
    this.imagesLost = entry.images && (!saved || server.images.length === 0);
  }
  private restoreUnsentAnswers(): void {
    const unsent = this.services.unsent.get(this.store.id);
    const entry = unsent?.answers;
    if (!entry) return;
    const question = this.store.question;
    if (question?.seq !== entry.questionSeq) {
      this.services.unsent.keepAnswers(this.store.id, null);
      return;
    }
    const answers = publicAnswers(entry.answers, question.payload.secret);
    const hasAnswers = Object.keys(answers).length > 0;
    if (Object.keys(answers).length !== Object.keys(entry.answers).length)
      this.services.unsent.save(this.store.id, {
        ...unsent,
        answers: hasAnswers ? { ...entry, answers } : null,
      });
    if (!hasAnswers) return;
    const server = this.store.pendingAnswers();
    for (const index of question.payload.secret ?? []) {
      const answer = server[String(index)];
      if (answer) answers[String(index)] = answer;
    }
    this.localAnswers = { seq: entry.questionSeq, answers };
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
    if (this.retracting) return this.notify(retractPending);
    const draft = this.store.draft;
    draft.edit({ ...draft.content(), text }, this.services.env.now());
    this.messageAttempt = null;
    if (text === "" && draft.content().images.length === 0) {
      this.unsent = null;
      this.imagesLost = false;
    }
    this.store.emit();
    this.cancelSave?.();
    this.cancelSave = this.services.env.schedule(() => void this.saveDraft(), 500);
  }
  private addImage(id: string): void {
    const draft = this.store.draft;
    draft.edit(
      { ...draft.content(), images: [...draft.content().images, id] },
      this.services.env.now(),
    );
    this.messageAttempt = null;
    this.store.emit();
    void this.saveDraft();
  }
  removeImage(id: string): void {
    if (this.retracting) return this.notify(retractPending);
    const draft = this.store.draft;
    const content = {
      ...draft.content(),
      images: draft.content().images.filter((image) => image !== id),
    };
    draft.edit(content, this.services.env.now());
    this.messageAttempt = null;
    if (content.text === "" && content.images.length === 0) {
      this.unsent = null;
      this.imagesLost = false;
    }
    this.store.emit();
    this.cancelSave?.();
    void this.saveDraft();
  }
  async upload(files: File[]): Promise<void> {
    if (this.retracting) return this.notify(retractPending);
    const upload = this.uploadSelected(files);
    this.uploads.add(upload);
    try {
      await upload;
    } finally {
      this.uploads.delete(upload);
    }
  }
  private async uploadSelected(files: File[]): Promise<void> {
    this.uploading += files.length;
    this.changed();
    for (const file of files)
      try {
        const { image } = await this.services.api.upload(this.store.id, file);
        this.uploading -= 1;
        this.addImage(image.id);
      } catch (error) {
        this.uploading -= 1;
        this.notify(reason(error));
      }
  }
  async deleteQueue(itemId: string): Promise<void> {
    if (this.retracting) return this.notify(retractPending);
    await this.run(() => this.services.actions.deleteQueue(this.store.id, itemId));
  }
  private async saveDraft(): Promise<boolean> {
    this.cancelSave = null;
    const draft = this.store.draft;
    const { text, images, editedAt } = draft.request();
    const version = draft.version();
    const current = () => draft === this.store.draft && draft.version() === version;
    try {
      const saved = await this.store.saveDraft();
      if (saved && current()) {
        const restored =
          this.unsent === staleProviderMessage && draft.receipt()?.updatedAt === editedAt;
        this.services.unsent.keepText(
          this.store.id,
          this.unsent === null
            ? { text: "", reason: null, images: false }
            : {
                text,
                reason: this.unsent,
                images: (!restored && images.length > 0) || this.imagesLost,
              },
          editedAt,
        );
      }
      return true;
    } catch {
      if (current() && draft.request().editedAt === editedAt)
        this.services.unsent.keepText(
          this.store.id,
          { text, reason: this.unsent, images: images.length > 0 || this.imagesLost },
          this.unsent === staleProviderMessage ? editedAt : undefined,
        );
      return false;
    }
  }
  private dispatchUpdates(): void {
    for (const event of this.store.events) {
      if (event.seq <= this.seenSeq) continue;
      this.seenSeq = event.seq;
      if (event.type === "provider_changed") {
        this.skills.providerChanged();
        if (this.localAnswers && this.localAnswers.seq < event.seq) {
          this.localAnswers = null;
          this.cancelAnswerSave?.();
          this.cancelAnswerSave = null;
        }
        const saved = this.services.unsent.get(this.store.id)?.answers;
        if (saved && saved.questionSeq < event.seq)
          this.services.unsent.keepAnswers(this.store.id, null);
      }
    }
    this.updateReplyUndo();
  }
  private updateReplyUndo(received = false): void {
    const state = this.undo.snapshot().state;
    const reply = this.reply;
    if (state.kind !== "accepting" || state.operation !== "reply" || !reply?.attempt) return;
    const accepted = reply.accepted;
    if (!accepted && reply.retried) return;
    const status = this.store.retractionState({
      ...reply.attempt,
      providerRevision: reply.providerRevision,
      retried: reply.retried,
      acceptedSeq: accepted?.seq,
      responseDate: accepted?.responseDate,
      responseReceivedAt: accepted?.responseReceivedAt,
      beforeRecord:
        accepted?.retractable ??
        (accepted && (!reply.retried || accepted.seq !== undefined) ? true : undefined),
    });
    if (
      status.kind === "closed" ||
      (status.kind === "pending" && status.retractForMs === undefined && state.acknowledged)
    ) {
      this.undo.dispatch({ type: "update", firstRecord: true });
    } else if (status.kind === "open" && accepted) {
      const previous = reply.targetSeq;
      if (accepted.seq !== undefined || reply.retried) reply.targetSeq = status.seq;
      if (state.acknowledged && previous === reply.targetSeq) return;
      this.undo.dispatch({
        type: "response",
        operation: "reply",
        queued: false,
        remainingMs: status.retractForMs ?? (reply.retried ? messageRetractionWindowMs : undefined),
      });
    } else if (received || state.acknowledged) {
      reply.targetSeq = undefined;
      if (!reply.retried) return;
      this.undo.dispatch({
        type: "response",
        operation: "reply",
        queued: false,
        pendingRecord: true,
        remainingMs: status.retractForMs ?? messageRetractionWindowMs,
      });
    }
  }
  private undoableReply(retried: boolean): boolean {
    const data = this.store.state.data;
    return (
      data !== null &&
      (data.conversation.kind === "chat" || data.conversation.kind === "thread") &&
      (retried ||
        (!this.store.working() && data.queue.length === 0 && data.backgroundWait === null))
    );
  }
  async send(): Promise<void> {
    if (this.retracting) return this.notify(retractPending);
    const content = this.store.draft.content();
    if (!content.text.trim() && !content.images.length) return;
    this.queueDelivery = null;
    const reply: Reply = {
      delivery: Promise.resolve(undefined),
      providerRevision: this.store.expectedProviderRevision ?? 0,
      retried: this.messageAttempt !== null,
    };
    reply.delivery = this.deliver(content, reply);
    this.reply = reply;
    this.undo.dispatch({
      type: "request",
      operation: "reply",
      undoable: this.undoableReply(reply.retried),
      awaitReceipt: reply.retried,
    });
    this.updateReplyUndo();
    await reply.delivery.catch(() => {});
  }
  async sendQueueNow(): Promise<void> {
    const delivery = this.deliverQueue();
    this.reply = null;
    this.queueDelivery = delivery;
    this.undo.dispatch({ type: "request", operation: "reply", undoable: false });
    await delivery.catch(() => {});
  }
  private async deliverQueue(): Promise<{ queued: boolean }> {
    this.sendingNow = true;
    this.changed();
    try {
      const { result } = await this.services.actions.send(
        this.store.id,
        { text: "", images: [] },
        {
          interrupt: true,
          clientMessageId: this.services.env.id(),
          expectedProviderRevision: this.store.expectedProviderRevision,
        },
      );
      void this.store.refresh().catch(() => {});
      return { queued: result === "queued" };
    } catch (error) {
      await this.store.syncProviderOnConflict(error);
      throw error;
    } finally {
      this.sendingNow = false;
      this.changed();
    }
  }
  private async deliver(
    content: ReturnType<ConversationStore["draft"]["content"]>,
    reply: Reply,
  ): Promise<{ queued: boolean } | undefined> {
    this.cancelSave?.();
    this.cancelSave = null;
    this.sending = true;
    this.following = true;
    this.changed();
    const draft = this.store.draft;
    const version = draft.version();
    try {
      if (!this.services.connection.snapshot()) throw new Error("サーバーにつながりません");
      this.messageAttempt ??= this.store.startMessageAttempt();
      const attempt = this.messageAttempt;
      reply.attempt = attempt;
      const result = await this.services.actions.send(this.store.id, content, {
        interrupt: false,
        clientMessageId: attempt.clientId,
        expectedProviderRevision: this.store.expectedProviderRevision,
      });
      if (this.reply === reply && result.result === "delivered") {
        reply.accepted = {
          seq: result.deliveredSeq,
          retractable: result.retractable,
          responseDate: result.responseDate,
          responseReceivedAt: this.store.retractionTime(),
        };
        this.updateReplyUndo(true);
      }
      if (this.messageAttempt === attempt) this.messageAttempt = null;
      this.unsent = null;
      this.imagesLost = false;
      if (this.store.draft === draft && draft.version() === version) {
        this.store.draft = new DraftSync(this.services.env.clientId, null);
        this.services.unsent.keepText(this.store.id, { text: "", reason: null, images: false });
      } else {
        if (this.store.draft === draft && draft.content().text === content.text)
          draft.edit(
            {
              text: "",
              images: draft.content().images.filter((id) => !content.images.includes(id)),
            },
            this.services.env.now(),
          );
        await this.saveDraft();
      }
      void this.store.refresh().catch(() => {});
      if (this.reply !== reply) return;
      if (result.result === "queued") return { queued: true };
    } catch (error) {
      const providerConflict = await this.store.syncProviderOnConflict(error);
      this.unsent = reason(error);
      const current = this.store.draft.request();
      this.services.unsent.keepText(
        this.store.id,
        {
          text: current.text,
          reason: this.unsent,
          images: current.images.length > 0 || this.imagesLost,
        },
        providerConflict ? current.editedAt : undefined,
      );
      if (providerConflict) void this.saveDraft();
      throw error;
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
        const question = this.store.question;
        const answers =
          question?.seq === latest.seq
            ? publicAnswers(latest.answers, question.payload.secret)
            : {};
        this.services.unsent.keepAnswers(
          this.store.id,
          Object.keys(answers).length ? { questionSeq: latest.seq, answers } : null,
        );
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
          {/* 浮かせると、折り返した質問文が枠線の上に重ならず、枠の内側に入る */}
          <legend className="float-left w-full text-[15px] font-bold">
            Q{index + 1}. {item.question}
          </legend>
          <div className="clear-both flex flex-col gap-2 pt-2">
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
                  {/推奨|recommended/i.test(option.description ?? "") &&
                  !/推奨|recommended/i.test(option.label) ? (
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
            className="button-content min-h-11 rounded bg-accent px-3 text-[15px] font-bold text-surface disabled:opacity-50"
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

function Separator({
  text,
  children,
  eventType,
}: {
  text: string;
  children?: ReactNode;
  eventType?: Event["type"];
}) {
  return (
    <div
      data-event-type={eventType}
      className="flex flex-col items-center gap-1 px-4 py-2 text-center text-xs text-muted"
    >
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
  if (item.asked) return askedLines(event.seq, item.asked);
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

function toolImages(events: readonly Event[], id: string) {
  const results = events.flatMap((event) => (event.type === "tool_result" ? [event.payload] : []));
  const saved = results.flatMap((result) => result.images ?? []);
  return {
    images: saved.map((image, index) => ({
      url: conversationImageUrl(id, image.id),
      alt: `画像 ${index + 1} / ${saved.length}`,
    })),
    omitted: results.reduce((sum, result) => sum + (result.omitted_images ?? 0), 0),
  };
}

function ToolGroup({
  prepared: { item, lines, indexes },
  quoting,
  id,
  cwd,
  onOpenImages,
}: {
  prepared: Prepared;
  quoting: Quoting;
  id: string;
  cwd: string;
  onOpenImages: OpenImages;
}) {
  if (item.kind !== "tools") return null;
  const open = quoting.expanded.has(itemKey(item));
  const uses = item.events.filter((event) => event.type === "tool_use");
  const first = uses[0] ? (eventLines(uses[0], id, cwd)[0]?.text ?? "") : "";
  const label = `${first || "● ツールの結果"}${uses.length > 1 ? ` ほか ${uses.length - 1} 件` : ""}`;
  const { images, omitted } = toolImages(item.events, id);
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
      {images.length ? (
        <ImageStrip images={images} numbered onOpen={(index) => onOpenImages(images, index)} />
      ) : null}
      {omitted ? (
        <p className="text-[13px] text-muted select-none">
          画像 {omitted} 件は保存できなかったため表示できません
        </p>
      ) : null}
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
        <div className="w-max min-w-full">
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
    </div>
  );
}

function askedQuestions(events: readonly Event[]) {
  const uses = new Map<string, Extract<Event, { type: "tool_use" }>>();
  const asked = new Map<number, string[]>();
  const answered = new Set<number>();
  for (const event of events) {
    if (event.type === "tool_use") uses.set(event.payload.tool_use_id, event);
    if (event.type !== "tool_result") continue;
    const use = uses.get(event.payload.tool_use_id);
    const texts = use ? askedTexts(use, event.payload) : null;
    if (!use || !texts) continue;
    asked.set(use.seq, texts);
    answered.add(event.seq);
  }
  return { asked, answered };
}

function shownEvents(events: readonly Event[], id: string, data: Snapshot): Event[] {
  const owners = recordOwners(events);
  const { cwd } = data.conversation;
  const { answered } = askedQuestions(events);
  const retired = retiredPermissionRequests(events);
  return events.filter(
    (event) =>
      !isSubagentRecord(event, owners.get(event.seq) ?? null) &&
      !answered.has(event.seq) &&
      (event.type === "question" ||
        event.type === "diff" ||
        (event.type === "permission_request" &&
          (event.seq === data.pendingPermission?.seq || retired.has(event.seq))) ||
        eventLines(event, id, cwd).length > 0),
  );
}

function eventItems(events: readonly Event[]): Item[] {
  const owners = recordOwners(events);
  const { asked, answered } = askedQuestions(events);
  const items: Item[] = [];
  for (const event of events) {
    if (isSubagentRecord(event, owners.get(event.seq) ?? null) || answered.has(event.seq)) continue;
    const last = items.at(-1);
    const texts = asked.get(event.seq);
    if (texts) items.push({ kind: "event", event, asked: texts });
    else if (toolTypes.has(event.type)) {
      if (last?.kind === "tools") last.events.push(event);
      else items.push({ kind: "tools", events: [event] });
    } else items.push({ kind: "event", event });
  }
  return items;
}

function EventView({
  initialFolds,
  prepared,
  quoting,
  conversation,
  now,
  answered,
  retiredPermissions,
  firstUnread,
  onOpenImages,
}: {
  initialFolds?: FoldStates;
  prepared: EventPrepared;
  quoting: Quoting;
  conversation: PhoneConversation;
  now: () => number;
  answered: Map<string, Answers>;
  retiredPermissions: ReadonlySet<number>;
  firstUnread: boolean;
  onOpenImages: OpenImages;
}) {
  const event = prepared.item.event;
  const store = conversation.store;
  const { id } = store;
  const cwd = store.state.data?.conversation.cwd ?? "";
  const bodyIndex = (line: number) => prepared.indexes[line + 1];
  if (prepared.item.asked)
    return (
      <AskedQuestions
        prepared={prepared}
        id={id}
        texts={prepared.item.asked}
        quoting={quoting}
        now={now}
        onOpenImages={onOpenImages}
      />
    );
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
          initialFolds={initialFolds}
          text={event.payload.text}
          imageConversation={id}
          onOpenImages={onOpenImages}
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
  if (event.type === "permission_request" && retiredPermissions.has(event.seq))
    return <Separator text={retiredPermissionText(event)} />;
  if (event.type === "diff") return <DiffBlock prepared={prepared} quoting={quoting} />;
  const lines = eventLines(event, id, cwd);
  if (lines.length === 0) return null;
  if (lines[0].kind === "separator")
    return <Separator text={lines[0].text} eventType={event.type} />;
  if (lines[0].kind === "speaker") {
    const body = lines.slice(1);
    const images = body.flatMap((line) => (line.image ? [line.image] : []));
    const text = body.filter((line) => !line.image);
    return (
      <div id={`event-${event.seq}`} className="flex flex-col items-end px-4 py-2">
        <Speaker who="あなた" at={event.createdAt} now={now} />
        {text.length ? (
          <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-lg bg-sel px-3 py-2 text-[15px]">
            {text.map((line) => line.text).join("\n")}
          </p>
        ) : null}
        {images.length ? (
          <ImageStrip
            images={images}
            numbered
            right
            onOpen={(index) => onOpenImages(images, index)}
          />
        ) : null}
      </div>
    );
  }
  return <Separator text={lines.map((line) => line.text).join(" ")} />;
}

function AskedQuestions({
  prepared,
  id,
  texts,
  quoting,
  now,
  onOpenImages,
}: {
  prepared: EventPrepared;
  id: string;
  texts: readonly string[];
  quoting: Quoting;
  now: () => number;
  onOpenImages: OpenImages;
}) {
  const { event } = prepared.item;
  const starts = texts.map((_, index) =>
    texts.slice(0, index).reduce((sum, text) => sum + text.split("\n").length + 1, 0),
  );
  return (
    <div id={`event-${event.seq}`} className="mx-4 my-2 border-l-2 border-line pl-3">
      <Speaker who="AI" at={event.createdAt} now={now} />
      {texts.map((text, index) => (
        <div key={index} id={`event-${event.seq}-${index}`}>
          <Markdown
            text={text}
            imageConversation={id}
            onOpenImages={onOpenImages}
            quoteLine={(line) => prepared.indexes[starts[index] + line]}
            markOf={(line) => quoteMark(quoting, prepared.indexes[starts[index] + line])}
          />
        </div>
      ))}
    </div>
  );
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
  fresh,
}: {
  conversation: PhoneConversation;
  navigation: PhoneNavigation;
  fresh: boolean;
}) {
  const store = conversation.store;
  const sheet = useSyncExternalStore(navigation.subscribe, navigation.sheet);
  const content = store.draft.content();
  const lines = content.text.split("\n").length;
  const attached = content.images.map((id, index) => ({
    url: conversationImageUrl(store.id, id),
    alt: `画像 ${index + 1} / ${content.images.length}`,
  }));
  const upload = async (files: FileList | null) => {
    navigation.closeSheet();
    await conversation.upload([...(files ?? [])]);
  };
  return (
    <div className="shrink-0 border-t border-line bg-surface p-2">
      <AttachedImages
        images={attached}
        uploading={conversation.uploading}
        disabled={conversation.retracting}
        onOpen={(index) => navigation.openViewer(attached, index)}
        onRemove={(index) => conversation.removeImage(content.images[index])}
      />
      <div className="flex items-end gap-1">
        <button
          type="button"
          aria-label="足す"
          disabled={conversation.retracting}
          className="button-content h-11 min-w-11 text-accent disabled:opacity-50"
          onClick={() => navigation.openSheet("add")}
        >
          <span aria-hidden="true" className="button-icon button-icon-add" />
        </button>
        <textarea
          ref={(element) => {
            if (element && navigation.takeInputFocus()) element.focus();
          }}
          aria-label="返事"
          placeholder={fresh ? "最初の指示を書く" : "返事を書く"}
          rows={Math.min(6, Math.max(1, lines))}
          value={content.text}
          disabled={conversation.retracting}
          className="min-h-11 flex-1 resize-none rounded border border-line px-2 py-2 text-base disabled:opacity-50"
          onChange={(event) => conversation.edit(event.target.value)}
        />
        <button
          type="button"
          disabled={conversation.sending || conversation.sendingNow || conversation.retracting}
          className="button-content h-11 rounded bg-accent px-3 text-[15px] font-bold text-surface disabled:opacity-50"
          onClick={() => void conversation.send()}
        >
          送る
        </button>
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
          <label className="block min-h-11 border-b border-line px-4 py-3 text-[15px] has-disabled:opacity-50">
            画像
            <input
              type="file"
              accept="image/*"
              multiple
              disabled={conversation.retracting}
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
  const { commands, failure } = useSyncExternalStore(
    conversation.skills.subscribe,
    conversation.skills.snapshot,
  );
  return (
    <Sheet title="スキル" onClose={onClose}>
      {failure !== null ? (
        <p className="px-4 py-3 text-[13px] text-wait">{failure}</p>
      ) : commands === null ? (
        <p className="px-4 py-3 text-[13px] text-muted">スキルを読み込んでいます…</p>
      ) : (
        matchSkills(commands, "").map((command) => (
          <SheetButton
            key={command.name}
            label={`/${command.name}`}
            disabled={conversation.retracting}
            onPress={() => {
              const text = conversation.store.draft.content().text;
              conversation.edit(`/${command.name} ${text}`);
              onClose();
            }}
          />
        ))
      )}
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
                const number = question.id.split(":").at(-1);
                (
                  document.getElementById(`event-${question.seq}-${number}`) ??
                  document.getElementById(`event-${question.seq}`)
                )?.scrollIntoView?.({ block: "start" });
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
  const { usage, now } = useSyncExternalStore(
    services.windows.subscribe,
    services.windows.snapshot,
  );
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
        conversationProvider: store.state.data?.conversation.provider,
        ...usage,
        now,
      })}
    />
  );
}

function Timeline({
  conversation,
  opening,
  stock,
  tracker,
  onOpenImages,
}: {
  conversation: PhoneConversation;
  opening: Opening;
  stock: StockSession;
  tracker: SelectionTracker;
  onOpenImages: OpenImages;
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
  const reply = useMarkdownDocument(store.reply);
  const after = store.events.findLast(endsPartialReply)?.seq ?? 0;
  const [partial, setPartial] = useState<{ after: number; states: FoldStates }>();
  const completed =
    partial && store.events.find((event) => event.seq > partial.after && endsPartialReply(event));
  const confirmed = completed?.type === "assistant_text" ? completed.seq : null;
  const retiredPermissions = retiredPermissionRequests(store.events);
  const permission = store.pendingPermission();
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
                  onOpenImages={onOpenImages}
                />
              ) : (
                <EventView
                  initialFolds={seq !== null && seq === confirmed ? partial?.states : undefined}
                  prepared={entry as EventPrepared}
                  quoting={quoting}
                  conversation={conversation}
                  now={now}
                  answered={answered}
                  retiredPermissions={retiredPermissions}
                  firstUnread={item.event.seq === hintSeq}
                  onOpenImages={onOpenImages}
                />
              )}
            </div>
          );
        })}
      </div>
      {store.reply ? (
        <div className="mx-4 my-2 border-l-2 border-doing pl-3">
          <p className="text-xs text-muted">AI · 書いています</p>
          <MarkdownContent
            key={after}
            document={reply}
            imageConversation={store.id}
            onOpenImages={onOpenImages}
            states={partial?.after === after ? partial.states : new Map()}
            toggle={(fold) =>
              setPartial((current) => {
                const states = retainFolds(
                  current?.after === after ? current.states : new Map(),
                  reply.folds,
                );
                return { after, states: setFold(states, fold, !foldOpen(states, fold)) };
              })
            }
          />
        </div>
      ) : null}
      {permission ? (
        <div className="mx-4 my-2 flex flex-col gap-2 rounded-lg border border-line bg-surface p-3">
          <p className="text-[15px] font-bold">
            許可の確認: {permission.toolName}({permission.summary})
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
                    permission.requestId,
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
          className="mx-4 my-2 flex flex-wrap items-start gap-2 rounded-lg border border-dashed border-line px-2 pt-2"
        >
          <span className="shrink-0 rounded bg-raised px-1 text-xs text-muted">
            届いていない指示
          </span>
          <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[15px]">{item.text}</p>
          <div className="flex basis-full justify-end gap-1">
            <button
              type="button"
              disabled={conversation.sendingNow || conversation.retracting || conversation.resuming}
              className="h-11 min-w-11 px-2 text-[13px] font-bold text-accent disabled:opacity-50"
              onClick={() => void conversation.sendQueueNow()}
            >
              {queue.length > 1 ? `${queue.length} 件を今すぐ送る` : "今すぐ送る"}
            </button>
            <button
              type="button"
              disabled={conversation.sendingNow || conversation.retracting}
              className="h-11 min-w-11 px-2 text-[13px] text-accent disabled:opacity-50"
              onClick={() => void conversation.deleteQueue(item.id)}
            >
              取り消す
            </button>
          </div>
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
  useViewerScope(navigation.closeViewer);
  const sheet = useSyncExternalStore(navigation.subscribe, navigation.sheet);
  const [closing, setClosing] = useState<RemainingRow[]>([]);
  const [busy, setBusy] = useState(false);
  const notify = (text: string) => conversation.notify(text);
  const { session, host, tracker } = usePhoneStock(store.id, services, notify, navigation, store);
  const stock = session!;
  const connected = useSyncExternalStore(
    services.connection.subscribe,
    services.connection.snapshot,
  );
  const { usage, now } = useSyncExternalStore(
    services.windows.subscribe,
    services.windows.snapshot,
  );
  const data = store.state.data!;
  const heading = title(data);
  const working = store.working();
  const fresh =
    data.conversation.kind === "chat" &&
    !store.events.some((event) => event.type === "user_message");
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
        const rows = remainingRows(await services.lifecycle.closingSummary(store.id));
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
            <span className="shrink-0 text-xs text-muted">
              {providerNames[data.conversation.provider]}
            </span>
            {working ? (
              <button
                type="button"
                className="button-content h-11 min-w-11 px-2 text-[15px] font-bold text-wait"
                onClick={() => conversation.undo.dispatch({ type: "request", operation: "stop" })}
              >
                止める
              </button>
            ) : null}
            <button
              type="button"
              aria-label="この会話"
              className="button-content h-11 min-w-11"
              onClick={() => navigation.openSheet("more")}
            >
              <span aria-hidden="true" className="button-icon button-icon-more" />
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
        <Timeline
          conversation={conversation}
          opening={opening}
          stock={stock}
          tracker={tracker}
          onOpenImages={navigation.openViewer}
        />
        {fresh ? <p className="px-4 py-3 text-[15px] text-muted">{firstInstructionHint}</p> : null}
      </main>
      {conversation.message ? (
        <p
          role="alert"
          className="relative z-[11] shrink-0 bg-ink px-4 py-2 text-[13px] text-surface"
        >
          {conversation.message}
        </p>
      ) : null}
      <ConversationStatus conversation={conversation} connected={connected} />
      <UndoBar controller={conversation.undo} />
      <SelectionBar
        tracker={tracker}
        onCompose={parent ? null : (kind, quote) => stock.compose(kind, heading, quote)}
      />
      <Composer conversation={conversation} navigation={navigation} fresh={fresh} />
      <StockPromptSheet host={host} onStocked={tracker.clear} />
      {sheet === "more" ? (
        <Sheet title={parent ? "このスレッド" : "この会話"} onClose={navigation.closeSheet}>
          <SheetButton
            label="会話の設定"
            onPress={() => navigation.openSheet("conversation-settings")}
          />
          {more.map((item) => (
            <SheetButton key={item.label} label={item.label} onPress={item.press} />
          ))}
        </Sheet>
      ) : null}
      {sheet === "conversation-settings" ? (
        <Sheet title="会話の設定" onClose={navigation.closeSheet}>
          <ConversationSettings store={store} />
        </Sheet>
      ) : null}
      {sheet === "status" ? (
        <StatusSheet
          elements={statusLineElements({
            conversation: data.statusLine ?? null,
            conversationProvider: data.conversation.provider,
            ...usage,
            now,
          })}
          onClose={navigation.closeSheet}
        />
      ) : null}
      {sheet === "stock" ? (
        <StockSheet
          session={stock}
          title={heading}
          providerRevision={data.conversation.providerRevision}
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
              {closing.map(([name, value]) => (
                <li key={name} className="flex justify-between gap-2">
                  <span className="text-muted">{name}</span>
                  <span className="text-right">{value}</span>
                </li>
              ))}
            </ul>
            <p className="pt-2 text-xs text-muted">
              閉じても、会話の内容と未送信のストックは残ります。
            </p>
            <button
              type="button"
              disabled={busy}
              className="button-content h-12 rounded bg-accent font-bold text-surface disabled:opacity-50"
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
  data.conversation.title || "(題名なし)";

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
