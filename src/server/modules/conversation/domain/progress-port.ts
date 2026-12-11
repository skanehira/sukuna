import type { Result } from "neverthrow";
import type { ActivityEvent, ConversationStage } from "../../../../shared/activity/stage";
import type { readTimeline, readTimelinePlans } from "../../../../shared/progress/sqlite-timeline";

export type ProgressEvent = ActivityEvent & { seq: number };
export type ProgressConversation = {
  id: string;
  kind: string;
  sessionId: string | null;
  cwd: string;
  runState: string;
  stage: ConversationStage | null;
  stageChangedAt: number | null;
};
export type ProgressIssue = { id: string; state: string };
export type ProgressError = { code: "not_found" | "internal"; message: string };
type TimelineReader = {
  timeline(id: string): ReturnType<typeof readTimeline>;
  timelinePlans(ids: readonly string[]): ReturnType<typeof readTimelinePlans>;
};
export interface ProgressRepositoryPort {
  findConversation(id: string): Result<ProgressConversation | null, ProgressError>;
  findIssue(id: string): Result<ProgressIssue | null, ProgressError>;
  listIssueConversations(issueId: string): Result<ProgressConversation[], ProgressError>;
  conversationEvents(id: string): Result<ProgressEvent[], ProgressError>;
  readTimelineSnapshot<T>(read: (timeline: TimelineReader) => T): Result<T, ProgressError>;
  issueEvents(id: string): Result<ProgressEvent[], ProgressError>;
}
export type ProgressDependencies = {
  repository: ProgressRepositoryPort;
};
