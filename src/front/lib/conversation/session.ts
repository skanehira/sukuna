import { diffKeys, firstKeys } from "../../buffer/hints";
import type { ActionContext, ActionInfo } from "../../buffer/keymap/registry";
import {
  numberedConversationAction,
  conversationActions,
  conversationCommands,
  timelineStopAction,
} from "./keymap";
import {
  draftReceipt,
  queuedDraftContent,
  queuedStockIds,
  sameDraftReceipt,
  type ConversationDraft,
  type ConversationMessage,
} from "../../../shared/conversation/api";
import { answersChanged } from "../../../shared/conversation/answers";
import { expiredStockSendMessage } from "../../../shared/stock";
import type { ChangeDesc } from "@codemirror/state";
import {
  commentsFromAnchors,
  hasUnlocatedEdits,
  joinDraftContent,
  queueDraftContent,
  unlocatedConsultationNotice,
  type TimelineAnchor,
} from "../../../shared/progress/draft";
import { consultationContent, mapTimelineAnchors, replaceRange } from "./timeline-draft";
import { consultationPrefix, continueWork } from "../work-actions";
import { endsPartialReply, type Answers } from "../../../shared/events";
import { isLaunchTool, isSubagentRecord } from "../../../shared/conversation/subagents";
import type { ServerMessage } from "../../../shared/ws";
import type { BufferHandle } from "../../buffer/Buffer";
import type {
  BufferController,
  PastedImage,
  PromptSpec,
  RecordTarget,
} from "../../buffer/controller";
import { withImageModal, type LineInfo } from "../../buffer/line";
import { canPlaceCursor } from "../../buffer/no-cursor";
import type { WorkMonitor } from "./work-monitor";
import type { RecapSession } from "../recap/session";
import type { ShownRead } from "../recap/shown-read";
import { openConversationSettings } from "../../components/conversation/ConversationSettings";
import { DraftSync, sameDraftContent } from "./draft-sync";
import {
  ConversationStore,
  type ArchivedQuestion,
  type ConversationEnvironment,
  type MessageAttempt,
} from "./conversation-store";
import { createConversationActions, type ConversationActions } from "./actions";
import {
  appendCancelledDraft,
  mapCancelledDraft,
  ownsCancelledDraft,
  removeCancelledDraft,
  type CancelledDraft,
} from "./queue-undo";
import { ConversationApiError } from "./api";
import { bandAfter, type Band } from "../../buffer/band";
import {
  conversationImageUrl,
  eventLines,
  groupedLines,
  historyToolLines,
  retractedMessageSeq,
  resultSummaryId,
  stoppedText,
  withAiSpeaker,
  retiredPermissionRequests,
  retiredPermissionLine,
  questionDisplayLines,
  splitLines,
  type ConversationLine,
  type ResultSource,
  type ToolResultEvent,
} from "./lines";
import { ConversationCompletion } from "./completion";
import type {
  ConversationApi,
  DraftContent,
  DraftRequest,
  Event,
  QueueItem,
  Snapshot,
} from "./types";

export type { ConversationEnvironment };
type Block = {
  event: Event;
  lines: LineInfo[];
  shown: LineInfo[];
  band: Band | null;
  source?: ResultSource;
  head?: Block | null;
  layout?: string;
};
type Redraw = { block: Block; previous: number };
type UndoRequest = { message: ConversationMessage; local: DraftSync };
type DeferredDraftSave = {
  local: DraftSync;
  expected?: NonNullable<Snapshot["draft"]>;
  conflicted: boolean;
  saving?: Promise<boolean>;
  pending?: DraftRequest;
  queued?: boolean;
};
type QueueUndo = {
  item: QueueItem;
  draft: CancelledDraft | null;
  pending?: UndoRequest;
  stockRequest?: { clientRequestId: string; expectedProviderRevision?: number };
};
type QueueEdit = {
  item: QueueItem;
  base: DraftContent;
  content: DraftContent;
  head: string;
  tail: string;
  messageId?: string;
  work: Set<Promise<unknown>>;
  judgeRequested: boolean;
  sentByThisTab: boolean;
};
function authoredRange(item: QueueItem): { from: number; to: number } | null {
  const context = item.deliveryContext;
  if (context) {
    const original = context.original?.text ?? "";
    const ranges =
      context.originalRanges ??
      (original && item.text.endsWith(original)
        ? [{ from: item.text.length - original.length, to: item.text.length }]
        : []);
    return ranges.length === 1 ? ranges[0] : null;
  }
  if (!item.stockItemId) return null;
  const lines = item.text.split("\n");
  let body = 1;
  while (body < lines.length && lines[body].startsWith("> ")) body++;
  if (body === lines.length) return null;
  return { from: lines.slice(0, body).join("\n").length + 1, to: item.text.length };
}
function shiftAnchors(anchors: readonly TimelineAnchor[], offset: number): TimelineAnchor[] {
  return anchors.map((anchor) => ({
    ...anchor,
    from: anchor.from + offset,
    to: anchor.to + offset,
    ...("bodyFrom" in anchor ? { bodyFrom: anchor.bodyFrom + offset } : {}),
  }));
}
function queueEdit(item: QueueItem): QueueEdit {
  const whole = queueDraftContent(item);
  const range = authoredRange(item);
  const anchors = whole.timeline_anchors;
  const tracking = {
    work: new Set<Promise<unknown>>(),
    judgeRequested: false,
    sentByThisTab: false,
  };
  if (!range || anchors?.some((anchor) => anchor.from < range.from || anchor.to > range.to))
    return { item, base: whole, content: whole, head: "", tail: "", ...tracking };
  const content = {
    text: item.text.slice(range.from, range.to),
    images: item.images,
    ...(anchors === undefined ? {} : { timeline_anchors: shiftAnchors(anchors, -range.from) }),
  };
  return {
    item,
    base: content,
    content,
    head: item.text.slice(0, range.from),
    tail: item.text.slice(range.to),
    ...tracking,
  };
}
const undoPending =
  "預けた指示を戻しています。対象の編集や送信は、復帰の結果が出てから行ってください。";
const undoConflict = "戻した指示を書きかけの中で確認できません。書きかけはそのまま残しました。";
const retractPending = "送った発言を取り消しています。入力欄は、取り消しの結果が出てから使えます";
const retractNoticeMs = 5_000;
export class ConversationSession {
  recap?: RecapSession;
  shownRead?: ShownRead;
  monitor?: WorkMonitor;
  private activeMonitor?: WorkMonitor;
  unreadSeq: number | null = null;
  private tailLines: Record<string, LineInfo[]> = {};
  readonly store: ConversationStore;
  private handle: BufferHandle | null = null;
  private head: LineInfo[] = [];
  private footer: LineInfo[] = [];
  private blocks: Block[] = [];
  private readonly firstToolUses = new Map<string, Block>();
  private loadingUnboundHistory = false;
  private openResults = new Set<number>();
  private openGroups = new Set<number>();
  private subagentSeqs = new Set<number>();
  private recordOwners = new Map<number, string>();
  openSubagent?: (agentId: string, record?: RecordTarget) => void;
  private removers: (() => void)[] = [];
  private removeRecordOpener: (() => void) | null = null;
  private removeUnfoldedLines: (() => void) | null = null;
  private finishingDraft = false;
  private readonly draftWrites = new Set<Promise<boolean>>();
  private cancelSave: (() => void) | null = null;
  private message: MessageAttempt | null = null;
  private undo: QueueUndo | null = null;
  private sent: {
    clientId: string;
    acceptedSeq?: number;
    after: number;
    responseReceivedAt: number;
    targetSeq?: number;
    responseDate?: number;
    providerRevision: number;
    retried: boolean;
    available: boolean;
    order: number;
  } | null = null;
  private retractableNotice = "";
  private cancelRetractNotice: (() => void) | null = null;
  private retracting = false;
  private deferredDraftSave: DeferredDraftSave | null = null;
  private queueOperation = false;
  private queueEditing: QueueEdit | null = null;
  private readonly queueEdits = new Set<QueueEdit>();
  private heldDraftNotice: string | null = null;
  private readonly uploads = new Set<Promise<unknown>>();
  private readonly mainPrompts = new WeakMap<PromptSpec["close"], string[] | undefined>();
  private viewConnection: symbol | null = null;
  readonly id: string;
  readonly api: ConversationApi;
  private readonly actions: ConversationActions;
  readonly controller: BufferController;
  private env: ConversationEnvironment;
  private permissionBinding?: {
    seq: number;
    requestId: string;
    remove(): void;
  };
  private readonly questionRemovers: (() => void)[] = [];
  private answerPrompt: { questionSeq: number; promptId: number } | undefined;
  private answerConfirmation: { questionSeq: number; dismiss: () => void } | undefined;
  private readonly view: "conversation" | "stock-thread";
  private readonly completion: ConversationCompletion;
  constructor(
    id: string,
    api: ConversationApi,
    controller: BufferController,
    env: ConversationEnvironment,
    {
      initial,
      view = "conversation",
      completion = new ConversationCompletion(api, env),
    }: {
      initial?: Snapshot;
      view?: "conversation" | "stock-thread";
      completion?: ConversationCompletion;
    } = {},
  ) {
    this.id = id;
    this.api = api;
    this.actions = createConversationActions(api);
    this.controller = controller;
    this.env = env;
    this.store = new ConversationStore(id, api, env, {
      initial,
      hooks: {
        adopt: (data, preserveDraft, readVersion) => this.adopt(data, preserveDraft, readVersion),
        event: (event, owner, archived) => this.applyEvent(event, owner, archived),
        received: () => {
          this.updateRetractable();
          this.recap?.received();
          this.shownRead?.received(this.store.receivedThrough());
        },
        delta: () => this.showReply(),
        changed: () =>
          void this.refresh().catch((error: unknown) =>
            this.controller.notify(this.reason(error), "error"),
          ),
      },
    });
    this.view = view;
    this.completion = completion;
  }
  private get state() {
    return this.store.state;
  }
  private set state(value: { data: Snapshot | null; version: number }) {
    this.store.state = value;
  }
  private get draft(): DraftSync {
    return this.store.draft;
  }
  private set draft(value: DraftSync) {
    this.store.draft = value;
  }
  private get events(): Event[] {
    return this.store.events;
  }
  private get online(): boolean {
    return this.store.online;
  }
  private get question() {
    return this.store.question;
  }
  get snapshot() {
    return this.store.snapshot;
  }
  get workingSnapshot() {
    return this.store.workingSnapshot;
  }
  get subscribeWorking() {
    return this.store.subscribeWorking;
  }
  get subscribe() {
    return this.store.subscribe;
  }
  private emit(): void {
    this.store.emit();
  }
  async load(current?: () => boolean): Promise<string> {
    if (this.handle === null && this.blocks.length === 0) this.loadingUnboundHistory = true;
    try {
      if (!(await this.store.read(current))) return this.id;
    } finally {
      if (this.loadingUnboundHistory) {
        this.loadingUnboundHistory = false;
        this.restyle();
      }
    }
    this.refreshTail();
    this.recap?.loaded(this.state.data!, this.events);
    (this.activeMonitor ?? this.monitor)?.loaded();
    this.emit();
    return this.id;
  }
  private adopt(data: Snapshot, preserveDraft: boolean, readVersion: number): void {
    const previousRevision = this.store.expectedProviderRevision ?? 0;
    this.state = { ...this.state, data };
    if ((data.conversation.providerRevision ?? 0) > previousRevision) {
      this.completion.providerChanged(this.id);
      this.dismissRetiredAnswers(data.conversation.providerRevision!);
    }
    this.updateRetractable();
    const result =
      preserveDraft || this.undo?.pending
        ? { replaced: false, notice: null }
        : this.draft.receive(data.draft, readVersion);
    if (result.notice && this.queueEditing) this.heldDraftNotice = result.notice;
    else if (result.notice) this.controller.notify(result.notice);
    this.syncDraftPrompt({ replaceText: result.replaced });
    for (const editing of this.queueEdits)
      if (!data.queue.some((item) => item.id === editing.item.id)) editing.judgeRequested = true;
    this.settleQueueEdits();
    this.refreshTail();
    this.emit();
  }
  refresh(preserveDraft = false, current?: () => boolean): Promise<void> {
    return this.store.refresh(preserveDraft, current);
  }

