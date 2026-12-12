import type { MarkdownFold } from "./markdown-fold";

type Source = { text: string; from: number };
type Received = Source & { breaks?: readonly number[]; folds?: readonly MarkdownFold[] };

function lineEdges(text: string, start: number, end: number) {
  return (
    Number(start === 0 || text[start - 1] === "\n") +
    Number(end === text.length || text[end] === "\n")
  );
}

function locateSpan(confirmed: string, span: string, first: number, last: number) {
  let best: number | undefined;
  let score = -1;
  for (
    let pos = confirmed.indexOf(span, first);
    pos >= 0 && pos <= last;
    pos = confirmed.indexOf(span, pos + 1)
  ) {
    const edges = lineEdges(confirmed, pos, pos + span.length);
    if (edges > score) {
      best = pos;
      score = edges;
      if (edges === 2) break;
    }
  }
  return best;
}

function matchRuns(partial: Received, confirmed: string) {
  const { text, breaks = [] } = partial;
  const offsets = new Uint32Array(text.length);
  const prefix = text.slice(0, breaks[0] ?? 0);
  const fixed = confirmed.startsWith(prefix) ? prefix.length : 0;
  for (let i = 0; i < fixed; i++) offsets[i] = i;

  const starts = [...breaks];
  if (starts[0] !== fixed) starts.unshift(fixed);
  const earliest = [fixed];
  for (let i = 1; i < starts.length; i++) {
    let cursor = earliest[i - 1];
    for (let j = starts[i - 1]; j < starts[i]; j++) {
      const at = confirmed.indexOf(text[j], cursor);
      if (at < 0) return;
      cursor = at + 1;
    }
    earliest.push(cursor);
  }

  const incomplete = [];
  let limit = confirmed.length;
  for (let i = starts.length - 1; i >= 0; i--) {
    const start = starts[i];
    const end = starts[i + 1] ?? text.length;
    const run = text.slice(start, end);
    if (!run) continue;
    if (breaks.length && start >= breaks[0]) {
      const at = confirmed.lastIndexOf(run, limit - run.length);
      if (at >= earliest[i] && at + run.length <= limit) {
        for (let j = start; j < end; j++) offsets[j] = at + j - start;
        limit = at;
        continue;
      }
    }
    incomplete.push({ start, end });
    for (let j = end - 1; j >= start; j--) {
      if (limit === 0) return;
      limit = confirmed.lastIndexOf(text[j], limit - 1);
      if (limit < earliest[i]) return;
      offsets[j] = limit;
    }
  }
  if (incomplete.length) inferOffsets(partial, confirmed, offsets, incomplete.reverse());
  return offsets;
}

function inferOffsets(
  partial: Received,
  confirmed: string,
  offsets: Uint32Array,
  incomplete: { start: number; end: number }[],
) {
  const { text } = partial;
  const rows = text.split("\n");
  const starts: number[] = [];
  let offset = 0;
  for (const row of rows) {
    starts.push(offset);
    offset += row.length + 1;
  }
  const folds = new Map(partial.folds?.map((fold) => [fold.start, fold]));
  let row = 0;
  for (const { start, end } of incomplete) {
    let first = start;
    let cursor = start ? offsets[start - 1] + 1 : 0;
    while (first < end) {
      while (row + 1 < starts.length && starts[row + 1] <= first) row++;
      const fold = first === starts[row] ? folds.get(row) : undefined;
      for (const last of fold ? [fold.end, fold.heading, row] : [row]) {
        const to = starts[last] + rows[last].length;
        if (to > end || to <= first) continue;
        const span = text.slice(first, to);
        const at = locateSpan(confirmed, span, cursor, offsets[to - 1] + 1 - span.length);
        if (at === undefined) continue;
        cursor = at;
        row = last;
        break;
      }
      const until = Math.min(starts[row + 1] ?? end, end);
      for (; first < until; first++) {
        offsets[first] = confirmed.indexOf(text[first], cursor);
        cursor = offsets[first] + 1;
      }
    }
  }
}

export function matchReceivedText(partial: Received, confirmed: Source) {
  const { text, breaks } = partial;
  const contiguous = !text || (breaks?.length === 0 && confirmed.text.startsWith(text));
  const offsets = contiguous ? undefined : matchRuns(partial, confirmed.text);
  if (!contiguous && !offsets) return;
  return (from: number, to = from) => {
    const start = from - partial.from;
    const end = to - partial.from;
    if (start < 0 || end > text.length) return;
    if (!offsets) return confirmed.from + start;
    if (start === text.length) return confirmed.from + offsets[start - 1] + 1;
    if (end > start && offsets[end - 1] - offsets[start] !== end - 1 - start) return;
    return confirmed.from + offsets[start];
  };
}
