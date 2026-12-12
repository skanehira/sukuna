import type { QueueDeliveryContext } from "./api";
import { eventSchema } from "../events";
import { formatAnswerMessage } from "./answers";
import { hasHandoffMessage, type HandoffMessage } from "./provider-handoff";
import type Database from "better-sqlite3";

export function readProviderRevision(sqlite: Database.Database, id: string): number {
  const row = sqlite
    .prepare(
      "SELECT seq FROM conversation_events WHERE conversation_id=? AND type='provider_changed' ORDER BY seq DESC LIMIT 1",
    )
    .get(id) as { seq: number } | undefined;
  return row?.seq ?? 0;
}

export function hasProviderTurn(sqlite: Database.Database, id: string, revision: number): boolean {
  return (
    sqlite
      .prepare(
        `SELECT 1 FROM conversation_events AS ending
       WHERE ending.conversation_id=? AND ending.seq>? AND ending.type='turn_end'
         AND json_extract(ending.payload, '$.subtype')='success'
         AND json_extract(ending.payload, '$.input_seq') > ?
         AND NOT EXISTS (
           SELECT 1 FROM conversation_events AS retracted
           WHERE retracted.conversation_id=ending.conversation_id AND retracted.type='retracted'
             AND json_extract(retracted.payload, '$.seq')=json_extract(ending.payload, '$.input_seq')
         )
       LIMIT 1`,
      )
      .get(id, revision, revision) !== undefined
  );
}

const eligibleHistory = `
  FROM conversation_events AS e
  WHERE e.conversation_id=?
    AND e.type IN ('user_message', 'assistant_text')
    AND json_extract(e.payload, '$.text') <> ''
    AND (
      (e.type='user_message' AND json_extract(e.payload, '$.origin') IN ('developer', 'queued', 'interrupt')
        AND NOT EXISTS (
          SELECT 1 FROM stock_items AS stock WHERE stock.conversation_id=e.conversation_id AND stock.sent_seq=e.seq
        ))
      OR (e.type='assistant_text' AND json_extract(e.payload, '$.parent_tool_use_id') IS NULL)
    )
    AND NOT EXISTS (
      SELECT 1 FROM conversation_events AS r
      WHERE r.conversation_id=e.conversation_id AND r.type='retracted'
        AND json_extract(r.payload, '$.seq')=(
          SELECT MAX(edge.seq) FROM conversation_events AS edge
          WHERE edge.conversation_id=e.conversation_id AND edge.seq<=e.seq
            AND edge.type IN ('user_message', 'turn_end', 'provider_changed', 'stopped', 'retracted')
        )
    )`;

export function queuedAnswerContext(
  sqlite: Database.Database,
  id: string,
  item: {
    id: string;
    text: string;
    clientId: string | null;
    stockItemId?: string | null;
    deliveryContext?: QueueDeliveryContext;
  },
): QueueDeliveryContext | undefined {
  const context = item.deliveryContext;
  if (context?.answerDerived || context?.handoffSource === "none") return context;
  const ranges = context?.originalRanges ?? [];
  const located =
    ranges.length > 0 &&
    ranges.every(
      ({ from, to }, index) =>
        from >= (ranges[index - 1]?.to ?? 0) && from <= to && to <= item.text.length,
    );
  if (context?.handoffSource === "originalRanges")
    return located ? context : { ...context, handoffSource: "none" };
  const anonymous = !context && !item.clientId && !item.stockItemId;
  if (!anonymous && !context?.queuedIds?.length) return context;
  const answer = sqlite
    .prepare(
      `SELECT 1 FROM conversation_events
     WHERE conversation_id=? AND type='answer' AND json_extract(payload, '$.as_message')=1
       AND json_extract(payload, '$.queued_id') IN (SELECT value FROM json_each(?))
     LIMIT 1`,
    )
    .get(id, JSON.stringify([item.id, ...(context?.queuedIds ?? [])]));
  if (anonymous) {
    return answer || readLegacyQueuedAnswers(sqlite, id, Number.MAX_SAFE_INTEGER).length
      ? { answerDerived: true }
      : undefined;
  }
  return answer ? { ...context, handoffSource: located ? "originalRanges" : "none" } : context;
}

