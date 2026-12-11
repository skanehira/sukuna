import { dirname, join } from "node:path";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { err, ok, Result } from "neverthrow";
import { z } from "zod";
import { backgroundWaitSchema } from "../../../../shared/activity/background-wait";
import {
  reflectedDesignHead,
  submittedDesignHead,
  type DesignEvent,
} from "../../../../shared/api/design";
import type { OpenedDatabase } from "../../../../shared/db/open";
import {
  conversations,
  issueEvents,
  issues,
  projects,
  worktrees,
} from "../../../../shared/db/schema";
import {
  WORKTREE_CONFLICT,
  type WorktreeError,
  type WorktreeIssue,
  type WorktreeProject,
  type WorktreeRecord,
  type WorktreeRepositoryPort,
} from "../domain/worktree-ports";

function hasLiveBackground(wait: string | null) {
  return (
    wait !== null && backgroundWaitSchema.parse(JSON.parse(wait)).tasks.some((task) => task.alive)
  );
}

const prEvent = z.object({ prUrl: z.string().optional(), previousPrUrl: z.string().optional() });

function readIssues(
  db: Pick<OpenedDatabase["db"], "select">,
  projectId: string,
  issueIds: string[] | undefined,
): WorktreeIssue[] {
  if (issueIds?.length === 0) return [];
  const rows = db
    .select({
      issue: {
        id: issues.id,
        number: issues.number,
        title: issues.title,
        state: issues.state,
        prUrl: issues.prUrl,
      },
      event: {
        seq: issueEvents.seq,
        type: issueEvents.type,
        payload: issueEvents.payload,
        createdAt: issueEvents.createdAt,
      },
    })
    .from(issues)
    .leftJoin(issueEvents, eq(issueEvents.issueId, issues.id))
    .where(
      and(
        eq(issues.projectId, projectId),
        issueIds === undefined
          ? undefined
          : sql`${issues.id} IN (SELECT value FROM json_each(${JSON.stringify(issueIds)}))`,
      ),
    )
    .orderBy(asc(issues.id), asc(issueEvents.seq))
    .all();
  const byIssue = new Map<
    string,
    { issue: (typeof rows)[number]["issue"]; events: DesignEvent[] }
  >();
  for (const { issue, event } of rows) {
    let group = byIssue.get(issue.id);
    if (!group) {
      group = { issue, events: [] };
      byIssue.set(issue.id, group);
    }
    if (event !== null) group.events.push(event);
  }
  return Array.from(byIssue.values(), ({ issue: { prUrl, ...issue }, events }) => {
    const urls = new Set<string>(prUrl === null ? [] : [prUrl]);
    for (const event of events) {
      if (event.type !== "design_pr_created" && event.type !== "reopened_for_fix") continue;
      const parsed = prEvent.safeParse(event.payload);
      if (!parsed.success) continue;
      const url =
        event.type === "design_pr_created" ? parsed.data.prUrl : parsed.data.previousPrUrl;
      if (url) urls.add(url);
    }
    return {
      ...issue,
      prUrls: [...urls],
      submittedDesignHead: submittedDesignHead(events) ?? null,
      reflectedDesignHead: reflectedDesignHead(events) ?? null,
    };
  });
}

