import type { RunState } from "../../../shared/events";
import type { ClosedWorktree, ClosingSummary } from "../../../shared/lifecycle";
import { closedMessage } from "./closing-worktree";

export type CloseTarget = { id: string; title: string };
export type CloseFlowState<T extends CloseTarget> =
  | { kind: "idle"; next: number }
  | { kind: "checking"; target: T; request: number; next: number }
  | { kind: "confirming"; target: T; summary: ClosingSummary; next: number }
  | { kind: "closing"; target: T; request: number; next: number };
export type CloseFlowEvent<T extends CloseTarget> =
  | { type: "open"; target: T }
  | { type: "cancel" }
  | { type: "confirm" }
  | { type: "checked"; summary: ClosingSummary; modalAvailable: boolean }
  | { type: "closed"; worktree: ClosedWorktree | null }
  | { type: "failed"; status: number | null; message: string }
  | { type: "external" | "navigate" | "history" | "tick" | "resize" | "hidden" };
export type CloseFlowEffect<T extends CloseTarget> =
  | { kind: "check"; id: string; request: number }
  | { kind: "close"; id: string; stopIfWorking: boolean; request: number }
  | { kind: "holdKeys" }
  | { kind: "releaseKeys"; deliver: boolean }
  | { kind: "openModal"; target: T; summary: ClosingSummary }
  | { kind: "closeModal"; restore: boolean }
  | { kind: "notify"; message: string; level: "info" | "error" }
  | { kind: "clearMessage" }
  | { kind: "finish"; target: T; message: string };
export type CloseFlowStep<T extends CloseTarget> = {
  state: CloseFlowState<T>;
  effects: CloseFlowEffect<T>[];
};

export const checkingMessage = "残っているものを確かめています (Esc でやめる)";
export const closingMessage = "会話を閉じています";
const keptMessage = "残っているものがあるので、閉じませんでした";
const conflictMessage =
  "会話の状態が変わったので、閉じませんでした。もう一度閉じる操作をすると、残りを確かめ直します";
const missingMessage = "会話が見つかりません。ほかのタブで削除されたかもしれません";

export const initialCloseFlow: CloseFlowState<never> = { kind: "idle", next: 1 };

export function isAiWorking(runState: RunState): boolean {
  return (
    runState === "working" || runState === "waiting_answer" || runState === "waiting_permission"
  );
}

export function hasRemaining({ runState, remaining }: ClosingSummary): boolean {
  const { uncommitted, unpushed, stock, runningThreads } = remaining;
  return (
    isAiWorking(runState) ||
    (uncommitted !== undefined &&
      (!uncommitted.ok || uncommitted.items.length + uncommitted.more > 0)) ||
    (unpushed !== undefined && (!unpushed.ok || unpushed.count > 0)) ||
    stock.questions + stock.instructions > 0 ||
    runningThreads.length > 0
  );
}

export function closeFailureMessage(status: number | null, message: string): string {
  if (status === 404) return missingMessage;
  return status === 409 ? conflictMessage : message;
}

const idle = (next: number): CloseFlowState<never> => ({ kind: "idle", next });
const notify = <T extends CloseTarget>(
  message: string,
  level: "info" | "error" = "info",
): CloseFlowEffect<T> => ({ kind: "notify", message, level });

function startCheck<T extends CloseTarget>(next: number, target: T): CloseFlowStep<T> {
  return {
    state: { kind: "checking", target, request: next, next: next + 1 },
    effects: [
      { kind: "check", id: target.id, request: next },
      { kind: "holdKeys" },
      notify(checkingMessage),
    ],
  };
}

function sendClose<T extends CloseTarget>(
  next: number,
  target: T,
  stopIfWorking: boolean,
  before: CloseFlowEffect<T>[],
  after: CloseFlowEffect<T>[],
): CloseFlowStep<T> {
  return {
    state: { kind: "closing", target, request: next, next: next + 1 },
    effects: [
      ...before,
      { kind: "close", id: target.id, stopIfWorking, request: next },
      notify(closingMessage),
      ...after,
    ],
  };
}

function leaveScreen<T extends CloseTarget>(state: CloseFlowState<T>): CloseFlowStep<T> {
  switch (state.kind) {
    case "checking":
      return {
        state: idle(state.next),
        effects: [{ kind: "releaseKeys", deliver: false }, { kind: "clearMessage" }],
      };
    case "confirming":
      return { state: idle(state.next), effects: [{ kind: "closeModal", restore: false }] };
    case "closing":
      return { state: idle(state.next), effects: [{ kind: "clearMessage" }] };
    case "idle":
      return { state, effects: [] };
  }
}

function receiveChecked<T extends CloseTarget>(
  state: Extract<CloseFlowState<T>, { kind: "checking" }>,
  summary: ClosingSummary,
  modalAvailable: boolean,
): CloseFlowStep<T> {
  if (!hasRemaining(summary))
    return sendClose(state.next, state.target, false, [], [{ kind: "releaseKeys", deliver: true }]);
  if (!modalAvailable)
    return {
      state: idle(state.next),
      effects: [{ kind: "releaseKeys", deliver: false }, notify(keptMessage)],
    };
  return {
    state: { kind: "confirming", target: state.target, summary, next: state.next },
    effects: [
      { kind: "releaseKeys", deliver: false },
      { kind: "clearMessage" },
      { kind: "openModal", target: state.target, summary },
    ],
  };
}

export function stepCloseFlow<T extends CloseTarget>(
  state: CloseFlowState<T>,
  event: CloseFlowEvent<T>,
): CloseFlowStep<T> {
  const same = { state, effects: [] };
  switch (event.type) {
    case "open":
      if (state.kind === "idle") return startCheck(state.next, event.target);
      if (state.kind !== "closing") return same;
      return state.target.id === event.target.id
        ? { state, effects: [notify(closingMessage)] }
        : startCheck(state.next, event.target);
    case "cancel":
      if (state.kind === "checking")
        return {
          state: idle(state.next),
          effects: [{ kind: "releaseKeys", deliver: false }, { kind: "clearMessage" }],
        };
      if (state.kind === "confirming")
        return { state: idle(state.next), effects: [{ kind: "closeModal", restore: true }] };
      return same;
    case "confirm":
      if (state.kind !== "confirming") return same;
      return sendClose(
        state.next,
        state.target,
        isAiWorking(state.summary.runState),
        [{ kind: "closeModal", restore: true }],
        [],
      );
    case "checked":
      return state.kind === "checking"
        ? receiveChecked(state, event.summary, event.modalAvailable)
        : same;
    case "closed":
      if (state.kind !== "closing") return same;
      return {
        state: idle(state.next),
        effects: [
          {
            kind: "finish",
            target: state.target,
            message: closedMessage(state.target.title, event.worktree),
          },
        ],
      };
    case "failed":
      if (state.kind === "checking")
        return {
          state: idle(state.next),
          effects: [
            { kind: "releaseKeys", deliver: false },
            notify(event.status === 404 ? missingMessage : event.message, "error"),
          ],
        };
      if (state.kind === "closing")
        return {
          state: idle(state.next),
          effects: [notify(closeFailureMessage(event.status, event.message), "error")],
        };
      return same;
    case "navigate":
    case "history":
      return leaveScreen(state);
    default:
      return same;
  }
}
