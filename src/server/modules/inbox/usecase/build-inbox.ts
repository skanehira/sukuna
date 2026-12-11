import { objectOf, stageCategory } from "../../../../shared/activity/stage";
import {
  compareClosedCards,
  compareInboxRows,
  compareUrgentCards,
} from "../../../../shared/inbox/order";
import {
  columnNames,
  type ColumnName,
  type InboxCard,
  type InboxResponse,
} from "../../../../shared/inbox/schema";
import { boardPlacement, urgentStage } from "../domain/board";
import {
  assignedConversation,
  issueActiveState,
  issueLastActivity,
  lastActivity,
  threadAnswerCount,
} from "../domain/conversation";
import type {
  InboxConversation,
  InboxDependencies,
  InboxIssue,
  InboxProject,
  InboxSnapshot,
} from "../domain/ports";
import { projectRelations, type ProjectRelations } from "../domain/project-relations";
import { threadAnswersPrefix } from "../domain/status-text";
import { refreshRow } from "./refresh-row";

export type PlacedCard = { column: ColumnName; card: InboxCard; conversationId: string | null };

const CLOSED_SHOWN = 10;

export function projectCards(
  project: InboxProject,
  deps: InboxDependencies,
  flowPaused: boolean,
): PlacedCard[] {
  const relations = projectRelations(project);
  return [...project.conversations.filter((c) => c.kind === "chat"), ...project.issues].flatMap(
    (target) => {
      const placed = placeCard(relations, target, deps, flowPaused);
      return placed === null ? [] : [placed];
    },
  );
}

function placeCard(
  relations: ProjectRelations,
  target: InboxConversation | InboxIssue,
  deps: InboxDependencies,
  flowPaused: boolean,
): PlacedCard | null {
  const { project } = relations;
  const issue = "state" in target ? target : null;
  const chat = issue === null ? (target as InboxConversation) : null;
  const category = stageCategory(chat?.stage ?? null);
  const row = refreshRow(relations, target, deps, flowPaused);
  const placement = boardPlacement(
    issue === null ? "conversation" : "issue",
    issue?.state ?? null,
    row,
    { category, closed: chat?.closedAt != null },
  );
  if (placement === null) return null;
  const conversation = chat ?? assignedConversation(issue!, relations);
  const closed = placement.sign === "done" || placement.sign === "withdrawn";
  const threadAnswers = row?.threadAnswers ?? threadAnswerCount(conversation, relations);
  const children = issue === null ? [] : (relations.childrenByIssue.get(issue.id) ?? []);
  return {
    column: placement.column,
    conversationId: conversation?.id ?? null,
    card: {
      key: `${issue === null ? "conversation" : "issue"}:${target.id}`,
      kind: issue === null ? "conversation" : "issue",
      id: target.id,
      project: { id: project.id, name: project.name },
      title:
        row?.title ??
        (chat === null
          ? `#${issue!.number} ${issue!.title}`
          : `会話: ${chat.title || "(題名なし)"}`),
      sign: placement.sign,
      section: row?.section ?? null,
      reason: row?.reason ?? null,
      status:
        row !== null
          ? row.status.slice(threadAnswersPrefix(row.threadAnswers, row.reason).length)
          : placement.column === "waiting"
            ? readyStatus(issue!, relations, flowPaused)
            : "",
      notice: row?.notice ?? "",
      stage:
        placement.column === "urgent"
          ? urgentStage(
              issue === null ? null : { state: issue.state, activeState: issueActiveState(issue) },
              category,
            )
          : null,
      unread: row?.unread ?? false,
      priority: issue?.priority ?? null,
      lastActivityAt:
        row?.lastActivityAt ??
        (chat === null ? issueLastActivity(issue!, relations) : lastActivity(chat, relations)),
      closedAt: closed ? (issue ?? chat!).closedAt : null,
      threadAnswers,
      activity: row?.activity ?? null,
      progress: null,
      tree: null,
      waitingAlive: row?.waitingAlive ?? null,
      children:
        placement.column === "waiting" && children.length > 0
          ? {
              closed: children.filter((c) => c.state === "done" || c.state === "withdrawn").length,
              total: children.length,
            }
          : null,
      keptWorktree: closed && issue !== null ? findKeptWorktree(issue, project) : null,
      issue:
        issue === null
          ? null
          : { number: issue.number, state: issue.state, stopReason: issue.stopReason },
    },
  };
}

export async function buildInbox(
  snapshot: InboxSnapshot,
  deps: InboxDependencies,
  options: { projectId?: string; allClosed: boolean },
): Promise<InboxResponse> {
  const board = options.projectId !== undefined;
  const placed = snapshot.projects
    .filter((p) => !board || p.id === options.projectId)
    .flatMap((p) => projectCards(p, deps, snapshot.flowPaused))
    .filter(({ column, card }) => board || (column !== "draft" && card.sign !== "withdrawn"));
  const implementing = placed.filter(
    (entry): entry is typeof entry & { conversationId: string } =>
      entry.column === "implementing" && entry.conversationId !== null,
  );
  const progress = deps.progress?.(implementing.map(({ conversationId }) => conversationId));
  for (const { card, conversationId } of implementing) {
    const read = progress?.get(conversationId);
    if (!read) continue;
    card.progress = read.progress;
    card.tree = { task: read.task, startedAt: read.startedAt };
  }
  return {
    columns: columnNames
      .filter((name) => board || name !== "draft")
      .map((name) => {
        const cards = placed
          .filter(({ column }) => column === name)
          .map(({ card }) => card)
          .sort(
            name === "urgent"
              ? compareUrgentCards
              : name === "done"
                ? compareClosedCards
                : compareInboxRows,
          );
        return {
          name,
          total: cards.length,
          cards:
            name === "done" && !options.allClosed
              ? cards.slice(0, deps.closedShown ?? CLOSED_SHOWN)
              : cards,
        };
      }),
  };
}

function findKeptWorktree(
  issue: InboxIssue,
  project: InboxProject,
): { id: string; path: string } | null {
  const kept = issue.events
    .filter((e) => e.type === "worktree_kept")
    .map((e) =>
      project.worktrees.find(
        (w) => w.id === objectOf(e.payload).worktreeId && w.removedAt === null,
      ),
    )
    .findLast((w) => w !== undefined);
  return kept === undefined ? null : { id: kept.id, path: kept.path };
}

function readyStatus(issue: InboxIssue, relations: ProjectRelations, flowPaused: boolean): string {
  const { project } = relations;
  if (relations.childrenByIssue.has(issue.id)) return "子の完了を待つ";
  const dependencies = (relations.dependenciesByIssue.get(issue.id) ?? [])
    .map((d) => relations.issuesById.get(d.dependsOnId))
    .filter((i): i is InboxIssue => i !== undefined && i.state !== "done")
    .sort((a, b) => a.number - b.number);
  if (dependencies[0]) return `#${dependencies[0].number} の完了を待つ`;
  const parent = issue.parentId === null ? undefined : relations.issuesById.get(issue.parentId);
  if (
    parent &&
    (["design", "design_review"].includes(parent.state) ||
      (parent.state === "stopped" && issueActiveState(parent) === "design"))
  )
    return `親 #${parent.number} の設計を待つ`;
  if (flowPaused || project.flowPaused) return "自動フローを一時停止しています";
  if (!project.autoStages.includes("impl")) return "自動で処理しない段階です";
  return "実装の空きを待つ";
}
