import type { EditorState, Range, Transaction } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { markdownRanges, markdownTheme } from "../lib/files/markdown-decorations";
import {
  hasImageSyntax,
  markdownImageBase,
  markdownImageField,
  type ImageSpan,
} from "../lib/files/markdown-images";
import { bandOf } from "./band";
import { findMermaid, mermaidField, type MermaidBlock } from "../lib/files/markdown-mermaid";
import { TableLayout } from "../lib/files/markdown-table";
import type { LineInfo } from "./line";
import { bufferField } from "./state";

function sameMessage(a: LineInfo | undefined, b: LineInfo): boolean {
  return a?.markdown === true && a.seq === b.seq;
}

function build(view: EditorView, layout: TableLayout): DecorationSet {
  const { doc, selection } = view.state;
  const lines = view.state.field(bufferField).lines;
  const active = doc.lineAt(selection.main.head).number;
  const ranges: Range<Decoration>[] = [];
  const limit = Math.min(lines.length, doc.lines);
  let done = -1;
  for (const visible of view.visibleRanges) {
    const last = Math.min(doc.lineAt(visible.to).number, limit);
    for (let index = Math.max(doc.lineAt(visible.from).number - 1, done + 1); index < last;) {
      const line = lines[index];
      if (line.markdown !== true) {
        index += 1;
        continue;
      }
      let start = index;
      while (start > 0 && sameMessage(lines[start - 1], line)) start -= 1;
      let end = index;
      while (end + 1 < limit && sameMessage(lines[end + 1], line)) end += 1;
      ranges.push(
        ...markdownRanges(doc, active, doc.line(start + 1).from, doc.line(end + 1).to, {
          width: layout.width,
          available: layout.available,
          base: view.state.facet(markdownImageBase),
          imageWidth: layout.imageWidth,
        }),
      );
      done = end;
      index = end + 1;
    }
  }
  return Decoration.set(ranges, true);
}

function messageMermaid(state: EditorState): MermaidBlock[][] {
  const { doc } = state;
  const lines = state.field(bufferField).lines;
  const limit = Math.min(lines.length, doc.lines);
  const chunks: MermaidBlock[][] = [];
  for (let index = 0; index < limit;) {
    const line = lines[index];
    let end = index;
    if (line.markdown === true) {
      while (end + 1 < limit && sameMessage(lines[end + 1], line)) end += 1;
      const blocks = findMermaid(doc, index + 1, end + 1);
      if (blocks.length > 0) chunks.push(blocks);
    }
    index = end + 1;
  }
  return chunks;
}

function messageImageSpans(state: EditorState): ImageSpan[] {
  const { doc } = state;
  const lines = state.field(bufferField).lines;
  const limit = Math.min(lines.length, doc.lines);
  const spans: ImageSpan[] = [];
  for (let index = 0; index < limit;) {
    const line = lines[index];
    let end = index;
    if (line.markdown === true) {
      while (end + 1 < limit && sameMessage(lines[end + 1], line)) end += 1;
      const from = doc.line(index + 1).from;
      const to = doc.line(end + 1).to;
      if (hasImageSyntax(doc.sliceString(from, to)))
        spans.push({ from, to, band: bandOf(lines, index) });
    }
    index = end + 1;
  }
  return spans;
}

const linesChanged = (before: EditorState, after: EditorState) =>
  before.field(bufferField).lines !== after.field(bufferField).lines;

const bufferChanged = (tr: Transaction) => tr.docChanged || linesChanged(tr.startState, tr.state);

export const messageMarkdown = [
  mermaidField(messageMermaid, bufferChanged),
  markdownImageField(messageImageSpans, bufferChanged),
  ViewPlugin.fromClass(
    class {
      layout: TableLayout;
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.layout = new TableLayout(view, "sans");
        this.decorations = build(view, this.layout);
      }
      update(update: ViewUpdate) {
        if (
          this.layout.changed(update) ||
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          linesChanged(update.startState, update.state)
        )
          this.decorations = build(update.view, this.layout);
      }
      destroy() {
        this.layout.destroy();
      }
    },
    { decorations: (plugin) => plugin.decorations },
  ),
  markdownTheme,
];