  settleRefresh(current: () => boolean): Promise<void> {
    return this.store.settleRefresh(current);
  }
  connect(monitor = this.monitor): () => void {
    this.viewConnection = Symbol();
    let connecting = true;
    const conversation = this.state.data?.conversation;
    if (conversation?.kind === "chat" && conversation.closedAt !== null)
      queueMicrotask(() => {
        if (connecting) this.controller.notify("閉じた会話です。続きを書いて送ると再開します");
      });
    this.removers.push(this.controller.onKeymapChange(() => this.updateKeyHints()));
    const main = this.view === "conversation";
    const oldPrompt = this.controller.options.prompt?.bind(this.controller.options);
    const removePrompt = main
      ? undefined
      : this.controller.registerWindowPrompt(this.view, () =>
          this.state.data ? this.openablePrompt() : undefined,
        );
    if (main) this.controller.options.prompt = () => this.openablePrompt();
    this.activeMonitor = monitor;
    const disconnectMonitor = main ? (monitor?.connect() ?? this.registerStop()) : undefined;
    if (!main) this.bindAction(conversationActions.stop, () => this.stopAgent());
    this.bindAction(
      {
        ...conversationActions.resume,
        menuTarget: this.menuTarget(conversationActions.resume.name),
      },
      async () => {
        await this.actions.resume(this.id);
        await this.refresh();
      },
    );
    this.bindAction(conversationActions.settings, () => {
      if (this.state.data) openConversationSettings(this.store, this.controller);
    });
    this.bindAction(
      {
        ...conversationActions.sendQueue,
        menuTarget: this.menuTarget(conversationActions.sendQueue.name),
      },
      async () => {
        this.requireUndoResult();
        try {
          await this.actions.sendQueue(this.id, this.env.id(), this.store.expectedProviderRevision);
        } catch (error) {
          await this.store.syncProviderOnConflict(error);
          throw error;
        }
        await this.refresh();
      },
    );
    this.bindAction(conversationActions.deleteItem, () => this.deleteQueue());
    this.bindAction(conversationActions.editItem, () => this.editQueue());
    this.bindAction(conversationActions.undoItem, () =>
      this.sent?.available && this.controller.latestUndo(this.sent.order)
        ? this.retractSent(this.sent)
        : this.undoQueue(),
    );
    this.bindAction(conversationActions.expandDiff, () => this.fold(false));
    this.bindAction(conversationActions.collapseDiff, () => this.fold(true));
    if (this.blocks.length) this.updateKeyHints();
    for (const { event } of this.blocks)
      if (event.type === "diff") this.installDiffAction(event.seq);
    this.syncPermissionActions();
    this.bindAction(conversationActions.answered, () => {
      this.controller.notify("この質問には、回答を送ってあります");
    });
    if (main) {
      this.removers.push(
        this.controller.commands.register({
          ...conversationCommands.images,
          run: async (args) => {
            if (args.join(" ") !== "clear") throw new Error("使い方: :images clear");
            const prompt = this.controller.snapshot().prompt;
            if (!prompt?.clearImages)
              throw new Error("画像を貼れる入力欄を開いてから使ってください");
            await prompt.clearImages();
          },
        }),
      );
    }
    this.installQuestionActions();
    const disconnectRecap = this.recap?.connect();
    const hideRead = this.shownRead?.show(this.receivedThrough());
    const hideCompletion = this.completion.show(this.id);
    return () => {
      hideCompletion();
      connecting = false;
      this.viewConnection = null;
      this.syncPermissionActions();
      this.dismissRetiredAnswers(Infinity);
      this.questionRemovers.splice(0).forEach((remove) => remove());
      disconnectRecap?.();
      hideRead?.();
      disconnectMonitor?.();
      if (this.activeMonitor === monitor) this.activeMonitor = undefined;
      this.cancelSave?.();
      if (
        this.ownsPrompt() ||
        (main &&
          this.controller.snapshot().prompt?.scope === undefined &&
          this.controller.snapshot().prompt?.label !== "質問" &&
          this.controller.snapshot().prompt?.verb !== "ストックする")
      )
        this.controller.closePrompt();
      if (this.draft.dirty()) void this.saveDraft();
      if (main) this.controller.options.prompt = oldPrompt;
      removePrompt?.();
      this.removeRecordOpener?.();
      this.removeRecordOpener = null;
      this.removeUnfoldedLines?.();
      this.removeUnfoldedLines = null;
      this.removers.splice(0).forEach((remove) => remove());
      this.handle = null;
    };
  }
  registerStop(): () => void {
    const unbind = this.controller.actions.register({
      ...timelineStopAction,
      run: () => this.stopAgent(),
    });
    const unregister = this.controller.commands.register({
      ...conversationCommands.stop,
      run: () => this.controller.run("agent.stop"),
    });
    return () => {
      unbind();
      unregister();
    };
  }
  private async stopAgent(): Promise<void> {
    await this.actions.stop(this.id);
    await this.refresh();
  }
  private installDiffAction(seq: number): void {
    if (!this.viewConnection || this.view !== "conversation") return;
    this.bindAction(numberedConversationAction(`conversation.diff.${seq}`)!, () =>
      this.expandDiff(seq, true),
    );
  }
  private menuTarget(action: string, seq?: number, requestId?: string): string {
    const button =
      action === conversationActions.confirmAnswers.name
        ? conversationActions.sendAnswers.name
        : action;
    return JSON.stringify([this.id, seq, requestId, button]);
  }
  private syncPermissionActions(): void {
    const connection = this.viewConnection;
    const permission = connection && this.store.pendingPermission();
    if (
      this.permissionBinding?.seq === permission?.seq &&
      this.permissionBinding?.requestId === permission?.requestId
    )
      return;
    this.permissionBinding?.remove();
    this.permissionBinding = undefined;
    if (!permission) return;
    const { seq, requestId } = permission;
    const remove = (["allow", "deny"] as const).map((decision) =>
      this.registerConversationAction(
        {
          ...conversationActions[decision],
          menuTarget: this.menuTarget(conversationActions[decision].name, seq, requestId),
        },
        async () => {
          const pending = this.store.pendingPermission();
          if (
            this.viewConnection !== connection ||
            pending?.seq !== seq ||
            pending.requestId !== requestId
          )
            return;
          await this.actions.answerPermission(this.id, requestId, decision);
          await this.refresh();
        },
      ),
    );
    this.permissionBinding = { seq, requestId, remove: () => remove.forEach((unbind) => unbind()) };
  }
  private bindAction(
    info: ActionInfo & { menuTarget?: string },
    run: (context: ActionContext) => void | Promise<void>,
    confirm?: string,
  ): void {
    this.removers.push(this.registerConversationAction(info, run, confirm));
  }
  private registerConversationAction(
    info: ActionInfo & { menuTarget?: string },
    run: (context: ActionContext) => void | Promise<void>,
    confirm?: string,
  ): () => void {
    return this.view === "conversation"
      ? this.controller.actions.register({ ...info, run, ...(confirm ? { confirm } : {}) })
      : this.controller.registerActionInterceptor(info.name, {
          views: [this.view],
          menuTarget: info.menuTarget,
          run: async (ctx) => {
            if (confirm) this.controller.confirm(confirm, ctx, () => run(ctx));
            else await run(ctx);
            return true;
          },
        });
  }
  eventRecords(): Event[] {
    return this.events;
  }
  shownInBody(seq: number): boolean {
    return !this.subagentSeqs.has(seq);
  }
  bodySeqFrom(seq: number): number | null {
    if (this.shownInBody(seq)) return seq;
    return (
      this.blocks.find((block) => block.event.seq > seq && block.lines.length)?.event.seq ?? null
    );
  }
  private withUnread(lines: LineInfo[]): LineInfo[] {
    const index = lines.findIndex((line) => line.seq === this.unreadSeq && canPlaceCursor(line));
    return index < 0
      ? lines
      : [
          ...lines.slice(0, index),
          { kind: "separator", text: "ここから未読" },
          ...lines.slice(index),
        ];
  }
  searchLines(): LineInfo[] {
    const cwd = this.state.data!.conversation.cwd;
    return [
      ...this.blocks.flatMap((block) => {
        const summary = block.head === block ? block.shown.filter((line) => line.seqs) : [];
        if (block.event.type === "diff")
          return [...summary, ...eventLines(block.event, this.id, cwd, null, true)];
        const hidden = block.head ? !this.openGroups.has(block.head.event.seq) : false;
        if (
          block.event.type !== "tool_result" ||
          (this.openResults.has(block.event.seq) && !hidden)
        )
          return [...summary, ...block.lines];
        const id = resultSummaryId(block.event.seq);
        return [
          ...summary,
          ...(this.openResults.has(block.event.seq)
            ? block.lines.filter((line) => line.id === id)
            : block.lines),
          ...eventLines(block.event, this.id, cwd, null, true, block.source).filter(
            (line) => line.seqLine !== undefined,
          ),
        ];
      }),
      ...["reply", "question", "queue"].flatMap((part) => this.tailLines[part] ?? []),
    ];
  }
  bodyLines(): LineInfo[] {
    return [
      ...this.head,
      ...this.blocks.flatMap((block) => block.shown),
      ...["reply", "question", "queue"].flatMap((part) => this.tailLines[part] ?? []),
    ];
  }
  private setTail(part: "reply" | "question" | "queue", lines: LineInfo[]): void {
    const next = part === "question" ? this.withUnread(lines) : lines;
    if (
      part === "question" &&
      next.length &&
      JSON.stringify(next) === JSON.stringify(this.tailLines[part])
    )
      return;
    this.tailLines[part] = next;
    this.handle?.setTail(
      part,
      this.tailLines[part],
      part === "reply" ? this.store.replyBreaks : undefined,
    );
  }
  hasQuestion = (): boolean => this.question !== null;
  surround(head: LineInfo[], footer: LineInfo[]): void {
    if (head !== this.head) this.handle?.replace(0, this.head.length, head);
    if (footer !== this.footer) this.handle?.setTail("issue-footer", footer);
    this.head = head;
    this.footer = footer;
  }
  private emptyHint(): LineInfo {
    const open = firstKeys(this.controller.entries(), "normal", "prompt.open");
    return {
      kind: "note",
      text: (open ? `${open} で` : "") + "指示を書いて送ると、AI が作業を始めます。",
    };
  }
  private updateKeyHints() {
    if (!this.blocks.length && !this.question && !this.state.data?.queue.length) {
      this.handle?.replace(this.head.length, this.head.length + 1, [this.emptyHint()]);
      return;
    }
    const changed = new Set<Block>();
    for (const block of this.blocks) {
      if (
        block.event.type !== "diff" ||
        !block.lines.some((line) => line.kind === "menu") ||
        !this.state.data
      )
        continue;
      block.lines = this.diffLines(block.event, this.state.data.conversation.cwd, false);
      changed.add(block);
    }
    if (changed.size) {
      this.relayout(0, changed);
      if (this.view === "stock-thread") this.emit();
    }
  }
  bind = (handle: BufferHandle, openAtTail = false): void => {
    this.loadingUnboundHistory = false;
    this.handle = handle;
    this.tailLines = {};
    this.removeRecordOpener ??= this.controller.registerRecordOpener(this.view, (seq, seqLine) =>
      this.openRecord(seq, seqLine),
    );
    this.removeUnfoldedLines ??= this.controller.registerUnfoldedLines(this.view, () =>
      this.state.data ? this.searchLines() : [],
    );
    this.restyle();
    const body: LineInfo[] =
      this.view === "stock-thread" ||
      this.blocks.length ||
      this.question ||
      this.state.data?.queue.length
        ? this.blocks.flatMap((block) => block.shown)
        : [this.emptyHint()];
    handle.replaceAll([...this.head, ...body]);
    if (this.footer.length > 0) handle.setTail("issue-footer", this.footer);
    this.refreshTail();
    if (this.recap) this.recap.bound(handle);
    else if (openAtTail && this.state.data?.conversation.runState === "working")
      handle.jumpTo(Math.max(0, this.bodyLines().length - 1), { remember: false });
  };
  private display(event: Event, lines: LineInfo[], before: Band | null) {
    const shown = withAiSpeaker(event, before, this.withUnread(lines));
    return { shown, band: bandAfter(shown, before) };
  }
  private bandBefore(index: number): Band | null {
    return index > 0 ? this.blocks[index - 1].band : null;
  }
  private layout(from: number, redraw: ReadonlySet<Block> = new Set()): Redraw[] {
    let start = Math.min(from, this.blocks.length);
    while (start > 0 && !this.separatesGroups(this.blocks[start - 1])) start -= 1;
    const placed = groupedLines(
      this.blocks.slice(start),
      this.unreadSeq,
      (seq) => this.openGroups.has(seq),
      (seq) => this.toggleGroup(seq),
    );
    const changed: Redraw[] = [];
    placed.forEach(({ lines, head }, offset) => {
      const index = start + offset;
      const block = this.blocks[index];
      const before = this.bandBefore(index);
      const summary = head === block ? lines[0] : undefined;
      const layout = `${head === null ? "plain" : summary ? `head:${summary.text}:${summary.seqs!.join(",")}` : lines.length ? "open" : "hidden"}:${before}`;
      block.head = head;
      if (block.layout === layout && !redraw.has(block)) return;
      block.layout = layout;
      changed.push({ block, previous: block.shown.length });
      Object.assign(block, this.display(block.event, lines, before));
    });
    return changed;
  }
  private separatesGroups(block: Block): boolean {
    return block.lines.length > 0 && block.head === null;
  }
  private draw(changes: readonly Redraw[]): void {
    if (!this.handle) return;
    for (const { block, previous } of changes) {
      const from = this.blockOffset(this.blocks.indexOf(block));
      this.handle.replace(from, from + previous, block.shown);
    }
  }
  private relayout(from: number, redraw: ReadonlySet<Block> = new Set()): void {
    this.draw(this.layout(from, redraw));
  }
  private restyle(): void {
    for (const block of this.blocks) block.layout = undefined;
    this.layout(0);
  }
  private append(event: Event, lines: LineInfo[], clearReply = false, source?: ResultSource): void {
    if (this.blocks.length === 0) this.handle?.replaceAll(this.head);
    const block: Block = {
      event,
      lines,
      shown: [],
      band: this.bandBefore(this.blocks.length),
      ...(source ? { source } : {}),
    };
    this.blocks.push(block);
    if (event.type === "tool_use" && !this.firstToolUses.has(event.payload.tool_use_id))
      this.firstToolUses.set(event.payload.tool_use_id, block);
    if (this.loadingUnboundHistory) return;
    this.draw(
      this.layout(this.blocks.length - 1, new Set([block])).filter(
        (change) => change.block !== block,
      ),
    );
    this.handle?.append(block.shown, clearReply ? ["reply"] : []);
  }
  private blockOffset(index: number): number {
    return this.blocks
      .slice(0, index)
      .reduce((sum, block) => sum + block.shown.length, this.head.length);
  }
  private insertBlock(index: number, event: Event, lines: LineInfo[]): void {
    const split = this.blocks[index]?.head;
    if (split && this.openGroups.has(split.event.seq)) {
      const rest = this.blocks
        .slice(index)
        .find((block) => block.head === split && block.lines.length > 0);
      if (rest) this.openGroups.add(rest.event.seq);
    }
    const block: Block = { event, lines, shown: [], band: this.bandBefore(index) };
    this.blocks.splice(index, 0, block);
    if (!this.loadingUnboundHistory) this.relayout(index, new Set([block]));
  }
  private replaceBlock(block: Block, lines: LineInfo[]): void {
    block.lines = lines;
    if (!this.loadingUnboundHistory) this.relayout(this.blocks.indexOf(block), new Set([block]));
  }
  private toggleGroup(seq: number): void {
    if (!this.openGroups.delete(seq)) this.openGroups.add(seq);
    this.relayout(this.blocks.findIndex((block) => block.event.seq === seq));
    if (this.view === "stock-thread") this.emit();
  }
  private openGroupOf(block: Block): boolean {
    const head = block.head;
    if (!head || this.openGroups.has(head.event.seq)) return false;
    this.toggleGroup(head.event.seq);
    return true;
  }
  receiveEvent(event: Event): void {
    this.store.receiveEvent(event);
  }
  receivedThrough(): number {
    return this.store.receivedThrough();
  }
  private applyEvent(event: Event, owner: string | null, archived: readonly ArchivedQuestion[]) {
    if (owner !== null) this.recordOwners.set(event.seq, owner);
    if (event.type === "provider_changed") {
      this.dismissRetiredAnswers(event.seq);
      const retired = retiredPermissionRequests(this.events);
      for (const block of this.blocks) {
        if (block.event.type !== "permission_request" || !retired.has(block.event.seq)) continue;
        this.replaceBlock(block, [retiredPermissionLine(block.event)]);
      }
    }
    const retracted = retractedMessageSeq(event);
    if (retracted !== null) {
      const sent = this.blocks.find(
        (block) => block.event.seq === retracted && block.event.type === "user_message",
      );
      if (sent) this.replaceBlock(sent, []);
    }
    if (isSubagentRecord(event, owner)) {
      this.subagentSeqs.add(event.seq);
      this.emit();
      return;
    }
    archived.forEach((question) => this.archiveQuestion(question));
    if (event.type === "question") {
      this.installQuestionActions();
      this.refreshTail();
      this.emit();
      return;
    }
    const data = this.state.data;
    if (!data) return;
    let source: ResultSource | undefined;
    if (event.type === "tool_result") {
      const use = this.firstToolUses.get(event.payload.tool_use_id);
      const follows =
        use !== undefined && this.blocks.findLast((block) => block.lines.length > 0) === use;
      if (use?.event.type === "tool_use") {
        this.replaceBlock(use, this.toolUseLines(use.event, data.conversation.cwd, event));
        source = { use: use.event, follows };
      } else source = { follows };
    }
    if (event.type === "diff") this.installDiffAction(event.seq);
    const openingQuestion =
      this.view === "stock-thread" &&
      event.type === "user_message" &&
      event.payload.origin === "stock" &&
      this.events.find((record) => record.type === "user_message") === event;
    this.append(
      event,
      openingQuestion
        ? []
        : event.type === "diff"
          ? this.diffLines(event, data.conversation.cwd, false)
          : event.type === "tool_result"
            ? this.resultLines(event, source!)
            : event.type === "tool_use"
              ? this.toolUseLines(event, data.conversation.cwd, null)
              : this.withImageOpeners(eventLines(event, this.id, data.conversation.cwd)),
      endsPartialReply(event),
      source,
    );
    this.refreshTail();
    this.emit();
  }
  private toolUseLines(
    event: Extract<Event, { type: "tool_use" }>,
    cwd: string,
    result: ToolResultEvent | null,
  ): LineInfo[] {
    const lines = historyToolLines(event, this.id, cwd, result);
    if (!isLaunchTool(event.payload.name)) return lines;
    const id = event.payload.tool_use_id;
    return lines.map((line) => ({ ...line, open: () => this.openLaunch(id) }));
  }
  subagentStarted(id: string): boolean {
    return [...this.recordOwners.values()].includes(id);
  }
  private openLaunch(id: string): void {
    if (!this.subagentStarted(id))
      this.controller.notify("このツールの実行では、サブエージェントが始まっていません");
    else this.openSubagent?.(id);
  }
  private subagentOf(seq: number): string | undefined {
    return this.subagentSeqs.has(seq) ? this.recordOwners.get(seq) : undefined;
  }
  private launchInBody(agent: string): Block | undefined {
    let current: string | undefined = agent;
    const seen = new Set<string>();
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      const id: string = current;
      const launch = this.events.find(
        (event) => event.type === "tool_use" && event.payload.tool_use_id === id,
      );
      if (!launch) return undefined;
      const block = this.blocks.find((block) => block.event === launch);
      if (block) return block;
      current = this.recordOwners.get(launch.seq);
    }
    return undefined;
  }
  private withImageOpeners(lines: ConversationLine[]): LineInfo[] {
    return withImageModal(lines, (urls, index) => this.controller.openImageModal(urls, index));
  }
  private archiveQuestion({ question, answers, chronological }: ArchivedQuestion): void {
    if (this.answerConfirmation?.questionSeq === question.seq) {
      this.answerConfirmation.dismiss();
      this.answerConfirmation = undefined;
    }
    this.installQuestionActions();
    this.setTail("question", []);
    const lines = questionDisplayLines(question, answers ?? {}, answers ? "answered" : "retired");
    const index = chronological
      ? this.blocks.findIndex((block) => block.event.seq > question.seq)
      : -1;
    if (index < 0) {
      this.append(question, lines);
      return;
    }
    this.insertBlock(index, question, lines);
  }
  delta(text: string): void {
    this.store.appendReply(text);
  }
  private showReply(): void {
    if (!this.blocks.length) this.handle?.replaceAll(this.head);
    this.refreshTail();
  }
  private installQuestionActions(): void {
    if (!this.viewConnection) return;
    this.questionRemovers.splice(0).forEach((remove) => remove());
    const question = this.question;
    if (!question) return;
    const register = (info: ActionInfo, run: (context: ActionContext) => void | Promise<void>) =>
      this.questionRemovers.push(
        this.registerConversationAction(
          {
            ...info,
            views: [this.view],
            menuTarget: this.menuTarget(info.name, question.seq, question.payload.request_id),
          },
          run,
        ),
      );
    register(conversationActions.sendAnswers, (context) => this.sendAnswers(context));
    register(conversationActions.confirmAnswers, (context) => this.sendAnswers(context));
    question.payload.questions.forEach((item, index) => {
      item.options.forEach((option, choice) =>
        register(
          numberedConversationAction(`conversation.choice.${index}.${choice}`)!,
          async () => {
            const current = this.answersForCurrentQuestion();
            const answer = current[index] ?? { choices: [], text: null };
            const choices = answer.choices.includes(option.label)
              ? answer.choices.filter((label) => label !== option.label)
              : item.multi_select
                ? [...answer.choices, option.label]
                : [option.label];
            await this.saveAnswers(question.seq, { ...current, [index]: { ...answer, choices } });
          },
        ),
      );
      register(numberedConversationAction(`conversation.answer.${index}`)!, (context) => {
        this.controller.openPrompt({
          label: `Q${index + 1} への回答`,
          target: this.state.data!.conversation.title,
          verb: "決める",
          scope: this.id,
          initialText: this.answersForCurrentQuestion()[index]?.text ?? "",
          submit: async (text) => {
            if (this.controller.busy(context.window)) return false;
            await this.controller.runMenu(context.window, async () => {
              const current = this.answersForCurrentQuestion();
              await this.saveAnswers(question.seq, {
                ...current,
                [index]: { choices: current[index]?.choices ?? [], text },
              });
            });
          },
          close: () => {
            this.answerPrompt = undefined;
          },
        });
        this.answerPrompt = {
          questionSeq: question.seq,
          promptId: this.controller.snapshot().promptId,
        };
      });
    });
  }
  private dismissRetiredAnswers(revision: number): void {
    const prompt = this.answerPrompt;
    if (prompt && prompt.questionSeq < revision) {
      if (this.controller.snapshot().promptId === prompt.promptId) this.controller.closePrompt();
      this.answerPrompt = undefined;
    }
    const confirmation = this.answerConfirmation;
    if (confirmation && confirmation.questionSeq < revision) {
      confirmation.dismiss();
      this.answerConfirmation = undefined;
    }
  }
  private answersForCurrentQuestion(): Answers {
    return this.store.pendingAnswers();
  }
  private async saveAnswers(questionSeq: number, answers: Answers): Promise<boolean> {
    if (this.question?.seq !== questionSeq)
      throw new Error("回答する質問が変わりました。読み直してください。");
    if (!this.state.data) return false;
    const pendingAnswers = await this.actions.saveAnswers(this.id, questionSeq, answers);
    if (this.question?.seq !== questionSeq) return false;
    this.state.data = { ...this.state.data, pendingAnswers };
    this.refreshTail();
    this.emit();
    return true;
  }
  private confirmAnswerSend(
    context: ActionContext,
    questionSeq: number,
    missing: number,
    answers: Answers,
  ): void {
    this.answerConfirmation = {
      questionSeq,
      dismiss: this.controller.confirm(
        `答えていない質問が ${missing} 件あります。このまま送りますか?`,
        context,
        () => this.sendAnswers(context, answers, questionSeq),
      ),
    };
  }
  private async sendAnswers(
    context: ActionContext,
    confirmedAnswers?: Answers,
    questionSeq = this.question?.seq,
  ): Promise<void> {
    if (questionSeq === undefined) return;
    const question = this.question;
    if (question?.seq !== questionSeq)
      throw new Error("回答する質問が変わりました。読み直してください。");
    const answers = confirmedAnswers ?? this.answersForCurrentQuestion();
    const count = Object.values(answers).filter(
      (answer) => answer.choices.length || answer.text?.trim(),
    ).length;
    if (!count) {
      this.controller.notify("回答がまだありません。選択肢を選ぶか、文章で答えてください", "error");
      return;
    }
    const missing = question.payload.questions.length - count;
    if (missing && !confirmedAnswers)
      return this.confirmAnswerSend(context, questionSeq, missing, answers);
    const viewConnection = this.viewConnection;
    try {
      await this.actions.sendAnswers(this.id, questionSeq, confirmedAnswers);
    } catch (error) {
      if (
        !(error instanceof ConversationApiError) ||
        (error.code !== "unanswered_questions" && error.code !== answersChanged.code)
      )
        throw error;
      const stillCurrent = () =>
        viewConnection !== null &&
        this.viewConnection === viewConnection &&
        this.question?.seq === questionSeq;
      if (!stillCurrent()) return;
      try {
        await this.refresh(false, stillCurrent);
      } catch (readError) {
        if (stillCurrent()) throw readError;
        return;
      }
      if (stillCurrent()) this.controller.notify(answersChanged.message, "error");
    }
  }
  private refreshTail(): void {
    const data = this.state.data;
    if (!data) return;
    this.setTail(
      "reply",
      this.store.reply
        ? [
            { kind: "speaker", text: "AI" },
            ...this.store.reply
              .split("\n")
              .map((text): LineInfo => ({ kind: "text", text, markdown: true })),
          ]
        : [],
    );
    const question = this.question;
    const questionLines = question
      ? questionDisplayLines(question, this.answersForCurrentQuestion(), "pending").map((line) =>
          line.action
            ? {
                ...line,
                menuTarget: this.menuTarget(line.action, question.seq, question.payload.request_id),
              }
            : line,
        )
      : [];
    this.syncPermissionActions();
    const permission = this.store.pendingPermission();
    if (permission) {
      const title = splitLines({
        kind: "ask",
        text: `許可の確認: ${permission.toolName}(${permission.summary})`,
        seq: permission.seq,
      }).map((line, seqLine) => ({ ...line, seqLine }));
      questionLines.push(...title);
      const choices = ["allow", "deny"] as const;
      for (const [index, decision] of choices.entries()) {
        const action = conversationActions[decision];
        questionLines.push({
          kind: "menu",
          text: action.label,
          action: action.name,
          menuTarget: this.menuTarget(action.name, permission.seq, permission.requestId),
          seq: permission.seq,
          seqLine: title.length + index,
        });
      }
    }
    this.setTail("question", questionLines);
    const queued = [...data.queue]
      .sort((a, b) => a.position - b.position)
      .map((item): LineInfo => ({
        kind: "queued",
        text: `届く前の指示: ${item.text.split("\n")[0]}`,
        id: `queue:${item.id}`,
      }));
    if (data.queue.length && !this.working())
      queued.push({
        kind: "menu",
        text: "届く前の指示を送る",
        action: conversationActions.sendQueue.name,
        menuTarget: this.menuTarget(conversationActions.sendQueue.name),
      });
    const { runState, stopReason, resetsAt, closedAt } = data.conversation;
    if (
      ["failed", "usage_limited"].includes(runState) ||
      (runState === "stopped" && stopReason === "restarted")
    ) {
      if (!this.events.some((event) => event.type === "stopped"))
        queued.push({
          kind: "note",
          text: stoppedText(stopReason ?? "error", undefined, resetsAt, closedAt !== null),
          tone: "wait",
        });
      queued.push({
        kind: "menu",
        text: runState === "usage_limited" && closedAt === null ? "いま再開する" : "再開する",
        action: conversationActions.resume.name,
        menuTarget: this.menuTarget(conversationActions.resume.name),
      });
    }
    this.setTail("queue", queued);
  }
  private working(): boolean {
    return this.store.working();
  }
  openReviewPrompt(stockIds: string[]): boolean {
    if (!this.state.data || this.controller.snapshot().prompt) return false;
    this.controller.openPrompt(this.prompt(stockIds));
    return true;
  }

  private sortedQueue(): QueueItem[] {
    return [...(this.state.data?.queue ?? [])].sort((a, b) => a.position - b.position);
  }
  private promptChrome(stockIds?: string[]): Partial<PromptSpec> {
    const editing = this.queueEditing;
    const queue = this.sortedQueue();
    if (editing) {
      const index = queue.findIndex((item) => item.id === editing.item.id);
      const older = index > 0;
      return {
        label: `預けた指示を直す (${index + 1} / ${queue.length} 件目)`,
        verb: "直す",
        escHint: "閉じる (直した内容は残る)",
        interruptVerb: this.working()
          ? "AI を止めて届く前の指示をすぐ送る"
          : "届く前の指示をすぐ送る",
        prev: older ? (text) => this.moveQueueEdit(text, -1) : undefined,
        prevHint: older ? "前の指示へ" : undefined,
        next: (text) => this.moveQueueEdit(text, 1),
        draftBinding: { kind: "queue", itemId: editing.item.id },
        images: editing.content.images.length,
        pastedImages: this.pastedImages(editing.content.images),
      };
    }
    const recall = stockIds === undefined && queue.length > 0;
    return {
      label: this.view === "stock-thread" ? "返信" : "指示",
      verb: "送る",
      escHint: undefined,
      interruptVerb: this.working() ? "AI を止めてすぐ送る" : undefined,
      prev: recall ? () => this.recallQueue() : undefined,
      prevHint: recall ? "届く前の指示を直す" : undefined,
      next: undefined,
      draftBinding: { kind: "message" },
      images: this.draft.content().images.length,
      pastedImages: this.pastedImages(this.draft.content().images),
    };
  }
  private openablePrompt(): PromptSpec | undefined {
    if (!this.retracting) return this.prompt();
    this.controller.notify(retractPending, "error");
    return undefined;
  }
  private prompt(stockIds?: string[]): PromptSpec {
    const content = this.queueEditing?.content ?? this.draft.content();
    const close = (text: string) => {
      if (this.queueEditing) this.closeQueueEdit(text);
      else this.closeDraftPrompt(text, stockIds);
    };
    this.mainPrompts.set(close, stockIds);
    return {
      label: "",
      verb: "",
      ...this.promptChrome(stockIds),
      target: `${this.view === "stock-thread" ? "スレッド" : "会話"}: ${this.state.data!.conversation.title}${stockIds === undefined ? "" : ` (ストックの指示 ${stockIds.length} 件と一緒に送る)`}`,
      scope: this.id,
      initialText: content.text,
      removeImage: (id) => this.removeImage(id),
      clearImages: () => this.clearImages(),
      completion: this.completion.spec(this.id),
      allowEmpty: true,
      allowChange: (text, edits) =>
        this.queueEditing !== null || this.allowUndoEdit({ ...this.draft.content(), text }, edits),
      change: (text, edits) => {
        if (this.queueEditing) this.editQueueContent({ text }, edits);
        else this.editDraft(text, undefined, edits);
      },
      submit: (text) =>
        this.queueEditing ? this.finishQueueEdit(text) : this.send(text, false, stockIds),
      interrupt: (text) =>
        this.queueEditing ? this.sendEditedQueue(text) : this.send(text, true, stockIds),
      close,
      paste: (files) => {
        void this.paste(files).catch((error: unknown) =>
          this.controller.notify(this.reason(error), "error"),
        );
      },
    };
  }
  private closeDraftPrompt(text: string, stockIds?: string[]): void {
    if (text !== this.draft.content().text) this.editDraft(text);
    void this.saveDraft();
    const open = firstKeys(this.controller.entries(), "normal", "prompt.open");
    if (text || this.draft.content().images.length)
      this.controller.notify(
        this.undo?.pending
          ? "書きかけは預け直しが確定したあとに保存します。"
          : stockIds === undefined
            ? "書きかけを残しました。" + (open ? `${open} で続きを書けます` : "")
            : "書きかけを残しました。「指摘を書いて実装に戻す」で続きを書けます",
      );
  }
  private async recallQueue(): Promise<void> {
    this.requireUndoResult();
    if (!this.online) throw new Error("サーバーにつながりません");
    const promptId = this.controller.snapshot().promptId;
    if (!(await this.saveDraft())) return;
    if (this.controller.snapshot().promptId !== promptId || this.queueEditing) return;
    const item = this.sortedQueue().at(-1);
    if (!item) return;
    this.heldDraftNotice = null;
    this.showQueueEdit(item);
  }
  private beginQueueEdit(item: QueueItem): void {
    const editing =
      [...this.queueEdits].find((editing) => editing.item.id === item.id) ?? queueEdit(item);
    this.queueEditing = editing;
    this.queueEdits.add(editing);
  }
  private finishQueueEditing(editing: QueueEdit): void {
    if (this.queueEditing === editing) this.queueEditing = null;
    this.queueEdits.delete(editing);
  }
  private showQueueEdit(item: QueueItem): void {
    this.beginQueueEdit(item);
    this.controller.showPromptItem(
      { ...this.promptChrome(), unsent: undefined },
      this.queueEditing!.content.text,
    );
    this.settleQueueEdits();
  }
  private showDraftPrompt(): void {
    this.controller.showPromptItem(
      { ...this.promptChrome(), unsent: undefined },
      this.draft.content().text,
    );
  }
  private editQueueContent(
    next: Partial<DraftContent>,
    edits?: ChangeDesc,
    editing = this.queueEditing!,
  ): void {
    const previous = editing.content;
    const text = next.text ?? previous.text;
    const anchors = previous.timeline_anchors;
    editing.content = {
      text,
      images: next.images ?? previous.images,
      ...(anchors === undefined
        ? {}
        : {
            timeline_anchors: mapTimelineAnchors(
              anchors,
              previous.text,
              text,
              edits ?? replaceRange(previous.text, text),
            ),
          }),
    };
    if (editing.content.images !== previous.images && this.queueEditing === editing)
      this.controller.patchPrompt({
        images: editing.content.images.length,
        pastedImages: this.pastedImages(editing.content.images),
      });
  }
  private syncQueueText(editing: QueueEdit, text: string): void {
    if (this.queueEditing === editing && text !== editing.content.text)
      this.editQueueContent({ text });
  }
  private holdQueueEdit<T>(editing: QueueEdit, work: Promise<T>): Promise<T> {
    editing.work.add(work);
    const settled = () => {
      editing.work.delete(work);
      this.settleQueueEdits();
    };
    void work.then(settled, settled);
    return work;
  }
  private saveQueueEdit(editing: QueueEdit): Promise<boolean> {
    return this.holdQueueEdit(editing, this.putQueueEdit(editing));
  }
  private async putQueueEdit(editing: QueueEdit): Promise<boolean> {
    const content = editing.content;
    if (sameDraftContent(content, editing.base)) return true;
    if (!content.text.trim() && !content.images.length) {
      const remove = firstKeys(this.controller.entries(), "normal", "item.delete");
      throw new Error(
        "内容が空です。" +
          (remove
            ? `取り消すときは、届く前の指示の行で ${remove === "d d" ? "dd" : remove} を押してください`
            : ""),
      );
    }
    if (hasUnlocatedEdits(content)) throw new Error(unlocatedConsultationNotice);
    try {
      const edited = (await this.api.editQueue(this.id, editing.item.id, {
        ...content,
        text: editing.head + content.text + editing.tail,
        ...(content.timeline_anchors === undefined
          ? {}
          : { timeline_anchors: shiftAnchors(content.timeline_anchors, editing.head.length) }),
      })) as { queueItem?: QueueItem } | undefined;
      editing.base = content;
      const queueItem = edited?.queueItem;
      if (queueItem?.id === editing.item.id && this.state.data) {
        editing.item = queueItem;
        this.store.supersedeFetches();
        this.state = {
          ...this.state,
          data: {
            ...this.state.data,
            queue: this.state.data.queue.map((item) =>
              item.id === queueItem.id ? queueItem : item,
            ),
          },
        };
        this.refreshTail();
        this.emit();
      }
      return true;
    } catch (error) {
      if (error instanceof ConversationApiError && error.status === 404) {
        await this.refresh().catch((error: unknown) =>
          this.controller.notify(this.reason(error), "error"),
        );
        return false;
      }
      throw error;
    }
  }
  private settleQueueEdits(): void {
    for (const editing of this.queueEdits) {
      if (editing.work.size) continue;
      if (!editing.judgeRequested) this.releaseQueueEdit(editing);
      else if (!this.queueOperation) this.judgeQueueEdit(editing);
    }
  }
  private releaseQueueEdit(editing: QueueEdit): void {
    if (editing !== this.queueEditing && sameDraftContent(editing.content, editing.base))
      this.queueEdits.delete(editing);
  }
  private judgeQueueEdit(editing: QueueEdit): void {
    editing.judgeRequested = false;
    if (this.state.data?.queue.some((item) => item.id === editing.item.id)) {
      this.releaseQueueEdit(editing);
      return;
    }
    const showing = this.queueEditing === editing;
    this.finishQueueEditing(editing);
    if (sameDraftContent(editing.content, editing.base))
      this.controller.notify("この指示は、もう届く前の指示にありません");
    else this.moveVanishedEdit(editing);
    if (showing) this.showDraftPrompt();
    else this.syncDraftPrompt({ replaceText: true });
  }
  private moveVanishedEdit(editing: QueueEdit): void {
    const delivered =
      editing.sentByThisTab ||
      this.events.some(
        (event) =>
          event.type === "user_message" && event.payload.queued_ids?.includes(editing.item.id),
      );
    const draft = this.draft.content();
    const original = queuedDraftContent(editing.item);
    const at = delivered || !original ? -1 : draft.text.lastIndexOf(original.text);
    const next =
      at < 0 || !original
        ? joinDraftContent(draft, editing.content)
        : {
            text:
              draft.text.slice(0, at) +
              editing.content.text +
              draft.text.slice(at + original.text.length),
            images: [
              ...draft.images.filter((id) => !original.images.includes(id)),
              ...editing.content.images,
            ],
          };
    this.editDraft(next.text, next.images);
    this.controller.notify(
      delivered
        ? "この指示はもう届いていました。直した内容を書きかけの後ろに足しました"
        : "この指示は取り消されました。直した内容を書きかけに戻しました",
    );
  }
  private queueEditsOf(itemId: string): QueueEdit[] {
    return [...this.queueEdits].filter((editing) => editing.item.id === itemId);
  }
  private async settleQueueEditWork(itemId: string): Promise<void> {
    const work = () => this.queueEditsOf(itemId).flatMap((editing) => [...editing.work]);
    while (work().length) await Promise.allSettled(work());
  }
  private async settleUploads(): Promise<void> {
    while (this.uploads.size) await Promise.allSettled(this.uploads);
  }
  private async moveQueueEdit(text: string, direction: -1 | 1): Promise<void> {
    const editing = this.queueEditing;
    if (!editing) return;
    this.syncQueueText(editing, text);
    const promptId = this.controller.snapshot().promptId;
    const saved = await this.holdQueueEdit(
      editing,
      (async () => {
        if (this.uploads.size) await this.settleUploads();
        const content = editing.content;
        if (!(await this.saveQueueEdit(editing))) return false;
        if (this.uploads.size) await this.settleUploads();
        return editing.content === content;
      })(),
    );
    if (!saved || this.queueEditing !== editing || this.controller.snapshot().promptId !== promptId)
      return;
    const queue = this.sortedQueue();
    const target = queue[queue.findIndex((item) => item.id === editing.item.id) + direction];
    if (target) this.showQueueEdit(target);
    else if (direction > 0) await this.returnToDraft();
  }
  private async returnToDraft(): Promise<void> {
    const notice = this.heldDraftNotice;
    this.heldDraftNotice = null;
    this.queueEditing = null;
    this.showDraftPrompt();
    if (notice) this.controller.notify(notice);
    this.settleQueueEdits();
    await this.refresh().catch((error: unknown) =>
      this.controller.notify(this.reason(error), "error"),
    );
  }
  private finishQueueEdit(text: string): Promise<boolean> {
    const editing = this.queueEditing!;
    this.syncQueueText(editing, text);
    return this.holdQueueEdit(
      editing,
      (async () => {
        if (this.uploads.size) await this.settleUploads();
        const content = editing.content;
        if (!(await this.saveQueueEdit(editing))) return false;
        if (this.uploads.size) await this.settleUploads();
        if (this.queueEditing !== editing || editing.content !== content) return false;
        this.finishQueueEditing(editing);
        return true;
      })(),
    );
  }
  private sendEditedQueue(text: string): Promise<boolean> {
    this.requireUndoResult();
    const expectedProviderRevision = this.store.expectedProviderRevision;
    const editing = this.queueEditing!;
    this.syncQueueText(editing, text);
    return this.holdQueueEdit(
      editing,
      (async () => {
        if (this.uploads.size) await this.settleUploads();
        const content = editing.content;
        if (!(await this.saveQueueEdit(editing))) return false;
        editing.messageId ??= this.env.id();
        try {
          await this.api.send(this.id, {
            text: "",
            images: [],
            mode: "interrupt",
            clientMessageId: editing.messageId,
            ...(expectedProviderRevision === undefined ? {} : { expectedProviderRevision }),
          });
        } catch (error) {
          await this.store.syncProviderOnConflict(error);
          if (this.queueEditing === editing)
            this.controller.patchPrompt({ unsent: this.reason(error) });
          throw error;
        }
        delete editing.messageId;
        if (this.uploads.size) await this.settleUploads();
        const unchanged = editing.content === content;
        if (unchanged) this.finishQueueEditing(editing);
        else editing.sentByThisTab = true;
        void this.refresh().catch((error: unknown) =>
          this.controller.notify(this.reason(error), "error"),
        );
        return unchanged;
      })(),
    );
  }
  private closeQueueEdit(text: string): void {
    const editing = this.queueEditing!;
    this.syncQueueText(editing, text);
    this.queueEditing = null;
    void this.holdQueueEdit(
      editing,
      this.settleUploads()
        .then(() => this.saveQueueEdit(editing))
        .catch((error: unknown) => {
          this.controller.notify(this.reason(error), "error");
          if (!this.viewConnection) return;
          const prompt = this.controller.snapshot().prompt;
          if (!prompt) {
            this.beginQueueEdit(editing.item);
            this.controller.openPrompt(this.prompt());
          } else if (
            !this.queueEditing &&
            this.mainPrompts.has(prompt.close) &&
            this.mainPrompts.get(prompt.close) === undefined
          )
            this.showQueueEdit(editing.item);
        }),
    );
  }
  openDesignRejection(
    target: string,
    submit: (text: string, draft: ConversationDraft | null) => Promise<void>,
    succeeded: () => void,
  ): void {
    const draftPrompt = this.prompt();
    let sending = false;
    let deliveredText: string | undefined;
    this.controller.openPrompt({
      label: "差し戻し",
      verb: "差し戻す",
      target,
      scope: this.id,
      draftBinding: { kind: "message" },
      initialText: draftPrompt.initialText,
      allowEmpty: true,
      allowChange: (text, edits) => draftPrompt.allowChange?.(text, edits) ?? true,
      change: (text, edits) => draftPrompt.change?.(text, edits),
      close: (text) => {
        if (text !== deliveredText) draftPrompt.close(text);
      },
      submit: async (text) => {
        if (sending) return false;
        this.requireUndoResult();
        const draft = this.draft;
        if (text !== draft.content().text) this.editDraft(text);
        if (text !== draft.content().text) return false;
        sending = true;
        try {
          const version = draft.version();
          if (!(await this.saveDraft())) throw new Error("書きかけを保存できませんでした");
          await Promise.all(this.draftWrites);
          if (this.draft !== draft || draft.version() !== version) return false;
          const receipt = draft.receipt();
          const original =
            receipt && !receipt.images.length && !receipt.timeline_anchors?.length ? receipt : null;
          await submit(text, original);
          deliveredText = text;
          if (original && this.draft === draft && draft.version() === version)
            this.draft = new DraftSync(this.env.clientId, null);
          void this.refresh().catch((error: unknown) =>
            this.controller.notify(this.reason(error), "error"),
          );
          succeeded();
        } finally {
          sending = false;
        }
      },
    });
  }
  openConsultation(task: { id: string; title: string }): void {
    this.controller.closePrompt();
    const previous = this.draft.content();
    if (
      !this.updateDraft(
        joinDraftContent(
          previous,
          consultationContent(consultationPrefix(task.id, task.title), task.id),
        ),
      )
    )
      return;
    this.message = null;
    this.controller.openPrompt(this.prompt());
    void this.saveDraft();
  }
  async consultTimeline(
    task: { id: string; title: string },
    current: () => boolean,
  ): Promise<void> {
    if (!this.viewConnection) await this.refresh(false, current);
    if (current()) this.openConsultation(task);
  }
  async continueTimeline(title: string): Promise<void> {
    this.requireUndoResult();
    const expectedProviderRevision = this.store.expectedProviderRevision;
    await continueWork(title, (text) =>
      this.api
        .send(this.id, {
          ...(expectedProviderRevision === undefined ? {} : { expectedProviderRevision }),
          text,
          images: [],
          mode: "send",
          clientMessageId: this.env.id(),
          preserveDraft: true,
          timeline_comments: [],
        })
        .catch(async (error: unknown) => {
          await this.store.syncProviderOnConflict(error);
          throw error;
        }),
    );
    await this.refresh();
  }
  private editDraft(
    text: string,
    images = this.draft.content().images,
    edits?: ChangeDesc,
    scheduleSave = true,
    uploaded = false,
  ): void {
    const previous = this.draft.content();
    const anchors = previous.timeline_anchors;
    const change = edits ?? replaceRange(previous.text, text);
    if (
      !this.updateDraft(
        {
          text,
          images,
          ...(anchors === undefined
            ? {}
            : { timeline_anchors: mapTimelineAnchors(anchors, previous.text, text, change) }),
        },
        change,
        uploaded,
      )
    )
      return;
    this.message = null;
    if (scheduleSave) {
      this.cancelSave?.();
      this.cancelSave = this.env.schedule(() => {
        void this.saveDraft();
      }, 500);
    }
    this.syncDraftPrompt({ clearUnsent: !text && !images.length });
  }
  private movedCancelledDraft(content: DraftContent, edits: ChangeDesc): CancelledDraft | null {
    const undo = this.undo;
    if (!undo?.draft || undo.draft.version !== this.draft.version()) return null;
    return mapCancelledDraft(
      undo.draft,
      edits,
      content.images,
      undo.item,
      this.draft.version() + 1,
    );
  }
  private allowUndoEdit(content: DraftContent, edits: ChangeDesc, uploaded = false): boolean {
    if (this.retracting && !uploaded) {
      this.controller.notify(retractPending, "error");
      return false;
    }
    const undo = this.undo;
    if (!undo?.pending) return true;
    const moved = this.movedCancelledDraft(content, edits);
    if (moved && ownsCancelledDraft(content, moved, undo.item)) return true;
    this.controller.notify(undoPending, "error");
    return false;
  }
  private updateDraft(content: DraftContent, edits?: ChangeDesc, uploaded = false): boolean {
    const previous = this.draft.content();
    const change = edits ?? replaceRange(previous.text, content.text);
    if (!this.allowUndoEdit(content, change, uploaded)) return false;
    const moved = this.movedCancelledDraft(content, change);
    if (this.undo) this.undo.draft = moved;
    if (this.deferredDraftSave?.conflicted && !sameDraftContent(content, previous))
      this.deferredDraftSave = null;
    this.draft.edit(content, this.env.now());
    return true;
  }
  private requireUndoResult(): void {
    if (this.retracting) throw new Error(retractPending);
    if (this.undo?.pending) throw new Error(undoPending);
  }
  private ownsPrompt(): boolean {
    return this.controller.snapshot().prompt?.scope === this.id;
  }

  private syncDraftPrompt({
    replaceText,
    clearUnsent,
  }: { replaceText?: boolean; clearUnsent?: boolean } = {}): void {
    const prompt = this.controller.snapshot().prompt;
    if (prompt?.scope !== this.id) return;
    const main = this.mainPrompts.has(prompt.close);
    const chrome = main ? this.promptChrome(this.mainPrompts.get(prompt.close)) : {};
    const editing = this.queueEditing;
    if (editing) {
      const listed = this.state.data?.queue.some((item) => item.id === editing.item.id);
      if (main && listed) this.controller.patchPrompt(chrome);
      return;
    }
    if (prompt.draftBinding?.kind !== "message") return;
    const draft = this.draft.content();
    if (replaceText) this.controller.replacePromptText(draft.text);
    this.controller.patchPrompt({
      images: draft.images.length,
      ...(prompt.removeImage ? { pastedImages: this.pastedImages(draft.images) } : {}),
      ...chrome,
      ...(clearUnsent ? { unsent: undefined } : {}),
    });
  }

  proposeFinish(
    text: string,
    submit: (text: string, stillCurrent: () => boolean) => Promise<void>,
  ): void {
    if (this.controller.snapshot().prompt) return;
    if (this.retracting) return this.controller.notify(retractPending, "error");
    if (!this.draft.content().text.trim() && text.trim()) this.editDraft(text);
    const draft = this.draft.content();
    this.controller.openPrompt({
      label: "確定事項",
      target: `スレッド: ${this.state.data!.conversation.title}`,
      verb: "ストックして終える",
      scope: this.id,
      initialText: draft.text,
      allowEmpty: true,
      change: (text) => this.editDraft(text),
      close: (text) => {
        if (text !== this.draft.content().text) this.editDraft(text);
        void this.saveDraft();
      },
      submit: async (text) => {
        if (!text.trim()) throw new Error("内容が空です。書いてからストックしてください");
        if (this.finishingDraft) return false;
        this.requireUndoResult();
        const draft = this.draft;
        const version = draft.version();
        const promptId = this.controller.snapshot().promptId;
        const opening = this.controller.screenOpening();
        const right = this.controller.right.openingRevision();
        const interaction = this.controller.interactionRevision();
        const stillCurrent = () => {
          const state = this.controller.snapshot();
          return (
            state.active === "prompt" &&
            state.prompt?.scope === this.id &&
            state.promptId === promptId &&
            this.controller.promptText() === text &&
            this.controller.screenOpening() === opening &&
            this.controller.right.openingRevision() === right &&
            this.controller.interactionRevision() === interaction &&
            !state.confirmation
          );
        };
        this.finishingDraft = true;
        this.cancelSave?.();
        this.cancelSave = null;
        try {
          await Promise.all(this.draftWrites);
          await submit(text, stillCurrent);
          if (this.draft === draft && draft.version() === version)
            this.draft = new DraftSync(this.env.clientId, null);
          return true;
        } finally {
          this.finishingDraft = false;
          if (this.draft.dirty()) void this.saveDraft();
        }
      },
    });
  }
  async saveDraft(): Promise<boolean> {
    this.cancelSave?.();
    this.cancelSave = null;
    if (!this.online || this.undo?.pending || this.finishingDraft) return false;
    if (!this.draft.dirty()) return true;
    const draft = this.draft;
    const deferred = this.deferredDraftSave?.local === draft ? this.deferredDraftSave : null;
    if (deferred?.conflicted) return false;
    if (deferred?.saving) {
      deferred.queued = true;
      return deferred.saving;
    }
    const saving = deferred
      ? this.persistDeferredDraft(draft, deferred)
      : this.persistDraft(draft, null);
    if (deferred) deferred.saving = saving;
    this.draftWrites.add(saving);
    try {
      return await saving;
    } finally {
      this.draftWrites.delete(saving);
    }
  }
  private async persistDeferredDraft(
    draft: DraftSync,
    deferred: DeferredDraftSave,
  ): Promise<boolean> {
    let retried = false;
    try {
      while (deferred === this.deferredDraftSave && draft === this.draft) {
        if (!this.online) return false;
        if (await this.persistDraft(draft, deferred)) {
          if (!draft.dirty()) return true;
          continue;
        }
        if (!deferred.queued || retried || !deferred.pending || deferred.conflicted) return false;
        retried = true;
        deferred.queued = false;
      }
      return true;
    } finally {
      delete deferred.saving;
      delete deferred.queued;
    }
  }
  private async persistDraft(
    draft: DraftSync,
    deferred: DeferredDraftSave | null,
  ): Promise<boolean> {
    const request = deferred
      ? (deferred.pending ??= { ...draft.request(), expectedDraft: deferred.expected })
      : draft.request();
    const version = draft.version();
    const undo = this.undo;
    try {
      const result = await this.api.saveDraft(this.id, request);
      const adopted = draft.saved(request, result.draft) && this.draft === draft;
      const stored = deferred !== null || result.applied || sameDraftContent(request, result.draft);
      if (deferred && deferred === this.deferredDraftSave) {
        delete deferred.pending;
        if (adopted || draft !== this.draft) this.deferredDraftSave = null;
        else deferred.expected = draftReceipt(request);
      }
      if (adopted && this.undo === undo && undo?.draft?.version === version && stored) {
        undo.draft.stored = result.draft;
        undo.draft.version = this.draft.version();
      }
      if (adopted && !stored) {
        this.syncDraftPrompt({ replaceText: true });
        this.controller.notify("別の端末で書いた内容に置き換わりました");
      }
      return true;
    } catch (error) {
      if (
        deferred &&
        deferred === this.deferredDraftSave &&
        error instanceof ConversationApiError &&
        error.status < 500
      ) {
        delete deferred.pending;
        if (error.status === 409) deferred.conflicted = true;
      }
      this.controller.notify(this.reason(error), "error");
      return false;
    }
  }
  private async send(text: string, interrupt: boolean, stockIds: string[] = []): Promise<boolean> {
    this.requireUndoResult();
    const draft = this.draft;
    const version = draft.version();
    const images = [...draft.content().images];
    const anchors = draft.content().timeline_anchors;
    const structured = anchors === undefined ? {} : { timeline_anchors: anchors };
    const promptId = this.controller.snapshot().promptId;
    const submissionIsOpen = () => {
      const state = this.controller.snapshot();
      return (
        state.promptId === promptId &&
        state.prompt?.scope === this.id &&
        state.prompt.draftBinding !== undefined
      );
    };
    if (!text.trim() && !images.length && !stockIds.length && !this.state.data?.queue.length)
      throw new Error("内容が空です。書いてから送ってください");
    this.cancelSave?.();
    try {
      if (!this.online) throw new Error("サーバーにつながりません");
      if (hasUnlocatedEdits({ text, ...structured })) throw new Error(unlocatedConsultationNotice);
      const expectedProviderRevision = this.store.expectedProviderRevision;
      const retried = this.message !== null;
      this.message ??= this.store.startMessageAttempt();
      const submitted = this.message;
      const order = this.controller.reserveUndo();
      const conversation = this.state.data?.conversation;
      const reopening = conversation?.kind === "chat" && conversation.closedAt !== null;
      const result = await this.actions.send(
        this.id,
        { text, images, ...structured },
        {
          interrupt,
          clientMessageId: submitted.clientId,
          stockIds,
          expectedProviderRevision,
        },
      );
      const responseReceivedAt = this.store.retractionTime();
      if (reopening) this.controller.notify("会話を再開し、一覧に戻しました");
      if (result.result === "delivered" && !interrupt && (!this.sent || order > this.sent.order)) {
        const target = {
          ...submitted,
          acceptedSeq: result.deliveredSeq,
          responseDate: result.responseDate,
          responseReceivedAt,
          retried,
          providerRevision: expectedProviderRevision ?? 0,
        };
        if (result.retractable !== false && this.store.retractionState(target).kind !== "closed") {
          this.clearRetractable();
          this.sent = { ...target, available: false, order };
          this.updateRetractable();
        }
      }
      const unchanged = this.draft === draft && draft.version() === version;
      if (unchanged) this.draft = new DraftSync(this.env.clientId, null);
      else await this.saveDraft();
      if (this.message === submitted) this.message = null;
      if (submissionIsOpen()) this.controller.patchPrompt({ unsent: undefined });
      void this.refresh().catch((error: unknown) =>
        this.controller.notify(this.reason(error), "error"),
      );
      return unchanged;
    } catch (error) {
      if (await this.store.syncProviderOnConflict(error)) void this.saveDraft();
      if (submissionIsOpen()) this.controller.patchPrompt({ unsent: this.reason(error) });
      throw error;
    }
  }
  private async paste(files: File[]): Promise<void> {
    if (this.retracting) throw new Error(retractPending);
    const pasting = this.uploadPasted(files);
    this.uploads.add(pasting);
    try {
      await pasting;
    } finally {
      this.uploads.delete(pasting);
    }
  }
  private async uploadPasted(files: File[]): Promise<void> {
    for (const file of files) {
      if (
        !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.type) ||
        file.size > 5 * 1024 * 1024
      )
        throw new Error("画像は PNG・JPEG・GIF・WebP、1 枚 5 MB までです");
      const editing = this.queueEditing;
      if ((editing?.content ?? this.draft.content()).images.length >= 20)
        throw new Error("画像は 1 通に 20 枚までです");
      const upload = this.api.upload(this.id, file).then(({ image }) => {
        if (editing)
          this.editQueueContent(
            { images: [...editing.content.images, image.id] },
            undefined,
            editing,
          );
        else
          this.editDraft(
            this.draft.content().text,
            [...this.draft.content().images, image.id],
            undefined,
            true,
            true,
          );
      });
      if (editing) void this.holdQueueEdit(editing, upload);
      await upload;
    }
  }
  private pastedImages(images: string[]): PastedImage[] {
    return images.map((id) => ({ id, url: conversationImageUrl(this.id, id) }));
  }
  private removeImage(id: string): void {
    const editing = this.queueEditing;
    if (editing) {
      if (!editing.content.images.includes(id)) return;
      this.editQueueContent({ images: editing.content.images.filter((image) => image !== id) });
      return;
    }
    const { text, images } = this.draft.content();
    if (!images.includes(id)) return;
    this.editDraft(
      text,
      images.filter((image) => image !== id),
    );
    if (this.draft.content().images.includes(id)) return;
    void this.saveDraft();
  }
  private async clearImages(): Promise<void> {
    if (this.queueEditing) return this.editQueueContent({ images: [] });
    this.editDraft(this.draft.content().text, []);
    await this.saveDraft();
  }
  private selectedQueue(): QueueItem | undefined {
    const line = this.controller.currentLine();
    return this.state.data?.queue.find((item) => `queue:${item.id}` === line?.id);
  }
  private async deleteQueue(): Promise<void> {
    const selected = this.selectedQueue();
    if (!selected || this.queueOperation) return;
    this.requireUndoResult();
    this.queueOperation = true;
    const edits = () => this.queueEditsOf(selected.id);
    let deleted = false;
    try {
      await this.settleQueueEditWork(selected.id);
      const item = this.state.data?.queue.find((value) => value.id === selected.id);
      if (!item) return;
      const original = queuedDraftContent(item);
      if (original && !(await this.saveDraft())) throw new Error("書きかけを保存できませんでした");
      const previous = this.draft.content();
      await this.actions.deleteQueue(this.id, item.id);
      deleted = true;
      const undo: QueueUndo = { item, draft: null };
      this.undo = undo;
      this.controller.claimUndo();
      if (this.state.data)
        this.state.data = {
          ...this.state.data,
          queue: this.state.data.queue.filter((queued) => queued.id !== item.id),
        };
      this.refreshTail();
      this.emit();
      if (original) {
        const stored = (await this.api.get(this.id)).draft;
        const current = this.draft.content();
        const { content, addition } = appendCancelledDraft(previous, item);
        if (sameDraftContent(content, stored)) {
          if (sameDraftContent(previous, current))
            this.draft.edit(content, Math.max(this.env.now(), stored?.updatedAt ?? 0));
          if (sameDraftContent(content, this.draft.content()))
            undo.draft = { ...addition, version: this.draft.version(), stored };
        } else if (sameDraftContent(previous, current)) {
          this.draft = new DraftSync(this.env.clientId, stored);
        }
      }
      const undoKey = firstKeys(this.controller.entries(), "normal", "item.undo");
      this.controller.notify(
        "預けた指示を取り消しました。" + (undoKey ? `${undoKey} で戻せます` : ""),
      );
    } catch (error) {
      if (error instanceof ConversationApiError && error.status === 404) {
        await this.refresh();
        if (!edits().length) this.controller.notify("すでに届きました");
      } else {
        if (!edits().length || deleted) throw error;
        await this.refresh().catch((error: unknown) =>
          this.controller.notify(this.reason(error), "error"),
        );
        if (this.state.data?.queue.some((item) => item.id === selected.id)) throw error;
      }
    } finally {
      for (const editing of edits()) editing.judgeRequested = true;
      this.queueOperation = false;
      this.settleQueueEdits();
    }
  }
  private updateRetractable(): void {
    const sent = this.sent;
    if (!sent) return;
    const status = this.store.retractionState(sent);
    if (
      status.kind === "closed" ||
      (status.kind === "pending" && status.retractForMs === undefined && sent.available)
    ) {
      this.clearRetractable();
      return;
    }
    if (status.kind === "pending") {
      if (sent.available) {
        this.controller.dismissNotice(this.retractableNotice);
        sent.available = false;
        sent.targetSeq = undefined;
        this.cancelRetractNotice?.();
        this.cancelRetractNotice = null;
      }
      if (this.cancelRetractNotice === null && status.retractForMs !== undefined)
        this.cancelRetractNotice = this.env.schedule(() => {
          if (this.sent === sent) this.clearRetractable();
        }, Math.ceil(status.retractForMs));
      return;
    }
    if (sent.available && sent.targetSeq === status.seq && this.cancelRetractNotice) return;
    sent.targetSeq = status.seq;
    this.controller.claimUndo(sent.order);
    if (!this.controller.latestUndo(sent.order)) {
      this.clearRetractable();
      return;
    }
    sent.available = true;
    const undoKey = firstKeys(this.controller.entries(), "normal", "item.undo");
    this.retractableNotice = "送りました。" + (undoKey ? `${undoKey} で取り消せます` : "");
    this.controller.notify(this.retractableNotice);
    this.cancelRetractNotice?.();
    this.cancelRetractNotice = this.env.schedule(
      () => {
        if (this.sent !== sent) return;
        this.cancelRetractNotice = null;
        if (sent.retried && sent.acceptedSeq === undefined) this.updateRetractable();
        else this.clearRetractable();
      },
      Math.ceil(Math.min(retractNoticeMs, status.retractForMs ?? retractNoticeMs)),
    );
  }
  private clearRetractable(): void {
    if (this.sent?.available) this.controller.dismissNotice(this.retractableNotice);
    this.sent = null;
    this.cancelRetractNotice?.();
    this.cancelRetractNotice = null;
  }
  private async retractSent(sent: { clientId: string; targetSeq?: number }): Promise<void> {
    if (this.retracting) return;
    const { clientId, targetSeq } = sent;
    this.retracting = true;
    try {
      await this.settleUploads();
      await Promise.all(this.draftWrites);
      if (!(await this.saveDraft())) throw new Error("書きかけを保存できませんでした");
      const { draft } = await this.actions.retract(this.id, clientId, targetSeq);
      if (this.sent === sent && this.sent.targetSeq === targetSeq) this.clearRetractable();
      this.draft = new DraftSync(this.env.clientId, draft);
    } finally {
      this.retracting = false;
    }
    if (this.controller.snapshot().prompt?.scope === this.id)
      this.syncDraftPrompt({ replaceText: true });
    else this.controller.openPrompt(this.prompt());
  }
  private async undoQueue(): Promise<void> {
    const undo = this.undo;
    if (!undo || this.queueOperation) return;
    await this.settleQueueEditWork(undo.item.id);
    if (this.undo !== undo || this.queueOperation) return;
    this.queueOperation = true;
    const expectedProviderRevision = this.store.expectedProviderRevision;
    try {
      const { item } = undo;
      const stocks = queuedStockIds(item);
      const original = queuedDraftContent(item);
      if (this.uploads.size) await this.settleUploads();
      if (original) undo.pending ??= await this.prepareUndoRequest(undo);
      if (undo.pending) {
        await this.api.send(this.id, {
          ...undo.pending.message,
          ...(expectedProviderRevision === undefined ? {} : { expectedProviderRevision }),
          ...(stocks.length ? { stockIds: [...stocks] } : {}),
        });
        this.reconcileRestoredDraft(undo);
      } else if (stocks.length) {
        undo.stockRequest ??= {
          clientRequestId: this.env.id(),
          ...(expectedProviderRevision === undefined ? {} : { expectedProviderRevision }),
        };
        await this.api.sendStock(this.id, {
          kinds: "instructions",
          stockIds: [...stocks],
          ...undo.stockRequest,
        });
      }
      this.undo = null;
      const failedSave = this.deferredDraftSave?.local === this.draft && !(await this.saveDraft());
      await this.refresh(failedSave);
    } catch (error) {
      const providerConflict = await this.store.syncProviderOnConflict(error);
      const expiredStockSend =
        undo.stockRequest &&
        error instanceof ConversationApiError &&
        error.message === expiredStockSendMessage;
      if (providerConflict || expiredStockSend) undo.stockRequest = undefined;
      if (expiredStockSend) await this.refresh().catch(() => {});
      if (
        !providerConflict &&
        error instanceof ConversationApiError &&
        error.status === 409 &&
        undo.pending
      ) {
        this.deferredDraftSave = { local: this.draft, conflicted: true };
        this.undo = null;
      }
      throw error;
    } finally {
      this.queueOperation = false;
      this.settleQueueEdits();
    }
  }
  private reconcileRestoredDraft(undo: QueueUndo): void {
    const pending = undo.pending!;
    const added = undo.draft;
    if (this.draft !== pending.local || !added || added.version !== this.draft.version()) return;
    const remaining = removeCancelledDraft(this.draft.content(), added, undo.item);
    if (!remaining) return;
    const replacement = pending.message.restoreDraft!.replacement;
    this.draft = new DraftSync(this.env.clientId, replacement);
    if (!sameDraftContent(remaining, replacement)) {
      this.draft.edit(remaining, this.env.now());
      this.deferredDraftSave = { local: this.draft, expected: replacement, conflicted: false };
    }
    if (this.viewConnection && this.view === "conversation" && !this.queueEditing)
      this.syncDraftPrompt({ replaceText: true });
  }
  private async prepareUndoRequest(undo: QueueUndo): Promise<UndoRequest> {
    const { draft: added, item } = undo;
    const local = this.draft;
    const version = local.version();
    if (!added || added.version !== version) throw new Error(undoConflict);
    const latest = (await this.api.get(this.id)).draft;
    if (
      this.draft !== local ||
      local.version() !== version ||
      !(
        sameDraftReceipt(added.stored, latest) ||
        (latest?.updatedBy === this.env.clientId && sameDraftContent(local.content(), latest))
      )
    )
      throw new Error(undoConflict);
    const remaining = removeCancelledDraft(local.content(), added, item);
    if (!remaining) throw new Error(undoConflict);
    this.cancelSave?.();
    this.cancelSave = null;
    const original = queuedDraftContent(item);
    if (!original) throw new Error(undoConflict);
    const anchors = original.timeline_anchors;
    const comments = item.deliveryContext
      ? anchors && commentsFromAnchors(original.text, anchors)
      : item.timeline_comments;
    return {
      local,
      message: {
        text: original.text,
        images: original.images,
        mode: "send",
        clientMessageId: this.env.id(),
        ...(comments === undefined ? {} : { timeline_comments: comments }),
        ...(anchors === undefined ? {} : { timeline_anchors: anchors }),
        preserveDraft: true,
        restoreDraft: {
          expected: latest,
          replacement: {
            ...remaining,
            updatedBy: this.env.clientId,
            updatedAt: Math.max(
              this.env.now(),
              local.request().editedAt + 1,
              (latest?.updatedAt ?? 0) + 1,
            ),
          },
        },
      },
    };
  }
  private async editQueue(): Promise<void> {
    this.requireUndoResult();
    const selected = this.selectedQueue();
    if (!selected) return;
    const editing = this.queueEditing;
    if (editing) {
      if (this.queueOperation) return;
      this.syncQueueText(editing, this.controller.promptText());
      this.queueOperation = true;
      try {
        if (this.uploads.size) await this.settleUploads();
        if (!(await this.saveQueueEdit(editing))) return;
      } finally {
        this.queueOperation = false;
        this.settleQueueEdits();
      }
    } else this.heldDraftNotice = null;
    const item = this.state.data?.queue.find((value) => value.id === selected.id);
    if (!item) return;
    this.controller.closePrompt();
    this.beginQueueEdit(item);
    this.controller.openPrompt(this.prompt());
  }
  private fold(collapse: boolean): void {
    const line = this.controller.currentLine();
    if (line?.seq !== undefined && line.seqs === undefined) this.expandDiff(line.seq, !collapse);
  }
  private diffLines(
    event: Extract<Event, { type: "diff" }>,
    cwd: string,
    open: boolean,
  ): LineInfo[] {
    return eventLines(
      event,
      this.id,
      cwd,
      null,
      open,
      undefined,
      diffKeys(this.controller.entries(), { controller: this.controller, view: this.view }),
    ).map((line) =>
      line.kind === "menu" ? { ...line, open: () => this.expandDiff(event.seq, true) } : line,
    );
  }
  expandDiff(seq: number, open: boolean): void {
    const block = this.blocks.find((block) => block.event.seq === seq);
    if (block?.event.type !== "diff" || !this.state.data) return;
    this.replaceBlock(block, this.diffLines(block.event, this.state.data.conversation.cwd, open));
    if (this.view === "stock-thread") this.emit();
  }
  private resultLines(event: ToolResultEvent, source: ResultSource): LineInfo[] {
    const id = resultSummaryId(event.seq);
    return this.withImageOpeners(
      eventLines(
        event,
        this.id,
        this.state.data!.conversation.cwd,
        null,
        this.openResults.has(event.seq),
        source,
      ),
    ).map((line) =>
      line.id === id ? { ...line, open: () => this.toggleResult(event.seq) } : line,
    );
  }
  private showResult(seq: number, open: boolean): Block | undefined {
    const block = this.blocks.find((block) => block.event.seq === seq);
    if (block?.event.type !== "tool_result") return undefined;
    if (open) this.openResults.add(seq);
    else this.openResults.delete(seq);
    this.replaceBlock(block, this.resultLines(block.event, block.source!));
    if (this.view === "stock-thread") this.emit();
    return block;
  }
  private toggleResult(seq: number): void {
    this.showResult(seq, !this.openResults.has(seq));
  }
  launchSeqInBody(seq: number): number | null {
    const agent = this.subagentOf(seq);
    return agent === undefined ? null : (this.launchInBody(agent)?.event.seq ?? null);
  }
  openRecord(seq: number, seqLine?: number): RecordTarget | undefined {
    const agent = this.subagentOf(seq);
    if (agent !== undefined) {
      const launch = this.launchInBody(agent);
      if (!launch) return undefined;
      this.openGroupOf(launch);
      this.openSubagent?.(agent, seqLine === undefined ? { seq } : { seq, seqLine });
      return { seq: launch.event.seq };
    }
    const block = this.blocks.find((block) => block.event.seq === seq);
    if (!block) return undefined;
    const opened = this.openGroupOf(block);
    if (seqLine !== undefined && block.event.type === "tool_result") this.showResult(seq, true);
    else if (!opened) return undefined;
    return seqLine !== undefined && block.lines.some((line) => line.seqLine === seqLine)
      ? { seq, seqLine }
      : { seq };
  }
  collapseResults(): void {
    if (this.handle) return;
    this.openResults.clear();
    this.openGroups.clear();
    for (const block of this.blocks)
      if (block.event.type === "tool_result")
        block.lines = this.resultLines(block.event, block.source!);
    this.restyle();
  }
  receive(message: ServerMessage): void {
    if (message.topic === "app" && message.type === "runner" && !message.payload.connected)
      this.store.markReplyBreak();
    if (message.topic !== `conversation:${this.id}`) return;
    (this.activeMonitor ?? this.monitor)?.receive(message);
    if (
      message.type === "changed" &&
      message.payload.parts?.length === 1 &&
      message.payload.parts[0] === "timeline"
    )
      return;
    if (message.type === "changed" || message.type === "state") this.recap?.changed();
    this.store.receive(message);
  }
  expectReplay(reconnected?: boolean): void {
    this.store.expectReplay(reconnected);
  }
  settleReplay(): Promise<void> {
    return this.store.settleReplay();
  }
  connection(online: boolean): void {
    this.store.connection(online);
    if (online) void this.saveDraft();
  }
  private reason(error: unknown): string {
    return error instanceof Error ? error.message : "操作に失敗しました";
  }
}
