export type HandoffMessage = { speaker: "開発者" | "AI"; text: string };

export function hasHandoffMessage(messages: Iterable<HandoffMessage>): boolean {
  const iterator = messages[Symbol.iterator]();
  try {
    return iterator.next().done !== true;
  } finally {
    iterator.return?.();
  }
}

export function capHandoff(newestFirst: Iterable<HandoffMessage>) {
  let remaining = 24_000;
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
