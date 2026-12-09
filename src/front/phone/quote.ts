import type { Quote } from "../../shared/stock";
import { makeQuote, type QuoteSource } from "../lib/stock/quote";

export type QuotePoint = { line: number; col: number };
export type QuoteLines = {
  source: QuoteSource;
  texts: readonly string[];
  mode: "char" | "line";
};
export type QuoteSelection = { lines: QuoteLines; start: QuotePoint; end: QuotePoint };

export const quoteLineAttribute = "data-quote-line";

export function quoteBetween({ lines, start, end }: QuoteSelection): Quote | null {
  const last =
    end.col === 0 && end.line > start.line
      ? { line: end.line - 1, col: lines.texts[end.line - 1]?.length ?? 0 }
      : end;
  if (start.line > last.line) return null;
  if (lines.mode === "char" && start.line === last.line && start.col >= last.col) return null;
  const ranges = [];
  for (let line = start.line; line <= last.line; line++)
    ranges.push({
      line,
      from: line === start.line ? start.col : 0,
      to: line === last.line ? last.col : (lines.texts[line]?.length ?? 0),
    });
  return makeQuote(lines.source, lines.texts, { mode: lines.mode, ranges });
}

type Side = "start" | "end";

function columnOf(run: Element, side: Side, edge: Side): number {
  const col = Number(run.getAttribute("data-col"));
  const atomEnd = run.getAttribute("data-col-end");
  if (atomEnd !== null) return side === "start" ? Number(atomEnd) : col;
  return edge === "start" ? col : col + (run.textContent ?? "").length;
}

function pointIn(line: Element, node: Node, offset: number, side: Side): number | null {
  const owner = node.nodeType === node.TEXT_NODE ? node.parentElement : (node as Element);
  const run = owner?.closest("[data-col]");
  if (run && line.contains(run)) {
    if (run.hasAttribute("data-col-end")) return columnOf(run, side, side);
    if (node.nodeType === node.TEXT_NODE) return Number(run.getAttribute("data-col")) + offset;
  }
  const boundary = node.ownerDocument!.createRange();
  boundary.setStart(node, offset);
  const runs = [...line.querySelectorAll("[data-col]")];
  if (runs.length === 0) return null;
  if (side === "start") {
    const next = runs.find((item) => boundary.comparePoint(item, 0) >= 0);
    return next ? columnOf(next, side, "start") : columnOf(runs.at(-1)!, side, "end");
  }
  const previous = runs.findLast(
    (item) => boundary.comparePoint(item, item.childNodes.length) <= 0,
  );
  return previous ? columnOf(previous, side, "end") : columnOf(runs[0], side, "start");
}

function edgeOf(line: Element, side: Side): number {
  const runs = [...line.querySelectorAll("[data-col]")];
  const run = side === "start" ? runs[0] : runs.at(-1);
  return run ? columnOf(run, side, side) : 0;
}

export function selectionPoints(
  range: Range,
  root: Element,
): { start: QuotePoint; end: QuotePoint } | null {
  if (range.collapsed) return null;
  const lines = [...root.querySelectorAll(`[${quoteLineAttribute}]`)].filter((line) =>
    range.intersectsNode(line),
  );
  const first = lines[0];
  const last = lines.at(-1);
  if (!first || !last) return null;
  const point = (line: Element, side: Side): QuotePoint => {
    const [node, offset] =
      side === "start"
        ? [range.startContainer, range.startOffset]
        : [range.endContainer, range.endOffset];
    const inside = line.contains(node) ? pointIn(line, node, offset, side) : null;
    return {
      line: Number(line.getAttribute(quoteLineAttribute)),
      col: inside ?? edgeOf(line, side),
    };
  };
  return { start: point(first, "start"), end: point(last, "end") };
}
