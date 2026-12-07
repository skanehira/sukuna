import { basename } from "node:path";
import type { ClosedWorktree, ClosingWorktreePlan } from "../../../../shared/lifecycle";
import type { WorktreeDependencies, WorktreeError, WorktreeRecord } from "../domain/worktree-ports";
import { removeWorktree } from "./remove-worktree";

const backgroundRetainedMessage = "裏の作業が動いているため消していません";

export type ClosedWorktreeTarget =
  | { kind: "closed"; conversationId: string; background: boolean }
  | {
      kind: "deleted";
      conversationId: string;
      worktreeId: string | null;
      background: boolean;
    };

export async function removeClosedWorktree(
  target: ClosedWorktreeTarget,
  deps: WorktreeDependencies,
): Promise<ClosedWorktree | null> {
  const record = closedWorktreeRecord(
    target.kind === "closed"
      ? conversationWorktree(target.conversationId, deps)
      : target.worktreeId,
    deps,
  );
  if (!record) return null;
  const name = basename(record.path);
  const removed = await removeWorktree(record.id, deps, {
    conversationId: target.conversationId,
    background: target.background,
    requireClosed: target.kind === "closed",
    planOnly: false,
  });
  if (removed.isErr()) {
    if (removed.error.code === "not_found") return null;
    const reason = retainedReason(removed.error);
    return reason
      ? { name, result: "blocked", message: removed.error.message }
      : { name, result: "unknown", message: null };
  }
  switch (removed.value.kind) {
    case "removed":
      return { name, result: "removed", message: null };
    case "shared":
      return { name, result: "shared", message: null };
    case "background":
      return { name, result: "blocked", message: backgroundRetainedMessage };
    case "reopened":
    case "planned":
      return null;
  }
}

export async function planClosedWorktree(
  conversationId: string,
  deps: WorktreeDependencies,
  deadline: AbortSignal,
): Promise<ClosingWorktreePlan | null> {
  const record = closedWorktreeRecord(conversationWorktree(conversationId, deps), deps);
  if (!record) return null;
  const base: Omit<ClosingWorktreePlan, "plan"> = {
    name: basename(record.path),
    branch: record.branch,
    reason: null,
    count: 0,
    sample: [],
    terminals: deps.terminals?.sessions.runningId(record.path) ? 1 : 0,
  };
  const unknown: ClosingWorktreePlan = { ...base, plan: "unknown" };
  let abort = () => {};
  const timeout = new Promise<null>((resolve) => {
    abort = () => resolve(null);
  });
  deadline.addEventListener("abort", abort, { once: true });
  try {
    const planned = await Promise.race([
      removeWorktree(record.id, deps, {
        conversationId,
        background: false,
        requireClosed: false,
        planOnly: true,
      }),
      timeout,
    ]);
    if (!planned) return unknown;
    if (planned.isErr()) return planned.error.code === "not_found" ? null : unknown;
    switch (planned.value.kind) {
      case "planned": {
        const headed = { ...base, branch: planned.value.branch };
        const { conflict } = planned.value;
        if (!conflict) return { ...headed, plan: "remove" };
        const reason = retainedReason(conflict);
        if (!reason || reason === "running") return unknown;
        const details = conflict.details!;
        return {
          ...headed,
          plan: "blocked",
          reason,
          ...(reason === "uncommitted" && { count: details.count, sample: details.sample }),
        };
      }
      case "shared":
        return { ...base, plan: "shared" };
      case "background":
        return { ...base, plan: "blocked", reason: "background" };
      case "removed":
      case "reopened":
        return unknown;
    }
  } finally {
    deadline.removeEventListener("abort", abort);
  }
}

function conversationWorktree(conversationId: string, deps: WorktreeDependencies) {
  const current = deps.repository.conversationWorkspace(conversationId);
  return current.isOk() ? (current.value?.worktreeId ?? null) : null;
}

function closedWorktreeRecord(
  worktreeId: string | null,
  deps: WorktreeDependencies,
): WorktreeRecord | null {
  if (worktreeId === null) return null;
  const found = deps.repository.find(worktreeId);
  if (found.isErr() || found.value.origin !== "user") return null;
  return found.value;
}

function retainedReason(error: WorktreeError) {
  const reason = error.code === "conflict" ? error.details?.reason : undefined;
  return reason === "uncommitted" ||
    reason === "unpushed" ||
    reason === "locked" ||
    reason === "running"
    ? reason
    : null;
}
