import type { RecapResponse } from "../../../shared/recap/api";
import { firstKeys } from "../../buffer/hints";
import type { BufferHandle } from "../../buffer/Buffer";
import type { ActionInfo } from "../../buffer/keymap/registry";
import { canPlaceCursor } from "../../buffer/no-cursor";
import type { LineInfo } from "../../buffer/line";
import { isTimelineView } from "../../buffer/right-window";
import type { ConversationSession } from "../conversation/session";
import type { Event, Snapshot } from "../conversation/types";
import { askedLines, eventLines, type ToolUseEvent } from "../conversation/lines";
import { toolQuestionTexts } from "../../../shared/recap/tool-questions";
import { findGroupLine } from "../../buffer/seq-index";
import { parseRoute } from "../routes";
import type { RecapApi } from "./api";
import { recapActions, recapItemActions } from "./keymap";
import { openPosition } from "./open-position";
import {
  forgetOpening,
  ReadTracking,
  rememberOpening,
  type Opening,
  type TabStorage,
} from "./read-tracking";
export class RecapSession {
  private opening: Opening | null = null;
  private position: ReturnType<typeof openPosition> | null = null;
  private recent: RecapResponse | null = null;
  private failure: string | null = null;
  private request = 0;
  private openingRequest = 0;
  private rememberedPrevious = false;
  private mountReady = false;
  private right: BufferHandle | null = null;
  private main: BufferHandle | null = null;
  private tracking: ReadTracking;
  private openingCursorRevision = 0;
  private selectedWhileLoading: { line: LineInfo; index: number; column: number } | null = null;
  private cancelCursor: (() => void) | null = null;
  readonly conversation: ConversationSession;
  private api: RecapApi;
  private storage: TabStorage;
  constructor(
    conversation: ConversationSession,
    api: RecapApi,
    storage: TabStorage,
    schedule: (fn: () => void, ms: number) => () => void,
  ) {
    this.conversation = conversation;
    this.api = api;
    this.storage = storage;
    this.tracking = new ReadTracking(
      (body, keepalive) => api.read(conversation.id, body, keepalive),
      schedule,
    );
  }
  loaded(data: Snapshot, events: Event[]): void {
    if (this.opening) return;
    this.opening = rememberOpening(
      this.storage,
      this.conversation.id,
      data.conversation.lastReadSeq,
      data.conversation.lastPosition,
    );
    if (this.main && (this.main.cursorRevision?.() ?? 0) !== this.openingCursorRevision) {
      const cursor = this.conversation.controller.windowPosition("main");
      const line = this.conversation.controller.currentLine("main");
      if (cursor && line)
        this.selectedWhileLoading = { line, index: cursor.line, column: cursor.column };
    }
    const uses = new Map<string, ToolUseEvent>();
    for (const event of events)
      if (event.type === "tool_use") uses.set(event.payload.tool_use_id, event);
    this.position = openPosition(
      events,
      this.opening.lastReadSeq,
      data.conversation.runState === "working",
      (event) =>
        this.conversation.shownInBody(event.seq) &&
        (event.type === "question" ||
          (event.type === "permission_request" && event.seq === data.pendingPermission?.seq) ||
          eventLines(event, this.conversation.id, data.conversation.cwd, null, false, {
            use: event.type === "tool_result" ? uses.get(event.payload.tool_use_id) : undefined,
            follows: true,
          }).some(canPlaceCursor)),
    );
    this.conversation.unreadSeq = this.position.unreadSeq;
    if (this.main) this.conversation.bind(this.main);
  }
  bound(handle: BufferHandle): void {
    if (this.main !== handle) {
      this.main = handle;
      this.openingCursorRevision = handle.cursorRevision?.() ?? 0;
    }
    if (!this.position || !this.opening) return;
    const lines = this.conversation.bodyLines();
    const previous = this.findLine(this.opening.lastPosition, lines);
    const restoring = this.conversation.controller.options.restoringPosition;
    if (!restoring && previous !== null && !this.rememberedPrevious) {
      handle.pushJump(
        previous,
        lines[previous].seqs && this.opening.lastPosition !== null
          ? { seq: this.opening.lastPosition }
          : undefined,
      );
      this.rememberedPrevious = true;
    }
    const moved = this.selectedWhileLoading;
    this.selectedWhileLoading = null;
    const line = this.position.tail ? lines.length - 1 : this.findLine(this.position.seq, lines);
    if (moved) {
      const index = lines.findIndex((line) =>
        moved.line.id
          ? line.id === moved.line.id
          : line.seq === moved.line.seq &&
            line.seqLine === moved.line.seqLine &&
            line.kind === moved.line.kind &&
            line.text === moved.line.text,
      );
      handle.jumpTo(index >= 0 ? index : moved.index, { remember: false, column: moved.column });
    } else if (line !== null && line >= 0) {
      const topLine = lines[line - 1]?.kind === "separator" ? line - 1 : line;
      handle.jumpTo(line, { remember: false, ...(this.position.tail ? {} : { topLine }) });
    }
    this.tracking.open(this.conversation.receivedThrough());
    this.tracking.cursor(this.cursorSeq());
    const { controller } = this.conversation;
    const right = controller.right.current;
    const route = parseRoute(controller.options.url ?? "/");
    const timeline =
      right &&
      isTimelineView(right.view) &&
      (right.target === this.conversation.id ||
        (route.kind === "issue" && right.target === route.id));
    if (this.position.recent && !timeline && right?.view !== "thread") void this.open(false);
  }
  private findLine(position: number | null, lines = this.conversation.bodyLines()): number | null {
    const seq = position === null ? null : this.conversation.bodySeqFrom(position);
    if (seq === null) return null;
    const found = lines.findIndex(
      (line) => line.seq === seq && line.seqs === undefined && canPlaceCursor(line),
    );
    return found >= 0 ? found : findGroupLine(lines, seq);
  }
  private cursorSeq(): number | null {
    return this.conversation.controller.currentLine("main")?.seq ?? null;
  }
  connect(): () => void {
    const controller = this.conversation.controller;
    const removers = [
      controller.onKeymapChange(() => {
        if (controller.right.current?.view === "recent") this.repaint();
      }),
    ];
    const register = (action: ActionInfo, run: () => void | Promise<void>) => {
      removers.push(controller.actions.register({ ...action, run }));
    };
    register(recapActions.recent, () => this.open());
    const action = recapItemActions.delete;
    const old = controller.actions.get(action.name);
    register({ ...action, views: ["conversation", ...action.views] }, () =>
      controller.context().view === "conversation"
        ? old?.run(controller.context())
        : this.dismiss(),
    );
    if (old)
      removers.push(() => {
        controller.actions.register(old);
      });
    register(recapActions.jump, () => this.selectedJump());
    register(recapActions.draft, () =>
      controller.run("prompt.open", {
        window: "main",
        view: "conversation",
        line: controller.context("main").line,
      }),
    );
    register(recapActions.stock, () => controller.run("stock.list", controller.context()));
    register(recapActions.threads, () => controller.run("thread.list", controller.context()));
    let previousCursor = controller.windowPosition("main");
    let previousSeq = this.cursorSeq();
    if (this.main && this.opening) this.tracking.cursor(previousSeq);
    this.cancelCursor = controller.subscribe(() => {
      if (!this.main || !this.opening) return;
      const cursor = controller.windowPosition("main");
      if (!cursor) return;
      const seq = this.cursorSeq();
      const moved = cursor.line !== previousCursor?.line || cursor.column !== previousCursor.column;
      if (moved || seq !== previousSeq) this.tracking.cursor(seq);
      previousCursor = cursor;
      previousSeq = seq;
    });
    return () => {
      this.openingRequest++;
      this.cancelCursor?.();
      this.cancelCursor = null;
      this.tracking.stopTimers();
      removers.reverse().forEach((remove) => remove());
      this.main = null;
      this.right = null;
    };
  }
  leave(): void {
    this.tracking.leave();
    forgetOpening(this.storage, this.conversation.id);
    this.opening = null;
    this.rememberedPrevious = false;
    this.position = null;
    this.selectedWhileLoading = null;
    this.conversation.unreadSeq = null;
  }
  pagehide(): void {
    this.tracking.leave();
  }
  visibility(visible: boolean): void {
    this.tracking.visibility(visible);
  }
  received(): void {
    if (!this.main || !this.opening) return;
    this.tracking.received(this.conversation.receivedThrough());
  }
  changed(): void {
    this.received();
    const view = this.conversation.controller.right.current;
    if (view?.target === this.conversation.id && view.view === "recent")
      void this.loadRecent().then(() => this.repaint());
  }
  private async loadRecent(): Promise<void> {
    const request = ++this.request;
    try {
      const value = await this.api.recent(this.conversation.id);
      if (this.request !== request) return;
      this.recent = value;
      this.failure = null;
    } catch (error) {
      if (this.request === request)
        this.failure = error instanceof Error ? error.message : "取得できませんでした";
    }
  }
  private beginRightOpening(): () => boolean {
    const { controller } = this.conversation;
    const request = ++this.openingRequest;
    const revision = controller.right.openingRevision();
    const url = controller.options.url;
    const main = this.main;
    return () =>
      main !== null &&
      this.main === main &&
      request === this.openingRequest &&
      revision === controller.right.openingRevision() &&
      url === controller.options.url;
  }
  async open(focus = true): Promise<void> {
    const current = this.beginRightOpening();
    await this.loadRecent();
    const controller = this.conversation.controller;
    if (!current()) return;
    const mounted = this.right !== null;
    this.mountReady = !mounted;
    controller.openRight({ view: "recent", target: this.conversation.id }, { focus });
    if (mounted) this.repaint();
  }
  bindRight(handle: BufferHandle): void {
    this.right = handle;
    if (this.mountReady) this.mountReady = false;
    else
      void this.loadRecent().then(() => {
        if (this.right === handle) this.repaint();
      });
  }
  private repaint(): void {
    this.right?.replaceAll(this.lines());
  }
  private row(text: string, seq: number, id: string): LineInfo {
    return { kind: "text", text, action: "recap.jump", seq, id };
  }
  lines(): LineInfo[] {
    return this.recentLines().flatMap((line) =>
      line.text.split("\n").map((text) => ({ ...line, text })),
    );
  }
  private recentLines(): LineInfo[] {
    const data = this.recent;
    if (!data) return [{ kind: "note", text: this.failure ?? "読み込み中" }];
    const rows: LineInfo[] = [
      {
        kind: "heading",
        text: `判断すること ${data.questions.length + (data.pendingPermission ? 1 : 0)}`,
      },
      ...data.questions.map((question) => ({
        ...this.row(question.text, question.seq, `question:${question.id}`),
        markdown: true as const,
      })),
    ];
    if (data.pendingPermission)
      rows.push(
        this.row(
          `許可の確認: ${data.pendingPermission.toolName}(${data.pendingPermission.summary})`,
          data.pendingPermission.seq,
          `permission:${data.pendingPermission.requestId}`,
        ),
      );
    if (!data.questions.length && !data.pendingPermission)
      rows.push({ kind: "note", text: "ありません" });
    rows.push({ kind: "heading", text: "書きかけ" });
    if (data.draft.exists) {
      const key = firstKeys(this.conversation.controller.entries(), "normal", "prompt.open");
      rows.push({
        kind: "text",
        text: "入力の書きかけ" + (key ? ` (${key} で続きを書く)` : ""),
        action: "recap.draft",
      });
    }
    rows.push(
      { kind: "text", text: `ストック ${data.counts.stock} 件`, action: "recap.stock" },
      {
        kind: "text",
        text: `スレッド ${data.counts.threads} 件 (動いているもの ${data.counts.activeThreads} 件)`,
        action: "recap.threads",
      },
    );
    if (data.counts.queue)
      rows.push({ kind: "text", text: `届く前の指示 ${data.counts.queue} 件` });
    return rows;
  }
  private selectedJump(): void {
    const line = this.conversation.controller.currentLine();
    if (line?.seq === undefined) return;
    const event = this.conversation.eventRecords().find((event) => event.seq === line.seq);
    const result = this.conversation.openRecord(line.seq, line.seqLine);
    let seqLine = result ? result.seqLine : line.seqLine;
    if (line.id?.startsWith("question:")) {
      if (event?.type === "assistant_text") {
        const offset = event.payload.text.split("\n").findIndex((text) => text === line.text);
        if (offset >= 0) seqLine = offset;
      } else if (event?.type === "tool_use") {
        seqLine = this.askedLine(event, line.id);
      } else if (event?.type === "question") {
        const choice = this.recent?.questions
          .filter((question) => question.seq === event.seq && question.kind === "choice")
          .findIndex((question) => line.id === `question:${question.id}`);
        if (choice !== undefined && choice >= 0)
          seqLine = this.conversation
            .bodyLines()
            .filter((candidate) => candidate.seq === event.seq && candidate.kind === "ask")[
            choice
          ]?.seqLine;
      }
    }
    const index =
      seqLine === undefined ? this.findLine(line.seq) : this.main?.findSeq(line.seq, seqLine);
    this.conversation.controller.focus("main");
    if (index !== null && index !== undefined) this.main?.jumpTo(index);
  }
  private askedLine(use: ToolUseEvent, id: string): number | undefined {
    const question = this.recent?.questions.find((question) => id === `question:${question.id}`);
    const texts = toolQuestionTexts(use.payload);
    if (!question || !texts) return undefined;
    const number = Number(question.id.split(":").at(-1));
    const seqLine = number === 0 ? 0 : askedLines(use.seq, texts.slice(0, number)).length + 1;
    const first = question.text.split("\n")[0];
    const found = this.conversation
      .bodyLines()
      .some(
        (candidate) =>
          candidate.seq === use.seq && candidate.seqLine === seqLine && candidate.text === first,
      );
    return found ? seqLine : undefined;
  }
  private async dismiss(): Promise<void> {
    const controller = this.conversation.controller;
    const id = controller.currentLine()?.id;
    const question = this.recent?.questions.find((question) => id === `question:${question.id}`);
    if (question?.kind === "text") {
      try {
        await this.api.dismiss(this.conversation.id, question.id);
      } finally {
        await this.reloadRecent();
      }
    } else if (question || id?.startsWith("permission:"))
      controller.notify("選択式の質問と許可の確認は、会話で答えてください", "error");
  }
  private async reloadRecent(): Promise<void> {
    await this.loadRecent();
    this.repaint();
  }
}
