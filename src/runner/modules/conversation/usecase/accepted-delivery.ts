import {
  deliveryRanges,
  mergeDeliveryRanges,
} from "../../../../shared/conversation/delivery-ranges";
import {
  queuedStockIds,
  queuedDraftContent,
  type ConversationContent,
  type QueueDeliveryContext,
} from "../../../../shared/conversation/api";
import { joinDraftContent, queueDraftContent } from "../../../../shared/progress/draft";
import type { AcceptedInstruction, QueuedInstruction } from "../domain/conversation-store";
import type { SendInput } from "./runtime";

const emptyContent = (): ConversationContent => ({ text: "", images: [] });

export function inputContent(input: SendInput | QueuedInstruction): ConversationContent {
  return queueDraftContent({
    text: input.text,
    images: input.images,
    timeline_anchors: input.timelineAnchors,
    timeline_comments: input.timelineComments,
  });
}

export function withSuffix(input: SendInput, suffix: string): SendInput {
  return {
    ...input,
    text: [input.text, suffix].filter(Boolean).join("\n\n"),
    deliveryContext: input.deliveryContext ?? {
      original: inputContent(input),
      originalRanges: [{ from: 0, to: input.text.length }],
    },
  };
}

export function queueReceipts(queued: readonly QueuedInstruction[]) {
  return queued.flatMap((item) => [
    ...(item.deliveryContext?.receipts ?? []),
    ...(item.clientId
      ? [{ clientId: item.clientId, queuedId: item.id, createdAt: item.createdAt }]
      : []),
  ]);
}

export function deliveryQueueIds(queued: readonly QueuedInstruction[]) {
  return [
    ...new Set(
      queued.flatMap(({ id, deliveryContext }) => [id, ...(deliveryContext?.queuedIds ?? [])]),
    ),
  ];
}

function originalContent(
  queue: readonly QueuedInstruction[],
  input: SendInput,
  prefix: string,
  original?: ConversationContent,
) {
  const ranges: { from: number; to: number }[] = [];
  let raw = emptyContent();
  let unresolved = false;
  let text = prefix;
  for (const entry of [...queue, input]) {
    const separator = text && entry.text ? "\n\n" : "";
    const start = text.length + separator.length;
    text += separator + entry.text;
    const authored =
      "position" in entry
        ? queuedDraftContent({
            ...entry,
            stockItemId: entry.stockItemId ?? null,
            timeline_anchors: entry.timelineAnchors,
            timeline_comments: entry.timelineComments,
          })
        : original;
    if (authored) raw = joinDraftContent(raw, authored);
    const known =
      entry.deliveryContext?.originalRanges ??
      (!("position" in entry) && authored?.text && entry.text.endsWith(authored.text)
        ? [{ from: entry.text.length - authored.text.length, to: entry.text.length }]
        : undefined);
    const fragments = deliveryRanges(entry.text, authored, known);
    if (!fragments) {
      unresolved = true;
      continue;
    }
    for (const { from, to } of fragments) ranges.push({ from: start + from, to: start + to });
  }
  if (unresolved) return { raw, ranges: [] };
  return { raw, ranges: ranges.length ? mergeDeliveryRanges(text, ranges) : undefined };
}

export function legacyDeliveryTexts(inputs: readonly (SendInput | QueuedInstruction)[]) {
  return inputs.flatMap(
    (input) =>
      input.deliveryContext?.legacyTexts ??
      (input.timelineComments === undefined && input.text ? [input.text] : []),
  );
}

export function deferredInstruction({
  id,
  conversationId,
  createdAt,
  input,
  queue,
  prefix,
  stockIds,
  original,
}: {
  id: string;
  conversationId: string;
  createdAt: number;
  input: SendInput;
  queue: QueuedInstruction[];
  prefix?: string;
  stockIds?: readonly string[];
  original?: ConversationContent;
}): AcceptedInstruction {
  const inputs = [...queue, input];
  const combined = inputs.reduce(
    (content, entry) => joinDraftContent(content, inputContent(entry)),
    { text: prefix ?? "", images: [] } as ConversationContent,
  );
  const { raw, ranges } = originalContent(queue, input, prefix ?? "", original);
  const allStock = [
    ...new Set([...queue.flatMap((item) => [...queuedStockIds(item)]), ...(stockIds ?? [])]),
  ];
  const receipts = queueReceipts(queue);
  const queuedIds = deliveryQueueIds(queue);
  const structured = inputs.some((entry) => entry.timelineComments !== undefined);
  const context: QueueDeliveryContext = {
    ...(allStock.length ? { stockIds: allStock } : {}),
    ...(raw.text || raw.images.length ? { original: raw } : {}),
    ...(receipts.length ? { receipts } : {}),
    ...(queuedIds.length ? { queuedIds } : {}),
    ...(ranges ? { originalRanges: ranges } : {}),
    ...(structured ? { legacyTexts: legacyDeliveryTexts(inputs) } : {}),
  };
  return {
    id,
    conversationId,
    text: combined.text,
    images: combined.images,
    clientId: input.clientId ?? null,
    createdAt,
    deliveryContext: context,
    ...(combined.timeline_anchors === undefined
      ? {}
      : { timelineAnchors: combined.timeline_anchors }),
    ...(structured
      ? { timelineComments: inputs.flatMap((entry) => entry.timelineComments ?? []) }
      : {}),
  };
}
