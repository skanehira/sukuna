import { basename } from "node:path";
import type { Result } from "neverthrow";
import { defaultWorktreeStart } from "../../../../shared/workspace/worktree-creation";
import type {
  WorktreeActivity,
  WorktreeActivityLease,
} from "../../../../shared/workspace/worktree-activity";
import type { WorktreeRestoreStore, WorktreeRestoreTarget } from "../domain/conversation-store";
import {
  existingWorktreeAction,
  restoreDecision,
  restoredBranchCandidate,
} from "../domain/restore-worktree";

type Failure = { message: string };
export type RestoreWorktreeGit = {
  list(cwd: string): Promise<Result<{ path: string }[], Failure>>;
  exists(path: string): Promise<Result<boolean, Failure>>;
  branchExists(cwd: string, branch: string): Promise<Result<boolean, Failure>>;
  remoteBranchExists(cwd: string, branch: string): Promise<Result<boolean, Failure>>;
  exclude(cwd: string): Promise<Result<void, Failure>>;
  fetch(cwd: string, branch: string, signal?: AbortSignal): Promise<Result<void, Failure>>;
  add(
    cwd: string,
    path: string,
    branch: string,
    start: string | null,
  ): Promise<Result<void, Failure>>;
};
export type RestoreWorktreeDependencies = {
  store: WorktreeRestoreStore;
  git: RestoreWorktreeGit;
  activity: Pick<WorktreeActivity, "acquire">;
  now: () => number;
  id: () => string;
  wait: (milliseconds: number) => Promise<void>;
  fetchDeadline: () => AbortSignal;
  changed: (conversationIds: string[]) => void;
  log: (conversationId: string, message: string) => void;
};

const retry = { retry: true } as const;
const retryInterval = 100;
const leaseTimeout = 5_000;

export async function restoreWorktree(
  conversationId: string,
  deps: RestoreWorktreeDependencies,
): Promise<void> {
  const target = deps.store.restoreTarget(conversationId);
  if (!target) return;
  const decision = restoreDecision(target.conversation, target.project.path);
  if (decision === "clear") deps.store.clearRemovedWorktree(conversationId);
  if (decision !== "restore" || target.removedPath === null) return;
  for (;;) {
    const lease = await acquire(target.conversation.removedWorktreeId, deps);
    if (!lease) return deps.log(conversationId, "作り直す worktree の排他を取れませんでした");
    let outcome: string | null | typeof retry;
    try {
      outcome = await restoreHeld(conversationId, deps);
    } finally {
      lease.release();
    }
    if (typeof outcome === "string")
      deps.log(conversationId, `worktree を作り直せませんでした: ${outcome}`);
    if (outcome !== retry) return;
  }
}

async function acquire(
  id: string,
  deps: RestoreWorktreeDependencies,
): Promise<WorktreeActivityLease | null> {
  for (let waited = 0; ; waited += retryInterval) {
    const lease = deps.activity.acquire([id]);
    if (lease.isOk()) return lease.value;
    if (lease.error.code !== "conflict" || waited >= leaseTimeout) return null;
    await deps.wait(retryInterval);
  }
}

async function restoreHeld(
  conversationId: string,
  deps: RestoreWorktreeDependencies,
): Promise<string | null | typeof retry> {
  const target = deps.store.restoreTarget(conversationId);
  if (!target || restoreDecision(target.conversation, target.project.path) !== "restore")
    return null;
  const path = target.removedPath;
  if (path === null) return null;
  const existing = deps.store.liveWorktreeAt(target.project.id, path);
  const listed = await deps.git.list(target.project.path);
  if (listed.isErr()) return listed.error.message;
  const present = await deps.git.exists(path);
  if (present.isErr()) return present.error.message;
  const action = existingWorktreeAction({
    recorded: existing !== null,
    listed: listed.value.some((entry) => entry.path === path),
    present: present.value,
  });
  if (action === "blocked") return `${path} の worktree の状態が記録と食い違っています`;
  if (action === "use") return returnConversations(target, existing!.id, deps);
  if (action === "replace") deps.store.markWorktreeRemoved(existing!.id, deps.now());
  return create(target, path, deps);
}

async function create(
  target: WorktreeRestoreTarget,
  path: string,
  deps: RestoreWorktreeDependencies,
): Promise<string | null | typeof retry> {
  const { project } = target;
  const excluded = await deps.git.exclude(project.path);
  if (excluded.isErr()) return excluded.error.message;
  const { start } = await defaultWorktreeStart(project, (cwd, branch) =>
    deps.git.fetch(cwd, branch, deps.fetchDeadline()),
  );
  const branch = await freeRestoredBranch(project.path, basename(path), deps.git);
  if (typeof branch !== "string") return branch.message;
  const id = deps.id();
  if (!deps.store.addRestoredWorktree({ id, projectId: project.id, path, branch })) return retry;
  const lease = deps.activity.acquire([id]);
  if (lease.isErr()) {
    deps.store.markWorktreeRemoved(id, deps.now());
    return lease.error.message;
  }
  try {
    const added = await deps.git.add(project.path, path, branch, start);
    if (added.isErr()) {
      deps.store.markWorktreeRemoved(id, deps.now());
      return added.error.message;
    }
    return returnConversations(target, id, deps);
  } finally {
    lease.value.release();
  }
}

export async function freeRestoredBranch(
  cwd: string,
  name: string,
  git: Pick<RestoreWorktreeGit, "branchExists" | "remoteBranchExists">,
): Promise<string | Failure> {
  for (let attempt = 1; ; attempt += 1) {
    const candidate = restoredBranchCandidate(name, attempt);
    const local = await git.branchExists(cwd, candidate);
    if (local.isErr()) return local.error;
    if (local.value) continue;
    const remote = await git.remoteBranchExists(cwd, candidate);
    if (remote.isErr()) return remote.error;
    if (!remote.value) return candidate;
  }
}

function returnConversations(
  target: WorktreeRestoreTarget,
  worktreeId: string,
  deps: RestoreWorktreeDependencies,
): string | null {
  const returned = deps.store.returnRestoredConversations({
    worktreeId,
    path: target.removedPath!,
    projectPath: target.project.path,
    removedWorktreeId: target.conversation.removedWorktreeId,
    conversationId: target.conversation.id,
  });
  if (returned === null) return "作り直した worktree が消されました";
  deps.changed(returned);
  return null;
}
