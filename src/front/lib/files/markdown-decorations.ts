import {
  parseFolds,
  foldParts,
  foldOpen,
  visibleParts,
  retainFolds,
  setFold,
  type MarkdownFold,
  type FoldStates,
} from "./markdown-fold";
import {
  Facet,
  StateField,
  StateEffect,
  type EditorState,
  type Transaction,
  type Extension,
  type Range,
  type Text,
} from "@codemirror/state";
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
  type ImageSpan,
} from "./markdown-images";
import { findMermaid, mermaidField, mermaidTheme } from "./markdown-mermaid";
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

export type MarkdownSource = {
  first: number;
  last: number;
  scope: string;
  band?: ImageSpan["band"];
  prefix?: number;
  partial?: number;
  seq?: number;
};
type MessageSource = {
  lines: (state: EditorState) => MarkdownSource[];
  changed: (tr: Transaction) => boolean;
};
export const messageSource = Facet.define<MessageSource>();
export const confirmReply = StateEffect.define<{
  epoch: number;
  seq: number;
  position: (from: number, to?: number) => number | undefined;
}>();
const filePreview = Facet.define<boolean>();
export const revealReply = StateEffect.define<number>();
export const changeFolds = StateEffect.define<FoldStates>();

class DefaultHeading extends WidgetType {
  readonly index: number;
  readonly open: boolean;
  constructor(index: number, open: boolean) {
    super();
    this.index = index;
    this.open = open;
  }
  eq(other: DefaultHeading) {
    return other.index === this.index && other.open === this.open;
  }
  toDOM(view: EditorView) {
    const button = view.dom.ownerDocument.createElement("button");
    button.type = "button";
    button.textContent = "詳細";
    button.dataset.mdFold = String(this.index);
    button.setAttribute("aria-expanded", String(this.open));
    return button;
  }
}

function decorateFold(
  doc: Text,
  fold: MarkdownFold,
  open: boolean,
  ranges: Range<Decoration>[],
  prefix: number,
) {
  const { start, heading, column, label, end } = fold;
  const from = doc.line(start + 1).from + prefix;
  const line = doc.line(heading + 1);
  const last = open ? line.to : doc.line(end + 1).to;
  if (column < 0)
    ranges.push(
      Decoration.replace({ widget: new DefaultHeading(heading, open) }).range(from, last),
    );
  else {
    const at = line.from + column;
    ranges.push(
      Decoration.replace({}).range(from, at),
      Decoration.mark({
        tagName: "button",
        attributes: {
          "data-md-fold": String(heading),
          "aria-expanded": String(open),
          type: "button",
        },
      }).range(at, at + label.length),
      Decoration.replace({}).range(at + label.length, last),
    );
  }
  if (open) ranges.push(Decoration.replace({}).range(doc.line(end).to, doc.line(end + 1).to));
}

function readSources(state: EditorState) {
  const { doc } = state;
  const sources: MarkdownSource[] = state.facet(filePreview).length
    ? [{ first: 0, last: doc.lines - 1, scope: JSON.stringify(state.facet(markdownImageBase)) }]
    : state.facet(messageSource).flatMap((source) => source.lines(state));
  return sources.map((source) => {
    const { first, last, prefix = 0 } = source;
    const text = doc.sliceString(doc.line(first + 1).from + prefix, doc.line(last + 1).to);
    const folds = /<details/i.test(text) ? parseFolds(text.split("\n"), source.scope) : [];
    return { ...source, text, folds };
  });
}

type Sources = ReturnType<typeof readSources>;

