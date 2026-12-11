import { objectOf } from "../../../../shared/activity/stage";
import { isSubagentRecord, lastTurn } from "../../../../shared/activity/turn-origin";
import type { InboxConversation, InboxIssue } from "./ports";
import type { ProjectRelations } from "./project-relations";
import type { ConversationFacts } from "./section";
export function conversationFacts(c: InboxConversation): ConversationFacts {
  return {
    runState: c.runState,
    stopReason: c.stopReason,
    closedAt: c.closedAt,
    unansweredQuestions: c.questions.length,
    developerTurn: lastTurn(c.events)?.origin === "developer",
    backgroundAlive: c.backgroundWait?.tasks.some((task) => task.alive) ?? false,
    backgroundWaiting: c.backgroundWait !== null,
    backgroundTasks: c.backgroundTasks,
  };
}
export function issueActiveState(issue: InboxIssue): string {
  if (issue.state !== "stopped") return issue.state;
  const stopped = issue.events.findLast(
    (e) =>
      e.type === "state_changed" &&
      objectOf(e.payload).to === "stopped" &&
      objectOf(e.payload).from !== "stopped",
  );
  const from = objectOf(stopped?.payload).from;
  return typeof from === "string" ? from : "stopped";
}
export function assignedConversation(
  issue: InboxIssue,
  relations: ProjectRelations,
): InboxConversation | null {
  const state = issueActiveState(issue);
  const kind =
    state === "triage"
      ? "triage"
      : ["design", "design_review"].includes(state)
        ? "design"
        : ["ready", "implementing", "done"].includes(state)
          ? "impl"
          : null;
  return (
    (relations.conversationsByIssue.get(issue.id) ?? [])
      .filter((c) => c.kind === kind)
      .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))[0] ?? null
  );
}
function isSubagentEvent(e: InboxConversation["events"][number]): boolean {
  return e.type === "background_tasks" || isSubagentRecord(e);
}
export function unreadConversation(c: InboxConversation): boolean {
  return c.events.some(
    (e) =>
      e.seq > c.lastReadSeq &&
      e.type !== "user_message" &&
      e.type !== "retracted" &&
      !isSubagentEvent(e),
  );
}
export function childThreads(
  c: InboxConversation | null,
  relations: ProjectRelations,
): InboxConversation[] {
  return c === null ? [] : (relations.threadsByParent.get(c.id) ?? []);
}
export function threadAnswerCount(
  c: InboxConversation | null,
  relations: ProjectRelations,
): number {
  return childThreads(c, relations).filter((t) => t.runState === "idle" && unreadConversation(t))
    .length;
}
export function lastActivity(c: InboxConversation, relations: ProjectRelations): number {
  return Math.max(
    c.lastActivityAt ?? 0,
    ...childThreads(c, relations).map((t) => t.lastActivityAt ?? 0),
  );
}
export function issueLastActivity(issue: InboxIssue, relations: ProjectRelations): number {
  const chats = relations.conversationsByIssue.get(issue.id) ?? [];
  return Math.max(
    issue.createdAt,
    ...issue.events.map((e) => e.createdAt),
    ...chats.map((c) => lastActivity(c, relations)),
  );
}
