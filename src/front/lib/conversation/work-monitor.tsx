import { useMemo, useSyncExternalStore } from "react";
// oxlint-disable-next-line no-restricted-imports -- 外部システムとの同期: 右に表示する会話の配信を、表示を閉じるまで購読する
import { useEffect } from "react";
import { TaskDetailPane, taskDetailLines } from "../../components/task-detail-pane";
import {
  TimelinePane,
  nextTree,
  selectedTree,
  timelineLines,
} from "../../components/timeline-pane";
import { WorkingLine, fullMotion, type MotionPreference } from "../../components/working-line";
import { WaitingLine } from "../../components/waiting-line";
import { turnProgress } from "../../../shared/activity/last-action";
import { progressResponseSchema, type ProgressResponse } from "../../../shared/progress/schema";
import type { ServerMessage } from "../../../shared/ws";
import type { ActionContext } from "../../buffer/keymap/registry";
import { isTimelineView } from "../../buffer/right-window";
import { timelineFailure, timelineNote } from "../timeline-lines";
import type { TabStorage } from "../recap/read-tracking";
import { timelineActions } from "../work-actions";
import type { ConversationSession } from "./session";

export type ProgressTarget = { kind: "conversation" | "issue"; id: string };
export type ProgressApi = (target: ProgressTarget) => Promise<ProgressResponse>;
export function createProgressApi(fetcher: typeof fetch): ProgressApi {
  return async ({ kind, id }) => {
    const response = await fetcher(
      `/api/${kind === "issue" ? "issues" : "conversations"}/${encodeURIComponent(id)}/progress`,
    );
    const value: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = value as { error?: { message?: string } } | undefined;
      throw new Error(
        error?.error?.message ?? "作業の状況を取得できませんでした。もう一度開いてください。",
      );
    }
    return progressResponseSchema.parse(value);
  };
}

type TimelineView = "timeline" | "timeline-task";
type TimelineSnapshot = { data: ProgressResponse | null; error: string | null; version: number };

export type WorkMonitorOptions = {
  api: ProgressApi;
  storage: TabStorage;
  now: () => number;
  schedule: (fn: () => void, milliseconds: number) => () => void;
  motion?: MotionPreference;
};

export class WorkMonitor {
  private state: TimelineSnapshot = { data: null, error: null, version: 0 };
  private taskId: string | null;
  private treeId: string | null;
  private request = 0;
  private users = 0;
  private stop: (() => void) | undefined;
  private listeners = new Set<() => void>();
  private cancelTimer: (() => void) | undefined;
  private readonly url: string;
  private readonly positionScope: string;
  readonly target: ProgressTarget;
  private readonly conversation: ConversationSession;
  private readonly options: WorkMonitorOptions;

  constructor(
    conversation: ConversationSession,
    options: WorkMonitorOptions,
    target: ProgressTarget = { kind: "conversation", id: conversation.id },
  ) {
    this.conversation = conversation;
    this.options = options;
    this.target = target;
    this.url = `/${target.kind === "issue" ? "issues" : "conversations"}/${encodeURIComponent(target.id)}`;
    this.positionScope =
      target.kind === "issue"
        ? `${this.url}:conversation:${encodeURIComponent(conversation.id)}`
        : this.url;
    this.treeId = this.options.storage.getItem(`sukuna:timeline:tree:${this.positionScope}`);
    this.taskId =
      target.kind === "conversation"
        ? this.options.storage.getItem(`sukuna:timeline:task:${this.url}`)
        : null;
  }

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  now = () => this.options.now();
  schedule = (fn: () => void, milliseconds: number) => this.options.schedule(fn, milliseconds);
  get motion(): MotionPreference {
    return this.options.motion ?? fullMotion;
  }
  get conversationId(): string {
    return this.conversation.id;
  }

  connect(): () => void {
    if (this.users++ === 0) this.stop = this.start();
    return () => {
      if (--this.users !== 0) return;
      this.stop?.();
      this.stop = undefined;
    };
  }

