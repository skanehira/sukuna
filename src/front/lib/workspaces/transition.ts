export type TabState = {
  phase: "unselected" | "checking" | "visible";
  request: number;
  failed: boolean;
};
export type TabEvent =
  | {
      type:
        | "open"
        | "switch"
        | "close"
        | "navigate"
        | "history"
        | "request"
        | "removed"
        | "resize"
        | "hide";
    }
  | { type: "changed"; membership: boolean }
  | { type: "response"; request: number; selected: boolean }
  | { type: "failure"; request: number };
type Transition = {
  state: TabState;
  effect: "none" | "verify" | "detach" | "retry" | "show" | "choose";
};

export function transition(state: TabState, event: TabEvent): Transition {
  switch (event.type) {
    case "close":
      return {
        state: { phase: "unselected", request: state.request + 1, failed: false },
        effect: "detach",
      };
    case "response":
    case "failure":
      if (state.phase !== "checking" || state.request !== event.request)
        return { state, effect: "none" };
      if (event.type === "failure")
        return { state: { ...state, phase: "unselected", failed: true }, effect: "retry" };
      return {
        state: { ...state, phase: event.selected ? "visible" : "unselected" },
        effect: event.selected ? "show" : "choose",
      };
    case "resize":
    case "hide":
      return { state, effect: "none" };
    default:
      if (event.type === "changed" && !event.membership) return { state, effect: "none" };
      return {
        state: { phase: "checking", request: state.request + 1, failed: false },
        effect: "verify",
      };
  }
}
