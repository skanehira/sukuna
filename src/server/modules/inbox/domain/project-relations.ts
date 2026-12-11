import type { InboxProject } from "./ports";

export function groupBy<T>(rows: readonly T[], key: (row: T) => string | null): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (id === null) continue;
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

export function projectRelations(project: InboxProject) {
  return {
    project,
    conversationsByIssue: groupBy(project.conversations, (conversation) => conversation.issueId),
    threadsByParent: groupBy(project.conversations, (conversation) =>
      conversation.kind === "thread" ? conversation.parentConversationId : null,
    ),
    childrenByIssue: groupBy(project.issues, (issue) => issue.parentId),
    issuesById: new Map(project.issues.map((issue) => [issue.id, issue])),
    dependenciesByIssue: groupBy(project.dependencies, (dependency) => dependency.issueId),
  };
}

export type ProjectRelations = ReturnType<typeof projectRelations>;
