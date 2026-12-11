import type { Result } from "neverthrow";
import {
  BRANCH_CHANGED_MESSAGE,
  branchDeleteFailedMessage,
  branchRemoval,
} from "./worktree-safety";

type Failure = { message: string };
export type WorktreeBranchGit = {
  list(cwd: string): Promise<Result<{ path: string; branch: string | null }[], Failure>>;
  branchTip(cwd: string, branch: string): Promise<Result<string | null, Failure>>;
  unpushedAt(
    project: { path: string; defaultBranch: string; usesGithub: boolean },
    tip: string,
  ): Promise<Result<number, Failure>>;
  deleteBranch(
    cwd: string,
    branch: string,
    tip: string,
  ): Promise<Result<void, Failure & { changed?: boolean }>>;
};
export type KeptBranch = { name: string; message: string };
export type BranchOutcome = { removed: boolean; kept: KeptBranch | null };

export async function removeWorktreeBranch(
  git: WorktreeBranchGit,
  project: { path: string; defaultBranch: string; usesGithub: boolean },
  worktree: { path: string; branch: string; branchCreated: boolean },
  options: {
    published?: (tip: string) => Promise<string[]>;
    beforeDelete?: (tip: string) => Promise<Result<void, Failure>>;
  } = {},
): Promise<BranchOutcome> {
  const { branch } = worktree;
  const keep = (message: string): BranchOutcome => ({
    removed: false,
    kept: { name: branch, message },
  });
  const failed = (error: Failure) => keep(branchDeleteFailedMessage(error.message));
  const none: BranchOutcome = { removed: false, kept: null };
  if (!worktree.branchCreated) return none;
  const tip = await git.branchTip(project.path, branch);
  if (tip.isErr()) return failed(tip.error);
  if (tip.value === null) return none;
  const listed = await git.list(project.path);
  if (listed.isErr()) return failed(listed.error);
  const unpushed = await git.unpushedAt(project, tip.value);
  if (unpushed.isErr()) return failed(unpushed.error);
  const decision = branchRemoval({
    branchCreated: true,
    tip: tip.value,
    openedElsewhere: listed.value.some(
      (entry) => entry.branch === branch && entry.path !== worktree.path,
    ),
    unpushedCount: unpushed.value,
    publishedTips:
      unpushed.value > 0 && options.published ? await options.published(tip.value) : [],
  });
  if (decision.action === "none") return none;
  if (decision.action === "keep") return keep(decision.message);
  const prepared = await options.beforeDelete?.(decision.tip);
  if (prepared?.isErr()) return failed(prepared.error);
  const deleted = await git.deleteBranch(project.path, branch, decision.tip);
  if (deleted.isErr())
    return deleted.error.changed ? keep(BRANCH_CHANGED_MESSAGE) : failed(deleted.error);
  return { removed: true, kept: null };
}
