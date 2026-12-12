import { replayTimeline } from "../../../../shared/progress/timeline-replay";
import { TimelineReports } from "./timeline-reports";
import { TimelineReminders } from "./timeline-reminders";
import type { UsageWindows } from "../../../../shared/status-line";
import {
  queuedStockIds,
  type ConversationContent,
  type QueueDeliveryContext,
  type RestoreConversationDraft,
} from "../../../../shared/conversation/api";
import type { TimelineAnchor } from "../../../../shared/progress/draft";
import {
  deferredInstruction,
  deliveryQueueIds,
  legacyDeliveryTexts,
  queueReceipts,
} from "./accepted-delivery";
import { RunOptions } from "./run-options";
import type { Command, CommandCache } from "../domain/agent-port";
import {
  ConversationWorkspaceChanged,
  ConversationWriteBusy,
  ProjectRunBlocked,
} from "../domain/conversation-store";
import { WorktreeActivityBusy } from "../../../../shared/workspace/worktree-activity";
import { RUNNER_IPC_TIMEOUT_MS, STOCK_SEND_SETTLEMENT_TIMEOUT_MS } from "../../../../shared/ipc";
import { deliverQueue } from "./deliver-queue";
import { createConversation, start } from "./start";
import { send } from "./send";
import { stop } from "./stop";
import { resume } from "./resume";
import { fork } from "./fork";
import { retract } from "./retract";
import { responseStarted } from "../domain/retract";
import { answer } from "./answers";
import { permission } from "./permissions";
import { release, releaseAutoClosed } from "./release";
import { ReleaseReservations } from "./release-reservations";
import { err, ok, type Result } from "neverthrow";
import type {
  AgentPort,
  AgentSession,
  AgentOutput,
  OpenParams,
  QuestionRequest,
  PermissionRequest,
  PermissionDecision,
} from "../domain/agent-port";
import type { ImagePort, ImageWritePort, LoadedImage } from "../domain/image-port";
import type { AutoClosed, AutoCloseStore } from "../domain/auto-close";
import type { Clock } from "../domain/clock";
import type {
  AcceptedInstruction,
  Conversation,
  ConversationStore,
  ProjectRunReservation,
  SendResult,
} from "../domain/conversation-store";
import { classifyStop, type RateLimit, type StopIntent } from "../domain/stop-reason";
import {
  backgroundRecordChanged,
  backgroundTaskCount,
  backgroundTasksDeadline,
  backgroundTasksRecord,
  backgroundWait,
  backgroundWaitChanged,
  emptyBackgroundTasks,
  hasHeldTasks,
  nextBackgroundTasks,
  stoppedTaskCount,
  type BackgroundTaskInput,
  type BackgroundTasks,
  type BackgroundTasksRecord,
} from "../domain/background-tasks";
import type { BackgroundWait } from "../../../../shared/activity/background-wait";
import { outputEvents, subagentEvent, toolResultEvents } from "../domain/event-mapping";
import {
  startsAssistantResponse,
  type ConversationEvent,
  type StoredEvent,
  type Origin,
  type RunState,
} from "../../../../shared/events";
import { AppToolRegistry } from "./app-tool-registry";
import { UsageLimitTimer } from "./usage-limit-timer";
import {
  recordRateLimit,
  recordRateLimitWindow,
  recordUsageWindowsEvent,
} from "./record-rate-limit";
import { recordInitStatusLine, recordTurnStatusLine, type ContextUsage } from "./status-line";
import { UsageWindowsQuery, type UsageWindowsDeps } from "./usage-windows";
import type { HarnessCurrent } from "../../../../shared/settings/harness";
import type { TimelineInputComment } from "../../../../shared/progress/schema";
import { unavailableRunnerError } from "../../../../shared/ipc";
import { countsFromEvent } from "../../../../shared/activity/last-action";
import {
  countOutputTokens,
  emptyOutputTokens,
  outputTokenTotal,
  type CountedOutput,
  type OutputTokens,
} from "../domain/output-tokens";

export type OperationError = {
  code: "conflict" | "not_found" | "internal" | "invalid_input" | "runner_unavailable";
  message: string;
};
export type DeliveryError = OperationError | { code: "worktree_failed"; message: string };
export type RuntimeSignal = { conversationId: string } & (
  | { type: "event"; event: StoredEvent }
  | { type: "turnEnded"; startSeq: number; endSeq: number; subtype: string }
  | { type: "runStateChanged"; previous: RunState; current: RunState }
  | { type: "stopped"; reason: string; previousRunState?: RunState; detail?: string }
  | { type: "inputRecorded"; seq: number; eventType: string }
  | { type: "backgroundTasksChanged"; previous: number; current: number }
  | { type: "delta"; text: string }
  | { type: "outputTokens"; tokens: number }
  | { type: "parts"; parts: ConversationPart[] }
  | { type: "autoClosed"; closed: AutoClosed }
);
type ConversationPart =
  | "queue"
  | "answers"
  | "stock"
  | "threads"
  | "draft"
  | "background_tasks"
  | "background_wait"
  | "status_line"
  | "stage"
  | "timeline"
  | "recap";
import { providerPrompt, switchProvider } from "./switch-provider";

export type RuntimeOptions = {
  store: ConversationStore;
  agent: AgentPort;
  images: ImagePort;
  clock: Clock;
  id: () => string;
  uuid: () => string;
  canResume?: (conversation: Conversation) => Promise<boolean>;
  log: (
    context: { conversationId: string; issueId: string | null },
    message: string,
    error?: unknown,
  ) => void;
  notice: (conversationId: string, message: string, level: "info" | "error") => void;
  warn?: (
    context: { conversationId: string; issueId: string | null },
    message: string,
    error: unknown,
  ) => void;
  usageWindowsChanged?: (windows: UsageWindows) => void;
  tools?: AppToolRegistry;
  commands?: CommandCache;
  toolImages?: ImageWritePort;
  harness?: HarnessLeases;
  autoClose?: AutoCloseStore;
};
export type HarnessLeases = {
  borrow(): { current: HarnessCurrent; release(): void } | null;
  samePath(a: string, b: string): boolean;
};
export type SendInput = {
  text: string;
  images: string[];
  clientId?: string;
  expectedProviderRevision?: number;
  interrupt?: boolean;
  origin: Origin;
  timelineComments?: TimelineInputComment[];
  timelineAnchors?: TimelineAnchor[];
  restoreDraft?: RestoreConversationDraft;
  stockIds?: string[];
  deliveryContext?: QueueDeliveryContext;
};
type DeliveryOptions = {
  includeQueued?: boolean;
  prefix?: string;
  suffix?: string;
  checkStage?: "owner" | "accepted";
  interrupt?: boolean;
  omitMissingImages?: boolean;
  reopensAfterAcceptance?: boolean | "stock";
  projectRun?: ProjectRunReservation;
  newConversation?: Conversation;
  recordOpeningFailure?: boolean;
  afterAcceptance?: boolean;
  acceptedStockIds?: readonly string[];
  acceptedOriginal?: ConversationContent;
  retractable?: boolean;
};
export type InputAcceptance = {
  workspace?: { path: string; id: string };
  events: ConversationEvent[];
  before?: () => void;
  check?: () => OperationError | null;
  checkBeforeCommit?: () => OperationError | null;
};
export function callerInputAcceptance(
  callerCancelled: (() => boolean) | undefined,
  events: ConversationEvent[] = [],
): InputAcceptance | undefined {
  if (!callerCancelled) return undefined;
  const check = () => (callerCancelled() ? unavailableRunnerError : null);
  return { events, check, checkBeforeCommit: check };
}
export class InputRefused extends Error {
  readonly refusal: OperationError;
  constructor(refusal: OperationError) {
    super(refusal.message);
    this.refusal = refusal;
  }
}
type Reopening = { closedAt: number; until: number };
type BackgroundEntry = {
  state: BackgroundTasks;
  cancelTimer: (() => void) | null;
  wait: BackgroundWait | null;
  record: BackgroundTasksRecord;
};
type BackgroundEffects = {
  count: { previous: number; current: number } | null;
  wait: boolean;
  events: StoredEvent[];
};
type RequestDecision = "accept" | "refuse" | "wait";
type BackgroundPlan = {
  entry: BackgroundEntry;
  state: BackgroundTasks;
  count: { previous: number; current: number } | null;
  wait: { value: BackgroundWait | null } | null;
  record: BackgroundTasksRecord | null;
};

