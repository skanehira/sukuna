import { and, asc, desc, eq, gt, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
import type { OpenedDatabase } from "../../../../shared/db/open";
import {
  conversations,
  conversationEvents,
  issues,
  projects,
  queuedInstructions,
  questions,
  tocEntries,
} from "../../../../shared/db/schema";
import type { ConversationEvent, StoredEvent } from "../../../../shared/events";
import type { AutoClosed, RecapRepository } from "../domain/repository";
import { awaitingDecision } from "../../../../shared/conversation/sqlite-question";
import { judgeAutoClose } from "../../conversation/domain/auto-close";

type Transaction = Parameters<Parameters<OpenedDatabase["db"]["transaction"]>[0]>[0];
export type UnreservedEvents = {
  appendUnreserved(id: string, event: ConversationEvent, now: number): StoredEvent | null;
};

const lastTurnEnd = (id: SQL) =>
  sql<
    number | null
  >`(SELECT max(${conversationEvents.seq}) FROM ${conversationEvents} WHERE ${conversationEvents.conversationId} = ${id} AND ${conversationEvents.type} = 'turn_end')`;
const pendingQuestions = (id: SQL) =>
  sql<number>`(SELECT count(*) FROM ${questions} WHERE ${questions.conversationId} = ${id} AND ${awaitingDecision()})`;

function closeIfDone(
  tx: Transaction,
  events: UnreservedEvents,
  id: string,
  turnEnd: { seq: number; createdAt: number },
  now: number,
): AutoClosed | null {
  const conversation = tx
    .select({
      kind: conversations.kind,
      closedAt: conversations.closedAt,
      runState: conversations.runState,
      projectId: conversations.projectId,
      issueId: conversations.issueId,
      backgroundTasks: conversations.backgroundTasks,
      backgroundWait: conversations.backgroundWait,
      noQuestionTurnAt: conversations.noQuestionTurnAt,
      lastTurnEnd: lastTurnEnd(sql`${id}`),
      pendingQuestions: pendingQuestions(sql`${id}`),
      queuedInstructions: sql<number>`(SELECT count(*) FROM ${queuedInstructions} WHERE ${queuedInstructions.conversationId} = ${id})`,
    })
    .from(conversations)
    .where(eq(conversations.id, id))
    .get();
  if (!conversation) return null;
  const threads = tx
    .select({
      id: conversations.id,
      runState: conversations.runState,
      stopReason: conversations.stopReason,
      reflected: sql<number>`(${conversations.recapSeq} >= coalesce(${lastTurnEnd(sql`${conversations.id}`)}, 0) OR ${conversations.recapFailedAt} >= (SELECT ${conversationEvents.createdAt} FROM ${conversationEvents} WHERE ${conversationEvents.conversationId} = ${conversations.id} AND ${conversationEvents.seq} = ${lastTurnEnd(sql`${conversations.id}`)}))`,
      pendingQuestions: pendingQuestions(sql`${conversations.id}`),
      backgroundTasks: conversations.backgroundTasks,
      backgroundWait: conversations.backgroundWait,
    })
    .from(conversations)
    .where(
      and(
        eq(conversations.parentConversationId, id),
        eq(conversations.kind, "thread"),
        isNull(conversations.closedAt),
      ),
    )
    .all();
  const judgement = judgeAutoClose({
    kind: conversation.kind,
    closed: conversation.closedAt !== null,
    lastTurn: conversation.lastTurnEnd === turnEnd.seq,
    runState: conversation.runState,
    pendingQuestions: conversation.pendingQuestions,
    queuedInstructions: conversation.queuedInstructions,
    backgroundTasks: conversation.backgroundTasks,
    backgroundWait: conversation.backgroundWait !== null,
    noQuestionTurnAt: conversation.noQuestionTurnAt,
    issues: tx
      .select({ number: issues.number, createdAt: issues.createdAt })
      .from(issues)
      .where(eq(issues.createdConversationId, id))
      .all(),
    threads: threads.map((thread) => ({
      ...thread,
      reflected: thread.reflected === 1,
      backgroundWait: thread.backgroundWait !== null,
    })),
  });
  if (judgement.recordsTurn)
    tx.update(conversations)
      .set({ noQuestionTurnAt: turnEnd.createdAt })
      .where(eq(conversations.id, id))
      .run();
  if (!judgement.closes) return null;
  tx.update(conversations)
    .set({ closedAt: now })
    .where(and(eq(conversations.id, id), isNull(conversations.closedAt)))
    .run();
  const recorded = events.appendUnreserved(
    id,
    { type: "auto_closed", payload: { issues: judgement.issues } },
    now,
  );
  if (!recorded) throw new Error("自動で閉じた記録を書けませんでした。");
  return {
    closedAt: now,
    seq: recorded.seq,
    runState: conversation.runState,
    projectId: conversation.projectId,
    issueId: conversation.issueId,
    threads: threads.map((thread) => thread.id),
  };
}

export function createRunnerRecapRepository(
  db: OpenedDatabase["db"],
  events: UnreservedEvents,
): RecapRepository {
  return {
    get: (id) =>
      db
        .select({
          id: conversations.id,
          path: projects.path,
          cwd: conversations.cwd,
          title: sql<string>`coalesce(${conversations.title}, '')`,
          reflectedSeq: conversations.recapSeq,
          failedAt: conversations.recapFailedAt,
        })
        .from(conversations)
        .innerJoin(projects, eq(conversations.projectId, projects.id))
        .where(eq(conversations.id, id))
        .get(),
    exists: (id) =>
      db
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.id, id))
        .get() !== undefined,
    copyTargets: () =>
      db
        .select({ id: conversations.id, path: projects.path })
        .from(conversations)
        .innerJoin(projects, eq(conversations.projectId, projects.id))
        .where(isNull(projects.removedAt))
        .orderBy(asc(conversations.id))
        .all(),
    lastTurn: (id) =>
      db
        .select({ seq: conversationEvents.seq, createdAt: conversationEvents.createdAt })
        .from(conversationEvents)
        .where(
          and(eq(conversationEvents.conversationId, id), eq(conversationEvents.type, "turn_end")),
        )
        .orderBy(desc(conversationEvents.seq))
        .get(),
    unfinished: () =>
      db.all<{ id: string; endSeq: number }>(sql`
      SELECT c.id, e.seq AS endSeq
      FROM ${conversations} c
      JOIN ${projects} p ON p.id = c.project_id
      JOIN ${conversationEvents} e ON e.conversation_id = c.id AND e.seq = (
        SELECT max(seq) FROM ${conversationEvents} WHERE conversation_id = c.id AND type = 'turn_end'
      )
      WHERE c.recap_seq < e.seq AND (c.recap_failed_at IS NULL OR c.recap_failed_at < e.created_at)
    `),
    nextTurn: (id, after) => {
      const remaining = and(
        eq(conversationEvents.conversationId, id),
        gt(conversationEvents.seq, after),
      );
      const end = db
        .select({ seq: conversationEvents.seq })
        .from(conversationEvents)
        .where(and(remaining, eq(conversationEvents.type, "turn_end")))
        .orderBy(asc(conversationEvents.seq))
        .get();
      if (!end) return undefined;
      const events = db
        .select({
          seq: conversationEvents.seq,
          type: conversationEvents.type,
          payload: conversationEvents.payload,
          createdAt: conversationEvents.createdAt,
        })
        .from(conversationEvents)
        .where(and(remaining, lte(conversationEvents.seq, end.seq)))
        .orderBy(asc(conversationEvents.seq))
        .all();
      return { startSeq: events[0]?.seq ?? end.seq, endSeq: end.seq, events };
    },
    chapters: (id) =>
      db
        .select({
          position: tocEntries.position,
          title: tocEntries.title,
          startSeq: tocEntries.startSeq,
        })
        .from(tocEntries)
        .where(eq(tocEntries.conversationId, id))
        .orderBy(asc(tocEntries.position))
        .all(),
    questions: (id) =>
      db
        .select({ id: questions.id, text: questions.text })
        .from(questions)
        .where(
          and(eq(questions.conversationId, id), eq(questions.kind, "text"), awaitingDecision()),
        )
        .orderBy(asc(questions.seq), sql`${questions}.rowid`)
        .all(),
    fail: (id, reflectedSeq, time) =>
      db
        .update(conversations)
        .set({ recapFailedAt: time })
        .where(and(eq(conversations.id, id), eq(conversations.recapSeq, reflectedSeq)))
        .run().changes === 1,
    save: (id, reflectedSeq, turn, summary, now) =>
      db.transaction(
        (tx) => {
          const advanced = tx
            .update(conversations)
            .set({ recapSeq: turn.endSeq, recapFailedAt: null })
            .where(and(eq(conversations.id, id), eq(conversations.recapSeq, reflectedSeq)))
            .run();
          if (advanced.changes !== 1) throw new Error("会話の反映位置が変わりました。");
          const last = tx
            .select()
            .from(tocEntries)
            .where(eq(tocEntries.conversationId, id))
            .orderBy(desc(tocEntries.position))
            .get();
          if (summary.title !== null && (!last || turn.startSeq > last.startSeq)) {
            tx.insert(tocEntries)
              .values({
                conversationId: id,
                position: (last?.position ?? 0) + 1,
                title: summary.title,
                startSeq: turn.startSeq,
              })
              .run();
          }
          for (const question of summary.questions)
            tx.insert(questions)
              .values({ ...question, conversationId: id, kind: "text" })
              .run();
          if (summary.answered.length) {
            tx.update(questions)
              .set({ answered: true })
              .where(
                and(
                  eq(questions.conversationId, id),
                  eq(questions.kind, "text"),
                  inArray(questions.id, summary.answered),
                ),
              )
              .run();
          }
          const turnEnd = turn.events.find(({ seq }) => seq === turn.endSeq);
          return turnEnd ? closeIfDone(tx, events, id, turnEnd, now) : null;
        },
        { behavior: "immediate" },
      ),
  };
}
