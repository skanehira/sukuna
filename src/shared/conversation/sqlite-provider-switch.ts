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

function readDirectAnswer(question: string | null, answer: string) {
  if (question === null) return null;
  const prompt = eventSchema.safeParse({ type: "question", payload: JSON.parse(question) });
  const response = eventSchema.safeParse({ type: "answer", payload: JSON.parse(answer) });
  if (!prompt.success || prompt.data.type !== "question") return null;
  if (!response.success || response.data.type !== "answer") return null;
  return formatAnswerMessage(prompt.data.payload, response.data.payload.answers);
}

export function* readHistoryMessages(
  sqlite: Database.Database,
  id: string,
  boundary = Number.MAX_SAFE_INTEGER,
  direction: "before" | "from" = "before",
): Generator<HandoffMessage> {
  const rows = sqlite
    .prepare(
      `SELECT e.seq, e.type,
         CASE WHEN e.type='answer' THEN e.payload ELSE json_extract(e.payload, '$.text') END AS body,
         CASE WHEN e.type='answer' THEN (
           SELECT q.payload FROM conversation_events AS q
           WHERE q.conversation_id=e.conversation_id AND q.type='question' AND q.seq<e.seq
             AND json_extract(q.payload, '$.request_id')=json_extract(e.payload, '$.request_id')
           ORDER BY q.seq DESC LIMIT 1
         ) END AS question
       FROM conversation_events AS e
       WHERE e.conversation_id=? AND e.seq ${direction === "before" ? "<" : ">="} ?
         AND (
           (e.type='user_message' AND json_extract(e.payload, '$.origin') IN ('developer','queued','interrupt','answer_text')
             AND NOT EXISTS (
               SELECT 1 FROM stock_items AS stock WHERE stock.conversation_id=e.conversation_id AND stock.sent_seq=e.seq
             ))
           OR (e.type='assistant_text' AND json_extract(e.payload, '$.parent_tool_use_id') IS NULL)
           OR (e.type='answer' AND json_extract(e.payload, '$.as_message')=0)
         )
         AND ((
           SELECT MAX(edge.seq) FROM conversation_events AS edge
           WHERE edge.conversation_id=e.conversation_id AND edge.seq<=e.seq
             AND edge.type IN ('user_message', 'turn_end', 'provider_changed', 'stopped', 'retracted')
         ) IN (
           SELECT json_extract(r.payload, '$.seq') FROM conversation_events AS r
           WHERE r.conversation_id=? AND r.type='retracted'
         )) IS NOT TRUE
       ORDER BY e.seq ${direction === "before" ? "DESC" : "ASC"}`,
    )
    .iterate(id, boundary, id) as Iterable<{
    seq: number;
    type: "user_message" | "assistant_text" | "answer";
    body: string;
    question: string | null;
  }>;
  for (const { seq, type, body, question } of rows) {
    const text = type === "answer" ? readDirectAnswer(question, body) : body;
    if (text) yield { seq, speaker: type === "assistant_text" ? "AI" : "開発者", text };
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
