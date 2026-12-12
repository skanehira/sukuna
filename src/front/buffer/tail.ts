import type { LineInfo } from "./line";
import { diffLines } from "./line-diff";

export const BUFFER_LINE_SEPARATOR = "\n";

export type TailPart = "reply" | "question" | "queue" | "issue-footer";

export const TAIL_ORDER: readonly TailPart[] = ["reply", "question", "queue", "issue-footer"];

export type BufferContent = {
  replyEpoch?: number;
  replyBreaks?: readonly number[];
  confirmedReply?: { epoch: number; seq: number; received: LineInfo[]; breaks?: readonly number[] };
  committed: LineInfo[];
  tail: Record<TailPart, LineInfo[]>;
};

export type ChangeSpec = { from: number; to: number; insert: string };

export type LineRange = { from: number; to: number };

export type BufferOp = {
  content: BufferContent;
  specs: ChangeSpec[];
  rebuild: LineRange;
};

function emptyTail(): Record<TailPart, LineInfo[]> {
  return { reply: [], question: [], queue: [], "issue-footer": [] };
}

export function createContent(lines: LineInfo[]): BufferContent {
  return { committed: [...lines], tail: emptyTail() };
}

export function contentLines(content: BufferContent): LineInfo[] {
  const lines = [...content.committed];
  for (const part of TAIL_ORDER) {
    const partLines = content.tail[part];
    if (partLines.length > 0) lines.push(...partLines);
  }
  return lines;
}

export function contentText(content: BufferContent): string {
  return contentLines(content)
    .map((line) => line.text)
    .join(BUFFER_LINE_SEPARATOR);
}

function tailLineCount(content: BufferContent): number {
  return TAIL_ORDER.reduce((count, part) => count + content.tail[part].length, 0);
}

export function tailPartRange(content: BufferContent, part: TailPart): LineRange {
  let from = content.committed.length;
  for (const name of TAIL_ORDER) {
    if (name === part) return { from, to: from + content.tail[name].length };
    from += content.tail[name].length;
  }
  return { from, to: from };
}

function lineStarts(content: BufferContent): number[] {
  const starts: number[] = [];
  let offset = 0;
  for (const line of contentLines(content)) {
    starts.push(offset);
    offset += line.text.length + 1;
  }
  starts.push(Math.max(0, offset - 1));
  return starts;
}

function rangeChange(starts: number[], from: number, to: number, texts: string[]): ChangeSpec {
  const total = starts.length - 1;
  const end = starts[total];
  const fromOffset = starts[from];
  const toOffset = starts[to];
  const insert = texts.join(BUFFER_LINE_SEPARATOR);

  if (texts.length === 0) {
    if (from === to) return { from: fromOffset, to: fromOffset, insert: "" };
    if (to < total) return { from: fromOffset, to: toOffset, insert: "" };
    if (from === 0) return { from: 0, to: end, insert: "" };
    return { from: fromOffset - 1, to: end, insert: "" };
  }

  if (from === to) {
    if (from === total) {
      return {
        from: fromOffset,
        to: fromOffset,
        insert: (total > 0 ? BUFFER_LINE_SEPARATOR : "") + insert,
      };
    }
    return { from: fromOffset, to: fromOffset, insert: insert + BUFFER_LINE_SEPARATOR };
  }

  return {
    from: fromOffset,
    to: toOffset,
    insert: insert + (to < total ? BUFFER_LINE_SEPARATOR : ""),
  };
}

function lineRangeChange(
  content: BufferContent,
  from: number,
  to: number,
  newLines: LineInfo[],
): ChangeSpec {
  return rangeChange(
    lineStarts(content),
    from,
    to,
    newLines.map((line) => line.text),
  );
}

function usedSpecs(specs: ChangeSpec[]): ChangeSpec[] {
  return specs.filter((spec) => spec.from !== spec.to || spec.insert !== "");
}

