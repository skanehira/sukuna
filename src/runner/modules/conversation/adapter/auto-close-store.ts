import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { OpenedDatabase } from "../../../../shared/db/open";
import { conversations, issues, queuedInstructions, questions } from "../../../../shared/db/schema";
import type { ConversationEvent, StoredEvent } from "../../../../shared/events";
import { awaitingDecision } from "../../../../shared/conversation/sqlite-question";
import { judgeAutoClose, type AutoCloseStore } from "../domain/auto-close";

export type UnreservedEvents = {
  appendUnreserved(id: string, event: ConversationEvent, now: number): StoredEvent | null;
};

const pendingQuestions = (id: SQL) =>
  sql<number>`(SELECT count(*) FROM ${questions} WHERE ${questions.conversationId} = ${id} AND ${awaitingDecision()})`;

export function createAutoCloseStore(
  db: OpenedDatabase["db"],
  events: UnreservedEvents,
): AutoCloseStore {
  return {
    closeIfDone(id, turnEndAt, now) {
      const conversation = db
        .select({
          kind: conversations.kind,
          closedAt: conversations.closedAt,
          runState: conversations.runState,
          projectId: conversations.projectId,
          issueId: conversations.issueId,
          backgroundTasks: conversations.backgroundTasks,
          backgroundWait: conversations.backgroundWait,
          noQuestionTurnAt: conversations.noQuestionTurnAt,
          pendingQuestions: pendingQuestions(sql`${id}`),
          queuedInstructions: sql<number>`(SELECT count(*) FROM ${queuedInstructions} WHERE ${queuedInstructions.conversationId} = ${id})`,
        })
        .from(conversations)
        .where(eq(conversations.id, id))
        .get();
      if (!conversation) return null;
      const threads = db
        .select({
          id: conversations.id,
          runState: conversations.runState,
          stopReason: conversations.stopReason,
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
        runState: conversation.runState,
        pendingQuestions: conversation.pendingQuestions,
        queuedInstructions: conversation.queuedInstructions,
        backgroundTasks: conversation.backgroundTasks,
        backgroundWait: conversation.backgroundWait !== null,
        noQuestionTurnAt: conversation.noQuestionTurnAt,
        issues: db
          .select({ number: issues.number, createdAt: issues.createdAt })
          .from(issues)
          .where(eq(issues.createdConversationId, id))
          .all(),
        threads: threads.map((thread) => ({
          ...thread,
          backgroundWait: thread.backgroundWait !== null,
        })),
      });
      if (judgement.recordsTurn)
        db.update(conversations)
          .set({ noQuestionTurnAt: turnEndAt })
          .where(eq(conversations.id, id))
          .run();
      if (!judgement.closes) return null;
      db.update(conversations)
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
    },
  };
}
