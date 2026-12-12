import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  queueDeliveryContextSchema,
  type ConversationContent,
  type ConversationQueueItem,
  type ConversationDraft,
  type QueueDeliveryContext,
} from "./api";
import { draftHandoffRanges } from "./provider-handoff";
import { queuedAnswerContext } from "./sqlite-provider-switch";
import { timelineAnchorSchema } from "../progress/draft";

export function readDraft(sqlite: Database.Database, id: string): ConversationDraft | null {
  const row = sqlite
    .prepare(
      "SELECT text,images,timeline_anchors AS anchors,updated_at AS updatedAt,updated_by AS updatedBy FROM drafts WHERE conversation_id=?",
    )
    .get(id) as
    | (Omit<ConversationDraft, "images"> & { images: string; anchors: string | null })
    | undefined;
  if (!row) return null;
  const { images, anchors, ...draft } = row;
  return {
    ...draft,
    images: JSON.parse(images) as string[],
    ...(anchors === null
      ? {}
      : { timeline_anchors: timelineAnchorSchema.array().parse(JSON.parse(anchors)) }),
  };
}

export function writeDraft(sqlite: Database.Database, id: string, draft: ConversationDraft): void {
  sqlite
    .prepare(
      "INSERT INTO drafts (conversation_id,text,images,updated_at,updated_by,timeline_anchors) VALUES (?,?,?,?,?,?) ON CONFLICT(conversation_id) DO UPDATE SET text=excluded.text,images=excluded.images,updated_at=excluded.updated_at,updated_by=excluded.updated_by,timeline_anchors=excluded.timeline_anchors",
    )
    .run(
      id,
      draft.text,
      JSON.stringify(draft.images),
      draft.updatedAt,
      draft.updatedBy,
      draft.timeline_anchors ? JSON.stringify(draft.timeline_anchors) : null,
    );
}

export const cancelledInstructionKey = (id: string) => "conversation-queue-undo:" + id;
const cancelledSchema = z.object({
  queuedId: z.string(),
  digest: z.string(),
  ranges: queueDeliveryContextSchema.shape.originalRanges,
});

function digest(text: string, images: string[]) {
  return createHash("sha256")
    .update(JSON.stringify([text, images]))
    .digest("hex");
}

export function writeCancelledInstruction(
  sqlite: Database.Database,
  id: string,
  item: ConversationQueueItem,
  addition: ConversationContent,
) {
  const context = queuedAnswerContext(sqlite, id, item);
  const receipt = {
    queuedId: item.id,
    digest: digest(addition.text, addition.images),
    ranges: draftHandoffRanges(item.text, addition.text, context),
  };
  sqlite
    .prepare(
      "INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .run(cancelledInstructionKey(id), JSON.stringify(receipt));
}

export function readCancelledInstruction(
  sqlite: Database.Database,
  id: string,
  queuedId: string | undefined,
  text: string,
  images: string[],
): QueueDeliveryContext | null | undefined {
  const row = sqlite
    .prepare("SELECT value FROM settings WHERE key=?")
    .get(cancelledInstructionKey(id)) as { value: string } | undefined;
  if (!row) return queuedId === undefined ? undefined : null;
  const receipt = cancelledSchema.parse(JSON.parse(row.value));
  if (
    (queuedId !== undefined && receipt.queuedId !== queuedId) ||
    receipt.digest !== digest(text, images)
  )
    return null;
  if (!receipt.ranges) return undefined;
  return receipt.ranges.length
    ? { handoffSource: "originalRanges", originalRanges: receipt.ranges }
    : { handoffSource: "none", originalRanges: [{ from: 0, to: text.length }] };
}

export function clearCancelledInstruction(sqlite: Database.Database, id: string) {
  sqlite.prepare("DELETE FROM settings WHERE key=?").run(cancelledInstructionKey(id));
}
