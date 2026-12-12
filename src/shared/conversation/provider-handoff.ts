import type { QueueDeliveryContext } from "./api";

export type HandoffMessage = { seq: number; speaker: "開発者" | "AI"; text: string };
export const providerHandoffLimit = 24_000;

export function hasHandoffMessage(messages: Iterable<HandoffMessage>): boolean {
  const iterator = messages[Symbol.iterator]();
  try {
    return iterator.next().done !== true;
  } finally {
    iterator.return?.();
  }
}

export function capHandoff(newestFirst: Iterable<HandoffMessage>) {
  let remaining = providerHandoffLimit;
  const recent: (HandoffMessage & { truncated: boolean })[] = [];
  for (const message of newestFirst) {
    const points = Array.from(message.text);
    const truncated = points.length > remaining;
    recent.push({
      ...message,
      text: truncated ? points.slice(-remaining).join("") : message.text,
      truncated,
    });
    remaining -= points.length;
    if (remaining <= 0) break;
  }
  return recent.reverse();
}

export function draftHandoffRanges(text: string, draft: string, context?: QueueDeliveryContext) {
  if (context?.answerDerived || context?.handoffSource === "none") return [];
  if (!context?.handoffSource) return undefined;
  const ranges = context.originalRanges ?? [];
  const authored = ranges
    .map(({ from, to }) => text.slice(from, to))
    .filter(Boolean)
    .join("\n\n");
  if (draft === authored) return [{ from: 0, to: draft.length }];
  const offset = text.length - draft.length;
  if (
    !text.endsWith(draft) ||
    ranges.some(({ from, to }) => from < offset || to > text.length || from > to)
  )
    return [];
  return ranges.map(({ from, to }) => ({ from: from - offset, to: to - offset }));
}