function foldLayout(state: EditorState, sources: Sources, states: FoldStates) {
  const { doc } = state;
  const decorations: Range<Decoration>[] = [];
  const headings = new Map<number, MarkdownFold>();
  const hidden = new Map<number, MarkdownFold>();
  const all: MarkdownFold[] = [];
  const groups = sources.map((source) => {
    const { first, last, folds, prefix = 0 } = source;
    const absolute = folds.map((fold) => ({
      ...fold,
      start: first + fold.start,
      heading: first + fold.heading,
      end: first + fold.end,
      prefix: fold.start === 0 ? prefix : 0,
      column: fold.column >= 0 && fold.heading === 0 ? fold.column + prefix : fold.column,
    }));
    all.push(...absolute);
    const parts = visibleParts(foldParts(last - first + 1, folds), states);
    const ranges = parts.flatMap((part) => {
      if (part.heading) return [];
      const from = doc.line(first + part.first + 1).from;
      const to = doc.line(first + part.last + 1).to;
      return [{ from, to }];
    });
    for (const fold of absolute) {
      if (hidden.has(fold.start)) continue;
      const open = foldOpen(states, fold);
      headings.set(fold.heading, fold);
      for (let i = fold.start; i < fold.heading; i++) hidden.set(i, fold);
      for (let i = open ? fold.end : fold.heading + 1; i <= fold.end; i++) hidden.set(i, fold);
      decorateFold(doc, fold, open, decorations, fold.prefix);
    }
    return { from: doc.line(first + 1).from, to: doc.line(last + 1).to, band: source.band, ranges };
  });
  return {
    sources,
    groups,
    all,
    headings,
    hidden,
    states,
    decorations: Decoration.set(decorations, true),
  };
}

function confirmedFolds(tr: Transaction, previous: Sources, sources: Sources) {
  const confirmation = tr.effects.find((item) => item.is(confirmReply))?.value;
  if (!confirmation) return [];
  const partial = previous.find((source) => source.partial === confirmation.epoch);
  const confirmed = sources.find((source) => source.seq === confirmation.seq);
  if (!partial || !confirmed) return [];
  const { position } = confirmation;
  const { startState } = tr;
  const byStart = new Map(confirmed.folds.map((fold) => [fold.start, fold]));
  return partial.folds.flatMap((previous) => {
    const start = startState.doc.line(partial.first + previous.start + 1);
    const heading = startState.doc.line(partial.first + previous.heading + 1);
    const offset = position(start.from, heading.to);
    if (offset === undefined) return [];
    const first = tr.newDoc.lineAt(offset);
    const fold = byStart.get(first.number - confirmed.first - 1);
    if (
      !fold ||
      first.text !== start.text ||
      fold.heading - fold.start !== previous.heading - previous.start ||
      tr.newDoc.line(confirmed.first + fold.heading + 1).text !== heading.text
    )
      return [];
    return [{ fold, oldKey: previous.key }];
  });
}

function revealNewFolds(
  tr: Transaction,
  states: FoldStates,
  reply: number,
  previousSources: Sources,
  sources: Sources,
  carried: ReturnType<typeof confirmedFolds>,
) {
  const previous = previousSources.find((source) => source.partial !== undefined);
  const existing = new Set(previous?.folds.map((fold) => fold.key));
  for (const { fold } of carried) existing.add(fold.key);
  const ranges = tr.newSelection.ranges;
  const first = tr.newDoc.lineAt(ranges[0].from).number - 1 - reply;
  const last = ranges[ranges.length - 1];
  const end = tr.newDoc.lineAt(Math.max(last.from, last.to - 1)).number - 1 - reply;
  for (const fold of sources.find((source) => source.first === reply)?.folds ?? []) {
    if (
      fold.heading < end &&
      first < fold.end &&
      fold.heading + 1 < fold.end &&
      !existing.has(fold.key) &&
      !foldOpen(states, fold)
    )
      states = setFold(states, fold, true);
  }
  return states;
}

