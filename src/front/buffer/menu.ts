import { ChangeSet } from "@codemirror/state";
import type { LineInfo } from "./line";
import {
  BUFFER_LINE_SEPARATOR,
  contentLines,
  contentText,
  TAIL_ORDER,
  type BufferContent,
  type BufferOp,
} from "./tail";
export type MenuRun = { start: number; end: number };

function sameRun(left: LineInfo | undefined, right: LineInfo | undefined): boolean {
  return left?.kind === "menu" && right?.kind === "menu" && left.group === right.group;
}

export function menuRun(lines: readonly LineInfo[], index: number): MenuRun | null {
  if (lines[index]?.kind !== "menu") return null;
  let start = index;
  while (sameRun(lines[start - 1], lines[start])) start -= 1;
  let end = index + 1;
  while (sameRun(lines[end - 1], lines[end])) end += 1;
  return { start, end };
}

export function stepMenu(lines: readonly LineInfo[], index: number, direction: 1 | -1): number {
  const run = menuRun(lines, index);
  if (!run) return index;
  return Math.max(run.start, Math.min(run.end - 1, index + direction));
}

export function menuAt(
  lines: LineInfo[],
  number: number,
): { line: LineInfo; index: number } | null {
  return (
    lines.map((line, index) => ({ line, index })).filter(({ line }) => line.kind === "menu")[
      number - 1
    ] ?? null
  );
}
export function numberMenus(lines: LineInfo[], start = 1): LineInfo[] {
  let number = start;
  return lines.map((line) => {
    if (line.kind !== "menu") return line;
    const parts = line.cols ?? line.text.split(/ {2,}/);
    const fields = parts.length >= 3 && /^\d+$/.test(parts[0]) ? parts.slice(1) : parts;
    const cols = [String(number++), fields[0] ?? "", fields.slice(1).join("  ")];
    const text = cols.join("  ");
    return line.text === text && line.cols?.join("  ") === text ? line : { ...line, text, cols };
  });
}
export function numberMenuOperation(base: BufferContent, op: BufferOp): BufferOp {
  let number = 1;
  const numbered = (lines: LineInfo[]) => {
    const result = numberMenus(lines, number);
    number += lines.filter((line) => line.kind === "menu").length;
    return result;
  };
  const content: BufferContent = {
    ...op.content,
    committed: numbered(op.content.committed),
    tail: { reply: [], question: [], queue: [], "issue-footer": [] },
  };
  for (const part of TAIL_ORDER) content.tail[part] = numbered(op.content.tail[part]);
  const original = contentLines(op.content);
  const next = contentLines(content);
  const corrections: { from: number; to: number; insert: string }[] = [];
  let offset = 0;
  let first = next.length;
  let last = 0;
  for (let index = 0; index < original.length; index += 1) {
    if (original[index].text !== next[index].text) {
      corrections.push({
        from: offset,
        to: offset + original[index].text.length,
        insert: next[index].text,
      });
      first = Math.min(first, index);
      last = index + 1;
    }
    offset += original[index].text.length + 1;
  }
  if (corrections.length === 0) return { ...op, content };
  const changes = ChangeSet.of(op.specs, contentText(base).length, BUFFER_LINE_SEPARATOR).compose(
    ChangeSet.of(corrections, contentText(op.content).length, BUFFER_LINE_SEPARATOR),
  );
  const specs: BufferOp["specs"] = [];
  changes.iterChanges((from, to, _nextFrom, _nextTo, insert) =>
    specs.push({ from, to, insert: insert.toString() }),
  );
  return {
    content,
    specs,
    rebuild: { from: Math.min(op.rebuild.from, first), to: Math.max(op.rebuild.to, last) },
  };
}
