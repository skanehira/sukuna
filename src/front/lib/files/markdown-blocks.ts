import type { Range, Text } from "@codemirror/state";
import { Decoration, WidgetType } from "@codemirror/view";
import type { markdown } from "./markdown-syntax";
import { ruleLayer, type QuotedRules, type Rule } from "./markdown-table";

type SyntaxNode = ReturnType<typeof markdown.parse>["topNode"];

export type ListLevel = { mark: string; ordered: boolean; task: "open" | "done" | null };
export type BlockLine = { quotes: number; lists: ListLevel[]; marked: boolean };
export type BlockLayout = { label: string | null; indent: number; hang: number; bars: number[] };

const QUOTE_WIDTH = 1;
const QUOTE_BAR_OFFSET = 0.25;
const BULLET_WIDTH = 1.5;
const TASK_WIDTH = 1.6;
const BULLETS = ["•", "◦", "▪"];
const LINE_PAD = "var(--line-pad, 0px)";
const BAR = "linear-gradient(var(--color-line), var(--color-line))";

function markerWidth(level: ListLevel): number {
  if (level.task !== null) return TASK_WIDTH;
  if (level.ordered) return Math.max(BULLET_WIDTH, level.mark.length * 0.5 + 0.5);
  return BULLET_WIDTH;
}

function markerLabel(level: ListLevel, depth: number): string {
  if (level.task !== null) return level.task === "done" ? "☑" : "☐";
  if (level.ordered) return level.mark;
  return BULLETS[Math.min(depth, BULLETS.length - 1)];
}

export function blockLayout({ quotes, lists, marked }: BlockLine): BlockLayout {
  const indent = lists.reduce((sum, level) => sum + markerWidth(level), quotes * QUOTE_WIDTH);
  const bars = Array.from({ length: quotes }, (_, index) => index * QUOTE_WIDTH + QUOTE_BAR_OFFSET);
  const innermost = lists.at(-1);
  if (!marked || innermost === undefined) return { label: null, indent, hang: 0, bars };
  return {
    label: markerLabel(innermost, lists.length - 1),
    indent,
    hang: markerWidth(innermost),
    bars,
  };
}

class Marker extends WidgetType {
  private readonly label: string;
  private readonly width: number;

  constructor(label: string, width: number) {
    super();
    this.label = label;
    this.width = width;
  }
  eq(other: Marker): boolean {
    return other.label === this.label && other.width === this.width;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-file-marker";
    span.setAttribute("style", `width:${this.width}em`);
    span.textContent = this.label;
    return span;
  }
}

type Item = { level: ListLevel; markerLine: number; column: number };
type LineState = { quotes: number; items: Item[]; quoteEnd: number; contentStart: number | null };

function lineStyle(layout: BlockLayout, rule: Rule | undefined): string {
  const styles = [`padding-left:calc(${LINE_PAD} + ${layout.indent}em)`];
  if (layout.hang > 0) styles.push(`text-indent:-${layout.hang}em`);
  const layers = layout.bars.map((bar) => ({
    image: BAR,
    position: `calc(${LINE_PAD} + ${bar}em) 0`,
    size: "3px 100%",
  }));
  if (rule !== undefined) layers.push(ruleLayer(rule, `calc(${LINE_PAD} + ${layout.indent}em)`));
  if (layers.length > 0) {
    styles.push(
      `background-image:${layers.map((layer) => layer.image).join(",")}`,
      `background-position:${layers.map((layer) => layer.position).join(",")}`,
      `background-size:${layers.map((layer) => layer.size).join(",")}`,
      "background-repeat:no-repeat",
      "background-origin:padding-box",
    );
  }
  return styles.join(";");
}

function skipSpaces(doc: Text, from: number, to: number, limit = Number.POSITIVE_INFINITY): number {
  let position = from;
  while (
    position < to &&
    position - from < limit &&
    /[ \t]/.test(doc.sliceString(position, position + 1))
  )
    position += 1;
  return position;
}

export function blockRanges(
  doc: Text,
  tree: ReturnType<typeof markdown.parse>,
  offset: number,
  active: number,
  quotedRules: QuotedRules,
): Range<Decoration>[] {
  const states = new Map<number, LineState>();
  const state = (number: number) => {
    let found = states.get(number);
    if (found === undefined) {
      found = { quotes: 0, items: [], quoteEnd: doc.line(number).from, contentStart: null };
      states.set(number, found);
    }
    return found;
  };
  const lines = (node: SyntaxNode) => {
    const numbers: number[] = [];
    const last = doc.lineAt(node.to + offset).number;
    for (let number = doc.lineAt(node.from + offset).number; number <= last; number++)
      numbers.push(number);
    return numbers;
  };

  tree.iterate({
    enter(ref) {
      if (ref.name === "Blockquote") {
        for (const number of lines(ref.node)) state(number).quotes += 1;
      } else if (ref.name === "QuoteMark") {
        const line = state(doc.lineAt(ref.from + offset).number);
        line.quoteEnd = skipSpaces(doc, ref.to + offset, doc.lineAt(ref.to + offset).to, 1);
      } else if (ref.name === "ListItem") {
        const mark = ref.node.getChild("ListMark");
        if (mark === null) return;
        const taskMarker = ref.node.getChild("Task")?.getChild("TaskMarker") ?? null;
        const markText = doc.sliceString(mark.from + offset, mark.to + offset);
        const taskText =
          taskMarker === null
            ? null
            : doc.sliceString(taskMarker.from + offset, taskMarker.to + offset);
        const markerLine = doc.lineAt(mark.from + offset);
        const contentStart = skipSpaces(doc, (taskMarker ?? mark).to + offset, markerLine.to);
        const item: Item = {
          level: {
            mark: markText,
            ordered: ref.node.parent?.name === "OrderedList",
            task: taskText === null ? null : /x/i.test(taskText) ? "done" : "open",
          },
          markerLine: markerLine.number,
          column: contentStart - mark.from - offset,
        };
        for (const number of lines(ref.node)) state(number).items.push(item);
        state(markerLine.number).contentStart = contentStart;
      }
    },
  });

  const ranges: Range<Decoration>[] = [];
  for (const [number, line] of states) {
    if (number === active || (line.quotes === 0 && line.items.length === 0)) continue;
    const { from, to } = doc.line(number);
    const innermost = line.items.at(-1);
    const marked = innermost !== undefined && innermost.markerLine === number;
    const layout = blockLayout({
      quotes: line.quotes,
      lists: line.items.map((item) => item.level),
      marked,
    });
    const start = Math.max(from, line.quoteEnd);
    const contentStart =
      marked && line.contentStart !== null
        ? line.contentStart
        : skipSpaces(doc, start, to, innermost?.column ?? 0);
    if (contentStart > from) {
      const widget = layout.label === null ? undefined : new Marker(layout.label, layout.hang);
      ranges.push(Decoration.replace({ widget }).range(from, contentStart));
    }
    ranges.push(
      Decoration.line({
        class: line.quotes > 0 ? "cm-file-block cm-file-quote" : "cm-file-block",
        attributes: { style: lineStyle(layout, quotedRules.get(number)) },
      }).range(from),
    );
  }
  return ranges;
}

export const blockTheme = {
  ".cm-file-marker": { display: "inline-block", textIndent: "0" },
  ".cm-file-quote": { color: "var(--color-muted)" },
};
