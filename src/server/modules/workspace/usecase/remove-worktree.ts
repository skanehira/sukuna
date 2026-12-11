import { err, ok, type Result } from "neverthrow";
import {
  worktreeSafety,
  type WorktreeSafetyInput,
} from "../../../../shared/workspace/worktree-safety";
import {
  WORKTREE_CHANGED,
  type WorktreeDependencies,
  type WorktreeError,
  type WorktreeRecord,
  type WorktreeRemovalPlan,
  type WorktreeSnapshot,
} from "../domain/worktree-ports";
import { describeWorktree } from "./list-worktrees";
import {
  removeWorktreeBranch,
  type KeptBranch,
} from "../../../../shared/workspace/worktree-branch";

export type RemovedWorktree = {
  removedBranch: boolean;
  keptBranch: KeptBranch | null;
  movedConversationIds: string[];
};
export type ClosingCheck = {
  conversationId: string;
  background: boolean;
  requireClosed: boolean;
};
export type ClosingOutcome =
  | { kind: "removed"; keptBranch: KeptBranch | null }
  | { kind: "reopened" | "protected" }
  | { kind: "shared" }
  | { kind: "background" };

export function removeWorktree(
  id: string,
  deps: WorktreeDependencies,
): Promise<Result<RemovedWorktree, WorktreeError>>;
export function removeWorktree(
  id: string,
  deps: WorktreeDependencies,
  closing: ClosingCheck,
): Promise<Result<ClosingOutcome, WorktreeError>>;
export async function removeWorktree(
  id: string,
  deps: WorktreeDependencies,
  closing?: ClosingCheck,
): Promise<Result<RemovedWorktree | ClosingOutcome, WorktreeError>> {
  const found = deps.repository.find(id, true);
  if (found.isErr()) return err(found.error);
  const record = found.value;
  const snapshot = deps.repository.snapshot(record.projectId);
  if (snapshot.isErr()) return err(snapshot.error);
  const state = snapshot.value;
  const { project } = state;
  const access = deps.activity.acquire([record.id]);
  if (access.isErr()) return err(access.error);
  try {
    const removed = await removeReserved();
    if (removed.isOk() && ("removedBranch" in removed.value || removed.value.kind === "removed"))
      deps.inboxChanged([record.projectId]);
    return removed;
  } finally {
    access.value.release();
  }
  async function removeReserved(): Promise<
    Result<RemovedWorktree | ClosingOutcome, WorktreeError>
  > {
    const stored = await deps.removals.load(project, id);
    if (stored.isErr()) return err(stored.error);
    let plan = stored.value;
    if (record.removedAt != null && !plan)
      return err({ code: "not_found" as const, message: "worktree がありません" });
    if (closing) {
      const current = deps.repository.snapshot(project.id);
      if (current.isErr()) return err(current.error);
      if (current.value.worktrees.find(({ id }) => id === record.id)?.keepAfterConversation)
        return ok({ kind: "protected" });
      const stop = closingStop(current.value, record, closing);
      if (stop) return ok(stop);
    }
    const listed = await deps.git.list(project.path);
    if (listed.isErr()) return err(listed.error);
    const entry = listed.value.find((entry) => entry.path === record.path);
    const present = await deps.git.exists(record.path);
    if (present.isErr()) return err(present.error);
    if ((plan?.worktreeRemoved && (present.value || entry)) || (!entry && present.value))
      return err(WORKTREE_CHANGED);
    const identity = await deps.removals.identity(project, record.path);
    if (identity.isErr()) return err(identity.error);
    if (
      entry &&
      record.path !== project.path &&
      (!identity.value || (plan && plan.identity !== identity.value))
    )
      return err(WORKTREE_CHANGED);
    const gone = !entry && !present.value;
    let input: WorktreeSafetyInput = {
      main: record.path === project.path,
      origin: record.origin,
      issue: state.issues.find((issue) => issue.id === record.issueId) ?? null,
      conversations: state.conversations.filter((conversation) => conversation.cwd === record.path),
      locked: null,
      uncommittedCount: 0,
      uncommittedSample: [],
      unpushedCount: 0,
      head: "",
      mergedPrHeads: [],
    };
    let current: { path: string; head: string; branch: string | null } | null = null;
    if (!gone) {
      const described = await describeWorktree(state, entry!, record, deps);
      if (described.isErr()) return err(described.error);
      input = described.value.safetyInput;
      if (!described.value.item.missing)
        current = { path: record.path, head: input.head, branch: described.value.item.branch };
    }
    const latest = deps.repository.snapshot(project.id);
    if (latest.isErr()) return err(latest.error);
    const issue = latest.value.issues.find((issue) => issue.id === record.issueId) ?? null;
    input = {
      ...input,
      issue,
      conversations: latest.value.conversations.filter(
        (conversation) => conversation.cwd === record.path,
      ),
    };
    const safety = worktreeSafety(input);
    const conflict = safety.conflict && (!gone || !plan) ? safety.conflict : null;
    if (conflict) return err(conflict);
    const protectedRefs = await deps.git.protect(project, current);
    if (protectedRefs.isErr()) return err(protectedRefs.error);
    let moved: Result<string[], WorktreeError>;
    try {
      if (!gone) {
        const confirmed = deps.repository.snapshot(project.id);
        if (confirmed.isErr()) return err(confirmed.error);
        const safety = worktreeSafety({
          ...input,
          issue: confirmed.value.issues.find((issue) => issue.id === record.issueId) ?? null,
          conversations: confirmed.value.conversations.filter(
            (conversation) => conversation.cwd === record.path,
          ),
        });
        if (safety.conflict) return err(safety.conflict);
      }
      if (!plan) {
        plan = {
          worktreeRemoved: gone,
          identity: identity.value,
        };
      }
      const pending: WorktreeRemovalPlan = {
        ...plan,
        worktreeRemoved: gone,
      };
      const saved = await deps.removals.save(project, id, pending);
      if (saved.isErr()) return err(saved.error);
      plan = pending;
      if (gone && deps.terminals) await deps.terminals.sessions.endAt(record.path);
      if (!gone) {
        const confirmed = deps.repository.snapshot(project.id);
        if (confirmed.isErr()) return err(confirmed.error);
        const latestSafety = worktreeSafety({
          ...input,
          issue: confirmed.value.issues.find((issue) => issue.id === record.issueId) ?? null,
          conversations: confirmed.value.conversations.filter(
            (conversation) => conversation.cwd === record.path,
          ),
        });
        if (latestSafety.conflict) return err(latestSafety.conflict);
        if (deps.terminals) await deps.terminals.sessions.endAt(record.path);
        const removed = present.value
          ? await deps.git.remove(project.path, record.path)
          : await deps.git.prune(project.path);
        if (removed.isErr()) return err(removed.error);
        plan = { ...plan, worktreeRemoved: true };
      }
      const updated = await deps.removals.save(project, id, plan);
      moved = deps.unitOfWork.run((repository) => repository.remove(record, project, deps.now()));
      if (updated.isErr()) return err(updated.error);
    } finally {
      await protectedRefs.value.release();
    }
    if (moved.isErr()) return err(moved.error);
    const cleared = await deps.removals.clear(project, id);
    if (cleared.isErr()) return err(cleared.error);
    const design =
      record.origin === "flow" && record.branch.startsWith("sukuna/design-") ? issue : null;
    const submitted = design?.submittedDesignHead;
    const approved = design?.reflectedDesignHead ? [design.reflectedDesignHead] : [];
    const branch = await removeWorktreeBranch(deps.git, project, record, {
      published: async (tip) => {
        const heads = [...approved, ...input.mergedPrHeads];
        return heads.includes(tip) || !issue
          ? heads
          : [...heads, ...(await deps.git.mergedPrHeads(project.path, issueUrls(state, record)))];
      },
      beforeDelete:
        design && submitted
          ? () => deps.git.keepDesignHead(project.path, design.id, submitted)
          : undefined,
    });
    return ok(
      closing
        ? { kind: "removed" as const, keptBranch: branch.kept }
        : {
            removedBranch: branch.removed,
            keptBranch: branch.kept,
            movedConversationIds: moved.value,
          },
    );
  }
}

function inClosingFamily(
  conversation: { id: string; parentId: string | null },
  closing: ClosingCheck,
) {
  return (
    conversation.id === closing.conversationId || conversation.parentId === closing.conversationId
  );
}

function closingStop(
  snapshot: WorktreeSnapshot,
  record: WorktreeRecord,
  closing: ClosingCheck,
): ClosingOutcome | null {
  const byId = new Map(
    snapshot.conversations.map((conversation) => [conversation.id, conversation]),
  );
  const target = byId.get(closing.conversationId);
  if (closing.requireClosed && target?.closedAt === null) return { kind: "reopened" };
  const shared = snapshot.conversations.some(
    (conversation) =>
      conversation.cwd === record.path &&
      conversation.closedAt === null &&
      !inClosingFamily(conversation, closing) &&
      (conversation.parentId === null || byId.get(conversation.parentId)?.closedAt === null),
  );
  if (shared) return { kind: "shared" };
  if (closing.background || target?.liveBackground) return { kind: "background" };
  return null;
}

function issueUrls(snapshot: WorktreeSnapshot, record: WorktreeRecord) {
  return snapshot.issues.find((issue) => issue.id === record.issueId)?.prUrls ?? [];
}
