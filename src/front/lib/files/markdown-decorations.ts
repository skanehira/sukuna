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
  inQuote,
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

type MarkdownTree = ReturnType<typeof markdown.parse>;
type SyntaxNode = MarkdownTree["topNode"];
const format: Record<string, string> = {
  StrongEmphasis: "cm-file-strong",
  Emphasis: "cm-file-emphasis",
  InlineCode: "cm-file-inline-code",
  Strikethrough: "cm-file-strike",
};
const linkClass = "cm-file-link";
const linkParents = new Set(["Link", "Image", "Autolink", "LinkReference"]);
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
  const ranges: Range<Decoration>[] = [];
  const slice = (start: number, end: number) => doc.sliceString(start + from, end + from);
  const cellWidth = (node: SyntaxNode) => {
    const { url } = imageOf(node, slice, base);
    return url === null ? null : imageWidth(url);
  };
  const hide = (from: number, to: number, widget?: WidgetType) => {
    for (let number = doc.lineAt(from).number; number <= doc.lineAt(to).number; number++) {
      const line = doc.line(number);
      const start = Math.max(line.from, from);
      const end = Math.min(line.to, to);
      if (number !== active && start < end) {
        ranges.push(Decoration.replace({ widget }).range(start, end));
        widget = undefined;
      }
    }
  };
  const mark = (from: number, to: number, className: string) => {
    if (from < to) ranges.push(Decoration.mark({ class: className }).range(from, to));
  };

  const offset = from;
  const quotedRules: QuotedRules = new Map();
  tree.iterate({
    enter(ref) {
      const name = ref.name;
      const from = ref.from + offset;
      const to = ref.to + offset;
      if (name === "HTMLBlock" || name === "HTMLTag") return false;
      if (name === "Table")
        ranges.push(
          ...tableRanges(doc, ref.node, offset, active, width, available, cellWidth, quotedRules),
        );
      if (/^(ATX|Setext)Heading[1-6]$/.test(name)) {
        ranges.push(
          Decoration.line({ class: `cm-file-heading cm-file-heading-${name.at(-1)}` }).range(
            doc.lineAt(from).from,
          ),
        );
      } else if (name === "HeaderMark") {
        const line = doc.lineAt(from);
        const space = /^[ \t]*/.exec(doc.sliceString(to, line.to))?.[0].length ?? 0;
        hide(from, to + space);
      } else if (name === "Autolink") {
        for (const marker of ref.node.getChildren("LinkMark"))
          hide(marker.from + offset, marker.to + offset);
        const url = ref.node.getChild("URL");
        if (url) mark(url.from + offset, url.to + offset, linkClass);
        return false;
      } else if (name === "URL") {
        if (!linkParents.has(ref.node.parent?.name ?? "")) mark(from, to, linkClass);
      } else if (name === "Link" || name === "Image") {
        const [opening, closing] = ref.node
          .getChildren("LinkMark")
          .map((marker) => ({ from: marker.from + offset, to: marker.to + offset }));
        if (opening && closing) {
          if (name === "Image") {
            const { alt, url } = imageOf(ref.node, slice, base);
            hide(
              from,
              to,
              url !== null && inCell(ref.node)
                ? new CellImage(url, alt, relayoutTables)
                : new ImageLabel(alt),
            );
            return false;
          }
          hide(from, opening.to);
          hide(closing.from, to);
          mark(opening.to, closing.from, linkClass);
        }
      } else if (name === "HorizontalRule") {
        const line = doc.lineAt(from);
        if (line.number !== active) {
          ranges.push(Decoration.line({ class: "cm-file-rule" }).range(line.from));
          if (inQuote(ref.node)) quotedRules.set(line.number, { edge: "middle", width: "full" });
        }
        hide(from, to);
      } else if (name === "Escape") {
        hide(from, from + 1);
      } else if (["EmphasisMark", "StrikethroughMark", "CodeMark", "CodeInfo"].includes(name)) {
        hide(from, to);
      } else if (name === "CodeText") {
        for (let number = doc.lineAt(from).number; number <= doc.lineAt(to).number; number++) {
          ranges.push(Decoration.line({ class: "cm-file-code-line" }).range(doc.line(number).from));
        }
      } else if (Object.hasOwn(format, name)) {
        mark(from, to, format[name]);
      }
      return undefined;
    },
  });
  return [...blockRanges(doc, tree, offset, active, quotedRules), ...ranges];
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
