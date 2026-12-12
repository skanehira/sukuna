import { markdown } from "./markdown-syntax";
export type MarkdownFold = {
  key: string;
  start: number;
  heading: number;
  end: number;
  initial: boolean;
  label: string;
  column: number;
};

export type FoldEvent =
  | "open"
  | "close"
  | "redraw"
  | "leave"
  | "history"
  | "historyTarget"
  | "request"
  | "response"
  | "failure"
  | "update"
  | "replace"
  | "time"
  | "resize"
  | "hidden"
  | "delete";

export function stepFold(open: boolean, event: FoldEvent, initial: boolean): boolean | null {
  switch (event) {
    case "open":
    case "historyTarget":
      return true;
    case "close":
      return false;
    case "history":
    case "replace":
      return initial;
    case "leave":
    case "delete":
      return null;
    default:
      return open;
  }
}

export type FoldStates = ReadonlyMap<string, boolean>;
export const foldOpen = (states: FoldStates, fold: MarkdownFold) =>
  states.get(fold.key) ?? fold.initial;

export function setFold(states: FoldStates, fold: MarkdownFold, open: boolean) {
  const next = stepFold(foldOpen(states, fold), open ? "open" : "close", fold.initial);
  return new Map(states).set(fold.key, next ?? fold.initial);
}

export function retainFolds(states: FoldStates, folds: readonly MarkdownFold[]) {
  const next = new Map<string, boolean>();
  for (const fold of folds) if (states.has(fold.key)) next.set(fold.key, foldOpen(states, fold));
  return next;
}

export function foldKey(scope: string, lines: readonly string[], start: number, heading: number) {
  return JSON.stringify([scope, start, lines[start], heading, lines[heading]]);
}

function section(
  lines: readonly string[],
  start: number,
  end: number,
  scope: string,
): MarkdownFold | null {
  const tag = /^ {0,3}<details( open)?>/i.exec(lines[start]);
  if (!tag) return null;
  let heading = start;
  let candidate = lines[start].slice(tag[0].length).trimEnd();
  if (candidate && !candidate.startsWith("<")) return null;
  if (!candidate) {
    let at = start + 1;
    while (at < end && !lines[at].trim()) at++;
    if (at < end && /^ {0,3}<\/?summary\b/i.test(lines[at])) {
      heading = at;
      candidate = lines[at].trimEnd();
    }
  }
  const summary = /^ {0,3}<summary>(.*?)<\/summary>$/i.exec(candidate);
  if (candidate && (!summary || /<\/?summary\b/i.test(summary[1]))) return null;
  const label = summary?.[1].trim() ?? "";
  const column = label
    ? lines[heading].indexOf(label, lines[heading].toLowerCase().indexOf("<summary>") + 9)
    : -1;
  return {
    key: foldKey(scope, lines, start, heading),
    start,
    heading,
    end,
    column,
    label: label || "詳細",
    initial: !!tag[1],
  };
}

export function codeRows(lines: readonly string[]): Set<number> {
  const rows = new Set<number>();
  if (!lines.some((line) => /[`~]/.test(line))) return rows;
  const text = lines.join("\n").replaceAll("<", "x");
  const codeEnds = new Map<number, number>();
  let row = 0;
  let start = 0;
  const fencePattern = /^ {0,3}(`{3,}|~{3,})/;
  markdown.parse(text).iterate({
    enter(node) {
      if (node.name !== "FencedCode" && node.name !== "InlineCode") return;
      while (row < lines.length && start + lines[row].length < node.from)
        start += lines[row++].length + 1;
      if (
        node.name === "FencedCode" &&
        fencePattern.test(lines[row]) &&
        (node.node.parent?.name !== "ListItem" || node.node.getChildren("CodeMark").length < 2)
      )
        return false;
      let at = start;
      let end = row;
      while (end < lines.length && at < node.to) at += lines[end++].length + 1;
      const first = node.name === "FencedCode" ? row : row + 1;
      if (end > first) codeEnds.set(first, end);
      return false;
    },
  });
  let fence: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const codeEnd = codeEnds.get(index);
    if (!fence && codeEnd !== undefined) {
      for (let i = index; i < codeEnd; i++) rows.add(i);
      index = codeEnd - 1;
      continue;
    }
    const line = lines[index];
    const marker = fencePattern.exec(line)?.[1];
    if (fence) {
      rows.add(index);
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
    } else if (marker) {
      rows.add(index);
      fence = marker;
    }
  }
  return rows;
}

export function parseFolds(lines: readonly string[], scope = ""): MarkdownFold[] {
  const pending: number[] = [];
  const folds: MarkdownFold[] = [];
  const code = codeRows(lines);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trimEnd();
    if (code.has(index)) continue;
    if (/^ {0,3}<details(?=[\s/>]|$)/i.test(line)) pending.push(index);
    else if (/^ {0,3}<\/details>$/i.test(line)) {
      const start = pending.pop();
      if (start === undefined) continue;
      const fold = section(lines, start, index, scope);
      if (fold) folds.push(fold);
    }
  }
  return folds.sort((a, b) => a.start - b.start);
}

export type MarkdownPart = {
  first: number;
  last: number;
  parents: readonly MarkdownFold[];
  heading?: MarkdownFold;
};

export function foldParts(length: number, folds: readonly MarkdownFold[]): MarkdownPart[] {
  const parts: MarkdownPart[] = [];
  let parents: MarkdownFold[] = [];
  let first = 0;
  const prose = (last: number) => {
    if (first <= last) parts.push({ first, last, parents });
  };
  const finish = (before: number) => {
    while (parents.length && parents[parents.length - 1].end < before) {
      const end = parents[parents.length - 1].end;
      prose(end - 1);
      first = end + 1;
      parents = parents.slice(0, -1);
    }
  };
  for (const heading of folds) {
    finish(heading.start);
    prose(heading.start - 1);
    parts.push({ first: heading.start, last: heading.heading, parents, heading });
    first = heading.heading + 1;
    parents = [...parents, heading];
  }
  finish(length);
  prose(length - 1);
  return parts;
}

export function visibleParts(parts: readonly MarkdownPart[], states: FoldStates) {
  return parts.filter((part) => part.parents.every((fold) => foldOpen(states, fold)));
}

export function foldDisplay(
  lines: readonly string[],
  folds: readonly MarkdownFold[],
  states: FoldStates,
) {
  const headings = new Map<number, MarkdownFold>();
  const source = Array.from({ length: lines.length }, () => "");
  const shown = new Set<number>();
  for (const part of visibleParts(foldParts(lines.length, folds), states)) {
    if (part.heading) headings.set(part.first, part.heading);
    else
      for (let index = part.first; index <= part.last; index++) {
        source[index] = lines[index];
        shown.add(index);
      }
  }
  return { source: source.join("\n"), headings, shown };
}