  private start(): () => void {
    const { controller } = this.conversation;
    const register = (
      name: string,
      label: string,
      view: TimelineView,
      run: (context: ActionContext) => void | Promise<void>,
    ) =>
      controller.actions.register({
        name,
        label,
        where: view === "timeline" ? "タイムライン" : "タスクの詳細",
        group: "そのほか",
        views: [view],
        run,
      });
    const removers = [
      this.conversation.registerStop(),
      register(timelineActions.next.name, timelineActions.next.label, "timeline", () =>
        this.shift(1),
      ),
      register(timelineActions.prev.name, timelineActions.prev.label, "timeline", () =>
        this.shift(-1),
      ),
      register("timeline.task", "タスクの詳細を開く", "timeline", ({ window }) => {
        const taskId = controller.currentLine(window)?.id;
        if (
          taskId === undefined ||
          !this.state.data?.timeline?.tasks.some((task) => task.id === taskId)
        )
          return;
        if (this.target.kind === "issue") {
          controller.openRight({
            view: "timeline-task",
            target: this.target.id,
            task: { id: taskId, conversationId: this.conversation.id },
          });
        } else {
          this.taskId = taskId;
          this.options.storage.setItem(`sukuna:timeline:task:${this.url}`, taskId);
          controller.openRight({ view: "timeline-task", target: this.target.id });
        }
      }),
      register("timeline.continue", "続きを依頼する", "timeline", async () => {
        const tree = selectedTree(this.state.data?.timeline ?? null, this.treeId);
        if (tree) await this.conversation.continueTimeline(tree.title);
      }),
      register("timeline.consult", "このタスクについて相談する", "timeline-task", async () => {
        const selected = this.selectedTask();
        const task = this.state.data?.timeline?.tasks.find(({ id }) => id === selected);
        if (!task) return;
        const opening = controller.right.openingRevision();
        const promptId = controller.snapshot().promptId;
        await this.conversation.consultTimeline(
          task,
          () =>
            controller.right.openingRevision() === opening &&
            controller.snapshot().promptId === promptId,
        );
      }),
    ];
    let opening = controller.right.openingRevision();
    let screen = controller.screenOpening();
    const unsubscribeRight = controller.subscribe(() => {
      const next = controller.right.openingRevision();
      if (next === opening) return;
      const nextScreen = controller.screenOpening();
      const navigating = nextScreen !== screen;
      opening = next;
      screen = nextScreen;
      if (!navigating && this.visible()) void this.refresh();
    });
    const request = this.request;
    queueMicrotask(() => {
      if (request === this.request) this.loaded();
    });
    this.scheduleTick();
    return () => {
      unsubscribeRight();
      removers.forEach((remove) => remove());
      this.cancelTimer?.();
      this.cancelTimer = undefined;
      this.request++;
    };
  }

  private scheduleTick(): void {
    this.cancelTimer = this.options.schedule(() => {
      if (this.visible() || this.conversation.snapshot().data?.conversation.runState === "working")
        this.paint();
      this.scheduleTick();
    }, 30_000);
  }

  private visible(): boolean {
    const right = this.conversation.controller.right.current;
    return right?.target === this.target.id && isTimelineView(right.view);
  }

  loaded(): void {
    if (this.users === 0) return;
    if (this.visible() || this.conversation.snapshot().data?.conversation.runState === "working")
      void this.refresh();
  }

  receive(message: ServerMessage): void {
    if (
      (message.type === "changed" &&
        message.payload.parts?.includes("timeline") &&
        this.visible()) ||
      (message.type === "changed" && message.payload.parts?.includes("stage")) ||
      (message.type === "state" &&
        message.payload.run_state === "working" &&
        this.conversation.snapshot().data?.conversation.runState !== "working")
    )
      void this.refresh();
  }

  open(): void {
    this.conversation.controller.openRight({ view: "timeline", target: this.target.id });
  }

  private async refresh(): Promise<void> {
    const request = ++this.request;
    try {
      const conversation = this.conversation.snapshot().data?.conversation;
      const issueId =
        this.target.kind === "issue"
          ? this.target.id
          : conversation && ["triage", "design", "impl"].includes(conversation.kind)
            ? conversation.issueId
            : undefined;
      const issueProgress = issueId
        ? await this.options.api({ kind: "issue", id: issueId }).catch(() => null)
        : null;
      const result =
        issueProgress?.conversationId === this.conversation.id
          ? issueProgress
          : await this.options.api({ kind: "conversation", id: this.conversation.id });
      if (request !== this.request) return;
      const previous = this.state.data;
      const data =
        result.readError && !result.timeline && previous?.conversationId === result.conversationId
          ? { ...result, timeline: previous.timeline }
          : result;
      this.state = { ...this.state, data, error: null };
      if (
        data.timeline &&
        this.treeId !== null &&
        !data.timeline.trees.some(({ id }) => id === this.treeId)
      ) {
        this.treeId = null;
        this.options.storage.removeItem(`sukuna:timeline:tree:${this.positionScope}`);
      }
      const tree =
        this.visible() && this.treeId === null ? selectedTree(data.timeline, null) : null;
      if (tree) this.rememberTree(tree.id);
    } catch (error) {
      if (request !== this.request) return;
      this.state = {
        ...this.state,
        error: this.visible()
          ? timelineFailure(
              this.state.data?.conversationId === this.conversation.id &&
                this.state.data?.timeline != null,
            )
          : error instanceof Error
            ? error.message
            : "作業の状況を取得できませんでした",
      };
    }
    this.paint();
  }

