import type { ConversationContent } from "./api";

type Range = { from: number; to: number };

function selectedText(text: string, ranges: Range[]) {
  return ranges
    .map(({ from, to }) => text.slice(from, to))
    .filter(Boolean)
    .join("\n\n");
}

type Matches = Map<number, Range[] | null>;

function recordMatch(matches: Matches, count: number, ranges: Range[] | null) {
  matches.set(count, matches.has(count) ? null : ranges);
}

function recoverRanges(text: string, original: string, known: Range[]): Range[] | null {
  const lines = text.split("\n");
  const expected = original.split("\n");
  let authored: Matches = new Map();
  let separator: Matches = new Map();
  const generated: Matches = new Map([[0, []]]);
  let from = 0;
  for (const [index, line] of lines.entries()) {
    const to = from + line.length;
    const next: Matches = new Map();
    for (const [count, ranges] of authored) {
      if (line !== expected[count]) continue;
      const prior = ranges?.at(-1);
      recordMatch(
        next,
        count + 1,
        ranges && prior ? [...ranges.slice(0, -1), { from: prior.from, to }] : null,
      );
    }
    if (index === 0 || (index >= 2 && lines[index - 1] === "")) {
      for (const [count, ranges] of generated) {
        if (count === expected.length) continue;
        const start = count ? count + 1 : 0;
        if ((count && expected[count] !== "") || expected.length - start > lines.length - index) {
          generated.delete(count);
          continue;
        }
        if (line === expected[start])
          recordMatch(next, start + 1, ranges && [...ranges, { from, to }]);
      }
    }
    if (line && known.some((range) => range.from < to && range.to > from)) {
      generated.clear();
      separator = new Map();
    } else {
      for (const [count, ranges] of separator) recordMatch(generated, count, ranges);
      separator = line === "" ? authored : new Map();
    }
    authored = next;
    from = to + 1;
  }
  if (authored.has(expected.length) && generated.has(expected.length)) return null;
  const ranges = authored.get(expected.length) ?? generated.get(expected.length);
  if (!ranges || selectedText(text, ranges) !== original) return null;
  const blanks = known.filter(({ from, to }) => from === to);
  return mergeDeliveryRanges(
    text,
    [...ranges, ...blanks].sort((a, b) => a.from - b.from),
  );
}

export function mergeDeliveryRanges(text: string, ranges: Range[]) {
  const merged: Range[] = [];
  for (const { from, to } of ranges) {
    const prior = merged.at(-1);
    if (prior && (from <= prior.to || text.slice(prior.to, from) === "\n\n")) {
      if (from === to) continue;
      if (prior.from === prior.to) prior.from = from;
      prior.to = to;
    } else merged.push({ from, to });
  }
  return merged;
}

export function deliveryRanges(
  text: string,
  original: ConversationContent | null | undefined,
  stored?: Range[],
): Range[] | null {
  const authored = original?.text ?? "";
  if (stored) {
    if (selectedText(text, stored) === authored) return stored;
    if (!stored.length || !authored) return null;
  } else if (!authored || text === authored) {
    return authored || original?.images.length
      ? [{ from: text.length - authored.length, to: text.length }]
      : [];
  }
  return recoverRanges(text, authored, stored ?? []);
}
