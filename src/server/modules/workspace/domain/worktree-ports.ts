import type { LockObserver } from "../../../../shared/workspace/recorded-lock";
import type { WorktreeActivity } from "../../../../shared/workspace/worktree-activity";
import type { Result } from "neverthrow";
import type { WorktreeItem } from "../../../../shared/api/worktree";
import type { WorktreeConflict } from "../../../../shared/workspace/worktree-safety";
import type { TerminalDependencies } from "./terminal-ports";

export type WorktreeError = {
  code: "invalid_input" | "not_found" | "conflict" | "internal" | "worktree_failed";
  message: string;
  details?: WorktreeConflict["details"];
};
export type WorktreeProject = {
  id: string;
  path: string;
  defaultBranch: string;
  usesGithub: boolean;
};
export type WorktreeRecord = {
  id: string;
  projectId: string;
  path: string;
  branch: string;
  branchCreated: boolean;
  origin: "user" | "flow";
  issueId: string | null;
  removedAt?: number | null;
  keepAfterConversation?: boolean;
};
export type WorktreeConversation = WorktreeItem["conversations"][number] & {
  cwd: string;
  closedAt: number | null;
  parentId: string | null;
  liveBackground: boolean;
};
export type ConversationWorkspace = {
  worktreeId: string | null;
  liveBackground: boolean;
};
export type WorktreeIssue = NonNullable<WorktreeItem["issue"]> & {
  prUrls: string[];
  submittedDesignHead: string | null;
  reflectedDesignHead: string | null;
};
export type WorktreeSnapshot = {
  project: WorktreeProject;
  worktrees: WorktreeRecord[];
  conversations: WorktreeConversation[];
  issues: WorktreeIssue[];
};
export interface WorktreeRepositoryPort {
  snapshot(
    projectId: string,
    issueScope?: "active-worktrees",
  ): Result<WorktreeSnapshot, WorktreeError>;
  find(id: string, includeRemoved?: boolean): Result<WorktreeRecord, WorktreeError>;
  conversationWorkspace(id: string): Result<ConversationWorkspace | null, WorktreeError>;
  discover(record: WorktreeRecord): Result<WorktreeRecord, WorktreeError>;
  reserve(record: WorktreeRecord): Result<void, WorktreeError>;
  abandon(id: string, now: number): Result<void, WorktreeError>;
  remove(
    record: WorktreeRecord,
    project: WorktreeProject,
    now: number,
  ): Result<string[], WorktreeError>;
}
export type GitWorktree = {
  path: string;
  branch: string | null;
  head: string;
  locked: string | null;
};
export type WorktreeStatus = {
  uncommittedCount: number;
  uncommittedSample: string[];
  unpushedCount: number;
  missing: boolean;
  head: string;
  branch: string | null;
};
export interface WorktreeGitPort {
  list(cwd: string): Promise<Result<GitWorktree[], WorktreeError>>;
  status(
    project: WorktreeProject,
    worktree: GitWorktree,
  ): Promise<Result<WorktreeStatus, WorktreeError>>;
  exists(path: string): Promise<Result<boolean, WorktreeError>>;
  branchExists(cwd: string, branch: string): Promise<Result<boolean, WorktreeError>>;
  exclude(cwd: string): Promise<Result<void, WorktreeError>>;
  fetch(cwd: string, branch: string, signal?: AbortSignal): Promise<Result<void, WorktreeError>>;
  remoteBranchExists(cwd: string, branch: string): Promise<Result<boolean, WorktreeError>>;
  add(
    cwd: string,
    path: string,
    branch: string,
    start: string | null,
    lockReason?: string,
  ): Promise<Result<void, WorktreeError>>;
  remove(cwd: string, path: string): Promise<Result<void, WorktreeError>>;
  branchTip(cwd: string, branch: string): Promise<Result<string | null, WorktreeError>>;
  unpushedAt(project: WorktreeProject, tip: string): Promise<Result<number, WorktreeError>>;
  deleteBranch(
    cwd: string,
    branch: string,
    tip: string,
  ): Promise<Result<void, { changed: boolean; message: string }>>;
  prune(cwd: string): Promise<Result<void, WorktreeError>>;
  keepDesignHead(cwd: string, issueId: string, head: string): Promise<Result<void, WorktreeError>>;
  protect(
    project: WorktreeProject,
    current: { path: string; head: string; branch: string | null } | null,
    observer?: LockObserver,
  ): Promise<
    Result<{ release(): Promise<void>; files?: { path: string; key: string }[] }, WorktreeError>
  >;
  mergedPrHeads(cwd: string, urls: string[]): Promise<string[]>;
  commonDir(cwd: string): Promise<Result<string, WorktreeError>>;
}
export interface WorktreeUnitOfWorkPort {
  run<T>(
    operation: (repository: WorktreeRepositoryPort) => Result<T, WorktreeError>,
  ): Result<T, WorktreeError>;
}
export type WorktreeRemovalPlan = {
  worktreeRemoved: boolean;
  identity: string | null;
};
export interface WorktreeRemovalStoragePort {
  load(
    project: WorktreeProject,
    id: string,
  ): Promise<Result<WorktreeRemovalPlan | null, WorktreeError>>;
  save(
    project: WorktreeProject,
    id: string,
    plan: WorktreeRemovalPlan,
  ): Promise<Result<void, WorktreeError>>;
  clear(project: WorktreeProject, id: string): Promise<Result<void, WorktreeError>>;
  identity(project: WorktreeProject, path: string): Promise<Result<string | null, WorktreeError>>;
}
export type WorktreeDependencies = {
  repository: WorktreeRepositoryPort;
  activity: Pick<WorktreeActivity, "acquire">;
  unitOfWork: WorktreeUnitOfWorkPort;
  removals: WorktreeRemovalStoragePort;
  git: WorktreeGitPort;
  now: () => number;
  id: () => string;
  inboxChanged: (projectIds: string[]) => void;
  terminals?: TerminalDependencies;
};
export const WORKTREE_CONFLICT: WorktreeError = {
  code: "conflict",
  message: "同じ名前の worktree、フォルダ、または使用中のブランチがあります",
};

export const WORKTREE_CHANGED: WorktreeError = {
  code: "conflict",
  message:
    "worktree またはブランチの状態が変わりました。一覧を取り直してから、もう一度消してください",
};
