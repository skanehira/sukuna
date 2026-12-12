import { backgroundWaitSchema } from "../../../../shared/activity/background-wait";
import { publicAnswers, sameAnswers } from "../../../../shared/conversation/answers";
import {
  readDraft,
  writeDraft,
  writeCancelledInstruction,
} from "../../../../shared/conversation/sqlite-draft";
import type Database from "better-sqlite3";
import {
  readProviderRevision,
  readProviderSwitchPreview,
} from "../../../../shared/conversation/sqlite-provider-switch";
import { readPublicConversation } from "../../../../shared/conversation/sqlite-public-conversation";
import {
  hasQuestionBefore,
  wasQuestionSuperseded,
} from "../../../../shared/conversation/sqlite-question";
import {
  readWorkspaceSwitchReceipt,
  writeWorkspaceSwitchReceipt,
} from "../../../../shared/conversation/sqlite-workspace-switch-receipts";
import { eventSchema } from "../../../../shared/events";
import { answersSchema } from "../../../../shared/events";
import {
  queueDeliveryContextSchema,
  type PendingAnswers,
} from "../../../../shared/conversation/api";
import type { ConversationRepository, PendingAnswerDraft } from "../domain/ports";
import {
  conversationStatusLineSchema,
  emptyConversationStatusLine,
} from "../../../../shared/status-line";
import type { QueueItem } from "../domain/message-port";
import { createMessageRetractionReads } from "./message-repository";
import { commentsFromAnchors, timelineAnchorSchema } from "../../../../shared/progress/draft";
import { timelineInputCommentSchema } from "../../../../shared/progress/schema";
export function createConversationRepository(sqlite: Database.Database): ConversationRepository {
  const secretDrafts = new Map<string, PendingAnswerDraft>();
  const discardSecretAnswersBefore = (id: string, providerRevision: number) => {
    const draft = secretDrafts.get(id);
    if (draft && draft.questionSeq < providerRevision) secretDrafts.delete(id);
  };
  const queue = (id: string): QueueItem[] =>
    (
      sqlite
        .prepare(
          "SELECT id,text,images,position,stock_item_id AS stockItemId,client_id AS clientId,created_at AS createdAt,timeline_comments AS comments,timeline_anchors AS anchors,delivery_context AS deliveryContext FROM queued_instructions WHERE conversation_id=? ORDER BY position,rowid",
        )
        .all(id) as (Omit<QueueItem, "images" | "deliveryContext"> & {
        images: string;
        comments: string | null;
        anchors: string | null;
        deliveryContext: string | null;
      })[]
    ).map(({ images, comments, anchors, deliveryContext, ...row }) => ({
      ...row,
      images: JSON.parse(images) as string[],
      ...(deliveryContext === null
        ? {}
        : {
            deliveryContext: queueDeliveryContextSchema.parse(JSON.parse(deliveryContext)),
          }),
      ...(anchors === null
        ? {}
        : { timeline_anchors: timelineAnchorSchema.array().parse(JSON.parse(anchors)) }),
      ...(comments === null
        ? {}
        : { timeline_comments: timelineInputCommentSchema.array().parse(JSON.parse(comments)) }),
    }));
  const events: ConversationRepository["events"] = (id, after = 0, limit = 2001) =>
    (
      sqlite
        .prepare(
          "SELECT seq,type,payload,sdk_uuid AS sdkUuid,created_at AS createdAt FROM conversation_events WHERE conversation_id=? AND seq>? ORDER BY seq LIMIT ?",
        )
        .all(id, after, limit) as {
        seq: number;
        type: string;
        payload: string;
        sdkUuid: string | null;
        createdAt: number;
      }[]
    ).map((row) => ({
      ...eventSchema.parse({
        type: row.type,
        payload: JSON.parse(row.payload),
        sdkUuid: row.sdkUuid,
      }),
      conversationId: id,
      seq: row.seq,
      createdAt: row.createdAt,
    }));
  return {
    ...createMessageRetractionReads(sqlite),
    transaction: (operation) => sqlite.transaction(operation).immediate(),
    project: (id) =>
      (sqlite.prepare("SELECT id,path FROM projects WHERE id=? AND removed_at IS NULL").get(id) as
        | { id: string; path: string }
        | undefined) ?? null,
    readSnapshot: (operation) => sqlite.transaction(operation).deferred(),
    conversation: (id) => readPublicConversation(sqlite, id),
    providerSwitchPreview: (id, lastSeq) => readProviderSwitchPreview(sqlite, id, lastSeq),
    workspaceSwitchReceipt: (attempt, now) => readWorkspaceSwitchReceipt(sqlite, attempt, now),
    cancelWorkspaceSwitch: (id, attempt, now) =>
      writeWorkspaceSwitchReceipt(sqlite, attempt, { conversationId: id, conversation: null }, now),
    draft: (id) => readDraft(sqlite, id),
    writeDraft: (id, draft) => writeDraft(sqlite, id, draft),
    recordCancelledInstruction: (id, item, addition) =>
      writeCancelledInstruction(sqlite, id, item, addition),
    queue,
    editQueue: (id, itemId, input, context) => {
      const anchors = input.timeline_anchors;
      const images = JSON.stringify(input.images);
      const delivery = context ? JSON.stringify(context) : null;
      const result =
        anchors === undefined
          ? sqlite
              .prepare(
                "UPDATE queued_instructions SET text=?,images=?,timeline_anchors=CASE WHEN text=? THEN timeline_anchors ELSE NULL END,delivery_context=COALESCE(?,delivery_context) WHERE conversation_id=? AND id=?",
              )
              .run(input.text, images, input.text, delivery, id, itemId)
          : sqlite
              .prepare(
                "UPDATE queued_instructions SET text=?,images=?,timeline_anchors=?,timeline_comments=?,delivery_context=COALESCE(?,delivery_context) WHERE conversation_id=? AND id=?",
              )
              .run(
                input.text,
                images,
                JSON.stringify(anchors),
                JSON.stringify(commentsFromAnchors(input.text, anchors)),
                delivery,
                id,
                itemId,
              );
      return result.changes ? (queue(id).find((item) => item.id === itemId) ?? null) : null;
    },
    removeQueue: (id, itemId) => {
      const item = queue(id).find((entry) => entry.id === itemId);
      if (!item) return null;
      sqlite
        .prepare("DELETE FROM queued_instructions WHERE conversation_id=? AND id=?")
        .run(id, itemId);
      return item;
    },
    returnStock: (id) => {
      sqlite
        .prepare(
          "UPDATE stock_items SET state='stocked',sent_at=NULL,sent_seq=NULL WHERE id=? AND state='sent' AND sent_seq IS NULL",
        )
        .run(id);
    },
    events,
    latestPermissionRequest: (id) => {
      const row = sqlite
        .prepare(
          "SELECT seq,payload FROM conversation_events WHERE conversation_id=? AND type='permission_request' ORDER BY seq DESC LIMIT 1",
        )
        .get(id) as { seq: number; payload: string } | undefined;
      if (!row) return null;
      const event = eventSchema.parse({
        type: "permission_request",
        payload: JSON.parse(row.payload),
      });
      return event.type === "permission_request" ? { seq: row.seq, payload: event.payload } : null;
    },
    unansweredQuestion: (id) => {
      const row = sqlite
        .prepare(
          "SELECT MAX(seq) AS seq FROM questions WHERE conversation_id=? AND kind='choice' AND answered=0",
        )
        .get(id) as { seq: number | null };
      if (row.seq === null || wasQuestionSuperseded(sqlite, id, row.seq)) return null;
      const event = events(id, row.seq - 1, 1)[0];
      return event?.type === "question" ? event : null;
    },
    hasQuestionBefore: (id, beforeSeq) => hasQuestionBefore(sqlite, id, beforeSeq),
    backgroundWait: (id) => {
      const row = sqlite
        .prepare("SELECT background_wait AS wait FROM conversations WHERE id=?")
        .get(id) as { wait: string | null } | undefined;
      return row?.wait ? backgroundWaitSchema.parse(JSON.parse(row.wait)) : null;
    },
    pendingAnswers: (id) => {
      const row = sqlite
        .prepare(
          "SELECT question_seq AS questionSeq,answers,revision FROM pending_answers WHERE conversation_id=? ORDER BY question_seq DESC LIMIT 1",
        )
        .get(id) as { questionSeq: number; answers: string; revision: number } | undefined;
      if (!row || wasQuestionSuperseded(sqlite, id, row.questionSeq)) {
        secretDrafts.delete(id);
        return null;
      }
      const secrets = secretDrafts.get(id);
      return {
        questionSeq: row.questionSeq,
        revision: row.revision,
        answers: {
          ...answersSchema.parse(JSON.parse(row.answers)),
          ...(secrets?.questionSeq === row.questionSeq && secrets.revision === row.revision
            ? secrets.answers
            : {}),
        },
      };
    },
    statusLine: (id) => {
      const row = sqlite
        .prepare(
          "SELECT status_line AS value, session_id AS sessionId FROM conversations WHERE id=?",
        )
        .get(id) as { value: string | null; sessionId: string | null } | undefined;
      const parsed = row?.value
        ? conversationStatusLineSchema.safeParse(JSON.parse(row.value))
        : undefined;
      return {
        ...(parsed?.success ? parsed.data : emptyConversationStatusLine),
        sessionId: row?.sessionId ?? null,
      };
    },
    saveAnswers: (id, pending: PendingAnswers, now, secret) => {
      const stored = publicAnswers(pending.answers, secret);
      const current = sqlite
        .prepare(
          "SELECT answers,revision FROM pending_answers WHERE conversation_id=? AND question_seq=?",
        )
        .get(id, pending.questionSeq) as { answers: string; revision: number } | undefined;
      const secrets = secretDrafts.get(id);
      const previous =
        secrets?.questionSeq === pending.questionSeq && secrets.revision === current?.revision
          ? secrets.answers
          : undefined;
      const privateAnswers = Object.fromEntries(
        Object.entries(pending.answers).filter(([index]) => !Object.hasOwn(stored, index)),
      );
      if (
        current &&
        sameAnswers(answersSchema.parse(JSON.parse(current.answers)), stored) &&
        (!secret?.length || (previous && sameAnswers(previous, privateAnswers)))
      )
        return;
      const { revision } = sqlite
        .prepare(
          "INSERT INTO pending_answers (conversation_id,question_seq,answers,updated_at) VALUES (?,?,?,?) ON CONFLICT(conversation_id,question_seq) DO UPDATE SET answers=excluded.answers,updated_at=excluded.updated_at,revision=pending_answers.revision+1 RETURNING revision",
        )
        .get(id, pending.questionSeq, JSON.stringify(stored), now) as { revision: number };
      if (secret?.length)
        secretDrafts.set(id, {
          questionSeq: pending.questionSeq,
          revision,
          answers: privateAnswers,
        });
      else secretDrafts.delete(id);
    },
    discardSecretAnswersBefore,
    reconcileSecretAnswers: (id) => {
      const ids = id === undefined ? secretDrafts.keys() : [id];
      for (const id of ids)
        if (secretDrafts.has(id)) discardSecretAnswersBefore(id, readProviderRevision(sqlite, id));
    },
    discardSecretAnswers: (id, questionSeq) => {
      if (secretDrafts.get(id)?.questionSeq === questionSeq) secretDrafts.delete(id);
    },
    reopen: (id) => {
      const row = sqlite
        .prepare(
          "SELECT parent_conversation_id AS parent FROM conversations WHERE id=? AND kind='thread'",
        )
        .get(id) as { parent: string | null } | undefined;
      const reopened: string[] = [];
      const stageCleared: string[] = [];
      for (const target of [id, ...(row?.parent ? [row.parent] : [])]) {
        if (
          sqlite
            .prepare(
              "UPDATE conversations SET stage=NULL, stage_changed_at=NULL WHERE id=? AND closed_at IS NOT NULL AND stage IS NOT NULL AND (stage_changed_at IS NULL OR stage_changed_at <= closed_at)",
            )
            .run(target).changes
        )
          stageCleared.push(target);
        if (
          sqlite
            .prepare("UPDATE conversations SET closed_at=NULL WHERE id=? AND closed_at IS NOT NULL")
            .run(target).changes
        )
          reopened.push(target);
      }
      return { reopened, stageCleared };
    },
  };
}
