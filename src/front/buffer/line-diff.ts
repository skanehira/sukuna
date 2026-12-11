export type LineEdit = { from: number; to: number; lines: string[] };

export const CHANGED_LINES_LIMIT = 1000;

type Hunk = { from: number; to: number; insertFrom: number; insertTo: number };

function matchedPairs(
  before: readonly string[],
  after: readonly string[],
  start: number,
  beforeEnd: number,
  afterEnd: number,
): [number, number][] | null {
  const n = beforeEnd - start;
  const m = afterEnd - start;
  if (Math.abs(n - m) > CHANGED_LINES_LIMIT) return null;
  const limit = Math.min(n + m, CHANGED_LINES_LIMIT);
  const offset = limit + 1;
  const furthest = new Int32Array(2 * limit + 3);
  const history: Int32Array[] = [];
  const same = (x: number, y: number) => before[start + x] === after[start + y];

  for (let d = 0; d <= limit; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && furthest[offset + k - 1] < furthest[offset + k + 1]);
      let x = d === 0 ? 0 : down ? furthest[offset + k + 1] : furthest[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && same(x, y)) {
        x += 1;
        y += 1;
      }
      furthest[offset + k] = x;
      if (x >= n && y >= m) return backtrack(history, d, n, m, start);
    }
    history.push(furthest.slice(offset - d, offset + d + 1));
  }
  return null;
}

function backtrack(
  history: Int32Array[],
  distance: number,
  n: number,
  m: number,
  start: number,
): [number, number][] {
  const pairs: [number, number][] = [];
  let x = n;
  let y = m;
  for (let d = distance; d > 0; d -= 1) {
    const previous = history[d - 1];
    const at = (k: number) => previous[k + d - 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const previousK = down ? k + 1 : k - 1;
    const previousX = at(previousK);
    const snakeStart = down ? previousX : previousX + 1;
    while (x > snakeStart) {
      x -= 1;
      y -= 1;
      pairs.push([start + x, start + y]);
    }
    x = previousX;
    y = previousX - previousK;
  }
  while (x > 0) {
    x -= 1;
    pairs.push([start + x, start + x]);
  }
  return pairs.reverse();
}

function hunksBetween(
  pairs: [number, number][],
  start: number,
  beforeEnd: number,
  afterEnd: number,
): Hunk[] {
  const hunks: Hunk[] = [];
  let from = start;
  let insertFrom = start;
  for (const [x, y] of [...pairs, [beforeEnd, afterEnd]]) {
    if (x > from || y > insertFrom) hunks.push({ from, to: x, insertFrom, insertTo: y });
    from = x + 1;
    insertFrom = y + 1;
  }
  return hunks;
}

function pairedEdits(hunk: Hunk, after: readonly string[]): LineEdit[] {
  const removed = hunk.to - hunk.from;
  const added = hunk.insertTo - hunk.insertFrom;
  const paired = Math.min(removed, added);
  const edits: LineEdit[] = [];
  for (let index = 0; index < paired; index += 1) {
    const line = hunk.from + index;
    edits.push({ from: line, to: line + 1, lines: [after[hunk.insertFrom + index]] });
  }
  if (removed > added) edits.push({ from: hunk.from + paired, to: hunk.to, lines: [] });
  if (added > removed) {
    edits.push({
      from: hunk.to,
      to: hunk.to,
      lines: after.slice(hunk.insertFrom + paired, hunk.insertTo),
    });
  }
  return edits;
}

export function diffLines(before: readonly string[], after: readonly string[]): LineEdit[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }

  const pairs = matchedPairs(before, after, start, beforeEnd, afterEnd);
  if (pairs === null) {
    return [{ from: start, to: beforeEnd, lines: after.slice(start, afterEnd) }];
  }
  return hunksBetween(pairs, start, beforeEnd, afterEnd).flatMap((hunk) =>
    pairedEdits(hunk, after),
  );
}
