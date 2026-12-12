import type { LineInfo } from "../buffer/line";
import { menuRun } from "../buffer/menu";
import { canPlaceCursor } from "../buffer/no-cursor";

function sameBlock(left: LineInfo | undefined, right: LineInfo | undefined): boolean {
  return (
    left?.markdown === true &&
    right?.markdown === true &&
    left.seq === right.seq &&
    left.id === right.id
  );
}

export function unitStart(lines: readonly LineInfo[], index: number): number {
  let start = Math.max(0, Math.min(index, lines.length - 1));
  while (start > 0 && sameBlock(lines[start - 1], lines[start])) start -= 1;
  return start;
}

export function unitEnd(lines: readonly LineInfo[], start: number): number {
  let end = start + 1;
  while (end < lines.length && sameBlock(lines[end - 1], lines[end])) end += 1;
  return end;
}

export function unitStarts(lines: readonly LineInfo[]): number[] {
  const starts: number[] = [];
  for (let index = 0; index < lines.length; index = unitEnd(lines, index)) starts.push(index);
  return starts;
}

function placeable(lines: readonly LineInfo[], start: number): boolean {
  if (lines[start]?.hiddenBy !== undefined) return false;
  if (!lines[start]?.markdown) return lines[start] !== undefined && canPlaceCursor(lines[start]);
  const end = unitEnd(lines, start);
  for (let index = start; index < end; index += 1) if (canPlaceCursor(lines[index])) return true;
  return false;
}

function placeableStarts(lines: readonly LineInfo[]): number[] {
  return unitStarts(lines).filter((start) => placeable(lines, start));
}

export function canPlace(lines: readonly LineInfo[], index: number): boolean {
  return placeable(lines, unitStart(lines, index));
}

export function settleLine(lines: readonly LineInfo[], previous: number, next: number): number {
  const starts = placeableStarts(lines);
  if (starts.length === 0) return 0;
  const target = unitStart(lines, lines[next]?.hiddenBy ?? next);
  if (starts.includes(target)) return target;
  const forward = next >= previous;
  const ahead = forward
    ? starts.find((start) => start > target)
    : [...starts].reverse().find((start) => start < target);
  if (ahead !== undefined) return ahead;
  return forward ? starts[starts.length - 1] : starts[0];
}

function runStart(lines: readonly LineInfo[], index: number): number {
  return menuRun(lines, index)?.start ?? index;
}

export function stepLines(lines: readonly LineInfo[], cursor: number, count: number): number {
  const starts = placeableStarts(lines).filter((start) => runStart(lines, start) === start);
  if (starts.length === 0) return 0;
  const current = runStart(lines, unitStart(lines, cursor));
  let at = starts.indexOf(current);
  if (at < 0) at = Math.max(0, starts.findIndex((start) => start > current) - (count < 0 ? 1 : 0));
  return starts[Math.min(starts.length - 1, Math.max(0, at + count))];
}

export function edgeLine(lines: readonly LineInfo[], end: "first" | "last"): number {
  const starts = placeableStarts(lines);
  if (starts.length === 0) return 0;
  return end === "first" ? starts[0] : starts[starts.length - 1];
}

export function gotoLine(lines: readonly LineInfo[], cursor: number, number: number): number {
  const target = Math.max(0, Math.min(number - 1, lines.length - 1));
  return settleLine(lines, cursor, target);
}

export function offsetLine(lines: readonly LineInfo[], cursor: number, offset: number): number {
  const shown = unitStarts(lines).filter(
    (index) => lines[index].hiddenBy === undefined && runStart(lines, index) === index,
  );
  const at = shown.indexOf(runStart(lines, unitStart(lines, cursor)));
  const target = shown[Math.max(0, Math.min(at + offset, shown.length - 1))] ?? 0;
  const settled = settleLine(lines, cursor, target);
  const run = menuRun(lines, settled);
  if (!run) return settled;
  return cursor >= run.start && cursor < run.end ? cursor : run.start;
}

export function paragraphLine(
  lines: readonly LineInfo[],
  cursor: number,
  direction: 1 | -1,
): number {
  const isHead = (line: LineInfo) => line.kind === "heading" || line.kind === "section";
  for (let index = cursor + direction; index >= 0 && index < lines.length; index += direction) {
    if (!isHead(lines[index])) continue;
    if (canPlace(lines, index)) return unitStart(lines, index);
    const below = placeableStarts(lines).find((start) => start > index);
    if (below !== undefined && (direction === 1 || below < cursor)) return below;
  }
  return cursor;
}

export function matchesQuery(text: string, query: string): boolean {
  if (query === "") return false;
  return query === query.toLowerCase() ? text.toLowerCase().includes(query) : text.includes(query);
}

export function searchLine(
  texts: readonly string[],
  from: number,
  query: string,
  direction: 1 | -1,
): { index: number; wrapped: boolean } | null {
  for (let offset = 1; offset <= texts.length; offset += 1) {
    const raw = from + direction * offset;
    const index = ((raw % texts.length) + texts.length) % texts.length;
    if (matchesQuery(texts[index], query))
      return { index, wrapped: direction === 1 ? index <= from : index >= from };
  }
  return null;
}