const flowKinds: readonly string[] = ["triage", "design", "impl"];
const reopenWaitMs = RUNNER_IPC_TIMEOUT_MS + 5_000;
type Execution = Pick<OpenParams, "model" | "permissionMode" | "provider"> & {
  reports: TimelineReports;
  reminders: TimelineReminders;
  cwd: string;
  worktreeId: string | null;
  session: AgentSession;
  consuming: Promise<void>;
  ended: Promise<void>;
  end: () => void;
  intent: StopIntent | null;
  rate: RateLimit | null;
  assistantError: Extract<AgentOutput, { kind: "assistant_error" }> | null;
  startSeq: number;
  question?: {
    request: QuestionRequest;
    resolve: (answer: Record<string, string>) => void;
    reject: (reason: Error) => void;
  };
  permission?: { request: PermissionRequest; resolve: (answer: PermissionDecision) => void };
  inputOrigin: Origin;
  responseStarted: boolean;
  reopening: Reopening | null;
  acceptedInputId?: string;
  refusedInterrupt?: { startSeq: number; message: string };
  streamEnded: boolean;
  turnActive: boolean;
  sdkTurnSeq?: number;
  turnWaiters: (() => void)[];
  startedPrompts: Set<string>;
  promptWaiters: (() => void)[];
  retracting?: number;
  awaitingRebuildResult: boolean;
  initialized: boolean;
  contextUsage?: ContextUsage | null;
  effort?: string | null;
  harness: HarnessCurrent | null;
  harnessGeneration: number;
  harnessLoaded: boolean;
};
export type CommandsResult = { commands: Command[]; loading: boolean };
export type CommandsError = { code: "commands_failed" | "not_found"; message: string };
function tasksBeforeStop(count: number | null): { background_tasks?: number } {
  return count ? { background_tasks: count } : {};
}
function turnHasEnded(execution: Execution): boolean {
  return !execution.turnActive || execution.streamEnded;
}
export const activeStates: RunState[] = ["working", "waiting_answer", "waiting_permission"];
export const conflict = (
  message = "会話の状態が変わりました。もう一度操作してください。",
): OperationError => ({ code: "conflict", message });
export class ConversationRuntime {
  readonly store: ConversationStore;
  readonly tools: AppToolRegistry;
  readonly runOptions: RunOptions;
  readonly timers: UsageLimitTimer;
  readonly releases: ReleaseReservations;
  executions = new Map<string, Execution>();
  private commandLoads = new Map<string, Promise<void>>();
  private commandFailures = new Map<string, string>();
  private harnessGeneration = 0;
  private operations = new Map<string, Promise<unknown>>();
  private worktreeRestorer: ((id: string) => Promise<void>) | undefined;
  private acceptedDeliveries = new Map<string, { instructionId: string; job: Promise<void> }>();
  private listeners = new Set<(signal: RuntimeSignal) => void | Promise<void>>();
  private outputTokens = new Map<string, OutputTokens>();
  private background = new Map<string, BackgroundEntry>();
  private backgroundOutbox = new Map<string, BackgroundEffects[]>();
  closing = false;
  options: RuntimeOptions;
  private usageWindows: UsageWindowsDeps;
  private usageQuery: UsageWindowsQuery;
  constructor(options: RuntimeOptions) {
    this.options = options;
    this.store = options.store;
    this.usageWindows = {
      store: options.store,
      clock: options.clock,
      changed: (windows) => options.usageWindowsChanged?.(windows),
      lastObservations: new Map(),
    };
    this.usageQuery = new UsageWindowsQuery(this.usageWindows);
    this.tools = options.tools ?? new AppToolRegistry();
    this.runOptions = new RunOptions(options.store, this.tools);
    this.timers = new UsageLimitTimer(options.clock);
    this.releases = new ReleaseReservations(this);
  }
  subscribe(listener: (signal: RuntimeSignal) => void | Promise<void>): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private signal(signal: RuntimeSignal): void {
    for (const listener of this.listeners) {
      try {
        void Promise.resolve(listener(signal)).catch((error: unknown) => {
          this.log(signal.conversationId, "会話の合図の受け手が失敗しました。", error);
        });
      } catch (error) {
        this.log(signal.conversationId, "会話の合図の受け手が失敗しました。", error);
      }
    }
  }
  private log(id: string, message: string, error?: unknown): void {
    this.options.log(
      { conversationId: id, issueId: this.store.get(id)?.issueId ?? null },
      message,
      error,
    );
  }
  serial<T, E extends DeliveryError>(
    id: string,
    operation: () => Promise<Result<T, E>>,
    callerCancelled?: () => boolean,
  ): Promise<Result<T, E | OperationError>> {
    const previous = this.operations.get(id) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        if (this.acceptedDeliveries.has(id)) await this.waitForAcceptedDelivery(id);
        if (callerCancelled?.()) return err<T, OperationError>(unavailableRunnerError);
        return operation();
      })
      .catch((error: unknown) => {
        if (error instanceof InputRefused) return err<T, OperationError>(error.refusal);
        if (
          error instanceof WorktreeActivityBusy ||
          error instanceof ConversationWorkspaceChanged ||
          error instanceof ProjectRunBlocked
        )
          return err<T, OperationError>(conflict(error.message));
        this.log(id, "会話の操作に失敗しました。", error);
        return err<T, OperationError>({
          code: "internal",
          message: "会話の操作に失敗しました。もう一度操作してください。",
        });
      });
    this.operations.set(id, next);
    void next.finally(() => {
      if (this.operations.get(id) === next) this.operations.delete(id);
    });
    return next;
  }
  record(
    id: string,
    events: ConversationEvent[],
    before: () => void = () => {},
    unchanged: () => boolean = () => true,
    beforeCommit?: (recorded: readonly StoredEvent[]) => void,
  ): StoredEvent[] {
    const previous = this.store.get(id)?.runState;
    const background: { effects: BackgroundEffects[]; session: AgentSession | null } = {
      effects: [],
      session: null,
    };
    this.backgroundOutbox.set(id, background.effects);
    let asked = false;
    const recorded = this.recordWithin(id, () => {
      if (!unchanged()) return [];
      before();
      const stopping = this.stoppingBackgroundTasks(id, events);
      const records = (stopping?.events ?? events).flatMap((e) => {
        const record = this.store.append(id, e, this.options.clock.now());
        return record ? [record] : [];
      });
      if (stopping) {
        this.applyBackgroundTasks(id, { kind: "stopped" });
        background.session = stopping.session;
      }
      asked = records.filter((record) => this.store.addToolQuestions(id, record)).length > 0;
      beforeCommit?.(records);
      return records;
    });
    if (background.session && recorded.length)
      void background.session
        .stopBackgroundTasks()
        .catch((error: unknown) =>
          this.log(id, "バックグラウンドのタスクを止められませんでした。", error),
        );
    for (const event of recorded) {
      this.signal({ type: "event", conversationId: id, event });
      if (event.type === "stopped")
        this.signal({
          type: "stopped",
          conversationId: id,
          reason: event.payload.reason,
          ...(event.payload.detail === undefined ? {} : { detail: event.payload.detail }),
          ...(event.payload.previous_run_state
            ? { previousRunState: event.payload.previous_run_state }
            : {}),
        });
      if (
        event.type === "answer" ||
        event.type === "resumed" ||
        (event.type === "user_message" &&
          ["developer", "stock", "queued", "interrupt", "answer_text"].includes(
            event.payload.origin,
          ))
      )
        this.signal({
          type: "inputRecorded",
          conversationId: id,
          seq: event.seq,
          eventType: event.type,
        });
    }
    if (recorded.some((event) => countsFromEvent(event.type))) {
      const counted = this.outputTokens.get(id);
      this.outputTokens.delete(id);
      if (counted && outputTokenTotal(counted) > 0)
        this.signal({ type: "outputTokens", conversationId: id, tokens: 0 });
    }
    const current = this.store.get(id)?.runState;
    if (previous && current && previous !== current)
      this.signal({ type: "runStateChanged", conversationId: id, previous, current });
    if (recorded.some((event) => event.type === "answer")) this.partsChanged(id, ["answers"]);
    if (asked) this.partsChanged(id, ["recap"]);
    let childWrites: ReadonlySet<number> = new Set();
    try {
      const changes = this.store.timelineChanges(id, recorded);
      if (changes.changed) this.partsChanged(id, ["timeline"]);
      childWrites = changes.childWrites;
    } catch (error) {
      this.log(id, "タイムラインの変更を配信できませんでした。", error);
    }
    const execution = this.executions.get(id);
    execution?.reports.record(recorded, childWrites);
    if (
      recorded.some((event) =>
        ["user_message", "resumed", "turn_end", "stopped"].includes(event.type),
      )
    )
      execution?.reminders.startTurn();
    for (const effects of background.effects) this.publishBackground(id, effects);
    return recorded;
  }
  private recordWithin(id: string, operation: () => StoredEvent[]): StoredEvent[] {
    try {
      return this.store.transaction(operation);
    } finally {
      this.backgroundOutbox.delete(id);
    }
  }
  private stoppingBackgroundTasks(
    id: string,
    events: ConversationEvent[],
  ): { events: ConversationEvent[]; session: AgentSession | null } | null {
    const stopped = events.find(
      (event) => event.type === "stopped" && event.payload.reason !== "restarted",
    );
    const c = this.store.get(id);
    if (this.closing || stopped?.type !== "stopped" || !c) return null;
    const execution = this.executions.get(id);
    const live = execution !== undefined && !execution.streamEnded;
    if (!flowKinds.includes(c.kind) && stopped.payload.reason !== "user" && live) return null;
    const state = this.background.get(id)?.state;
    const running = state ? hasHeldTasks(state) : false;
    const tasks = state ? stoppedTaskCount(state) : 0;
    return {
      events: events.map((event) =>
        event === stopped
          ? {
              ...stopped,
              payload: {
                ...stopped.payload,
                ...(tasks > 0 ? { background_tasks: tasks } : {}),
                tasks_stopped: true as const,
              },
            }
          : event,
      ),
      session: live && running && execution.intent === null ? execution.session : null,
    };
  }
  private backgroundEntry(id: string): BackgroundEntry {
    const existing = this.background.get(id);
    if (existing) return existing;
    const entry: BackgroundEntry = {
      state: emptyBackgroundTasks(this.options.clock.now()),
      cancelTimer: null,
      wait: this.store.backgroundWait(id),
      record: { tasks: [] },
    };
    this.background.set(id, entry);
    return entry;
  }
  private planBackground(id: string, input: BackgroundTaskInput): BackgroundPlan {
    const entry = this.backgroundEntry(id);
    const state = nextBackgroundTasks(entry.state, input, this.options.clock.now());
    const previous = this.store.get(id)?.backgroundTasks;
    const current = backgroundTaskCount(state);
    const wait = backgroundWait(state);
    const record = backgroundTasksRecord(state);
    return {
      entry,
      state,
      count: previous === undefined || previous === current ? null : { previous, current },
      wait: backgroundWaitChanged(entry.wait, wait) ? { value: wait } : null,
      record:
        input.kind === "tasks" || backgroundRecordChanged(entry.record, record) ? record : null,
    };
  }
  private commitBackground(id: string, plan: BackgroundPlan): BackgroundEffects {
    if (plan.count) this.store.setBackgroundTasks(id, plan.count.current);
    if (plan.wait) this.store.setBackgroundWait(id, plan.wait.value);
    const stored = plan.record
      ? this.store.append(
          id,
          { type: "background_tasks", payload: plan.record },
          this.options.clock.now(),
        )
      : null;
    plan.entry.state = plan.state;
    if (plan.wait) plan.entry.wait = plan.wait.value;
    if (plan.record) plan.entry.record = plan.record;
    return { count: plan.count, wait: plan.wait !== null, events: stored ? [stored] : [] };
  }
  private applyBackgroundTasks(id: string, input: BackgroundTaskInput): void {
    this.backgroundOutbox.get(id)?.push(this.commitBackground(id, this.planBackground(id, input)));
  }
  private publishBackground(id: string, effects: BackgroundEffects): void {
    for (const event of effects.events) this.signal({ type: "event", conversationId: id, event });
    this.announceBackground(id, effects);
    this.scheduleBackgroundTimer(id);
  }
  private announceBackground(id: string, effects: BackgroundEffects): void {
    if (effects.count)
      this.signal({ type: "backgroundTasksChanged", conversationId: id, ...effects.count });
    const parts: ConversationPart[] = [];
    if (effects.count) parts.push("background_tasks");
    if (effects.wait) parts.push("background_wait");
    if (parts.length > 0) this.partsChanged(id, parts);
  }
  private scheduleBackgroundTimer(id: string): void {
    const entry = this.background.get(id);
    if (!entry) return;
    entry.cancelTimer?.();
    entry.cancelTimer = null;
    const deadline = backgroundTasksDeadline(entry.state);
    if (this.closing || deadline === null) return;
    entry.cancelTimer = this.options.clock.setTimeout(
      () => this.expireBackgroundTasks(id),
      Math.max(0, deadline - this.options.clock.now()),
    );
  }
  private updateBackgroundTasks(id: string, input: BackgroundTaskInput): void {
    if (this.closing || !this.store.get(id)) return;
    const plan = this.planBackground(id, input);
    const effects =
      plan.count || plan.wait || plan.record
        ? this.store.transaction(() => this.commitBackground(id, this.planBackground(id, input)))
        : this.commitBackground(id, plan);
    this.publishBackground(id, effects);
  }
  private async expireBackgroundTasks(id: string): Promise<void> {
    try {
      await this.retryWhileWorktreeBusy(async () => {
        if (this.closing) return;
        await this.retryConversationWrite(() =>
          this.updateBackgroundTasks(id, { kind: "elapsed" }),
        );
      });
    } catch (error) {
      this.log(id, "バックグラウンドのタスクの数を更新できませんでした。", error);
    }
  }
  private startBackgroundTurn(id: string, instructed: boolean): void {
    const entry = this.backgroundEntry(id);
    entry.state = nextBackgroundTasks(
      entry.state,
      { kind: "turn_started", instructed },
      this.options.clock.now(),
    );
    this.scheduleBackgroundTimer(id);
  }
  providerSwitchBusy(id: string): boolean {
    const execution = this.executions.get(id);
    const held = this.background.get(id)?.state;
    return Boolean(
      (execution &&
        !execution.streamEnded &&
        (execution.turnActive ||
          execution.sdkTurnSeq !== undefined ||
          execution.question ||
          execution.permission ||
          execution.session.hasActiveWork?.())) ||
      (held && hasHeldTasks(held)),
    );
  }
  turnRunning(id: string): boolean {
    return this.background.get(id)?.state.turnActive ?? false;
  }
  forgetBackgroundTasks(id: string): void {
    if (this.executions.has(id)) return;
    this.background.get(id)?.cancelTimer?.();
    this.background.delete(id);
    if (this.closing) return;
    const c = this.store.get(id);
    if (!c || (!c.backgroundTasks && this.store.backgroundWait(id) === null)) return;
    try {
      const effects = this.store.transaction((): BackgroundEffects => {
        const previous = this.store.get(id)?.backgroundTasks ?? 0;
        const wait = this.store.backgroundWait(id) !== null;
        if (previous) this.store.setBackgroundTasks(id, 0);
        if (wait) this.store.setBackgroundWait(id, null);
        return { count: previous ? { previous, current: 0 } : null, wait, events: [] };
      });
      this.announceBackground(id, effects);
    } catch (error) {
      this.log(id, "バックグラウンドのタスクの数を戻せませんでした。", error);
    }
  }
  registerWorktreeRestorer(restorer: (id: string) => Promise<void>): void {
    this.worktreeRestorer = restorer;
  }
  async restoreWorktree(id: string): Promise<void> {
    try {
      await this.worktreeRestorer?.(id);
    } catch (error) {
      this.log(id, "worktree を作り直せませんでした。", error);
    }
  }
  partsChanged(id: string, parts: ConversationPart[]): void {
    this.signal({ type: "parts", conversationId: id, parts });
  }
  deliverQueue = deliverQueue.bind(this);
  start = start.bind(this);
  send = send.bind(this);
  switchProvider = switchProvider.bind(this);
  activeTurnSeq(id: string): number | undefined {
    const execution = this.executions.get(id);
    return execution?.turnActive ? execution.startSeq : execution?.sdkTurnSeq;
  }
  private execution(
    c: Conversation,
    worktreeId: string | null,
    rebuild?: NonNullable<OpenParams["resumeAt"]> | null,
  ): Execution {
    const opened = this.executions.get(c.id);
    if (opened) return opened;
    const resumeAt = rebuild === undefined ? this.store.pendingRebuild(c.id) : rebuild;
    let execution: Execution | undefined;
    const lease = this.options.harness?.borrow() ?? null;
    const harness = lease?.current ?? null;
    let settings: ReturnType<RunOptions["build"]>;
    let session: AgentSession;
    const reminders = new TimelineReminders();
    const reports = new TimelineReports(c.id, c.provider, c.lastSeq, {
      store: this.store,
      agent: this.options.agent,
      clock: this.options.clock,
      changed: (id) => this.partsChanged(id, ["timeline"]),
      failed: (id, reason) =>
        this.log(id, `タイムラインの定期レポートを生成できませんでした (${reason})。`),
    });
    try {
      settings = this.runOptions.build(c, harness);
      session = this.options.agent.open({
        sessionId: c.sessionId ?? this.options.uuid(),
        resume: c.sessionId !== null,
        ...(c.codexImportTools && { codexImportTools: true }),
        ...(resumeAt ? { resumeAt } : {}),
        ...settings,
        context: { conversationId: c.id, projectId: c.projectId, issueId: c.issueId },
        ...(this.options.agent.supportsTimelineReminders?.(c.provider) && {
          timeline: {
            requestStarted: () => reminders.requestStarted(),
            toolFinished: (tool) => {
              if (
                !execution ||
                this.executions.get(c.id) !== execution ||
                this.closing ||
                execution.intent !== null ||
                execution.streamEnded
              )
                return;
              const state = this.store.get(c.id)?.runState;
              const automaticTurn = execution.sdkTurnSeq !== undefined;
              const active =
                state === "working"
                  ? execution.turnActive || automaticTurn
                  : state === "idle" && automaticTurn;
              return reminders.toolFinished(tool, active, () => {
                try {
                  const journal = this.store.readTimelineSnapshot((reader) =>
                    reader.timelinePlan(c.id),
                  );
                  return replayTimeline({ journal }).trees.length > 0;
                } catch {
                  return false;
                }
              });
            },
          },
        }),
        onQuestion: (request) => this.question(c.id, execution, request),
        onPermission: (request) => this.askPermission(c.id, execution, request),
      });
    } catch (error) {
      lease?.release();
      throw error;
    }
    const close = session.close.bind(session);
    let returned = false;
    session.close = () => {
      if (lease && returned) return;
      returned = true;
      reports.close();
      try {
        close();
      } finally {
        lease?.release();
      }
    };
    execution = {
      reports,
      reminders,
      cwd: c.cwd,
      provider: c.provider,
      model: settings.model,
      permissionMode: settings.permissionMode,
      worktreeId,
      session,
      consuming: Promise.resolve(),
      ended: Promise.resolve(),
      end: () => {},
      intent: null,
      rate: null,
      assistantError: null,
      startSeq: 0,
      inputOrigin: "developer",
      responseStarted: false,
      reopening: null,
      streamEnded: false,
      turnActive: false,
      turnWaiters: [],
      startedPrompts: new Set(),
      promptWaiters: [],
      awaitingRebuildResult: resumeAt !== null,
      initialized: false,
      harness,
      harnessGeneration: this.harnessGeneration,
      harnessLoaded: false,
    };
    this.executions.set(c.id, execution);
    return execution;
  }
  async deliver(
    id: string,
    input: SendInput,
    acceptance?: InputAcceptance,
    options: DeliveryOptions = {},
  ): Promise<Result<SendResult, OperationError>> {
    const c = options.newConversation ?? this.store.get(id);
    if (!c) throw new Error("会話がありません。");
    if (options.projectRun) {
      if (options.projectRun.projectId !== c.projectId)
        throw new Error("プロジェクトが一致しません。");
      return this.deliverWithProjectRun(id, input, acceptance, options);
    }
    const reservation = this.store.reserveProjectRun(c.projectId);
    let releaseAfterDelivery = false;
    try {
      const result = await this.deliverWithProjectRun(id, input, acceptance, options);
      if (options.afterAcceptance && result.isOk()) {
        releaseAfterDelivery = true;
        void this.waitForAcceptedDelivery(id)
          .finally(() => reservation.release())
          .catch((error: unknown) => this.log(id, "作業の予約を解除できませんでした。", error));
      }
      return result;
    } finally {
      if (!releaseAfterDelivery) reservation.release();
    }
  }
  readDeliveryInput(
    id: string,
    input: SendInput,
    options: Pick<
      DeliveryOptions,
      "afterAcceptance" | "includeQueued" | "omitMissingImages" | "prefix" | "suffix"
    > = {},
  ) {
    const includeQueued = options.includeQueued ?? !options.afterAcceptance;
    const queued = includeQueued ? this.store.queue(id) : [];
    const inputs = [...queued, input];
    const text = inputs
      .map((entry) => entry.text)
      .filter((part) => part.length > 0)
      .join("\n\n");
    const imageIds = inputs.flatMap((entry) => entry.images);
    if (!text.length && !imageIds.length)
      return err<never, OperationError>({
        code: "invalid_input",
        message: "入力を確認してください。",
      });
    const images: LoadedImage[] = [];
    let missingImages = 0;
    for (const imageId of imageIds) {
      const image = this.options.images.read(id, imageId);
      if (image.isErr()) {
        if (!options.omitMissingImages || image.error.code !== "invalid_input")
          return err<never, OperationError>(image.error);
        missingImages += 1;
      } else images.push(image.value);
    }
    if (!text.length && !images.length)
      return err<never, OperationError>({
        code: "invalid_input",
        message:
          "画像が見つからないため、指示を届けられませんでした。画像を添付し直して、もう一度送ってください。",
      });
    const message = [options.prefix, text, options.suffix].filter(Boolean).join("\n\n");
    const deliveryQueue = queued.map((entry) => ({
      ...entry,
      deliveryContext: this.store.queuedAnswerContext(id, entry),
    }));
    const deliveryInputs = [...deliveryQueue, input];
    const containsAnswers =
      input.deliveryContext?.handoffSource ||
      deliveryQueue.some(
        ({ deliveryContext }) => deliveryContext?.answerDerived || deliveryContext?.handoffSource,
      );
    const handoffText = containsAnswers
      ? deliveryInputs
          .flatMap(({ text, deliveryContext }) => {
            if (deliveryContext?.answerDerived || deliveryContext?.handoffSource === "none")
              return [];
            if (deliveryContext?.handoffSource === "originalRanges")
              return (deliveryContext.originalRanges ?? []).map(({ from, to }) =>
                text.slice(from, to),
              );
            return [text];
          })
          .filter(Boolean)
          .join("\n\n")
      : undefined;
    return ok({
      includeQueued,
      queued,
      deliveryQueue,
      inputs,
      text: message,
      images,
      missingImages,
      handoffText,
    });
  }
  private async deliverWithProjectRun(
    id: string,
    input: SendInput,
    acceptance: InputAcceptance | undefined,
    options: DeliveryOptions,
  ): Promise<Result<SendResult, OperationError>> {
    const { newConversation } = options;
    const prepare = () => this.readDeliveryInput(id, input, options);
    const check = () => {
      const refused = acceptance?.check?.();
      if (refused) return refused;
      const conversation = options.checkStage && this.store.get(id);
      return conversation
        ? this.runOptions.checkStart(conversation, options.checkStage === "owner")
        : null;
    };
    const preflight = check();
    if (preflight) return err(preflight);
    if (!newConversation && this.store.get(id)?.removedWorktreeId) await this.restoreWorktree(id);
    const initial = prepare();
    if (initial.isErr()) return err(initial.error);
    const active = this.executions.get(id);
    const previousIntent = active?.intent ?? null;
    const interruptBeforeAcceptance = options.interrupt && !options.afterAcceptance;
    const interruptsSdkTurn =
      interruptBeforeAcceptance &&
      active !== undefined &&
      !active.turnActive &&
      !active.streamEnded &&
      active.sdkTurnSeq !== undefined;
    const interruptedStart =
      interruptBeforeAcceptance && active && (!turnHasEnded(active) || interruptsSdkTurn)
        ? active.startSeq
        : null;
    let retiredThroughSeq: number | undefined;
    let stoppedTasks: number | null = null;
    const finishInterrupted = async (message: string): Promise<void> => {
      if (interruptedStart !== null && active)
        await this.recordInterruptedStop(id, active, interruptedStart, message, {
          retiredThroughSeq,
          stoppedTasks,
        });
    };
    const reject = async (error: OperationError): Promise<Result<never, OperationError>> => {
      await finishInterrupted(error.message);
      return err(error);
    };
    if (interruptBeforeAcceptance && active && !active.streamEnded) {
      const held = this.background.get(id)?.state;
      const tasksBefore = held ? stoppedTaskCount(held) : 0;
      try {
        await Promise.race([this.interrupt(id, "interrupt"), active.consuming]);
        stoppedTasks = tasksBefore;
      } catch (error) {
        if (interruptsSdkTurn) {
          if (this.executions.get(id) === active) active.intent = previousIntent;
          throw error;
        }
        const message = error instanceof Error ? error.message : "AI を停止できませんでした。";
        if (
          !turnHasEnded(active) &&
          active.startSeq === interruptedStart &&
          this.executions.get(id) === active
        ) {
          active.intent = previousIntent;
          active.refusedInterrupt = { startSeq: interruptedStart, message };
        }
        await finishInterrupted(message);
        throw error;
      }
      const refusal = check();
      if (refusal) return reject(refusal);
    }
    const withDeliveryWorkspace = <T>(operation: (worktreeId: string | null) => T) => {
      const workspace = acceptance?.workspace;
      if (!workspace) return this.store.withWorkspace(id, operation);
      return this.store.withWorktreeReservation((reservation) => {
        reservation.acquire([workspace.id]);
        return operation(this.store.get(id)?.worktreeId ?? null);
      });
    };
    const attemptDelivery = () =>
      withDeliveryWorkspace((worktreeId): Result<SendResult, OperationError> | Execution | null => {
        let refusal = check();
        if (refusal) return err(refusal);
        if (this.closing) return err(conflict());
        const c = this.store.get(id) ?? newConversation;
        if (!c) throw new Error("会話がありません。");
        const opened = this.executions.get(id);
        const resuming =
          c.runState === "stopped" || c.runState === "failed" || c.runState === "usage_limited";
        const settings =
          opened && resuming && turnHasEnded(opened) ? this.runOptions.projectSettings(c) : null;
        if (
          opened &&
          (opened.streamEnded ||
            (settings !== null &&
              (opened.model !== settings.model ||
                opened.permissionMode !== settings.permissionMode ||
                (opened.provider === "codex" &&
                  opened.harnessGeneration !== this.harnessGeneration))) ||
            opened.cwd !== (acceptance?.workspace?.path ?? c.cwd) ||
            opened.worktreeId !== (acceptance?.workspace?.id ?? worktreeId))
        )
          return opened;
        const prepared = prepare();
        if (prepared.isErr()) return err(prepared.error);
        const {
          includeQueued,
          queued,
          deliveryQueue,
          inputs,
          text,
          images,
          missingImages,
          handoffText,
        } = prepared.value;
        const prompt = providerPrompt(this, id, text);
        if (prompt.isErr()) return err(prompt.error);
        const hasStructuredComments = inputs.some((entry) => entry.timelineComments !== undefined);
        const legacyTexts = legacyDeliveryTexts(inputs);
        const receipts = queueReceipts(queued);
        const retract = this.retractRecord(c, opened, options.retractable && queued.length === 0);
        const deferred = options.afterAcceptance
          ? deferredInstruction({
              id: this.options.id(),
              conversationId: id,
              createdAt: this.options.clock.now(),
              input,
              queue: deliveryQueue,
              containsAnswers: handoffText !== undefined,
              prefix: options.prefix,
              stockIds: options.acceptedStockIds,
              original: options.acceptedOriginal,
            })
          : undefined;
        const event: ConversationEvent = {
          type: "user_message",
          payload: {
            text,
            images: images.map(({ path, mediaType }) => ({ path, media_type: mediaType })),
            origin: input.origin,
            ...(handoffText === undefined ? {} : { handoff_text: handoffText }),
            ...(hasStructuredComments
              ? {
                  timeline_comments: inputs.flatMap((entry) => entry.timelineComments ?? []),
                  ...(legacyTexts.length ? { timeline_legacy_texts: legacyTexts } : {}),
                }
              : {}),
            client_ids: [
              ...receipts.map(({ clientId }) => clientId),
              ...(input.clientId ? [input.clientId] : []),
            ],
            queued_ids: [
              ...new Set([
                ...deliveryQueueIds(queued),
                ...receipts.map(({ queuedId }) => queuedId),
                ...(deferred ? [deferred.id] : []),
              ]),
            ],
            client_receipts: [
              ...receipts.map(({ clientId, queuedId, createdAt }) => ({
                client_id: clientId,
                result: "queued" as const,
                queued_id: queuedId,
                received_at: createdAt,
              })),
              ...(input.clientId
                ? [
                    {
                      client_id: input.clientId,
                      ...(deferred
                        ? {
                            result: "queued" as const,
                            queued_id: deferred.id,
                            received_at: deferred.createdAt,
                          }
                        : { result: "delivered" as const, received_at: this.options.clock.now() }),
                    },
                  ]
                : []),
            ],
            ...(retract && !deferred ? { retract } : {}),
          },
        };
        let execution: Execution | undefined;
        let openingError: { cause: unknown } | undefined;
        let resumeClosedAt: number | null = null;
        let records: StoredEvent[];
        try {
          records = this.record(
            id,
            [...(acceptance?.events ?? []), ...(deferred ? [] : [event])],
            () => {
              if (newConversation) createConversation(this.store, newConversation);
              acceptance?.before?.();
              if (options.reopensAfterAcceptance)
                resumeClosedAt = this.store.get(id)?.closedAt ?? null;
              try {
                execution =
                  newConversation || acceptance?.workspace
                    ? this.store.withWorkspace(id, (actualId) =>
                        this.execution(this.store.get(id) ?? c, actualId),
                      )
                    : this.execution(c, worktreeId);
              } catch (error) {
                openingError = { cause: error };
                throw error;
              }
              if (deferred) {
                this.store.stageAccepted(deferred);
                if (queued.length) this.store.dequeue(id);
              } else {
                const seq =
                  (this.store.get(id)?.lastSeq ?? 0) + (acceptance?.events.length ?? 0) + 1;
                if (includeQueued) this.store.dequeue(id, seq);
                this.store.recordStockDelivery(id, queuedStockIds(input), seq);
              }
            },
            () =>
              withDeliveryWorkspace((actualWorktreeId) => {
                const current = this.store.get(id);
                refusal = check();
                if (refusal !== null || this.closing) return false;
                if (newConversation) {
                  if (current) refusal = conflict();
                  return current === null;
                }
                return (
                  current?.cwd === c.cwd &&
                  actualWorktreeId === worktreeId &&
                  (!includeQueued ||
                    JSON.stringify(this.store.queue(id)) === JSON.stringify(queued))
                );
              }),
            () => {
              const rejected = acceptance?.checkBeforeCommit?.();
              if (rejected) throw new InputRefused(rejected);
            },
          );
        } catch (error) {
          if (!opened && execution) {
            this.executions.delete(id);
            try {
              execution.session.close();
            } catch (closeError) {
              this.log(id, "未受理の実行を閉じられませんでした。", closeError);
            }
          }
          if (error instanceof InputRefused) return err(error.refusal);
          if (openingError && !newConversation && options.recordOpeningFailure !== false)
            this.record(id, [
              {
                type: "stopped",
                payload: {
                  reason: "error",
                  detail:
                    openingError.cause instanceof Error
                      ? openingError.cause.message
                      : "AI の実行に失敗しました。",
                  ...tasksBeforeStop(stoppedTasks),
                },
              },
            ]);
          throw error;
        }
        if (refusal) return err(refusal);
        if (!execution) return null;
        if (!opened) execution.consuming = this.consume(id, execution);
        const deliver = (activeExecution: Execution, record: StoredEvent) => {
          this.timers.cancel(id);
          activeExecution.rate = null;
          activeExecution.assistantError = null;
          activeExecution.intent = null;
          delete activeExecution.refusedInterrupt;
          activeExecution.startSeq = record.seq;
          activeExecution.turnActive = true;
          this.startBackgroundTurn(id, true);
          activeExecution.acceptedInputId = deferred?.id;
          activeExecution.inputOrigin = input.origin;
          activeExecution.responseStarted = false;
          activeExecution.reopening =
            resumeClosedAt === null
              ? null
              : {
                  closedAt: resumeClosedAt,
                  until:
                    record.createdAt +
                    (options.reopensAfterAcceptance === "stock"
                      ? RUNNER_IPC_TIMEOUT_MS + STOCK_SEND_SETTLEMENT_TIMEOUT_MS
                      : reopenWaitMs),
                };
          activeExecution.ended = new Promise((resolve) => {
            activeExecution.end = resolve;
          });
          this.wakeTurnWaiters(activeExecution);
          activeExecution.session.send({
            ...prompt.value,
            images: images.map(({ data, mediaType }) => ({ data, mediaType })),
            ...(retract && !deferred ? { uuid: retract.sdk_uuid } : {}),
            ...(c.previousImportCwd && {
              additionalContext: `作業ディレクトリが ${JSON.stringify(c.previousImportCwd)} から ${JSON.stringify(activeExecution.cwd)} に変わりました。今後は新しい作業ディレクトリで作業を続けてください。`,
            }),
          });
          if (missingImages)
            this.options.notice(
              id,
              `画像 ${missingImages} 件が見つからないため、外して届けました`,
              "info",
            );
        };
        if (deferred) {
          this.deliverAccepted(
            id,
            execution,
            deferred,
            Boolean(opened && options.interrupt),
            event,
            deliver,
          );
          if (queued.length) this.partsChanged(id, ["queue"]);
          return ok({ result: "queued", queuedId: deferred.id });
        }
        if (queued.length)
          this.partsChanged(
            id,
            queued.some((entry) => queuedStockIds(entry).length) ? ["queue", "stock"] : ["queue"],
          );
        const record = records.at(-1);
        if (!record) throw new Error("指示を記録できません。");
        deliver(execution, record);
        return ok({ result: "delivered", seq: record.seq });
      });
    for (;;) {
      let result: ReturnType<typeof attemptDelivery>;
      try {
        result = attemptDelivery();
      } catch (error) {
        await finishInterrupted(
          error instanceof Error ? error.message : "指示を届けられませんでした。",
        );
        throw error;
      }
      if (result === null) continue;
      if (!("session" in result)) return result.isErr() ? reject(result.error) : result;
      try {
        result.session.close();
      } catch (error) {
        if (!result.streamEnded) throw error;
        this.log(id, "終了した実行を閉じられませんでした。", error);
      }
      await result.consuming;
      if (this.executions.get(id) === result) {
        const refusal = check();
        if (refusal) return reject(refusal);
        if (result === active && result.startSeq === interruptedStart)
          retiredThroughSeq = this.store.get(id)?.lastSeq;
        this.executions.delete(id);
        this.forgetBackgroundTasks(id);
      }
    }
  }
  private retractRecord(
    c: Conversation,
    opened: Execution | undefined,
    eligible: boolean | undefined,
  ) {
    const sdkTurn =
      opened !== undefined &&
      !opened.turnActive &&
      !opened.streamEnded &&
      opened.sdkTurnSeq !== undefined;
    const held = this.background.get(c.id)?.state;
    if (!eligible || sdkTurn || c.backgroundTasks > 0 || (held && hasHeldTasks(held)))
      return undefined;
    const first = c.sessionId === null;
    const resumeAt = first ? null : this.store.resumePoint(c.id);
    if (!first && resumeAt === null) return undefined;
    return {
      sdk_uuid: this.options.uuid(),
      resume_at: resumeAt,
      first,
      before: { run_state: c.runState, stop_reason: c.stopReason, resets_at: c.resetsAt },
    };
  }
  waitPromptStarted(execution: Execution, uuid: string): Promise<void> {
    if (execution.startedPrompts.has(uuid) || execution.streamEnded) return Promise.resolve();
    return new Promise((resolve) => {
      execution.promptWaiters.push(() => {
        if (execution.startedPrompts.has(uuid) || execution.streamEnded) resolve();
        else void this.waitPromptStarted(execution, uuid).then(resolve);
      });
    });
  }
  private wakePromptWaiters(execution: Execution): void {
    for (const waiter of execution.promptWaiters.splice(0)) waiter();
  }
  async closeExecution(id: string, execution: Execution): Promise<void> {
    execution.session.close();
    await execution.consuming;
    if (this.executions.get(id) !== execution) return;
    this.executions.delete(id);
    this.forgetBackgroundTasks(id);
  }
  openExecution(c: Conversation, rebuild: NonNullable<OpenParams["resumeAt"]> | null) {
    const execution = this.store.withWorkspace(c.id, (worktreeId) =>
      this.execution(c, worktreeId, rebuild),
    );
    execution.consuming = this.consume(c.id, execution);
    return execution;
  }
  private async recordInterruptedStop(
    id: string,
    execution: Execution,
    startSeq: number,
    message: string,
    {
      retiredThroughSeq,
      stoppedTasks,
    }: { retiredThroughSeq?: number; stoppedTasks: number | null },
  ): Promise<void> {
    if (!turnHasEnded(execution)) return;
    const tasks =
      stoppedTasks === null
        ? {}
        : {
            ...tasksBeforeStop(stoppedTasks),
            tasks_stopped: true as const,
          };
    try {
      await this.retryConversationWrite(() =>
        this.record(
          id,
          [{ type: "stopped", payload: { reason: "error", detail: message, ...tasks } }],
          undefined,
          () => {
            const current = this.store.get(id);
            const running = this.executions.get(id);
            return (
              !this.closing &&
              current?.closedAt === null &&
              activeStates.includes(current.runState) &&
              execution.startSeq === startSeq &&
              turnHasEnded(execution) &&
              (running === execution ||
                (running === undefined && current.lastSeq === retiredThroughSeq))
            );
          },
        ),
      );
    } catch (error) {
      this.log(id, "割り込んだ番の停止を記録できませんでした。", error);
    }
  }
  private deliverAccepted(
    id: string,
    execution: Execution,
    instruction: AcceptedInstruction,
    interrupt: boolean,
    event: ConversationEvent,
    deliver: (execution: Execution, record: StoredEvent) => void,
  ) {
    const { id: instructionId } = instruction;
    let active = execution;
    this.trackAcceptedDelivery(id, instructionId, async () => {
      let stoppedTasks = 0;
      try {
        if (interrupt) {
          stoppedTasks = this.store.get(id)?.backgroundTasks ?? 0;
          await Promise.race([this.interrupt(id, "interrupt"), execution.consuming]);
          if (execution.turnActive) throw new Error("元の番の終了を確認できませんでした。");
          execution.session.close();
          await execution.consuming;
          this.executions.delete(id);
          this.forgetBackgroundTasks(id);
        } else if (execution.streamEnded) {
          throw new Error("AI との接続が切れました。");
        }
        this.store.withWorkspace(id, (worktreeId) => {
          const conversation = this.store.get(id);
          if (
            worktreeId !== execution.worktreeId ||
            conversation?.cwd !== execution.cwd ||
            conversation.closedAt !== null
          )
            throw new ConversationWorkspaceChanged();
          if (interrupt) {
            active = this.execution(conversation, worktreeId);
            active.consuming = this.consume(id, active);
          }
          const records = this.record(id, [event], () => {
            if (!this.store.removeAccepted(instructionId, (this.store.get(id)?.lastSeq ?? 0) + 1))
              throw new Error("受理済みの指示がありません。");
          });
          if (queuedStockIds(instruction).length) this.partsChanged(id, ["stock"]);
          const record = records.at(-1);
          if (!record) throw new Error("指示を記録できません。");
          deliver(active, record);
        });
      } catch (error) {
        await this.failAcceptedDelivery(
          id,
          active,
          instructionId,
          "差し戻しの指摘を AI に届けられませんでした。会話を開いて、もう一度指示してください。",
          error,
          stoppedTasks,
        );
      }
    });
  }
  private trackAcceptedDelivery(id: string, instructionId: string, action: () => Promise<void>) {
    const job = Promise.resolve()
      .then(action)
      .catch((error: unknown) => this.log(id, "差し戻しの失敗を記録できませんでした。", error))
      .finally(() => {
        if (this.acceptedDeliveries.get(id)?.job === job) this.acceptedDeliveries.delete(id);
      });
    this.acceptedDeliveries.set(id, { instructionId, job });
  }
  private async waitForAcceptedDelivery(id: string): Promise<void> {
    let delivery = this.acceptedDeliveries.get(id);
    while (delivery) {
      await delivery.job;
      delivery = this.acceptedDeliveries.get(id);
    }
  }
  drainAcceptedDeliveries(): Promise<unknown> {
    return Promise.all(
      [...this.acceptedDeliveries.keys()].map((id) => this.waitForAcceptedDelivery(id)),
    );
  }
  private async failAcceptedDelivery(
    id: string,
    execution: Execution,
    instructionId: string,
    message: string,
    error: unknown,
    stoppedTasks = 0,
  ) {
    if (this.executions.get(id) === execution) {
      execution.turnActive = false;
      this.executions.delete(id);
      execution.end();
      try {
        execution.session.close();
      } catch (closeError) {
        this.log(id, "実行を閉じられませんでした。", closeError);
      }
    }
    const stopped = {
      type: "stopped" as const,
      payload: {
        reason: "error" as const,
        detail: message,
        ...tasksBeforeStop(stoppedTasks),
      },
    };
    const restored = await this.retryConversationWrite(() => {
      const current = this.store.get(id);
      if (this.closing || !current || current.closedAt !== null || this.executions.has(id))
        return null;
      let restored = false;
      this.record(id, current.runState === "failed" ? [] : [stopped], () => {
        restored = this.store.recoverAccepted(instructionId);
      });
      return restored;
    });
    this.forgetBackgroundTasks(id);
    if (restored === null) return;
    if (restored) this.partsChanged(id, ["queue"]);
    this.log(id, message, error);
  }
  private async retryWhileWorktreeBusy(operation: () => Promise<void>): Promise<void> {
    for (;;) {
      try {
        return await operation();
      } catch (error) {
        if (!(error instanceof WorktreeActivityBusy) || this.closing) throw error;
        await new Promise<void>((resolve) => {
          this.options.clock.setTimeout(resolve, 100);
        });
      }
    }
  }
  private async retryConversationWrite<T>(write: () => T): Promise<T> {
    for (;;) {
      try {
        return write();
      } catch (error) {
        if (!(error instanceof ConversationWriteBusy)) throw error;
        await new Promise<void>((resolve) => {
          this.options.clock.setTimeout(resolve, 100);
        });
      }
    }
  }
  private failExecution(id: string, execution: Execution, message: string) {
    if (this.executions.get(id) !== execution) return;
    try {
      execution.session.close();
    } catch (error) {
      this.log(id, "実行を閉じられませんでした。", error);
      return;
    }
    execution.end();
    this.executions.delete(id);
    this.record(id, [{ type: "stopped", payload: { reason: "error", detail: message } }]);
    this.forgetBackgroundTasks(id);
  }
  prepareStop(id: string, intent: "user" | "dependency_withdrawn" = "user") {
    const execution = this.executions.get(id);
    const accepted = this.acceptedDeliveries.get(id)?.instructionId;
    const seq = execution?.startSeq;
    const last = this.store.get(id)?.lastSeq;
    return () =>
      this.stop(
        id,
        () => {
          const current = this.executions.get(id);
          return accepted
            ? current?.acceptedInputId === accepted
            : execution === current &&
                (current ? current.startSeq === seq : this.store.get(id)?.lastSeq === last);
        },
        () => {
          const current = this.executions.get(id);
          if (current)
            this.failExecution(id, current, "AI の番を停止できなかったため実行を閉じました。");
        },
        undefined,
        intent,
      );
  }
  private retireEndedExecution(id: string, execution: Execution): void {
    if (this.executions.get(id) !== execution) return;
    this.executions.delete(id);
    try {
      execution.session.close();
    } catch (error) {
      this.log(id, "終了した実行を閉じられませんでした。", error);
    }
    this.forgetBackgroundTasks(id);
  }

  private async consume(id: string, execution: Execution): Promise<void> {
    let failure: { error: unknown } | undefined;
    try {
      for await (const output of execution.session.output)
        await this.retryWhileWorktreeBusy(() => this.output(id, execution, output));
    } catch (error) {
      failure = { error };
    } finally {
      execution.streamEnded = true;
      execution.reports.close();
      execution.end();
      this.wakeTurnWaiters(execution);
      this.wakePromptWaiters(execution);
    }
    if (this.executions.get(id) !== execution) return;
    const refusedInterrupt = execution.refusedInterrupt;
    if (refusedInterrupt && refusedInterrupt.startSeq === execution.startSeq) {
      delete execution.refusedInterrupt;
      void this.serial(id, async () => {
        await this.recordInterruptedStop(
          id,
          execution,
          refusedInterrupt.startSeq,
          refusedInterrupt.message,
          { stoppedTasks: null },
        );
        if (execution.provider === "codex") this.retireEndedExecution(id, execution);
        return ok(undefined);
      });
      return;
    }
    const instructionId = execution.acceptedInputId;
    if (instructionId && execution.turnActive && execution.intent === null && !this.closing) {
      const prior = this.acceptedDeliveries.get(id)?.job;
      this.trackAcceptedDelivery(id, instructionId, async () => {
        if (prior) await prior;
        if (
          this.executions.get(id) !== execution ||
          execution.acceptedInputId !== instructionId ||
          !execution.turnActive ||
          execution.intent !== null ||
          this.closing
        )
          return;
        const message = "差し戻しの後に AI との接続が切れました。";
        await this.failAcceptedDelivery(id, execution, instructionId, message, failure?.error);
      });
      return;
    }
    if (execution.provider === "codex") {
      execution.question?.reject(new Error("Codex の実行は終了しました。"));
      delete execution.question;
      execution.permission?.resolve({ behavior: "deny", message: "Codex の実行は終了しました。" });
      delete execution.permission;
    }
    if (!failure) {
      if (execution.provider === "codex") this.retireEndedExecution(id, execution);
      return;
    }
    const { error } = failure;
    if (!this.closing)
      try {
        this.record(id, [
          {
            type: "stopped",
            payload: {
              reason: "error",
              detail: error instanceof Error ? error.message : "AI の実行に失敗しました。",
            },
          },
        ]);
      } catch (recordError) {
        this.log(id, "AI の停止を記録できませんでした。", recordError);
      }
    this.log(id, "AI の実行に失敗しました。", error);
    this.retireEndedExecution(id, execution);
  }
  private async output(id: string, execution: Execution, output: AgentOutput): Promise<void> {
    if (this.executions.get(id) !== execution) return;
    if (output.kind === "background_tasks") {
      this.updateBackgroundTasks(id, { kind: "tasks", tasks: output.tasks });
      return;
    }
    if (output.kind === "task_activity") {
      this.updateBackgroundTasks(id, {
        kind: "activity",
        taskId: output.taskId,
        parentToolUseId: output.parentToolUseId,
      });
      return;
    }
    if (output.kind === "background_task") {
      if (output.running && (output.toolUseId !== null || output.parentTaskId !== null))
        this.updateBackgroundTasks(id, {
          kind: "task_started",
          taskId: output.taskId,
          toolUseId: output.toolUseId,
          parentTaskId: output.parentTaskId,
        });
      return;
    }
    if ("parentToolUseId" in output && output.parentToolUseId !== null)
      this.updateBackgroundTasks(id, {
        kind: "activity",
        taskId: null,
        parentToolUseId: output.parentToolUseId,
      });
    if (
      (output.kind === "message_start" ||
        output.kind === "assistant_text" ||
        output.kind === "tool_use") &&
      output.parentToolUseId === null &&
      !this.closing &&
      !this.background.get(id)?.state.turnActive
    ) {
      this.startBackgroundTurn(id, false);
      execution.sdkTurnSeq = this.store.get(id)?.lastSeq ?? 0;
      execution.ended = new Promise((resolve) => {
        execution.end = resolve;
      });
      this.wakeTurnWaiters(execution);
    }
    if (
      output.kind === "prompt_started" ||
      output.kind === "message_start" ||
      output.kind === "assistant_text" ||
      output.kind === "tool_use"
    )
      execution.awaitingRebuildResult = false;
    if (output.kind === "prompt_started") {
      if (output.turnId !== undefined) this.store.recordTurnId(id, output.uuid, output.turnId);
      execution.startedPrompts.add(output.uuid);
      this.wakePromptWaiters(execution);
      return;
    }
    if (output.kind === "init") {
      const sessionSaved = this.store.get(id)?.sessionId !== output.sessionId;
      this.store.transaction(() => this.store.session(id, output.sessionId));
      recordInitStatusLine(this.statusLineDeps, id, output, sessionSaved);
      this.checkHarness(id, execution, output);
      execution.initialized = true;
      void this.rememberLiveCommands(id, execution).catch((error: unknown) =>
        this.log(id, "スキルの一覧を取れませんでした。", error),
      );
      return;
    }
    if (
      output.kind === "message_start" ||
      output.kind === "text_delta" ||
      output.kind === "output_chars" ||
      output.kind === "message_usage"
    ) {
      if (output.parentToolUseId !== null) return;
      if (output.kind === "text_delta")
        this.signal({ type: "delta", conversationId: id, text: output.text });
      this.countOutputTokens(id, output);
      return;
    }
    if (output.kind === "assistant_error") {
      execution.assistantError = output;
      return;
    }
    if (output.kind === "context_usage") {
      execution.contextUsage = { model: output.model, tokens: output.tokens };
      return;
    }
    if (output.kind === "effort") {
      execution.effort = output.level;
      return;
    }
    if (output.kind === "usage_windows") {
      recordUsageWindowsEvent(this.usageWindows, execution.provider, output);
      return;
    }
    if (output.kind === "rate_limit") {
      execution.rate = output;
      if (execution.provider === "claude")
        recordRateLimit(this.store, output, this.options.clock.now());
      recordRateLimitWindow(this.usageWindows, execution.provider, output);
      this.log(id, JSON.stringify(output.raw));
      return;
    }
    if (output.kind === "turn_end") {
      const assistantError = execution.assistantError;
      execution.assistantError = null;
      if (this.closing) {
        execution.end();
        return;
      }
      if (execution.awaitingRebuildResult) {
        execution.awaitingRebuildResult = false;
        if (output.subtype === "success") return;
      }
      if (
        execution.retracting !== undefined &&
        execution.turnActive &&
        execution.startSeq === execution.retracting &&
        !responseStarted(this.store.events(id), execution.retracting)
      ) {
        this.updateBackgroundTasks(id, { kind: "turn_ended" });
        execution.turnActive = false;
        delete execution.sdkTurnSeq;
        execution.end();
        return;
      }
      const stop = classifyStop(
        output,
        execution.rate,
        assistantError?.error ?? null,
        execution.intent,
      );
      if (stop.stopped?.reason === "api_error") {
        const message = output.errorDetail || assistantError?.errorDetail || assistantError?.error;
        const status = output.apiErrorStatus == null ? undefined : `HTTP ${output.apiErrorStatus}`;
        const detail = [message, status].filter(Boolean).join("\n");
        if (detail)
          stop.stopped.detail = detail
            .replace(/\b(Bearer\s+)[\w.~/+=*-]+/gi, "$1[REDACTED]")
            .replace(
              /\b((?:x-api-key|api[_-]key|access[_-]token)"?\s*[:=]\s*"?)[^\s",&]+/gi,
              "$1[REDACTED]",
            )
            .replace(/\bsk-[\w*-]+/g, "[REDACTED]");
      }
      const autoClosed: { value: AutoClosed | null } = { value: null };
      const records = this.record(
        id,
        [
          ...this.turnEndEvents(id, execution, output, stop.state === "idle"),
          ...(stop.stopped ? [{ type: "stopped" as const, payload: stop.stopped }] : []),
        ],
        () => {
          this.applyBackgroundTasks(id, { kind: "turn_ended" });
        },
        undefined,
        (recorded) => {
          const end = recorded.find((event) => event.type === "turn_end");
          if (end) {
            if (
              stop.state === "idle" &&
              output.subtype === "success" &&
              !output.localOnly &&
              execution.turnActive &&
              this.store.get(id)?.previousImportCwd
            )
              this.store.clearPreviousImportCwd(id);
            autoClosed.value = this.closeIfDone(id, end.createdAt);
          }
        },
      );
      if (execution.provider === "claude") execution.harnessLoaded = false;
      recordTurnStatusLine(this.statusLineDeps, id, {
        end: output,
        context: execution.contextUsage ?? null,
        effort: execution.effort,
      });
      execution.contextUsage = null;
      delete execution.effort;
      void this.usageQuery.afterTurn(execution.provider, execution.session, (message, error) =>
        this.options.warn?.(
          { conversationId: id, issueId: this.store.get(id)?.issueId ?? null },
          message,
          error,
        ),
      );
      const end = records.find((e) => e.type === "turn_end");
      if (end)
        this.signal({
          type: "turnEnded",
          conversationId: id,
          startSeq: execution.startSeq,
          endSeq: end.seq,
          subtype: output.subtype,
        });
      this.log(
        id,
        `番が終わりました: ${output.subtype}; cost_usd=${output.costUsd}; duration_ms=${output.durationMs}`,
      );
      const intent = execution.intent;
      const finishedSeq = execution.startSeq;
      const reopening = execution.reopening;
      execution.turnActive = false;
      delete execution.sdkTurnSeq;
      execution.end();
      if (autoClosed.value) {
        execution.reports.close();
        this.signal({ type: "autoClosed", conversationId: id, closed: autoClosed.value });
      }
      if (stop.state === "usage_limited") {
        const stopped = records.find((record) => record.type === "stopped");
        this.scheduleUsageResume(
          id,
          reopening && stopped ? { ...reopening, stopSeq: stopped.seq } : undefined,
        );
      }
      if (
        output.subtype === "success" &&
        !stop.stopped &&
        intent === null &&
        this.store.queue(id).length
      )
        void this.serial(id, async () => {
          const current = this.store.get(id);
          if (
            !this.closing &&
            !this.releases.has(id) &&
            this.executions.get(id) === execution &&
            execution.startSeq === finishedSeq &&
            current?.runState === "idle" &&
            (current.closedAt === null || this.reopenWait(current, reopening) > 0) &&
            this.store.queue(id).length
          ) {
            const result = await this.deliver(
              id,
              { text: "", images: [], origin: "queued" },
              undefined,
              { omitMissingImages: true, checkStage: "accepted" },
            );
            if (result.isErr()) {
              this.log(id, "預かった指示を届けられませんでした。", result.error.message);
              this.options.notice(id, result.error.message, "error");
            }
            return result.map(() => undefined);
          }
          return ok(undefined);
        });
      return;
    }
    if (output.kind === "subagent_started" || output.kind === "subagent_ended") {
      this.recordSubagent(id, output);
      return;
    }
    this.recordAssistantOutput(
      id,
      execution,
      output.kind === "tool_result"
        ? toolResultEvents(output, (image) =>
            this.store.recorded(id, output.uuid) ? null : this.writeToolImage(id, image),
          )
        : outputEvents(output),
    );
  }
  private closeIfDone(id: string, turnEndAt: number): AutoClosed | null {
    const autoClose = this.options.autoClose;
    if (!autoClose) return null;
    try {
      return this.store.transaction(() =>
        autoClose.closeIfDone(id, turnEndAt, this.options.clock.now()),
      );
    } catch (error) {
      this.log(id, "会話を自動で閉じるかを判定できませんでした。", error);
      return null;
    }
  }
  private checkHarness(
    id: string,
    execution: Execution,
    output: Extract<AgentOutput, { kind: "init" }>,
  ): void {
    const harness = execution.harness;
    const leases = this.options.harness;
    if (!harness || !leases) return;
    const passed = (path: string | null) => path !== null && leases.samePath(path, harness.path);
    execution.harnessLoaded = output.plugins.some((plugin) => passed(plugin.path));
    if (execution.initialized || execution.harnessLoaded) return;
    const reason =
      output.pluginErrors.find((error) => passed(error.path))?.message ?? "理由は分かりません";
    this.options.notice(id, `ハーネスのプラグインを読み込めませんでした: ${reason}`, "error");
  }
  private turnEndEvents(
    id: string,
    execution: Execution,
    output: Extract<AgentOutput, { kind: "turn_end" }>,
    normalCompletion: boolean,
  ): ConversationEvent[] {
    const harness = execution.harness;
    const revision = this.store.providerRevision(id);
    const inputSeq =
      normalCompletion && revision > 0 && execution.turnActive && execution.startSeq > revision
        ? execution.startSeq
        : undefined;
    return outputEvents(output).map((event) =>
      event.type === "turn_end"
        ? {
            ...event,
            payload: {
              ...event.payload,
              ...(inputSeq === undefined ? {} : { input_seq: inputSeq }),
              ...(harness
                ? {
                    harness: {
                      name: harness.name,
                      version: harness.version,
                      commit: harness.commit,
                      loaded: execution.harnessLoaded,
                    },
                  }
                : {}),
            },
          }
        : event,
    );
  }
  private get statusLineDeps() {
    return { store: this.store, changed: (id: string) => this.partsChanged(id, ["status_line"]) };
  }
  private recordSubagent(
    id: string,
    output: Extract<AgentOutput, { kind: "subagent_started" | "subagent_ended" }>,
  ): void {
    const starts = this.store.subagentStarts(id, output.taskId);
    if (output.kind === "subagent_ended") {
      if (!starts.length) return;
      this.record(id, [subagentEvent(output, starts.at(-1)!.agentToolUseId)]);
      return;
    }
    const agent =
      output.toolUseId !== null && this.store.hasLaunchTool(id, output.toolUseId)
        ? output.toolUseId
        : (starts.find((start) => start.agentToolUseId !== null)?.agentToolUseId ?? null);
    if (agent === null)
      this.log(id, `サブエージェントを起動したツールの実行が分かりません: ${output.taskId}`);
    else
      this.updateBackgroundTasks(id, {
        kind: "task_started",
        taskId: output.taskId,
        toolUseId: agent,
        parentTaskId: null,
      });
    this.record(id, [subagentEvent(output, agent)]);
  }
  private countOutputTokens(id: string, output: CountedOutput): void {
    const previous = this.outputTokens.get(id) ?? emptyOutputTokens;
    const next = countOutputTokens(previous, output);
    this.outputTokens.set(id, next);
    const tokens = outputTokenTotal(next);
    if (tokens !== outputTokenTotal(previous))
      this.signal({ type: "outputTokens", conversationId: id, tokens });
  }
  private writeToolImage(id: string, image: { mediaType: string; data: Buffer }): string | null {
    const writer = this.options.toolImages;
    if (!writer) return null;
    const imageId = this.options.id();
    const written = writer.write(id, imageId, image.mediaType, image.data);
    if (written.isOk()) return imageId;
    this.log(id, "ツールの結果の画像を保存できませんでした。", written.error.message);
    return null;
  }
  private recordAssistantOutput(id: string, execution: Execution, events: ConversationEvent[]) {
    if (
      !execution.turnActive ||
      execution.responseStarted ||
      execution.inputOrigin === "answer_text" ||
      !events.some((event) => startsAssistantResponse(event.type))
    ) {
      this.record(id, events);
      return;
    }

    let started = false;
    let answersChanged = false;
    this.record(id, events, undefined, undefined, (recorded) => {
      started = recorded.some((event) => startsAssistantResponse(event.type));
      if (started) answersChanged = this.store.clearQuestionsBefore(id, execution.startSeq);
    });
    execution.responseStarted = started;
    if (answersChanged) this.partsChanged(id, ["answers"]);
  }
  private async rememberLiveCommands(
    id: string,
    execution: Execution,
  ): Promise<Command[] | undefined> {
    const conversation = this.store.get(id);
    if (!conversation) return undefined;
    const { projectId, provider } = conversation;
    const commands = await execution.session.commands();
    if (execution.streamEnded || this.executions.get(id) !== execution) return undefined;
    if (execution.harnessGeneration === this.harnessGeneration)
      this.options.commands?.remember(id, projectId, provider, commands);
    return commands;
  }
  harnessChanged(): void {
    this.harnessGeneration++;
    this.options.commands?.clear();
  }
  async commands(id: string): Promise<Result<CommandsResult, CommandsError>> {
    const conversation = this.store.get(id);
    if (!conversation) return err({ code: "not_found", message: "会話がありません。" });
    const { projectId, provider } = conversation;
    const projectKey = `${provider}:${projectId}`;
    const execution = this.executions.get(id);
    if (execution?.initialized && !execution.streamEnded) {
      const live = await this.rememberLiveCommands(id, execution).catch((error: unknown) => {
        this.log(id, "スキルの一覧を取れませんでした。", error);
        return undefined;
      });
      if (live) return ok({ commands: live, loading: false });
    }
    const remembered = this.options.commands?.read(id, projectId, provider);
    if (remembered) return ok({ commands: remembered, loading: false });
    const failure = this.commandFailures.get(projectKey);
    if (failure !== undefined) {
      this.commandFailures.delete(projectKey);
      return err({
        code: "commands_failed",
        message: `スキルの一覧を読み込めませんでした: ${failure}`,
      });
    }
    if (!this.commandLoads.has(projectKey)) {
      const lease = this.options.harness?.borrow() ?? null;
      const generation = this.harnessGeneration;
      const load = Promise.resolve()
        .then(() =>
          this.options.agent.commands({
            cwd: conversation.cwd,
            provider,
            ...(lease ? { harness: { path: lease.current.path } } : {}),
          }),
        )
        .catch((error: unknown) =>
          err({ message: error instanceof Error ? error.message : "一覧を取れませんでした" }),
        )
        .then((result) => {
          if (generation !== this.harnessGeneration) return;
          if (result.isOk()) this.options.commands?.remember(id, projectId, provider, result.value);
          else this.commandFailures.set(projectKey, result.error.message);
        })
        .finally(() => {
          lease?.release();
          this.commandLoads.delete(projectKey);
        });
      this.commandLoads.set(projectKey, load);
    }
    return ok({ commands: [], loading: true });
  }
  private requestDecision(
    id: string,
    execution: Execution | undefined,
    fromSubagent: boolean,
  ): RequestDecision {
    if (!execution || this.executions.get(id) !== execution || execution.streamEnded)
      return "refuse";
    if (execution.turnActive) return execution.intent === null ? "accept" : "refuse";
    if (execution.sdkTurnSeq === undefined) return fromSubagent ? "refuse" : "wait";
    const conversation = this.store.get(id);
    return execution.intent === null &&
      conversation !== null &&
      this.runOptions.acceptsSdkTurnRequest(conversation)
      ? "accept"
      : "refuse";
  }
  private whenTurnStarts(
    id: string,
    execution: Execution,
    fromSubagent: boolean,
    decided: (accepted: boolean) => void,
  ): void {
    execution.turnWaiters.push(() => {
      const decision = this.requestDecision(id, execution, fromSubagent);
      if (decision === "wait") this.whenTurnStarts(id, execution, fromSubagent, decided);
      else decided(decision === "accept");
    });
  }
  private wakeTurnWaiters(execution: Execution): void {
    for (const waiter of execution.turnWaiters.splice(0)) waiter();
  }
  private decideRequest<T>(
    id: string,
    execution: Execution | undefined,
    fromSubagent: boolean,
    accept: (execution: Execution) => Promise<T>,
    refuse: () => Promise<T>,
  ): Promise<T> {
    const decision = this.requestDecision(id, execution, fromSubagent);
    if (decision === "refuse" || !execution) return refuse();
    if (decision === "accept") return accept(execution);
    return new Promise<T>((resolve, reject) => {
      this.whenTurnStarts(id, execution, fromSubagent, (accepted) => {
        try {
          (accepted ? accept(execution) : refuse()).then(resolve, reject);
        } catch (error) {
          reject(error);
        }
      });
    });
  }
  private question(
    id: string,
    execution: Execution | undefined,
    request: QuestionRequest,
  ): Promise<Record<string, string>> {
    return this.decideRequest(
      id,
      execution,
      request.fromSubagent === true,
      (accepted) => {
        const revision = this.store.providerRevision(id);
        const requestId = revision > 0 ? `${revision}:${request.requestId}` : request.requestId;
        this.recordAssistantOutput(id, accepted, [
          {
            type: "question",
            payload: {
              request_id: requestId,
              questions: request.questions,
              ...(request.secret ? { secret: request.secret } : {}),
            },
          },
        ]);
        return new Promise((resolve, reject) => {
          accepted.question = { request: { ...request, requestId }, resolve, reject };
        });
      },
      () => Promise.reject(new Error("この番は終了しました。")),
    );
  }
  private askPermission(
    id: string,
    execution: Execution | undefined,
    request: PermissionRequest,
  ): Promise<PermissionDecision> {
    return this.decideRequest<PermissionDecision>(
      id,
      execution,
      request.fromSubagent === true,
      (accepted) => {
        const revision = this.store.providerRevision(id);
        const requestId = revision > 0 ? `${revision}:${request.requestId}` : request.requestId;
        this.recordAssistantOutput(id, accepted, [
          {
            type: "permission_request",
            payload: {
              request_id: requestId,
              tool_name: request.toolName,
              input: request.input,
              ...(request.title === undefined ? {} : { title: request.title }),
              ...(request.reason === undefined ? {} : { reason: request.reason }),
              ...(request.blockedPath === undefined ? {} : { blocked_path: request.blockedPath }),
            },
          },
        ]);
        return new Promise((resolve) => {
          accepted.permission = { request: { ...request, requestId }, resolve };
        });
      },
      () => Promise.resolve({ behavior: "deny", message: "この番は終了しました。" }),
    );
  }
  async interrupt(id: string, intent: StopIntent): Promise<void> {
    const execution = this.executions.get(id);
    if (!execution) return;
    execution.intent = intent;
    execution.question?.reject(new Error("開発者が割り込んだ"));
    delete execution.question;
    execution.permission?.resolve({ behavior: "deny", message: "開発者が割り込んだ" });
    delete execution.permission;
    await execution.session.interrupt();
    await execution.ended;
    if (this.closing || this.executions.get(id) !== execution) return;
    try {
      this.updateBackgroundTasks(id, { kind: "stopped" });
    } catch (error) {
      this.log(id, "バックグラウンドのタスクの数を戻せませんでした。", error);
    }
  }
  stop = stop.bind(this);
  resume = resume.bind(this);
  fork = fork.bind(this);
  retract = retract.bind(this);
  answer = answer.bind(this);
  permission = permission.bind(this);
  release = release.bind(this);
  releaseAutoClosed = releaseAutoClosed.bind(this);
  private reopenWait(c: Conversation, reopening: Reopening | null): number {
    return reopening && c.closedAt === reopening.closedAt
      ? Math.max(0, reopening.until - this.options.clock.now())
      : 0;
  }
  scheduleUsageResume(id: string, reopening?: Reopening & { stopSeq: number }): void {
    const c = this.store.get(id);
    if (!c || c.runState !== "usage_limited" || this.store.isUsageTimerRetired(id, c.lastSeq))
      return;
    if (c.closedAt !== null && this.reopenWait(c, reopening ?? null) === 0) return;
    const stopSeq = reopening?.stopSeq ?? this.store.latestStopSeq(id);
    const sameStop = () => this.store.latestStopSeq(id) === stopSeq;
    this.timers.schedule(
      id,
      c.resetsAt,
      async (current) => {
        let projectBusy = false;
        await this.resume(id, "usage_limit", {
          usageTimerCurrent: () => current() && sameStop(),
          onProjectBusy: () => {
            projectBusy = true;
          },
        });
        const latest = this.store.get(id);
        if (projectBusy && latest?.runState === "usage_limited" && sameStop()) return 250;
      },
      reopening
        ? () => {
            if (this.closing || this.releases.has(id)) return null;
            const latest = this.store.get(id);
            if (latest?.runState !== "usage_limited" || !sameStop()) return null;
            const remaining = this.reopenWait(latest, reopening);
            return remaining > 0 ? Math.min(remaining, 100) : null;
          }
        : undefined,
    );
  }
  async shutdown(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.timers.clear();
    for (const entry of this.background.values()) entry.cancelTimer?.();
    this.background.clear();
    this.releases.clear();
    await Promise.all(
      [...this.executions].map(async ([id, execution]) => {
        if (activeStates.includes(this.store.get(id)?.runState ?? "idle"))
          await this.interrupt(id, "user");
        execution.session.close();
        await execution.consuming;
      }),
    );
    this.executions.clear();
  }
}
