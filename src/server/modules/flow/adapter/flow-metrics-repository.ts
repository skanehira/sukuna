import { and, asc, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { OpenedDatabase } from "../../../../shared/db/open";
import {
  conversationEvents,
  conversations,
  issueEvents,
  issues,
  projects,
} from "../../../../shared/db/schema";
import type { FlowMetricsRecords, MetricsIssue } from "../domain/flow-metrics";
import type { FlowMetricsDependencies } from "../usecase/get-flow-metrics";

const stageKinds = ["triage", "design", "impl"] as const;
const conversationTypes = ["turn_end", "user_message", "permission_decision", "stopped", "resumed"];
const fixesSchema = z.object({ fixes: z.array(z.number().int()) });

export function createFlowMetricsDependencies(
  database: () => OpenedDatabase["db"],
  now = Date.now,
): FlowMetricsDependencies {
  return {
    now,
    projectExists(id) {
      return (
        database().select({ id: projects.id }).from(projects).where(eq(projects.id, id)).get() !==
        undefined
      );
    },
    read({ from, to, projectId }) {
      return database().transaction((db): FlowMetricsRecords => {
        const inProject = (column: typeof issues.projectId): SQL | undefined =>
          projectId === undefined ? undefined : eq(column, projectId);
        const started = db
          .selectDistinct({ id: issueEvents.issueId })
          .from(issueEvents)
          .innerJoin(issues, eq(issues.id, issueEvents.issueId))
          .where(
            and(
              eq(issueEvents.type, "state_changed"),
              gte(issueEvents.createdAt, from),
              lt(issueEvents.createdAt, to),
              inProject(issues.projectId),
            ),
          );
        const stageConversations = db
          .select({ id: conversations.id })
          .from(conversations)
          .where(
            and(inArray(conversations.issueId, started), inArray(conversations.kind, stageKinds)),
          );
        const found = new Map<string, MetricsIssue>(
          db
            .select({ id: issues.id, projectId: issues.projectId, number: issues.number })
            .from(issues)
            .where(inArray(issues.id, started))
            .all()
            .map((row) => [row.id, { ...row, events: [], conversations: [] }]),
        );
        for (const { issueId, ...record } of db
          .select({
            issueId: issueEvents.issueId,
            seq: issueEvents.seq,
            type: issueEvents.type,
            payload: issueEvents.payload,
            createdAt: issueEvents.createdAt,
          })
          .from(issueEvents)
          .where(inArray(issueEvents.issueId, started))
          .orderBy(asc(issueEvents.issueId), asc(issueEvents.seq))
          .all())
          found.get(issueId)?.events.push(record);
        const byConversation = new Map<string, MetricsIssue["conversations"][number]>();
        for (const row of db
          .select({
            id: conversations.id,
            issueId: conversations.issueId,
            kind: conversations.kind,
          })
          .from(conversations)
          .where(inArray(conversations.id, stageConversations))
          .all()) {
          const conversation = { id: row.id, kind: row.kind, events: [] };
          byConversation.set(row.id, conversation);
          found.get(row.issueId ?? "")?.conversations.push(conversation);
        }
        for (const { conversationId, ...record } of db
          .select({
            conversationId: conversationEvents.conversationId,
            seq: conversationEvents.seq,
            type: conversationEvents.type,
            payload: conversationEvents.payload,
            createdAt: conversationEvents.createdAt,
          })
          .from(conversationEvents)
          .where(
            and(
              inArray(conversationEvents.conversationId, stageConversations),
              inArray(conversationEvents.type, conversationTypes),
            ),
          )
          .orderBy(asc(conversationEvents.conversationId), asc(conversationEvents.seq))
          .all())
          byConversation.get(conversationId)?.events.push(record);
        const fixReports = db
          .select({
            projectId: issues.projectId,
            payload: issueEvents.payload,
            createdAt: sql<number | null>`(
              SELECT created.created_at FROM issue_events AS created
              WHERE created.issue_id = ${issueEvents.issueId} AND created.type = 'created'
              ORDER BY created.seq LIMIT 1
            )`,
          })
          .from(issueEvents)
          .innerJoin(issues, eq(issues.id, issueEvents.issueId))
          .where(
            and(
              eq(issueEvents.type, "triage_reported"),
              sql`json_array_length(${issueEvents.payload}, '$.fixes') > 0`,
              inProject(issues.projectId),
            ),
          )
          .all()
          .flatMap(({ projectId: project, payload, createdAt }) => {
            const parsed = fixesSchema.safeParse(payload);
            return parsed.success && createdAt !== null
              ? [{ projectId: project, createdAt, fixes: parsed.data.fixes }]
              : [];
          });
        return { issues: [...found.values()], fixReports };
      });
    },
  };
}
