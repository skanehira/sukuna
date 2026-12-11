export type UndoOperation = "stop" | "reply";
export type UndoRequestKind = UndoOperation | "resume" | "retract";
export type UndoBarState =
  | { kind: "empty" }
  | { kind: "accepting"; operation: UndoOperation; acknowledged: boolean };
export type UndoBarEvent =
  | { type: "request"; operation: "stop" }
  | { type: "request"; operation: "reply"; undoable: boolean; awaitReceipt?: boolean }
  | { type: "close" }
  | { type: "timeout" }
  | { type: "response"; operation: Exclude<UndoRequestKind, "reply"> }
  | {
      type: "response";
      operation: "reply";
      queued: boolean;
      remainingMs?: number;
      pendingRecord?: boolean;
    }
  | { type: "failure"; operation: UndoRequestKind; message: string; superseded?: boolean }
  | { type: "open" }
  | { type: "reopen" }
  | { type: "navigate" }
  | { type: "back" }
  | { type: "update"; firstRecord: boolean }
  | { type: "resize" }
  | { type: "hidden" }
  | { type: "deleted" };
export type UndoBarEffect =
  | { type: "send"; operation: UndoOperation }
  | { type: "undo"; operation: "resume" | "retract" }
  | { type: "start_timer"; remainingMs?: number }
  | { type: "stop_timer" }
  | { type: "message"; text: string };
export type UndoBarTransition = { state: UndoBarState; effects: UndoBarEffect[] };

export const emptyUndoBar: UndoBarState = { kind: "empty" };
export const undoBarText: Record<UndoOperation, string> = {
  stop: "AI を止めました。作業は保存され、指示待ちになります",
  reply: "送りました",
};
const failureText: Record<UndoRequestKind, string> = {
  stop: "AI を止められませんでした",
  reply: "送れませんでした",
  resume: "再開できませんでした",
  retract: "取り消せませんでした",
};

const unchanged = (state: UndoBarState): UndoBarTransition => ({ state, effects: [] });
const cleared: UndoBarTransition = { state: emptyUndoBar, effects: [{ type: "stop_timer" }] };

function request(
  state: UndoBarState,
  event: Extract<UndoBarEvent, { type: "request" }>,
): UndoBarTransition {
  const restart: UndoBarEffect[] = state.kind === "accepting" ? [{ type: "stop_timer" }] : [];
  if (event.operation === "reply" && !event.undoable)
    return { state: emptyUndoBar, effects: [{ type: "send", operation: "reply" }, ...restart] };
  return {
    state: { kind: "accepting", operation: event.operation, acknowledged: false },
    effects: [
      { type: "send", operation: event.operation },
      ...restart,
      ...(event.operation === "reply" && event.awaitReceipt
        ? []
        : [{ type: "start_timer" } as const]),
    ],
  };
}

export function transitionUndoBar(state: UndoBarState, event: UndoBarEvent): UndoBarTransition {
  if (event.type === "request") return request(state, event);
  if (event.type === "failure") {
    const message: UndoBarEffect = {
      type: "message",
      text: `${failureText[event.operation]}: ${event.message}`,
    };
    return state.kind === "empty" || event.superseded
      ? { state, effects: [message] }
      : { state: emptyUndoBar, effects: [{ type: "stop_timer" }, message] };
  }
  if (state.kind === "empty") return unchanged(state);
  switch (event.type) {
    case "close":
      return state.acknowledged
        ? {
            state: emptyUndoBar,
            effects: [
              { type: "stop_timer" },
              { type: "undo", operation: state.operation === "stop" ? "resume" : "retract" },
            ],
          }
        : unchanged(state);
    case "timeout":
      return { state: emptyUndoBar, effects: [] };
    case "response":
      if (event.operation === "reply" && event.queued && state.operation === "reply")
        return cleared;
      if (event.operation !== state.operation) return unchanged(state);
      return {
        state: { ...state, acknowledged: event.operation !== "reply" || !event.pendingRecord },
        effects:
          event.operation === "reply" && event.remainingMs !== undefined
            ? [{ type: "stop_timer" }, { type: "start_timer", remainingMs: event.remainingMs }]
            : [],
      };
    case "update":
      return state.operation === "reply" && event.firstRecord ? cleared : unchanged(state);
    case "hidden":
    case "deleted":
    case "navigate":
    case "back":
      return cleared;
    case "open":
    case "reopen":
    case "resize":
      return unchanged(state);
  }
}