function readLegacyQueuedAnswers(
  sqlite: Database.Database,
  id: string,
  before: number,
): (string | null)[] {
  const rows = sqlite
    .prepare(
      `SELECT a.payload AS answer, (
       SELECT q.payload FROM conversation_events AS q
       WHERE q.conversation_id=a.conversation_id AND q.type='question' AND q.seq<a.seq
         AND json_extract(q.payload, '$.request_id')=json_extract(a.payload, '$.request_id')
       ORDER BY q.seq DESC LIMIT 1
     ) AS question
     FROM conversation_events AS a
     WHERE a.conversation_id=? AND a.seq<? AND a.type='answer'
       AND json_extract(a.payload, '$.as_message')=1
       AND (
         json_extract(a.payload, '$.queued_id') IN (
           SELECT q.value FROM conversation_events AS sent, json_each(sent.payload, '$.queued_ids') AS q
           WHERE sent.conversation_id=a.conversation_id AND sent.seq=?
         )
         OR (
           json_extract(a.payload, '$.queued_id') IS NULL
           AND a.seq > COALESCE((
             SELECT MAX(m.seq) FROM conversation_events AS m
             WHERE m.conversation_id=a.conversation_id AND m.type='user_message' AND m.seq<?
               AND json_array_length(m.payload, '$.queued_ids')>0
           ), 0)
           AND NOT EXISTS (
             SELECT 1 FROM conversation_events AS direct
             WHERE direct.conversation_id=a.conversation_id AND direct.seq=a.seq+1
               AND direct.type='user_message' AND json_extract(direct.payload, '$.origin')='answer_text'
           )
         )
       )
     ORDER BY a.seq`,
    )
    .all(id, before, before, before) as { answer: string; question: string | null }[];
  return rows.map(({ answer, question }) => {
    const a = eventSchema.safeParse({ type: "answer", payload: JSON.parse(answer) });
    const q =
      question && eventSchema.safeParse({ type: "question", payload: JSON.parse(question) });
    return a.success && a.data.type === "answer" && q && q.success && q.data.type === "question"
      ? formatAnswerMessage(q.data.payload, a.data.payload.answers)
      : null;
  });
}

function withoutLegacyAnswers(
  text: string,
  queue: boolean[],
  fragments: string[],
  answers: (string | null)[],
): string {
  if (answers.length === 0) return text;
  if (fragments.length !== queue.length || fragments.join("\n\n") !== text) return "";
  if (queue.filter(Boolean).length !== answers.length) return "";
  const retained = [];
  let answer = 0;
  for (const [index, part] of fragments.entries()) {
    if (queue[index]) {
      if (part !== answers[answer++]) return "";
    } else retained.push(part);
  }
  return retained.join("\n\n");
}

export function* readHistoryMessages(
  sqlite: Database.Database,
  id: string,
  boundary = Number.MAX_SAFE_INTEGER,
  direction: "before" | "from" = "before",
): Generator<HandoffMessage> {
  const rows = sqlite
    .prepare(
      `SELECT CASE WHEN e.type='user_message' THEN '開発者' ELSE 'AI' END AS speaker,
         e.seq AS seq, json_extract(e.payload, '$.text') AS text,
         json_extract(e.payload, '$.handoff_text') AS handoffText,
         json_extract(e.payload, '$.timeline_legacy_texts') AS fragments,
         (
           SELECT json_group_array(
             NOT EXISTS (
               SELECT 1 FROM json_each(e.payload, '$.client_receipts') AS receipt
               WHERE json_extract(receipt.value, '$.queued_id')=q.value
             )
             ORDER BY q.key
           )
           FROM json_each(e.payload, '$.queued_ids') AS q
         ) AS queue
       ${eligibleHistory}
       AND e.seq ${direction === "before" ? "<" : ">="} ?
       ORDER BY e.seq ${direction === "before" ? "DESC" : "ASC"}`,
    )
    .iterate(id, boundary) as Iterable<
    HandoffMessage & {
      handoffText: string | null;
      fragments: string | null;
      queue: string;
    }
  >;
  for (const row of rows) {
    const queue = row.speaker === "開発者" ? (JSON.parse(row.queue) as number[]).map(Boolean) : [];
    const text =
      row.handoffText ??
      (queue.includes(true)
        ? withoutLegacyAnswers(
            row.text,
            queue,
            row.fragments === null ? [] : (JSON.parse(row.fragments) as string[]),
            readLegacyQueuedAnswers(sqlite, id, row.seq),
          )
        : row.text);
    if (text) yield { seq: row.seq, speaker: row.speaker, text };
  }
}

export function readProviderSwitchPreview(sqlite: Database.Database, id: string, lastSeq: number) {
  const handoff = hasHandoffMessage(readHistoryMessages(sqlite, id, lastSeq + 1));
  const revision = readProviderRevision(sqlite, id);
  const unanswered = sqlite
    .prepare(
      `SELECT 1 FROM questions AS q
     WHERE q.conversation_id=? AND q.kind='choice' AND q.answered=0
     UNION ALL
     SELECT 1 FROM conversation_events AS e
     WHERE e.conversation_id=? AND e.type='permission_request' AND e.seq>?
       AND NOT EXISTS (
         SELECT 1 FROM conversation_events AS answer
         WHERE answer.conversation_id=e.conversation_id AND answer.type='permission_decision'
           AND answer.seq>e.seq AND json_extract(answer.payload, '$.request_id')=json_extract(e.payload, '$.request_id')
       )
     LIMIT 1`,
    )
    .get(id, id, revision);
  return { handoff, discardsAnswers: unanswered !== undefined };
}
