import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { OpenedDatabase } from "../../../../shared/db/open";
import {
  conversations,
  conversationEvents,
  issues,
  projects,
  settings,
} from "../../../../shared/db/schema";
import { getUsage, type UsageDependencies } from "../usecase/get-usage";
import { readUsageWindows } from "./usage-windows-repository";

export function createUsageDependencies(
  database: () => OpenedDatabase,
  now = Date.now,
): UsageDependencies {
  return {
    now,
    windows: () => readUsageWindows(database().sqlite),
    read(from, until, consume, workspaceId) {
      return database().db.transaction((db) => {
        const active = db
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .where(
            and(
              isNull(projects.removedAt),
              workspaceId === undefined ? undefined : eq(projects.workspaceId, workspaceId),
            ),
          )
          .all();
        const threads = db
          .select({
            id: conversations.id,
            projectId: conversations.projectId,
            issueId: conversations.issueId,
            parentConversationId: conversations.parentConversationId,
          })
          .from(conversations)
          .all();
        const items = db
          .select({
            id: issues.id,
            projectId: issues.projectId,
            title: issues.title,
            number: issues.number,
          })
          .from(issues)
          .all();
        const reading = db
          .select({ value: settings.value })
          .from(settings)
          .where(eq(settings.key, "usage.rate_limit"))
          .get();

        const turns = db
          .select({
            conversationId: conversationEvents.conversationId,
            createdAt: conversationEvents.createdAt,
            payload: conversationEvents.payload,
            previousCost: sql<number | null>`(
            SELECT json_extract(prior.payload, '$.cost_usd') FROM conversation_events AS prior
            WHERE prior.conversation_id = conversation_events.conversation_id
              AND prior.seq < conversation_events.seq AND prior.type = 'turn_end'
              AND json_extract(prior.payload, '$.cost_usd') IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM conversation_events AS boundary
                WHERE boundary.conversation_id=prior.conversation_id AND boundary.type='provider_changed'
                  AND boundary.seq > prior.seq AND boundary.seq < conversation_events.seq
              )
            ORDER BY prior.seq DESC LIMIT 1
          )`,
          })
          .from(conversationEvents)
          .where(sql`${conversationEvents.type} = 'turn_end'
            AND ${conversationEvents.createdAt} BETWEEN ${from} AND ${until}`)
          .orderBy(asc(conversationEvents.conversationId), asc(conversationEvents.seq))
          .all();
        return consume({
          projects: active,
          conversations: threads,
          issues: items,
          turns,
          rateLimit: reading?.value,
        });
      });
    },
  };
}

export function createUsageRoutes(deps: UsageDependencies) {
  return new Hono()
    .onError((_error, c) =>
      c.json(
        {
          error: {
            code: "internal",
            message: "利用量を読み込めませんでした。もう一度試してください。",
          },
        },
        500,
      ),
    )
    .get("/usage", (c) => c.json(getUsage(deps, c.req.query("workspaceId"))))
    .get("/usage/windows", (c) => c.json(deps.windows()));
}
