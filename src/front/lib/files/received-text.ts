import type { MarkdownFold } from "./markdown-fold";

type Source = { text: string; from: number };
type Received = Source & { breaks?: readonly number[]; folds?: readonly MarkdownFold[] };

function lineEdges(text: string, start: number, end: number) {
  return (
    Number(start === 0 || text[start - 1] === "\n") +
    Number(end === text.length || text[end] === "\n")
  );
}

function locateSpan(
  confirmed: string,
  span: string,
  first: number,
  last: number,
  preferLast: boolean,
) {
  if (!span || last < first) return;
  let best: number | undefined;
  let score = -1;
  const step = preferLast ? -1 : 1;
  for (let pos = preferLast ? last : first; pos >= first && pos <= last; pos += step) {
    pos = preferLast ? confirmed.lastIndexOf(span, pos) : confirmed.indexOf(span, pos);
    if (pos < first || pos > last) break;
    const edges = lineEdges(confirmed, pos, pos + span.length);
    if (edges > score) {
      best = pos;
      score = edges;
      if (edges === 2) break;
    }
  }
  return best;
}

function matchRuns(partial: string, confirmed: string, breaks: readonly number[]) {
  if (!confirmed.startsWith(partial.slice(0, breaks[0]))) return;
  let offset = breaks[0];
  const runs = [];
  for (const [i, start] of breaks.entries()) {
    const text = partial.slice(start, breaks[i + 1]);
    if (!text) continue;
    const first = confirmed.indexOf(text, offset);
    if (first < 0) return;
    runs.push({ start, text, first });
    offset = first + text.length;
  }
  const offsets = new Uint32Array(partial.length);
  for (let i = 0; i < breaks[0]; i++) offsets[i] = i;
  let limit = confirmed.length;
  for (const { start, text, first } of runs.reverse()) {
    const at = locateSpan(confirmed, text, first, limit - text.length, true);
    if (at === undefined) return;
    for (let i = 0; i < text.length; i++) offsets[start + i] = at + i;
    limit = at;
  }
  return offsets;
}

function inferOffsets(partial: Received, confirmed: string) {
  const { text } = partial;
  const latest = new Uint32Array(text.length);
  let offset = confirmed.length;
  for (let i = text.length - 1; i >= 0; i--) {
    if (offset === 0) return;
    offset = confirmed.lastIndexOf(text[i], offset - 1);
    if (offset < 0) return;
    latest[i] = offset;
  }
  const rows = text.split("\n");
  const starts: number[] = [];
  offset = 0;
  for (const row of rows) {
    starts.push(offset);
    offset += row.length + 1;
  }
  const folds = new Map(partial.folds?.map((fold) => [fold.start, fold]));
  const offsets = new Uint32Array(text.length);
  offset = 0;
  for (let row = 0; row < rows.length; row++) {
    const start = starts[row];
    const fold = folds.get(row);
    for (const last of fold ? [fold.end, fold.heading, row] : [row]) {
      const end = starts[last] + rows[last].length;
      const span = text.slice(start, end);
      if (!span) continue;
      const limit = latest[end - 1] + 1 - span.length;
      const at = locateSpan(confirmed, span, offset, limit, false);
      if (at === undefined) continue;
      offset = at;
      row = last;
      break;
    }
    const until = starts[row + 1] ?? text.length;
    for (let i = start; i < until; i++) {
      offsets[i] = confirmed.indexOf(text[i], offset);
      offset = offsets[i] + 1;
    }
  }
  return offsets;
}

export function matchReceivedText(partial: Received, confirmed: Source) {
  const { text, breaks } = partial;
  const contiguous = !text || (breaks?.length === 0 && confirmed.text.startsWith(text));
  const offsets = contiguous
    ? undefined
    : ((breaks?.length ? matchRuns(text, confirmed.text, breaks) : undefined) ??
      inferOffsets(partial, confirmed.text));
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
