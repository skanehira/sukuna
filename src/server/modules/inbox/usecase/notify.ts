import type { InboxRow } from "../../../../shared/inbox/schema";
import type { InboxDependencies, InboxProject } from "../domain/ports";
import { projectRelations } from "../domain/project-relations";
import { assignedConversation } from "../domain/conversation";
import { notificationBasis } from "../domain/notification-basis";
import {
  isWaiting,
  startsNotification,
  type NotificationRecord,
  type NotificationRepository,
  type NotificationRow,
  type NotificationSubject,
  type NotificationTarget,
  type NotificationWithdrawal,
} from "../domain/notification";
import type { NotificationPush, ShowNotification } from "../domain/push-port";
import {
  notificationKind,
  notificationLevel,
  type NotificationItem,
} from "../../../../shared/inbox/notification";
import { refreshRow } from "./refresh-row";

type Section = InboxRow["section"];

export function createNotifications(deps: {
  inbox: InboxDependencies;
  repository: NotificationRepository;
  shown(): ReadonlySet<string>;
  publish(item: NotificationItem, push?: ShowNotification): void;
  dismissed(ids: string[]): void;
  notificationPush?: NotificationPush;
  now(): number;
  id(): string;
}) {
  const placements = new Map<string, Map<string, Section>>();

  function* rows(project: InboxProject, flowPaused: boolean) {
    const relations = projectRelations(project);
    const conversations = new Map(project.conversations.map((c) => [c.id, c]));
    for (const target of [
      ...project.conversations.filter((c) => c.kind === "chat" || c.kind === "thread"),
      ...project.issues,
    ]) {
      const row = refreshRow(relations, target, deps.inbox, flowPaused);
      if (!row) continue;
      const issue = "state" in target ? target : undefined;
      const conversation = issue ? undefined : conversations.get(row.id);
      const thread = conversation?.kind === "thread";
      const parentId = thread ? conversation.parentConversationId : null;
      if (thread && (parentId === null || conversations.get(parentId)?.closedAt !== null)) continue;
      yield {
        row,
        conversation,
        thread,
        parentId,
        basis: isWaiting(row.section)
          ? notificationBasis(
              row,
              target,
              issue ? (assignedConversation(issue, relations) ?? undefined) : undefined,
            )
          : null,
      };
    }
  }

  function refresh(projectId?: string): void {
    const snapshot = deps.inbox.repository.load(projectId);
    if (snapshot.isErr()) return;
    const { projects, flowPaused } = snapshot.value;
    const seen = deps.shown();
    const now = deps.now();
    const candidates: {
      record: NotificationRecord;
      since: number | null;
      tag: string;
      url: string;
    }[] = [];
    const updated = new Map<string, Map<string, Section>>();
    const waiting = new Set<string>();
    const markers = new Map<string, Record<string, string>>();

    for (const project of projects) {
      const previous = placements.get(project.id);
      const saved = deps.repository.markers(project.id);
      const next = new Map<string, Section>();
      const nextMarkers: Record<string, string> = {};
      updated.set(project.id, next);
      for (const { row, conversation, thread, parentId, basis } of rows(project, flowPaused)) {
        next.set(row.key, row.section);
        if (!isWaiting(row.section)) continue;
        const viewed =
          seen.has(row.key) || (parentId !== null && seen.has("conversation:" + parentId));
        if (!viewed) waiting.add(row.key);
        if (!basis) continue;
        nextMarkers[row.key] = basis.marker;

        const last = previous?.get(row.key);
        const lastMarker = saved[row.key];
        if (!startsNotification(last, row, last === undefined && lastMarker === basis.marker))
          continue;
        const subject = conversation ? conversation.title || "(題名なし)" : row.title;
        const title = (thread ? "スレッド: " : "") + subject + " (" + project.name + ")";
        const encoded = encodeURIComponent(row.id);
        const url =
          parentId === null
            ? (row.kind === "issue" ? "/issues/" : "/conversations/") + encoded
            : "/conversations/" + encodeURIComponent(parentId) + "?thread=" + encoded;
        candidates.push({
          record: {
            id: deps.id(),
            targetKind: row.kind,
            targetId: row.id,
            reason: row.reason,
            title,
            body: row.notice,
            createdAt: now,
            dismissedAt: viewed ? now : null,
          },
          since: last === undefined && lastMarker === undefined ? basis.at : null,
          tag: row.key,
          url,
        });
      }
      if (
        Object.keys(saved).length !== Object.keys(nextMarkers).length ||
        Object.entries(nextMarkers).some(([key, value]) => saved[key] !== value)
      )
        markers.set(project.id, nextMarkers);
    }
    const dismissals = deps.repository
      .undismissed(projectId)
      .filter(({ kind, id }) => !waiting.has(kind + ":" + id));

    const notices: [ShowNotification, NotificationItem][] = [];
    const dismissed: string[] = [];
    if (dismissals.length || candidates.length || markers.size)
      deps.repository.transaction(() => {
        for (const target of dismissals) dismissed.push(...deps.repository.dismiss(target, now));
        for (const { record, since, tag, url } of candidates) {
          const sequence = deps.repository.insertOnce(record, since);
          if (sequence === null) continue;
          dismissed.push(
            ...deps.repository.dismiss(
              { kind: record.targetKind, id: record.targetId },
              now,
              record.id,
            ),
          );
          if (record.dismissedAt === null)
            notices.push([
              {
                type: "show",
                id: record.id,
                tag,
                sequence,
                title: record.title,
                body: record.body,
                url,
              },
              itemOf(record, url),
            ]);
        }
        for (const [id, entries] of markers) deps.repository.saveMarkers(id, entries);
      });

    if (projectId === undefined) placements.clear();
    else placements.delete(projectId);
    updated.forEach((value, id) => placements.set(id, value));
    announceDismissed(dismissed);
    notices.forEach(([push, item]) => deps.publish(item, push));
  }

  function announceDismissed(ids: string[]): string[] {
    if (ids.length > 0) deps.dismissed(ids);
    return ids;
  }

  function recordAlert(alert: {
    level: "info" | "error";
    message: string;
    conversation_id?: string;
    issue_id?: string;
  }): void {
    const target: NotificationTarget | undefined = alert.conversation_id
      ? { kind: "conversation", id: alert.conversation_id }
      : alert.issue_id
        ? { kind: "issue", id: alert.issue_id }
        : undefined;
    if (!target) return;
    const subject = deps.repository.subject(target);
    if (!subject) return;
    const now = deps.now();
    const record = {
      id: deps.id(),
      targetKind: target.kind,
      targetId: target.id,
      reason: alert.level === "error" ? ("alert_error" as const) : ("alert_info" as const),
      title: alertTitle(subject),
      body: truncate(alert.message),
      createdAt: now,
      dismissedAt: null,
    };
    if (!deps.repository.insertAlert(record, now - ALERT_REPEAT_MS)) return;
    const [row] = deps.repository.list(1, [record.id]);
    if (row) deps.publish(toItem(row));
  }

  const dismissConversationFamily = (id: string, at: number) =>
    announceDismissed(deps.repository.dismissConversationFamily(id, at));
  return {
    refresh,
    recordAlert,
    list: (limit: number, workspaceId?: string) =>
      deps.repository.list(limit, undefined, workspaceId).map(toItem),
    dismiss: (ids: string[]) => announceDismissed(deps.repository.dismissIds(ids, deps.now())),
    async withdraw(target: NotificationWithdrawal) {
      for (const [targetId, ids] of deps.repository.withdrawalGroups(target)) {
        await deps.notificationPush?.({ type: "dismiss", tag: "conversation:" + targetId, ids });
        announceDismissed(deps.repository.dismissIds(ids, deps.now()));
      }
    },
    restoreProject(id: string) {
      const snapshot = deps.inbox.repository.load(id);
      if (snapshot.isErr() || !snapshot.value.projects[0])
        throw new Error("再登録したプロジェクトの通知状態を取得できませんでした。");
      const markers: Record<string, string> = {};
      for (const { row, basis } of rows(snapshot.value.projects[0], snapshot.value.flowPaused))
        if (basis) markers[row.key] = basis.marker;
      deps.repository.saveMarkers(id, markers);
    },
    seen() {
      const topics = deps.shown();
      if (topics.size === 0) return;
      const at = deps.now();
      deps.repository.transaction(() => {
        for (const topic of topics) {
          if (topic.startsWith("conversation:"))
            dismissConversationFamily(topic.slice("conversation:".length), at);
          else if (topic.startsWith("issue:"))
            announceDismissed(
              deps.repository.dismiss({ kind: "issue", id: topic.slice("issue:".length) }, at),
            );
        }
      });
    },
    dismissProject: (id: string, at: number) =>
      announceDismissed(deps.repository.dismissProject(id, at)),
    dismissConversationFamily,
  };
}

