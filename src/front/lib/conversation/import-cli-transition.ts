export type CliImportState = "idle" | "workspace" | "pending" | "detached";
export type CliImportEvent =
  | "open"
  | "reopen"
  | "close"
  | "backdrop"
  | "navigate"
  | "history"
  | "send"
  | "success"
  | "workspaceRequired"
  | "failure"
  | "update"
  | "time"
  | "resize"
  | "hide"
  | "delete";
type ImportEffect =
  | "send"
  | "close"
  | "back"
  | "navigate"
  | "chooseWorkspace"
  | "showFailure"
  | "notifySuccess"
  | "notifyFailure";

export function stepCliImport(
  state: CliImportState,
  event: CliImportEvent,
): { state: CliImportState; effect?: ImportEffect } {
  if ((event === "open" && state === "idle") || (event === "send" && state === "workspace"))
    return { state: "pending", effect: "send" };
  if (event === "navigate" || event === "history")
    return { state: state === "pending" || state === "detached" ? "detached" : "idle" };
  if (event === "close" || event === "backdrop") {
    if (state === "pending") return { state: "detached", effect: "close" };
    if (state !== "detached")
      return {
        state: "idle",
        effect: state === "workspace" && event === "close" ? "back" : "close",
      };
  }
  if (event === "success") {
    if (state === "pending") return { state: "idle", effect: "navigate" };
    if (state === "detached") return { state: "idle", effect: "notifySuccess" };
  }
  if (event === "workspaceRequired" || event === "failure") {
    if (state === "detached") return { state: "idle", effect: "notifyFailure" };
    if (state === "pending")
      return event === "workspaceRequired"
        ? { state: "workspace", effect: "chooseWorkspace" }
        : { state: "idle", effect: "showFailure" };
  }
  return { state };
}