export function createWorktreeRepository(
  database: () => Pick<OpenedDatabase["db"], "select" | "insert" | "update">,
): WorktreeRepositoryPort {
  const safe = <T>(operation: () => T) =>
    Result.fromThrowable(operation, (): WorktreeError => ({
      code: "internal",
      message: "worktree の記録を読み書きできませんでした",
    }))();
  return {
    snapshot(projectId, issueScope) {
      const result = safe(() => {
        const db = database();
        const project = db
          .select({
            id: projects.id,
            path: projects.path,
            defaultBranch: projects.defaultBranch,
            usesGithub: projects.usesGithub,
          })
          .from(projects)
          .where(and(eq(projects.id, projectId), isNull(projects.removedAt)))
          .get();
        if (!project) return null;
        const registered = db
          .select()
          .from(worktrees)
          .where(and(eq(worktrees.projectId, projectId), isNull(worktrees.removedAt)))
          .all();
        const issueIds =
          issueScope === "active-worktrees"
            ? [...new Set(registered.flatMap(({ issueId }) => (issueId === null ? [] : [issueId])))]
            : undefined;
        return {
          project,
          worktrees: registered,
          conversations: db
            .select({
              id: conversations.id,
              cwd: conversations.cwd,
              title: conversations.title,
              runState: conversations.runState,
              closedAt: conversations.closedAt,
              parentId: conversations.parentConversationId,
              backgroundWait: conversations.backgroundWait,
            })
            .from(conversations)
            .where(eq(conversations.projectId, projectId))
            .orderBy(asc(conversations.id))
            .all()
            .map(({ backgroundWait, ...conversation }) => ({
              ...conversation,
              liveBackground: hasLiveBackground(backgroundWait),
            })),
          issues: readIssues(db, projectId, issueIds),
        };
      });
      if (result.isErr()) return err(result.error);
      return result.value === null
        ? err({ code: "not_found", message: "プロジェクトがありません" })
        : ok(result.value);
    },
    find(id, includeRemoved = false) {
      const result = safe(() =>
        database()
          .select()
          .from(worktrees)
          .where(
            and(eq(worktrees.id, id), includeRemoved ? undefined : isNull(worktrees.removedAt)),
          )
          .get(),
      );
      if (result.isErr()) return err(result.error);
      return result.value
        ? ok(result.value)
        : err({ code: "not_found", message: "worktree がありません" });
    },
    conversationWorkspace(id) {
      return safe(() => {
        const row = database()
          .select({
            worktreeId: conversations.worktreeId,
            backgroundWait: conversations.backgroundWait,
          })
          .from(conversations)
          .where(eq(conversations.id, id))
          .get();
        if (!row) return null;
        const { backgroundWait, ...workspace } = row;
        return { ...workspace, liveBackground: hasLiveBackground(backgroundWait) };
      });
    },
    discover(record) {
      return safe(() => {
        const db = database();
        db.insert(worktrees).values(record).onConflictDoNothing().run();
        return db
          .select()
          .from(worktrees)
          .where(
            and(
              eq(worktrees.projectId, record.projectId),
              eq(worktrees.path, record.path),
              isNull(worktrees.removedAt),
            ),
          )
          .get()!;
      });
    },
    reserve(record) {
      const result = safe(() =>
        database().insert(worktrees).values(record).onConflictDoNothing().run(),
      );
      if (result.isErr()) return err(result.error);
      return result.value.changes === 1 ? ok(undefined) : err(WORKTREE_CONFLICT);
    },
    abandon(id, now) {
      return safe(() => {
        database()
          .update(worktrees)
          .set({ removedAt: now })
          .where(and(eq(worktrees.id, id), isNull(worktrees.removedAt)))
          .run();
      });
    },
    remove(record, project, now) {
      return safe(() => {
        const tx = database();
        const removed = tx
          .update(worktrees)
          .set({ removedAt: now })
          .where(and(eq(worktrees.id, record.id), isNull(worktrees.removedAt)))
          .run();
        if (removed.changes === 0) return [];
        return tx
          .update(conversations)
          .set({
            cwd: project.path,
            worktreeId: null,
            ...(restorable(record, project) ? { removedWorktreeId: record.id } : {}),
          })
          .where(and(eq(conversations.projectId, project.id), eq(conversations.cwd, record.path)))
          .returning({ id: conversations.id })
          .all()
          .map((row) => row.id)
          .sort();
      });
    },
  };
}

function restorable(record: WorktreeRecord, project: WorktreeProject) {
  return (
    record.origin === "user" && dirname(record.path) === join(project.path, ".claude/worktrees")
  );
}
