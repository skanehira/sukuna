import { messageRetractionWindowMs } from "../../../shared/conversation/api";
import {
  endsPartialReply,
  eventSchema,
  startsAssistantResponse,
  type Answers,
} from "../../../shared/events";
import { isSubagentRecord, SubagentOwners } from "../../../shared/conversation/subagents";
import { countsFromEvent, turnProgress } from "../../../shared/activity/last-action";
import type { Provider } from "../../../shared/provider";
import { staleProviderMessage } from "../../../shared/conversation/provider-switch";
import { ConversationApiError } from "./api";
import type { ServerMessage } from "../../../shared/ws";
import { DraftSync } from "./draft-sync";
import { addOutputSample, outputRate, type OutputSample } from "./output-rate";
import type { ConversationApi, Event, Snapshot } from "./types";

export type MessageAttempt = { clientId: string; after: number };

export type ConversationEnvironment = {
  clientId: string;
  id(): string;
  now(): number;
  monotonicNow?(): number;
  schedule(callback: () => void, ms: number): () => void;
};
export type WorkingSignals = {
  online: boolean;
  outputTokens: number | null;
  samples: readonly OutputSample[];
  heldRate: number | null;
};
export type QuestionEvent = Extract<Event, { type: "question" }>;
export type ArchivedQuestion = {
  question: QuestionEvent;
  answers?: Answers;
  chronological: boolean;
};
export type ConversationStoreHooks = {
  adopt?(data: Snapshot, preserveDraft: boolean, readVersion: number): void;
  event?(event: Event, owner: string | null, archived: readonly ArchivedQuestion[]): void;
  received?(): void;
  delta?(): void;
  changed?(): void;
};