export function appendLines(
  content: BufferContent,
  lines: LineInfo[],
  clearTail: readonly TailPart[] = [],
): BufferOp {
  const committed = content.committed.length;
  const tail = { ...content.tail };
  const clearedRanges: LineRange[] = [];

  for (const part of TAIL_ORDER) {
    const range = tailPartRange(content, part);
    if (clearTail.includes(part) && range.to > range.from) {
      const previous = clearedRanges.at(-1);
      if (previous !== undefined && previous.to === range.from) previous.to = range.to;
      else clearedRanges.push(range);
    }
    if (clearTail.includes(part)) tail[part] = [];
  }

  const specs: ChangeSpec[] = [];
  let mergedTo = committed;
  const firstCleared = clearedRanges.find((range) => range.from === committed);
  if (firstCleared !== undefined) mergedTo = firstCleared.to;
  specs.push(lineRangeChange(content, committed, mergedTo, lines));
  for (const range of clearedRanges) {
    if (range.from === committed) continue;
    specs.push(lineRangeChange(content, range.from, range.to, []));
  }

  const next: BufferContent = {
    ...content,
    committed: [...content.committed, ...lines],
    tail,
  };
  if (clearTail.includes("reply") && content.tail.reply.length) {
    const epoch = content.replyEpoch ?? 0;
    next.replyEpoch = epoch + 1;
    const seq = lines.find((line) => line.markdown)?.seq;
    if (seq !== undefined)
      next.confirmedReply ??= {
        epoch,
        seq,
        received: content.tail.reply,
        breaks: content.replyBreaks,
      };
    delete next.replyBreaks;
  }
  return {
    content: next,
    specs: usedSpecs(specs),
    rebuild: { from: Math.max(0, committed - 1), to: next.committed.length + tailLineCount(next) },
  };
}

export function setTailLines(
  content: BufferContent,
  part: TailPart,
  lines: LineInfo[],
  breaks?: readonly number[],
): BufferOp {
  const range = tailPartRange(content, part);
  const next: BufferContent = {
    ...content,
    tail: { ...content.tail, [part]: [...lines] },
  };
  if (part === "reply" && !lines.length && content.tail.reply.length)
    next.replyEpoch = (content.replyEpoch ?? 0) + 1;
  if (part === "reply") next.replyBreaks = breaks;
  const nextRange = tailPartRange(next, part);
  const total = next.committed.length + tailLineCount(next);
  return {
    content: next,
    specs: usedSpecs([lineRangeChange(content, range.from, range.to, lines)]),
    rebuild: { from: Math.max(0, nextRange.from - 1), to: Math.min(total, nextRange.to + 1) },
  };
}

export function replaceLines(
  content: BufferContent,
  from: number,
  to: number,
  lines: LineInfo[],
): BufferOp {
  const start = Math.max(0, Math.min(from, content.committed.length));
  const end = Math.max(start, Math.min(to, content.committed.length));
  const next: BufferContent = {
    ...content,
    committed: [...content.committed.slice(0, start), ...lines, ...content.committed.slice(end)],
  };
  const total = next.committed.length + tailLineCount(next);
  return {
    content: next,
    specs: usedSpecs([lineRangeChange(content, start, end, lines)]),
    rebuild: {
      from: Math.max(0, start - 1),
      to: Math.min(total, start + lines.length + 1),
    },
  };
}

export function replaceAllLines(content: BufferContent, lines: LineInfo[]): BufferOp {
  const next: BufferContent = { ...content, committed: [...lines] };
  const total = next.committed.length + tailLineCount(next);
  const before = content.committed.map((line) => line.text);
  const starts = lineStarts(content);
  const specs = diffLines(
    before,
    lines.map((line) => line.text),
  ).map((edit) =>
    edit.to - edit.from === 1 && edit.lines.length === 1
      ? {
          from: starts[edit.from],
          to: starts[edit.from] + before[edit.from].length,
          insert: edit.lines[0],
        }
      : rangeChange(starts, edit.from, edit.to, edit.lines),
  );
  return {
    content: next,
    specs: usedSpecs(specs),
    rebuild: { from: 0, to: total },
  };
}