export const foldField = StateField.define<ReturnType<typeof foldLayout>>({
  create(state) {
    return foldLayout(state, readSources(state), new Map());
  },
  update(value, tr) {
    const changed =
      tr.docChanged ||
      tr.reconfigured ||
      tr.state.facet(messageSource).some((provider) => provider.changed(tr));
    const effect = tr.effects.find((effect) => effect.is(changeFolds));
    if (!changed && !effect) return value;
    const sources = changed ? readSources(tr.state) : value.sources;
    let states: FoldStates = effect?.value ?? value.states;
    const reply = tr.effects.find((item) => item.is(revealReply))?.value;
    const carried =
      changed && (states.size || reply !== undefined)
        ? confirmedFolds(tr, value.sources, sources)
        : [];
    if (changed && states.size) {
      for (const { fold, oldKey } of carried) {
        const previous = states.get(oldKey);
        if (previous !== undefined) states = setFold(states, fold, previous);
      }
      states = retainFolds(
        states,
        sources.flatMap((source) => source.folds),
      );
    }
    if (reply !== undefined)
      states = revealNewFolds(tr, states, reply, value.sources, sources, carried);
    return foldLayout(tr.state, sources, states);
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

function decorations(
  view: EditorView,
  layout: TableLayout,
  trees: Map<number, MarkdownTree>,
): DecorationSet {
  const { doc, selection } = view.state;
  const active = doc.lineAt(selection.main.head).number;
  const decorations: Range<Decoration>[] = [];
  for (const group of view.state.field(foldField).groups) {
    if (!view.visibleRanges.some((range) => group.from <= range.to && range.from <= group.to))
      continue;
    for (const { from, to } of group.ranges) {
      const tree = trees.get(from) ?? markdown.parse(doc.sliceString(from, to));
      trees.set(from, tree);
      decorations.push(
        ...markdownRanges(doc, active, from, to, {
          tree,
          width: layout.width,
          available: layout.available,
          base: view.state.facet(markdownImageBase),
          imageWidth: layout.imageWidth,
        }),
      );
    }
  }
  return Decoration.set(decorations, true);
}

export const markdownTheme: Extension = EditorView.theme({
  "[data-md-fold]": {
    display: "inline-block",
    width: "100%",
    textAlign: "left",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    fontWeight: "700",
    paddingBlock: "4px",
    cursor: "pointer",
    borderRadius: "4px",
  },
  "[data-md-fold]:hover": { backgroundColor: "var(--color-raised)" },
  "[data-md-fold]:focus-visible": {
    outline: "2px solid var(--color-accent)",
    outlineOffset: "-2px",
  },
  "[data-md-fold]::before": { content: "'▸'", color: "var(--color-accent)", marginRight: "8px" },
  '[data-md-fold][aria-expanded="true"]::before': { content: "'▾'" },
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

const layoutChanged = (tr: Transaction) =>
  tr.startState.field(foldField) !== tr.state.field(foldField);
export const markdownDisplay: Extension = [
  foldField,
  ViewPlugin.fromClass(
    class {
      layout: TableLayout;
      trees = new Map<number, MarkdownTree>();
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.layout = new TableLayout(view, view.state.facet(filePreview).length ? "mono" : "sans");
        this.decorations = decorations(view, this.layout, this.trees);
      }
      update(update: ViewUpdate) {
        const changed = update.startState.field(foldField) !== update.state.field(foldField);
        if (changed) this.trees.clear();
        if (
          this.layout.changed(update) ||
          changed ||
          update.selectionSet ||
          update.viewportChanged
        ) {
          this.decorations = decorations(update.view, this.layout, this.trees);
        }
      }
      destroy() {
        this.layout.destroy();
      }
    },
    { decorations: (plugin) => plugin.decorations },
  ),
  mermaidField(
    (state) =>
      state
        .field(foldField)
        .groups.map((group) =>
          group.ranges.flatMap(({ from, to }) =>
            findMermaid(state.doc, state.doc.lineAt(from).number, state.doc.lineAt(to).number),
          ),
        ),
    layoutChanged,
  ),
  markdownImageField((state) => state.field(foldField).groups, layoutChanged),
  markdownTheme,
];
export const markdownPreview: Extension = [filePreview.of(true), markdownDisplay];