export class ConversationStore {
  readonly id: string;
  state: { data: Snapshot | null; version: number };
  readonly events: Event[] = [];
  draft: DraftSync;
  reply = "";
  replyBreaks: readonly number[] = [];
  question: QuestionEvent | null = null;
  online = true;
  private signals: WorkingSignals = {
    online: true,
    outputTokens: null,
    samples: [],
    heldRate: null,
  };
  private readonly owners = new SubagentOwners();
  private responseInputSeq: number | null = null;
  private contiguousSeq = 0;
  private readonly pendingEvents = new Map<number, Event>();
  private readonly observedMessages = new WeakMap<Event, number>();
  private replay: { through: number } | null = null;
  private nextFetch = 0;
  private appliedFetch = 0;
  private supersededThrough = 0;
  private providerRevision = 0;
  private lastAssistantResponse = 0;
  private latestRefresh: Promise<void> | undefined;
  private boundaryRefresh: Promise<void> | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly draftNoticeListeners = new Set<(notice: string) => void>();
  private readonly workingListeners = new Set<() => void>();
  private readonly api: ConversationApi;
  private readonly env: ConversationEnvironment;
  private readonly hooks: ConversationStoreHooks;
  constructor(
    id: string,
    api: ConversationApi,
    env: ConversationEnvironment,
    { initial, hooks = {} }: { initial?: Snapshot; hooks?: ConversationStoreHooks } = {},
  ) {
    this.id = id;
    this.api = api;
    this.env = env;
    this.hooks = hooks;
    this.state = { data: initial ?? null, version: 0 };
    this.providerRevision = initial?.conversation.providerRevision ?? 0;
    this.draft = new DraftSync(env.clientId, initial?.draft ?? null);
  }
  snapshot = () => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  emit(): void {
    this.state = { ...this.state, version: this.state.version + 1 };
    this.listeners.forEach((listener) => listener());
  }
  subscribeDraftNotice = (listener: (notice: string) => void): (() => void) => {
    this.draftNoticeListeners.add(listener);
    return () => {
      this.draftNoticeListeners.delete(listener);
    };
  };
  workingSnapshot = () => this.signals;
  subscribeWorking = (listener: () => void): (() => void) => {
    this.workingListeners.add(listener);
    return () => {
      this.workingListeners.delete(listener);
    };
  };
  private updateWorking(change: Partial<WorkingSignals>): void {
    this.signals = { ...this.signals, ...change };
    this.workingListeners.forEach((listener) => listener());
  }
  async load(current?: () => boolean): Promise<boolean> {
    if (!(await this.read(current))) return false;
    this.emit();
    return true;
  }
  async read(current?: () => boolean): Promise<boolean> {
    const replay = this.replay;
    let after = this.contiguousSeq;
    let [, page] = await Promise.all([
      this.refresh(false, current),
      this.api.events(this.id, after),
    ]);
    const snapshotSeq = this.state.data?.conversation.lastSeq ?? 0;
    let firstPage = true;
    for (;;) {
      if (current && !current()) return false;
      for (const event of [...page.events].sort((a, b) => a.seq - b.seq)) this.receiveEvent(event);
      const next = page.events.at(-1)?.seq ?? after;
      const needsCatchUp = firstPage && this.contiguousSeq < snapshotSeq;
      if (!page.hasMore && !needsCatchUp) {
        if (replay?.through === Infinity) replay.through = next;
        await this.refreshProviderBoundary(current);
        return !current || current();
      }
      if (page.hasMore && next <= after) throw new Error("会話の続きが読み込めませんでした");
      after = page.hasMore ? next : this.contiguousSeq;
      firstPage = false;
      page = await this.api.events(this.id, after);
    }
  }
  private async refreshProviderBoundary(current?: () => boolean): Promise<void> {
    while (
      (!current || current()) &&
      this.providerRevision > (this.expectedProviderRevision ?? 0)
    ) {
      const revision = this.providerRevision;
      await this.refresh(false, current);
      if (this.providerRevision === revision) return;
    }
  }
  refresh(preserveDraft = false, current?: () => boolean): Promise<void> {
    const request = ++this.nextFetch;
    const draft = this.draft;
    const version = draft.readVersion();
    const pending = this.api.get(this.id).then((data) => {
      const revision = data.conversation.providerRevision ?? 0;
      if (request <= this.supersededThrough || (current && !current())) return;
      if (
        revision < this.providerRevision ||
        (revision === this.providerRevision && request < this.appliedFetch)
      )
        return;
      const changed = revision > (this.state.data?.conversation.providerRevision ?? 0);
      this.providerRevision = revision;
      this.appliedFetch = request;
      if (
        !this.state.data &&
        !preserveDraft &&
        this.draft === draft &&
        draft.readVersion() === version &&
        !draft.dirty()
      )
        draft.loadInitial(data.draft);
      this.adopt(data, changed || preserveDraft || this.draft !== draft, version);
    });
    this.latestRefresh = pending;
    return pending;
  }
  get expectedProviderRevision(): number | undefined {
    return this.state.data?.conversation.providerRevision;
  }
  retractionTime(): number {
    return this.env.monotonicNow?.() ?? this.env.now();
  }
  startMessageAttempt(): MessageAttempt {
    return {
      clientId: this.env.id(),
      after: Math.max(this.contiguousSeq, this.state.data?.conversation.lastSeq ?? 0),
    };
  }
  retractionState({
    clientId,
    after,
    providerRevision,
    acceptedSeq,
    beforeRecord,
    retried,
    responseReceivedAt,
    responseDate,
  }: MessageAttempt & {
    providerRevision: number;
    acceptedSeq?: number;
    beforeRecord?: boolean;
    retried?: boolean;
    responseReceivedAt?: number;
    responseDate?: number;
  }): { kind: "pending" | "open" | "closed"; seq?: number; retractForMs?: number } {
    if (beforeRecord === false) return { kind: "closed" };
    const waitingForReceipt = retried && acceptedSeq === undefined;
    const now = this.retractionTime();
    const waitForMs =
      waitingForReceipt && responseReceivedAt !== undefined
        ? messageRetractionWindowMs - Math.max(0, now - responseReceivedAt)
        : undefined;
    if (waitForMs !== undefined && waitForMs <= 0) return { kind: "closed" };
    const pending = { kind: "pending", retractForMs: waitForMs } as const;
    const ineligible = waitingForReceipt ? pending : ({ kind: "closed" } as const);
    if (waitingForReceipt && this.contiguousSeq < (this.state.data?.conversation.lastSeq ?? 0))
      return pending;
    const message = this.events.findLast(
      (event) =>
        event.type === "user_message" &&
        (acceptedSeq === undefined ? event.seq > after : event.seq === acceptedSeq) &&
        event.payload.client_ids?.includes(clientId),
    );
    const seq = acceptedSeq ?? message?.seq;
    if (seq === undefined) {
      if (!beforeRecord) return pending;
      return this.providerRevision > providerRevision || this.lastAssistantResponse > after
        ? { kind: "closed" }
        : { kind: "open" };
    }
    let retractForMs = waitForMs;
    if (waitingForReceipt && message?.type === "user_message") {
      const receipt = message.payload.client_receipts?.find(
        (entry) => entry.client_id === clientId,
      );
      const acceptedAt = receipt?.received_at ?? message.createdAt;
      const observedAt = this.observedMessages.get(message) ?? now;
      const elapsedUntilNow = Math.max(0, now - observedAt);
      const estimatedAge =
        responseDate === undefined || responseReceivedAt === undefined
          ? elapsedUntilNow
          : Math.max(
              elapsedUntilNow,
              responseDate - acceptedAt + Math.max(0, now - responseReceivedAt),
            );
      retractForMs = Math.min(
        messageRetractionWindowMs - estimatedAge,
        waitForMs ?? messageRetractionWindowMs,
      );
      if (retractForMs <= 0) return pending;
    }
    if (seq <= this.providerRevision || seq < this.lastAssistantResponse) return ineligible;
    if (message?.type === "user_message")
      return message.payload.retract ? { kind: "open", seq, retractForMs } : ineligible;
    if (seq <= this.contiguousSeq) return ineligible;
    return beforeRecord ? { kind: "open", seq, retractForMs } : pending;
  }
  async switchProvider(provider: Provider, expectedRevision: number): Promise<void> {
    try {
      const saved = await this.api.switchProvider(this.id, provider, expectedRevision);
      this.providerRevision = Math.max(this.providerRevision, saved.providerRevision);
    } catch (error) {
      await this.refresh(true).catch(() => {});
      throw error;
    }
    await this.refresh(true);
  }
  async syncProviderOnConflict(error: unknown): Promise<boolean> {
    if (
      error instanceof ConversationApiError &&
      error.status === 409 &&
      error.message === staleProviderMessage
    ) {
      await this.refresh(true).catch(() => {});
      return true;
    }
    return false;
  }
  async settleRefresh(current: () => boolean): Promise<void> {
    while (current()) {
      const latest = this.latestRefresh;
      try {
        await latest;
      } catch (error) {
        if (latest === this.latestRefresh && current()) throw error;
      }
      if (latest === this.latestRefresh) return;
    }
  }
  async saveDraft(): Promise<boolean> {
    const draft = this.draft;
    if (!draft.dirty()) return true;
    const request = draft.request();
    const result = await this.api.saveDraft(this.id, request);
    const saved = draft.saved(request, result.draft);
    this.emit();
    return saved;
  }
  supersedeFetches(): void {
    this.supersededThrough = this.nextFetch;
  }
  private adopt(data: Snapshot, preserveDraft: boolean, readVersion: number): void {
    if (this.hooks.adopt) {
      this.hooks.adopt(data, preserveDraft, readVersion);
      return;
    }
    this.state = { ...this.state, data };
    const notice = preserveDraft ? null : this.draft.receive(data.draft, readVersion).notice;
    this.emit();
    if (notice) this.draftNoticeListeners.forEach((listener) => listener(notice));
  }
  receiveEvent(event: Event): void {
    if (event.seq <= this.contiguousSeq || this.pendingEvents.has(event.seq)) return;
    this.pendingEvents.set(event.seq, event);
    if (event.type === "user_message") this.observedMessages.set(event, this.retractionTime());
    const assistantResponse = startsAssistantResponse(event.type);
    if (event.type === "provider_changed")
      this.providerRevision = Math.max(this.providerRevision, event.seq);
    if (assistantResponse)
      this.lastAssistantResponse = Math.max(this.lastAssistantResponse, event.seq);
    let next = this.pendingEvents.get(this.contiguousSeq + 1);
    if (!next && (assistantResponse || event.type === "provider_changed")) this.emit();
    while (next) {
      this.pendingEvents.delete(next.seq);
      this.contiguousSeq = next.seq;
      this.applyEvent(next);
      next = this.pendingEvents.get(this.contiguousSeq + 1);
    }
    this.hooks.received?.();
  }
  receivedThrough(): number {
    return this.contiguousSeq;
  }
  private applyEvent(event: Event): void {
    if (event.type === "retracted") {
      const index = this.events.findIndex(
        (recorded) => recorded.seq === event.payload.seq && recorded.type === "user_message",
      );
      if (index >= 0) this.events.splice(index, 1);
    }
    this.events.push(event);
    const owner = this.owners.owner(event);
    const subagent = isSubagentRecord(event, owner);
    const archived = subagent ? [] : this.trackQuestion(event);
    if (!subagent && event.type !== "question") {
      if (endsPartialReply(event)) {
        this.reply = "";
        this.replyBreaks = [];
      }
      const data = this.state.data;
      if (
        data &&
        event.type === "auto_closed" &&
        event.seq > data.conversation.lastSeq &&
        data.conversation.closedAt === null
      )
        this.state.data = {
          ...data,
          conversation: { ...data.conversation, closedAt: event.createdAt },
        };
    }
    if (this.hooks.event) this.hooks.event(event, owner, archived);
    else this.emit();
  }
  private trackQuestion(event: Event): ArchivedQuestion[] {
    const archived: ArchivedQuestion[] = [];
    if (event.type === "user_message")
      this.responseInputSeq = event.payload.origin === "answer_text" ? null : event.seq;
    else if (event.type === "turn_end" || event.type === "stopped") this.responseInputSeq = null;
    else if (
      this.question &&
      this.responseInputSeq !== null &&
      this.question.seq < this.responseInputSeq &&
      startsAssistantResponse(event.type)
    )
      archived.push(this.archiveQuestion(this.question, undefined, true));
    if (event.type === "provider_changed" && this.question)
      archived.push(this.archiveQuestion(this.question, undefined, true));
    if (event.type === "question") {
      if (this.question) archived.push(this.archiveQuestion(this.question));
      this.question = event;
    } else if (
      event.type === "answer" &&
      event.payload.request_id === this.question?.payload.request_id
    )
      archived.push(this.archiveQuestion(this.question, event.payload.answers));
    return archived;
  }
  private archiveQuestion(
    question: QuestionEvent,
    answers?: Answers,
    chronological = false,
  ): ArchivedQuestion {
    this.question = null;
    const data = this.state.data;
    if (data?.pendingAnswers?.questionSeq === question.seq) data.pendingAnswers = null;
    return { question, chronological, ...(answers ? { answers } : {}) };
  }
  pendingPermission() {
    const permission = this.state.data?.pendingPermission;
    return permission && permission.seq > this.providerRevision ? permission : null;
  }
  pendingAnswers(): Answers {
    const pending = this.state.data?.pendingAnswers;
    return pending && pending.questionSeq === this.question?.seq ? pending.answers : {};
  }
  receive(message: ServerMessage): void {
    if (message.topic !== `conversation:${this.id}`) return;
    if (
      message.type === "changed" &&
      message.payload.parts?.length === 1 &&
      message.payload.parts[0] === "timeline"
    )
      return;
    if (message.type === "delta") this.appendReply(message.payload.text);
    else if (message.type === "output_tokens")
      this.updateWorking({
        outputTokens: message.payload.tokens,
        samples: addOutputSample(this.signals.samples, {
          at: this.env.now(),
          tokens: message.payload.tokens,
        }),
      });
    else if (message.type === "event") this.receiveRecorded(message);
    else if (message.type === "state" || message.type === "changed") {
      if (this.hooks.changed) this.hooks.changed();
      else void this.refresh().catch(() => {});
    }
  }
  private receiveRecorded(message: Extract<ServerMessage, { type: "event" }>): void {
    const value = eventSchema.safeParse(message.payload);
    if (!value.success) return;
    const running =
      value.data.type === "tool_result" && turnProgress(this.events).action === "ツールを実行中";
    const thinking =
      value.data.type === "tool_use" && turnProgress(this.events).action === "考え中";
    this.receiveEvent({ ...value.data, seq: message.seq, createdAt: message.payload.created_at });
    if (!this.boundaryRefresh && this.providerRevision > (this.expectedProviderRevision ?? 0)) {
      this.boundaryRefresh = Promise.resolve()
        .then(() => this.refreshProviderBoundary())
        .catch(() => {})
        .finally(() => {
          this.boundaryRefresh = undefined;
        });
    }
    if (countsFromEvent(value.data.type))
      this.updateWorking({
        outputTokens: null,
        samples: this.replayed(message.seq) ? [] : [{ at: this.env.now(), tokens: 0 }],
        heldRate: null,
      });
    else if (running && turnProgress(this.events).action === "考え中")
      this.updateWorking({ samples: [] });
    else if (thinking && turnProgress(this.events).action === "ツールを実行中")
      this.updateWorking({
        heldRate: outputRate(this.signals.samples, this.env.now()) ?? this.signals.heldRate,
      });
  }
  appendReply(text: string): void {
    this.reply += text;
    if (this.hooks.delta) this.hooks.delta();
    else this.emit();
  }
  private replayed(seq: number): boolean {
    return this.replay !== null && seq <= this.replay.through;
  }
  markReplyBreak(): void {
    if (this.replyBreaks.at(-1) !== this.reply.length)
      this.replyBreaks = [...this.replyBreaks, this.reply.length];
  }
  expectReplay(reconnected = this.replay !== null): void {
    if (this.reply || reconnected) this.markReplyBreak();
    this.replay = { through: Infinity };
  }
  async settleReplay(): Promise<void> {
    const replay = this.replay;
    if (!replay) return;
    const page = await this.api.events(this.id, this.receivedThrough());
    replay.through = page.lastSeq;
  }
  connection(online: boolean): void {
    if (!online && this.online) this.markReplyBreak();
    this.online = online;
    this.updateWorking(
      online ? { online, outputTokens: null, samples: [], heldRate: null } : { online },
    );
  }
  working(): boolean {
    return ["working", "waiting_answer", "waiting_permission"].includes(
      this.state.data?.conversation.runState ?? "idle",
    );
  }
}
