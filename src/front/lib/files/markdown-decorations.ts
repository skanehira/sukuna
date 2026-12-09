import type { Extension, Range, Text } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import {
  estimateWidth,
  relayoutTables,
  TableLayout,
  tableRanges,
  tableTheme,
  type QuotedRules,
  type TextWidth,
} from "./markdown-table";
import { blockRanges, blockTheme } from "./markdown-blocks";
import {
  CellImage,
  imageLabel,
  imageOf,
  inCell,
  markdownImageBase,
  markdownImageField,
  markdownImageTheme,
  type ImageBase,
} from "./markdown-images";
import { mermaidPreview, mermaidTheme } from "./markdown-mermaid";
import { markdown } from "./markdown-syntax";
import { markdownSpans, type InlineFormat } from "./markdown-ranges";

type MarkdownTree = ReturnType<typeof markdown.parse>;
type SyntaxNode = MarkdownTree["topNode"];
const format: Record<InlineFormat, string> = {
  strong: "cm-file-strong",
  emphasis: "cm-file-emphasis",
  "inline-code": "cm-file-inline-code",
  strike: "cm-file-strike",
  link: "cm-file-link",
};
class ImageLabel extends WidgetType {
  private readonly alt: string;

  constructor(alt: string) {
    super();
    this.alt = alt;
  }
  eq(other: ImageLabel): boolean {
    return this.alt === other.alt;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.textContent = imageLabel(this.alt);
    span.className = "cm-file-link";
    return span;
  }
}

export function markdownRanges(
  doc: Text,
  active: number,
  from: number,
  to: number,
  {
    tree = markdown.parse(doc.sliceString(from, to)),
    width = estimateWidth,
    available = Number.POSITIVE_INFINITY,
    base = null,
    imageWidth = () => null,
  }: {
    tree?: MarkdownTree;
    width?: TextWidth;
    available?: number;
    base?: ImageBase | null;
    imageWidth?: (url: string) => number | null;
  } = {},
): Range<Decoration>[] {
  const slice = (start: number, end: number) => doc.sliceString(start + from, end + from);
  const cellWidth = (node: SyntaxNode) => {
    const { url } = imageOf(node, slice, base);
    return url === null ? null : imageWidth(url);
  };
  const imageWidget = (node: SyntaxNode) => {
    const { alt, url } = imageOf(node, slice, base);
    return url !== null && inCell(node)
      ? new CellImage(url, alt, relayoutTables)
      : new ImageLabel(alt);
  };
  const quotedRules: QuotedRules = new Map();
  const ranges = markdownSpans(doc, active, from, to, tree).flatMap(
    (range): Range<Decoration>[] => {
      switch (range.kind) {
        case "hide":
          return [
            Decoration.replace({
              widget: range.image ? imageWidget(range.image) : undefined,
            }).range(range.from, range.to),
          ];
        case "mark":
          return [Decoration.mark({ class: format[range.format] }).range(range.from, range.to)];
        case "table":
          return tableRanges(
            doc,
            range.node,
            from,
            active,
            width,
            available,
            cellWidth,
            quotedRules,
          );
        case "line":
          if (range.format === "heading")
            return [
              Decoration.line({
                class: `cm-file-heading cm-file-heading-${range.level}`,
              }).range(range.at),
            ];
          if (range.format === "code")
            return [Decoration.line({ class: "cm-file-code-line" }).range(range.at)];
          if (range.quoted) quotedRules.set(range.number, { edge: "middle", width: "full" });
          return [Decoration.line({ class: "cm-file-rule" }).range(range.at)];
      }
    },
  );
  return [...blockRanges(doc, tree, from, active, quotedRules), ...ranges];
}

function decorations(view: EditorView, tree: MarkdownTree, layout: TableLayout): DecorationSet {
  const { doc, selection } = view.state;
  return Decoration.set(
    markdownRanges(doc, doc.lineAt(selection.main.head).number, 0, doc.length, {
      tree,
      width: layout.width,
      available: layout.available,
      base: view.state.facet(markdownImageBase),
      imageWidth: layout.imageWidth,
    }),
    true,
  );
}

export const markdownTheme: Extension = EditorView.theme({
  ".cm-file-heading": { fontWeight: "700", fontSize: "1.12em" },
  ".cm-file-heading-1": { fontSize: "1.4em" },
  ".cm-file-heading-2": { fontSize: "1.25em" },
  ".cm-file-strong": { fontWeight: "700" },
  ".cm-file-emphasis": { fontStyle: "italic" },
  ".cm-file-inline-code, .cm-file-code-line": {
    fontFamily: "var(--font-mono)",
    backgroundColor: "var(--color-ground)",
  },
  ".cm-file-strike": { textDecoration: "line-through" },
  ".cm-file-link": { color: "var(--color-accent)" },
  ".cm-file-rule": {
    background: "linear-gradient(var(--color-line), var(--color-line)) no-repeat 0 50% / 100% 1px",
    backgroundOrigin: "content-box",
  },
  ...tableTheme,
  ...blockTheme,
  ...mermaidTheme,
  ...markdownImageTheme,
});

export const markdownPreview: Extension = [
  ViewPlugin.fromClass(
    class {
      tree: MarkdownTree;
      layout: TableLayout;
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.tree = markdown.parse(view.state.doc.toString());
        this.layout = new TableLayout(view, "mono");
        this.decorations = decorations(view, this.tree, this.layout);
      }
      update(update: ViewUpdate) {
        if (update.docChanged) this.tree = markdown.parse(update.state.doc.toString());
        if (this.layout.changed(update) || update.docChanged || update.selectionSet) {
          this.decorations = decorations(update.view, this.tree, this.layout);
        }
      }
      destroy() {
        this.layout.destroy();
      }
    },
    { decorations: (plugin) => plugin.decorations },
  ),
  mermaidPreview,
  markdownImageField(
    (state) => [{ from: 0, to: state.doc.length }],
    (tr) => tr.docChanged,
  ),
  markdownTheme,
];
