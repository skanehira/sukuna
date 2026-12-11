import type Database from "better-sqlite3";
import { messageRetractionWindowMs } from "../../../../shared/conversation/api";
import { assistantResponseEventTypes } from "../../../../shared/events";
import { and, eq } from "drizzle-orm";
import type { OpenedDatabase } from "../../../../shared/db/open";
import { queuedInstructions } from "../../../../shared/db/schema";
import type { MessageDependencies, MessageRetractionReads } from "../domain/message-port";

export function createMessageRetractionReads(sqlite: Database.Database): MessageRetractionReads {
  const clientMatches = `EXISTS (SELECT 1 FROM json_each(event.payload, '$.client_ids') WHERE value = ?)`;
  const blockedTypes = ["provider_changed", ...assistantResponseEventTypes];
  const byReceipt = sqlite.prepare(`
    SELECT COALESCE(
      (SELECT json_extract(receipt.value, '$.received_at')
       FROM json_each(event.payload, '$.client_receipts') AS receipt
       WHERE json_extract(receipt.value, '$.client_id') = ?),
      event.created_at
    ) AS acceptedAt
    FROM conversation_events AS event
    WHERE event.conversation_id = ? AND event.seq = ? AND event.type = 'user_message'
      AND ${clientMatches}
      AND json_type(event.payload, '$.retract') = 'object'
      AND NOT EXISTS (
        SELECT 1 FROM conversation_events AS later
        WHERE later.conversation_id = event.conversation_id AND later.seq > event.seq
          AND (later.type IN (${blockedTypes.map(() => "?").join(", ")})
            OR (later.type = 'retracted' AND json_extract(later.payload, '$.seq') = event.seq))
      )
  `);
  const byClient = sqlite.prepare(`
    SELECT event.seq FROM conversation_events AS event
    WHERE event.conversation_id = ? AND event.type = 'user_message' AND ${clientMatches}
    LIMIT 2
  `);
  return {
    messageRetractable(id, clientId, seq, now) {
      const receipt = byReceipt.get(clientId, id, seq, clientId, ...blockedTypes) as
        | { acceptedAt: number }
        | undefined;
      return receipt !== undefined && now - receipt.acceptedAt <= messageRetractionWindowMs;
    },
    legacyMessageSeq(id, clientId) {
      const rows = byClient.all(id, clientId) as { seq: number }[];
      return rows.length === 1 ? rows[0]?.seq : undefined;
    },
  };
}

export function createMessageRepository({
  db,
  sqlite,
}: OpenedDatabase): MessageDependencies["repository"] {
  return {
    ...createMessageRetractionReads(sqlite),
    queueItem: (conversationId, itemId) => {
      const row = db
        .select()
        .from(queuedInstructions)
        .where(
          and(
            eq(queuedInstructions.conversationId, conversationId),
            eq(queuedInstructions.id, itemId),
          ),
        )
        .get();
      if (!row) return null;
      const {
        conversationId: _conversationId,
        timelineComments,
        timelineAnchors,
        deliveryContext,
        ...item
      } = row;
      return {
        ...item,
        ...(deliveryContext === null ? {} : { deliveryContext }),
        ...(timelineAnchors === null ? {} : { timeline_anchors: timelineAnchors }),
        ...(timelineComments === null ? {} : { timeline_comments: timelineComments }),
      };
    },
  };
}
