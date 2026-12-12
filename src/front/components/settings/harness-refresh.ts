import type { HarnessView } from "../../../shared/settings/harness";

export type RefreshState =
  | { kind: "idle" }
  | {
      kind: "pending";
      request: number;
      repository: string;
      before: string | null;
      reply?: HarnessView;
    }
  | { kind: "done"; repository: string; commit: string; result: "updated" | "latest" };

export type RefreshEvent =
  | {
      type:
        | "open"
        | "reopen"
        | "close"
        | "navigate"
        | "history"
        | "external"
        | "time"
        | "resize"
        | "hide"
        | "delete";
    }
  | { type: "send"; request: number; view: HarnessView; blocked: boolean }
  | { type: "response"; request: number; view: HarnessView }
  | { type: "failure"; request: number; message: string }
  | { type: "loaded"; view: HarnessView };

type Transition =
  | { state: RefreshState; effect?: "read" | "send" }
  | { state: RefreshState; effect: "notify"; message: string };

const idle: RefreshState = { kind: "idle" };

export function stepHarnessRefresh(state: RefreshState, event: RefreshEvent): Transition {
  switch (event.type) {
    case "open":
    case "reopen":
    case "history":
      return { state: idle, effect: "read" };
    case "close":
    case "navigate":
    case "delete":
      return { state: idle };
    case "external":
      return { state, effect: "read" };
    case "send": {
      const { repository, current } = event.view;
      if (state.kind === "pending" || !repository || event.blocked) return { state };
      return {
        state: {
          kind: "pending",
          request: event.request,
          repository,
          before: current?.commit ?? null,
        },
        effect: "send",
      };
    }
    case "response":
      if (state.kind !== "pending" || state.request !== event.request || state.reply)
        return { state };
      return { state: { ...state, reply: event.view }, effect: "read" };
    case "failure":
      return state.kind === "pending" && state.request === event.request
        ? { state: idle, effect: "notify", message: event.message }
        : { state };
    case "loaded": {
      const { repository, status, current } = event.view;
      if (state.kind === "idle" || state.repository !== repository) return { state: idle };
      const commit = status === "ready" ? current?.commit : undefined;
      if (state.kind === "done") return { state: state.commit === commit ? state : idle };
      if (!state.reply) return { state };
      if (
        !commit ||
        state.reply.repository !== repository ||
        state.reply.status !== "ready" ||
        state.reply.current?.commit !== commit
      )
        return { state: idle };
      return {
        state: {
          kind: "done",
          repository,
          commit,
          result: state.before === commit ? "latest" : "updated",
        },
      };
    }
    default:
      return { state };
  }
}
