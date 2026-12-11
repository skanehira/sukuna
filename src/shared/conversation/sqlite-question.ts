import type Database from "better-sqlite3";
import { sql, type SQL } from "drizzle-orm";
import { questions } from "../db/schema";
import { assistantResponseEventTypes, type Origin } from "../events";

const readerOrigins: Origin[] = ["developer", "interrupt", "stock", "answer_text"];

export function awaitingDecision(): SQL {
  return sql`(${questions.answered} = 0 AND (${questions.kind} <> 'text' OR NOT EXISTS (
    SELECT 1 FROM conversation_events AS reply
    WHERE reply.conversation_id = ${questions.conversationId} AND reply.seq > ${questions.seq}
      AND reply.type = 'user_message'
      AND reply.payload ->> 'origin' IN (${sql.join(
        readerOrigins.map((origin) => sql`${origin}`),
        sql`, `,
      )})
      AND NOT EXISTS (
        SELECT 1 FROM conversation_events AS retracted
        WHERE retracted.conversation_id = reply.conversation_id AND retracted.type = 'retracted'
          AND retracted.payload ->> 'seq' = reply.seq
      )
  )))`;
}

const responseTypes = assistantResponseEventTypes.map(() => "?").join(", ");

export function wasQuestionSuperseded(
  sqlite: Database.Database,
  id: string,
  questionSeq: number,
): boolean {
  const response = sqlite
    .prepare(
      `SELECT 1
       FROM conversation_events AS instruction
       WHERE instruction.conversation_id = ? AND instruction.seq > ?
         AND (instruction.type = 'provider_changed' OR (instruction.type = 'user_message'
         AND json_extract(instruction.payload, '$.origin') <> 'answer_text'
         AND (
           SELECT next.type
           FROM conversation_events AS next
           WHERE next.conversation_id = instruction.conversation_id AND next.seq > instruction.seq
             AND next.type IN (${responseTypes}, 'user_message', 'turn_end', 'stopped')
           ORDER BY next.seq
           LIMIT 1
         ) IN (${responseTypes})))
       LIMIT 1`,
    )
    .get(id, questionSeq, ...assistantResponseEventTypes, ...assistantResponseEventTypes);
  return response !== undefined;
}

export function hasQuestionBefore(
  sqlite: Database.Database,
  id: string,
  beforeSeq: number,
): boolean {
  return (
    sqlite
      .prepare(
        "SELECT 1 FROM conversation_events WHERE conversation_id=? AND seq<? AND type='question' LIMIT 1",
      )
      .get(id, beforeSeq) !== undefined
  );
}
