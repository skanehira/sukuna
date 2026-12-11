import type Database from "better-sqlite3";
import type { PublicConversation } from "./api";
import { providerSwitchBlocked } from "./provider-switch";

export function readPublicConversation(
  sqlite: Database.Database,
  id: string,
  liveWork = false,
): PublicConversation | null {
  const row = sqlite
    .prepare(
      "SELECT c.id,c.project_id AS projectId,COALESCE(p.name,'') AS projectName,c.kind,c.issue_id AS issueId,c.parent_conversation_id AS parentConversationId,COALESCE(c.title,'新しい会話') AS title,c.provider,c.cwd,c.worktree_id AS worktreeId,w.path AS worktreePath,w.branch AS worktreeBranch,c.run_state AS runState,c.stop_reason AS stopReason,c.resets_at AS resetsAt,c.last_seq AS lastSeq,c.last_read_seq AS lastReadSeq,c.last_position AS lastPosition,c.closed_at AS closedAt,COALESCE((SELECT MAX(e.seq) FROM conversation_events e WHERE e.conversation_id=c.id AND e.type='provider_changed'),0) AS providerRevision,p.removed_at IS NOT NULL AS projectRemoved,c.background_tasks AS backgroundTasks,c.background_wait IS NOT NULL AS backgroundWait, EXISTS (SELECT 1 FROM queued_instructions q WHERE q.conversation_id=c.id) AS queued FROM conversations c LEFT JOIN projects p ON p.id=c.project_id LEFT JOIN worktrees w ON w.id=c.worktree_id WHERE c.id=?",
    )
    .get(id) as
    | (Omit<PublicConversation, "worktree" | "providerSwitchBlocked"> & {
        projectRemoved: number;
        backgroundTasks: number;
        backgroundWait: number;
        queued: number;
        worktreeId: string | null;
        worktreePath: string | null;
        worktreeBranch: string | null;
      })
    | undefined;
  if (!row) return null;
  const {
    worktreeId,
    worktreePath,
    worktreeBranch,
    projectRemoved,
    backgroundTasks,
    backgroundWait,
    queued,
    ...conversation
  } = row;
  return {
    ...conversation,
    providerSwitchBlocked: providerSwitchBlocked({
      ...conversation,
      backgroundTasks,
      liveWork: liveWork || Boolean(backgroundWait),
      projectRemoved: Boolean(projectRemoved),
      queued: Boolean(queued),
    }),
    worktree:
      worktreeId && worktreePath && worktreeBranch
        ? { id: worktreeId, name: worktreePath.split("/").at(-1)!, branch: worktreeBranch }
        : null,
  };
}
