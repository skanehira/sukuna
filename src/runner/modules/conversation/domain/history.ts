import type { HandoffMessage } from "../../../../shared/conversation/provider-handoff";

export function historyExcerpt(message: HandoffMessage, offset = 0, length = 2_000) {
  const points = Array.from(message.text);
  const end = offset + length;
  return {
    ...message,
    text: points.slice(offset, end).join(""),
    ...(offset > 0 && { offset }),
    ...(end < points.length && { nextOffset: end }),
  };
}

export function searchHistory(messages: Iterable<HandoffMessage>, query: string, limit = 10) {
  const matches = [];
  for (const message of messages) {
    const index = message.text.indexOf(query);
    if (index < 0) continue;
    if (matches.length === limit) return { matches, nextBefore: matches.at(-1)!.seq };
    const offset = Math.max(0, Array.from(message.text.slice(0, index)).length - 80);
    matches.push(historyExcerpt(message, offset, 320));
  }
  return { matches };
}