  private shift(direction: -1 | 1): void {
    const data = this.state.data?.timeline;
    if (!data) return;
    const id = nextTree(data, this.treeId, direction);
    if (id === null || id === this.treeId) return;

    this.rememberTree(id);
    this.paint();
  }

  private rememberTree(id: string): void {
    this.treeId = id;
    this.options.storage.setItem(`sukuna:timeline:tree:${this.positionScope}`, id);
  }

  private paint(): void {
    this.state = { ...this.state, version: this.state.version + 1 };
    this.listeners.forEach((listener) => listener());
  }

  private selectedTask(): string | null {
    if (this.target.kind === "conversation") return this.taskId;
    const right = this.conversation.controller.right.current;
    return right?.view === "timeline-task" &&
      right.target === this.target.id &&
      right.task?.conversationId === this.conversation.id
      ? right.task.id
      : null;
  }

  lines(view: TimelineView, { data, error }: TimelineSnapshot) {
    if (!data) return error ? [timelineNote(error)] : null;
    const now = new Date(this.now());
    const rows =
      view === "timeline"
        ? timelineLines(data.timeline, this.treeId, data.readError !== null, now)
        : taskDetailLines(data.timeline, this.selectedTask(), data.readError !== null, now);
    return error ? [timelineNote(error), ...rows] : rows;
  }

  positionKey(view: string): string {
    return `${this.positionScope}:${view}${view === "timeline-task" ? `:${encodeURIComponent(this.selectedTask() ?? "")}` : ""}`;
  }
}

export function MonitorPane({
  monitor,
  view,
  subscribe,
}: {
  monitor: WorkMonitor;
  view: TimelineView;
  subscribe?: (monitor: WorkMonitor) => () => void;
}) {
  useEffect(() => subscribe?.(monitor), [monitor, subscribe]);
  const snapshot = useSyncExternalStore(monitor.subscribe, monitor.snapshot);
  const lines = useMemo(() => monitor.lines(view, snapshot), [monitor, view, snapshot]);
  const posKey = monitor.positionKey(view);
  return view === "timeline" ? (
    <TimelinePane posKey={posKey} lines={lines} />
  ) : (
    <TaskDetailPane key={posKey} posKey={posKey} lines={lines} />
  );
}

export function WaitingActivity({
  monitor,
  session,
}: {
  monitor: WorkMonitor;
  session: ConversationSession;
}) {
  const { data } = useSyncExternalStore(session.subscribe, session.snapshot);
  const wait = data?.backgroundWait;
  if (data?.conversation.runState !== "idle" || !wait) return null;
  return (
    <div
      className="shrink-0 border-t border-line px-4 py-2 text-[13px] text-muted"
      aria-label="裏の作業を待っている状況"
    >
      <WaitingLine tasks={wait.tasks} now={monitor.now} schedule={monitor.schedule} />
    </div>
  );
}

export function WorkingActivity({
  monitor,
  session,
}: {
  monitor: WorkMonitor;
  session: ConversationSession;
}) {
  const { data: progress } = useSyncExternalStore(monitor.subscribe, monitor.snapshot);
  const { data } = useSyncExternalStore(session.subscribe, session.snapshot);
  const signals = useSyncExternalStore(session.subscribeWorking, session.workingSnapshot);
  const { motion } = monitor;
  const reducedMotion = useSyncExternalStore(motion.subscribe, motion.snapshot);
  if (data?.conversation.runState !== "working") return null;
  const turn = turnProgress(session.eventRecords());
  const activity = progress?.activity;
  return (
    <span
      className="shrink-0 whitespace-nowrap text-doing tabular-nums"
      aria-label="作業中の状況"
      aria-live="off"
    >
      <WorkingLine
        status={{
          action: turn.action,
          turnStartedAt: turn.startedAt,
          outputTokens: signals.outputTokens,
          samples: signals.samples,
          heldRate: signals.heldRate,
          online: signals.online,
          stage:
            activity && activity.stage !== "reply"
              ? { label: activity.stageLabel, startedAt: activity.stageStartedAt }
              : null,
        }}
        still={reducedMotion || !signals.online}
        now={monitor.now}
        schedule={monitor.schedule}
      />
    </span>
  );
}

export type ShownWork = { session: ConversationSession; monitor: WorkMonitor };
export type ShownWorkSource = {
  subscribe(this: void, listener: () => void): () => void;
  snapshot(this: void): ShownWork | null;
};

export function ShownWorking({ source }: { source: ShownWorkSource }) {
  const shown = useSyncExternalStore(source.subscribe, source.snapshot);
  return shown ? <WorkingActivity monitor={shown.monitor} session={shown.session} /> : null;
}