const ALERT_REPEAT_MS = 10_000;
const ALERT_BODY_CHARS = 120;

function truncate(text: string): string {
  const chars = Array.from(text);
  return chars.length > ALERT_BODY_CHARS ? `${chars.slice(0, ALERT_BODY_CHARS).join("")}…` : text;
}

function alertTitle(subject: NotificationSubject): string {
  if (subject.kind === "issue")
    return `#${subject.number} ${subject.issueTitle} (${subject.projectName})`;
  const title = `${subject.title || "(題名なし)"} (${subject.projectName})`;
  return subject.kind === "thread" ? "スレッド: " + title : title;
}

function urlOf(
  row: Pick<NotificationRow, "targetKind" | "targetId" | "conversationKind" | "parentId">,
) {
  const id = encodeURIComponent(row.targetId);
  if (row.targetKind === "issue") return "/issues/" + id;
  if (row.conversationKind === "thread" && row.parentId !== null)
    return "/conversations/" + encodeURIComponent(row.parentId) + "?thread=" + id;
  return "/conversations/" + id;
}

function itemOf(
  record: Pick<NotificationRow, "id" | "reason" | "title" | "body" | "createdAt">,
  url: string,
): NotificationItem {
  return {
    id: record.id,
    kind: notificationKind(record.reason),
    level: notificationLevel(record.reason),
    title: record.title,
    body: record.body,
    url,
    created_at: new Date(record.createdAt).toISOString(),
  };
}

function toItem(row: NotificationRow): NotificationItem {
  return itemOf(row, urlOf(row));
}
