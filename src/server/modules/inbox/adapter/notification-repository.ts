import type Database from "better-sqlite3";
import {
  closeWithdrawalKeyPrefix,
  type NotificationRepository,
  type NotificationRow,
  type NotificationTarget,
} from "../domain/notification";

const returnedIds = (rows: unknown[]) => (rows as { id: string }[]).map(({ id }) => id);

const waitingOnly = "AND reason NOT LIKE 'alert\\_%' ESCAPE '\\'";
const withoutPendingClose = `AND id NOT IN (
  SELECT pending.value FROM settings, json_each(settings.value, '$.notificationIds') AS pending
  WHERE settings.key GLOB '${closeWithdrawalKeyPrefix}*' AND pending.type = 'text'
)`;

export function createNotificationRepository(sqlite: Database.Database): NotificationRepository {
  const insert = sqlite.prepare(
    "INSERT INTO notifications (id, target_kind, target_id, reason, title, body, created_at, dismissed_at) " +
      "SELECT @id, @targetKind, @targetId, @reason, @title, @body, @createdAt, @dismissedAt " +
      "WHERE @since IS NULL OR NOT EXISTS (" +
      `SELECT 1 FROM notifications WHERE target_kind = @targetKind AND target_id = @targetId AND created_at >= @since ${waitingOnly})`,
  );
  const nextSequence = sqlite.prepare(`
    INSERT INTO settings (key, value) VALUES ('inbox_notification_sequence', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
    RETURNING CAST(value AS INTEGER) AS sequence
  `);
  const dismiss = sqlite.prepare(
    `UPDATE notifications SET dismissed_at = @at WHERE dismissed_at IS NULL AND target_kind = @kind AND target_id = @id AND id <> @except ${waitingOnly} ${withoutPendingClose} RETURNING id`,
  );
  const family = sqlite.prepare(
    "UPDATE notifications SET dismissed_at = @at WHERE dismissed_at IS NULL AND target_kind = 'conversation' AND " +
      `(target_id = @id OR target_id IN (SELECT id FROM conversations WHERE parent_conversation_id = @id AND kind = 'thread')) ${waitingOnly} ${withoutPendingClose} RETURNING id`,
  );
  const project = sqlite.prepare(
    "UPDATE notifications SET dismissed_at = @at WHERE dismissed_at IS NULL AND (" +
      "(target_kind = 'conversation' AND target_id IN (SELECT id FROM conversations WHERE project_id = @id)) OR " +
      "(target_kind = 'issue' AND target_id IN (SELECT id FROM issues WHERE project_id = @id))) RETURNING id",
  );
  const undismissed = sqlite.prepare(
    "SELECT target_kind AS kind, target_id AS id FROM notifications WHERE dismissed_at IS NULL AND (" +
      "@projectId IS NULL OR " +
      "(target_kind = 'conversation' AND target_id IN (SELECT id FROM conversations WHERE project_id = @projectId)) OR " +
      `(target_kind = 'issue' AND target_id IN (SELECT id FROM issues WHERE project_id = @projectId))) ${waitingOnly}`,
  );
  const withdrawal = sqlite.prepare(`
    SELECT id, target_id AS targetId FROM notifications
    WHERE (dismissed_at IS NULL OR @includeDismissed = 1) AND target_kind = 'conversation'
      AND CASE @kind
        WHEN 'notifications' THEN id IN (SELECT value FROM json_each(@ids))
        ELSE target_id IN (SELECT value FROM json_each(@ids))
      END
    ORDER BY target_id, id
  `);
  const dismissIds = sqlite.prepare(`
    UPDATE notifications SET dismissed_at = ?
    WHERE dismissed_at IS NULL AND id IN (SELECT value FROM json_each(?))
    RETURNING id
  `);
  const list = sqlite.prepare(`
    SELECT n.id, n.target_kind AS targetKind, n.target_id AS targetId, n.reason, n.title, n.body,
      n.created_at AS createdAt, c.kind AS conversationKind, c.parent_conversation_id AS parentId
    FROM notifications n
    LEFT JOIN conversations c ON n.target_kind = 'conversation' AND c.id = n.target_id
    LEFT JOIN issues i ON n.target_kind = 'issue' AND i.id = n.target_id
    WHERE n.dismissed_at IS NULL AND (c.id IS NOT NULL OR i.id IS NOT NULL)
      AND (@workspaceId IS NULL OR EXISTS (
        SELECT 1 FROM projects p WHERE p.id=COALESCE(c.project_id,i.project_id)
          AND p.removed_at IS NULL AND p.workspace_id=@workspaceId
      ))
      AND (@ids IS NULL OR n.id IN (SELECT value FROM json_each(@ids)))
    ORDER BY n.created_at DESC, n.id DESC
    LIMIT @limit
  `);
  const recentAlert = sqlite.prepare(`
    SELECT 1 FROM notifications
    WHERE target_kind = @targetKind AND target_id = @targetId AND body = @body
      AND reason LIKE 'alert\\_%' ESCAPE '\\' AND created_at >= @since
  `);
  const conversationSubject = sqlite.prepare(`
    SELECT c.kind, c.title, p.name AS projectName, i.number, i.title AS issueTitle
    FROM conversations c JOIN projects p ON p.id = c.project_id
    LEFT JOIN issues i ON i.id = c.issue_id
    WHERE c.id = ? AND p.removed_at IS NULL
  `);
  const issueSubject = sqlite.prepare(`
    SELECT i.number, i.title AS issueTitle, p.name AS projectName
    FROM issues i JOIN projects p ON p.id = i.project_id
    WHERE i.id = ? AND p.removed_at IS NULL
  `);
  const readMarkers = sqlite.prepare("SELECT value FROM settings WHERE key = ?");
  const writeMarkers = sqlite.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  const clearMarkers = sqlite.prepare("DELETE FROM settings WHERE key = ?");
  const key = (projectId: string) => "inbox_notification_markers:" + projectId;
  return {
    transaction: (work) => sqlite.transaction(work).immediate(),
    insertOnce(record, since) {
      if (insert.run({ ...record, since }).changes === 0) return null;
      return (nextSequence.get() as { sequence: number }).sequence;
    },
    undismissed: (projectId) =>
      undismissed.all({ projectId: projectId ?? null }) as NotificationTarget[],
    markers(projectId) {
      const stored = readMarkers.get(key(projectId)) as { value: string } | undefined;
      return stored ? (JSON.parse(stored.value) as Record<string, string>) : {};
    },
    saveMarkers(projectId, markers) {
      if (Object.keys(markers).length === 0) clearMarkers.run(key(projectId));
      else writeMarkers.run(key(projectId), JSON.stringify(markers));
    },
    dismiss: ({ kind, id }, at, except = "") => returnedIds(dismiss.all({ at, kind, id, except })),
    dismissConversationFamily: (id, at) => returnedIds(family.all({ id, at })),
    dismissProject: (id, at) => returnedIds(project.all({ id, at })),
    withdrawalGroups({ kind, ids, includeDismissed }) {
      const rows = withdrawal.all({
        kind,
        ids: JSON.stringify(ids),
        includeDismissed: includeDismissed ? 1 : 0,
      }) as {
        id: string;
        targetId: string;
      }[];
      const groups = new Map<string, string[]>();
      for (const { id, targetId } of rows) {
        const group = groups.get(targetId);
        if (group) group.push(id);
        else groups.set(targetId, [id]);
      }
      return groups;
    },
    dismissIds: (ids, at) => returnedIds(dismissIds.all(at, JSON.stringify(ids))),
    list: (limit, ids, workspaceId) =>
      list.all({
        limit,
        workspaceId: workspaceId ?? null,
        ids: ids === undefined ? null : JSON.stringify(ids),
      }) as NotificationRow[],
    insertAlert(record, since) {
      if (recentAlert.get({ ...record, since })) return false;
      insert.run({ ...record, since: null });
      return true;
    },
    subject({ kind, id }) {
      if (kind === "issue") {
        const issue = issueSubject.get(id) as
          | { number: number; issueTitle: string; projectName: string }
          | undefined;
        return issue && { kind: "issue", ...issue };
      }
      const conversation = conversationSubject.get(id) as
        | {
            kind: string;
            title: string | null;
            projectName: string;
            number: number | null;
            issueTitle: string | null;
          }
        | undefined;
      if (!conversation) return undefined;
      if (conversation.number !== null && conversation.kind !== "thread")
        return {
          kind: "issue",
          number: conversation.number,
          issueTitle: conversation.issueTitle ?? "",
          projectName: conversation.projectName,
        };
      return {
        kind: conversation.kind === "thread" ? "thread" : "conversation",
        title: conversation.title,
        projectName: conversation.projectName,
      };
    },
  };
}
