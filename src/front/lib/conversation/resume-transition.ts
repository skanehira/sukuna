export type ResumeSlot = "projects" | "sukuna" | "claude" | "codex" | "preview" | "workspaces";
type ResumeMode = "closed" | "projects" | "conversations";
export type ResumeState = { mode: ResumeMode; requests: Partial<Record<ResumeSlot, number>> };
export type ResumeEvent =
  | { kind: "open" | "chooseProject"; project: boolean }
  | { kind: "request" | "response" | "failure"; slot: ResumeSlot; id: number }
  | {
      kind:
        | "reopen"
        | "close"
        | "navigate"
        | "history"
        | "update"
        | "time"
        | "resize"
        | "hide"
        | "delete";
    };
type Effect =
  | "listProjects"
  | "listConversations"
  | "abort"
  | "restore"
  | "loading"
  | "accept"
  | "showFailure";

export const initialResume: ResumeState = { mode: "closed", requests: {} };
export const isResumeRequest = (state: ResumeState, slot: ResumeSlot, id: number) =>
  state.mode !== "closed" && state.requests[slot] === id;

export function stepResume(
  state: ResumeState,
  event: ResumeEvent,
): { state: ResumeState; effects: Effect[] } {
  switch (event.kind) {
    case "open":
    case "chooseProject": {
      if ((event.kind === "open") !== (state.mode === "closed")) break;
      return {
        state: { mode: event.project ? "conversations" : "projects", requests: {} },
        effects: [
          ...(event.kind === "chooseProject" ? ["abort" as const] : []),
          event.project ? "listConversations" : "listProjects",
        ],
      };
    }
    case "close":
      if (state.mode !== "closed") return { state: initialResume, effects: ["abort", "restore"] };
      break;
    case "navigate":
    case "history":
      if (state.mode !== "closed") return { state: initialResume, effects: ["abort"] };
      break;
    case "request":
      if (state.mode !== "closed")
        return {
          state: { ...state, requests: { ...state.requests, [event.slot]: event.id } },
          effects: ["loading"],
        };
      break;
    case "response":
    case "failure": {
      if (!isResumeRequest(state, event.slot, event.id)) break;
      const requests = { ...state.requests };
      delete requests[event.slot];
      return {
        state: { ...state, requests },
        effects: [event.kind === "response" ? "accept" : "showFailure"],
      };
    }
  }
  return { state, effects: [] };
}
