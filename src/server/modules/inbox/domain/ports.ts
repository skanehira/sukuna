import type { NotificationItem } from "../../../../shared/inbox/notification";
import type { BackgroundWait } from "../../../../shared/activity/background-wait";
import type { ConversationStage } from "../../../../shared/activity/stage";
import type { Result } from "neverthrow";
import type { IssueState, IssueStopReason } from "../../../../shared/issue/state";
import type { ProgressEvent } from "../../conversation/domain/progress-port";
export type InboxConversation = {
  id: string;
  projectId: string;
  kind: string;
  issueId: string | null;
  parentConversationId: string | null;
  title: string | null;
  cwd: string;
  runState: string;
  stopReason: string | null;
  resetsAt: number | null;
  lastSeq: number;
  lastReadSeq: number;
  lastActivityAt: number | null;
  closedAt: number | null;
  stage: ConversationStage | null;
  stageChangedAt: number | null;
  backgroundWait: BackgroundWait | null;
  backgroundTasks: number;
  events: ProgressEvent[];
  questions: string[];
};
export type InboxIssue = {
  id: string;
  projectId: string;
  number: number;
  title: string;
  state: IssueState;
  stopReason: IssueStopReason | null;
  parentId: string | null;
  priority: "high" | "medium" | "low" | null;
  createdAt: number;
  closedAt: number | null;
  events: ProgressEvent[];
};
export type InboxProject = {
  id: string;
  name: string;
  flowPaused: boolean;
  autoStages: ("triage" | "design" | "impl")[];
  conversations: InboxConversation[];
  issues: InboxIssue[];
  dependencies: { issueId: string; dependsOnId: string }[];
  worktrees: { id: string; path: string; removedAt: number | null }[];
};
export type InboxSnapshot = { projects: InboxProject[]; flowPaused: boolean };
export type InboxError = { code: "not_found" | "internal"; message: string };
export interface InboxRepositoryPort {
  load(
    projectId?: string,
    options?: { workspaceId?: string; includeClosedStandaloneChats?: boolean },
  ): Result<InboxSnapshot, InboxError>;
}
export type InboxTerminal = {
  id: string;
  projectId: string | null;
  worktreeId: string | null;
  name: string;
};
export type CardProgress = { progress: number; task: string | null; startedAt: number | null };
export type InboxDependencies = {
  repository: InboxRepositoryPort;
  terminals?: () => InboxTerminal[];
  resetTime(at: number): string;
  progress?: (conversationIds: readonly string[]) => ReadonlyMap<string, CardProgress>;
  closedShown?: number;
  notifications?: {
    list(limit: number, workspaceId?: string): NotificationItem[];
    dismiss(ids: string[]): string[];
  };
};
