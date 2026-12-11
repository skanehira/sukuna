import { useSyncExternalStore } from "react";
import {
  emptyUndoBar,
  transitionUndoBar,
  undoBarText,
  type UndoBarEffect,
  type UndoBarEvent,
  type UndoBarState,
  type UndoRequestKind,
} from "./transition";

type Schedule = (callback: () => void, ms: number) => () => void;
export type UndoRequests = {
  send: { stop?: () => Promise<unknown>; reply?: () => Promise<{ queued: boolean } | undefined> };
  undo: Partial<Record<"resume" | "retract", () => Promise<unknown>>>;
};
type UndoBarView = { state: UndoBarState; message: string | null };

const undoMs = 5000;
const messageMs = 3000;
const reason = (error: unknown) => (error instanceof Error ? error.message : "操作に失敗しました");

export class UndoController {
  private view: UndoBarView = { state: emptyUndoBar, message: null };
  private readonly listeners = new Set<() => void>();
  private cancelTimer: (() => void) | null = null;
  private requestRevision = 0;
  private cancelMessage: (() => void) | null = null;
  private visible = true;
  private heldMessage: string | null = null;
  private readonly requests: UndoRequests;
  private readonly schedule: Schedule;
  constructor(requests: UndoRequests, schedule: Schedule) {
    this.requests = requests;
    this.schedule = schedule;
  }
  snapshot = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  dispatch = (event: UndoBarEvent): void => {
    const { state, effects } = transitionUndoBar(this.view.state, event);
    this.view = { ...this.view, state };
    effects.forEach((effect) => this.apply(effect));
    this.listeners.forEach((listener) => listener());
  };
  visibility = (visible: boolean): void => {
    this.visible = visible;
    const held = this.heldMessage;
    if (!visible || held === null) return;
    this.heldMessage = null;
    this.showMessage(held);
    this.listeners.forEach((listener) => listener());
  };
  private showMessage(text: string): void {
    this.cancelMessage?.();
    this.view = { ...this.view, message: text };
    this.cancelMessage = this.schedule(() => {
      this.cancelMessage = null;
      this.view = { ...this.view, message: null };
      this.listeners.forEach((listener) => listener());
    }, messageMs);
  }
  private request<T>(
    operation: UndoRequestKind,
    run: (() => Promise<T>) | undefined,
    response: (value: T) => UndoBarEvent | undefined,
  ): void {
    const revision = ++this.requestRevision;
    void run?.().then(
      (value) => {
        if (revision !== this.requestRevision) return;
        const event = response(value);
        if (event) this.dispatch(event);
      },
      (error: unknown) =>
        this.dispatch({
          type: "failure",
          operation,
          message: reason(error),
          superseded: revision !== this.requestRevision,
        }),
    );
  }
  private apply(effect: UndoBarEffect): void {
    if (effect.type === "send" && effect.operation === "reply")
      this.request(
        "reply",
        this.requests.send.reply,
        (result) => result && { type: "response", operation: "reply", queued: result.queued },
      );
    else if (effect.type === "send")
      this.request("stop", this.requests.send.stop, () => ({
        type: "response",
        operation: "stop",
      }));
    else if (effect.type === "undo") {
      const { operation } = effect;
      this.request(operation, this.requests.undo[operation], () => ({
        type: "response",
        operation,
      }));
    } else if (effect.type === "start_timer")
      this.cancelTimer = this.schedule(() => {
        this.cancelTimer = null;
        this.dispatch({ type: "timeout" });
      }, effect.remainingMs ?? undoMs);
    else if (effect.type === "stop_timer") {
      this.cancelTimer?.();
      this.cancelTimer = null;
    } else if (this.visible) this.showMessage(effect.text);
    else this.heldMessage = effect.text;
  }
}

export function UndoBar({ controller }: { controller: UndoController }) {
  const { state, message } = useSyncExternalStore(controller.subscribe, controller.snapshot);
  return (
    <>
      {message ? (
        <p
          role="alert"
          className="relative z-[11] shrink-0 bg-ink px-4 py-2 text-[13px] text-surface"
        >
          {message}
        </p>
      ) : null}
      {state.kind === "accepting" ? (
        <div
          role="status"
          aria-label="取り消しの帯"
          className="relative z-[11] flex min-h-11 shrink-0 items-center gap-2 bg-ink px-4 text-[13px] text-surface"
        >
          <span className="flex-1">{undoBarText[state.operation]}</span>
          <button
            type="button"
            className="h-11 min-w-11 px-2 font-bold text-sel disabled:opacity-50"
            disabled={!state.acknowledged}
            onClick={() => controller.dispatch({ type: "close" })}
          >
            取り消す
          </button>
        </div>
      ) : null}
    </>
  );
}
