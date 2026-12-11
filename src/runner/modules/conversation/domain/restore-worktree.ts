export type RestoreMark = {
  cwd: string;
  worktreeId: string | null;
  removedWorktreeId?: string | null;
};

export function restoreDecision(
  conversation: RestoreMark,
  projectPath: string,
): "none" | "clear" | "restore" {
  if (!conversation.removedWorktreeId) return "none";
  return conversation.worktreeId === null && conversation.cwd === projectPath ? "restore" : "clear";
}

export function existingWorktreeAction(existing: {
  recorded: boolean;
  listed: boolean;
  present: boolean;
}): "create" | "use" | "replace" | "blocked" {
  if (!existing.recorded) return "create";
  if (existing.listed && existing.present) return "use";
  if (!existing.listed && !existing.present) return "replace";
  return "blocked";
}

export function restoredBranchCandidate(name: string, attempt: number): string {
  return attempt < 2 ? name : `${name}-${attempt}`;
}
