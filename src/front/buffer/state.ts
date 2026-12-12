import type { vimState } from "@replit/codemirror-vim";
import {
  changeFolds,
  revealReply,
  confirmReply,
  foldField,
} from "../lib/files/markdown-decorations";
import { foldOpen, setFold } from "../lib/files/markdown-fold";
import {
  Annotation,
  EditorSelection,
  EditorState,
  Facet,
  findClusterBreak,
  StateEffect,
  StateField,
  type ChangeSet,
  type Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { buildDecorations, menuState } from "./decorate";
import { menuRun } from "./menu";
import { canPlaceCursor, placeCursor } from "./no-cursor";
import { contentLines, createContent, type BufferContent, type LineRange } from "./tail";
import type { ColumnDef, LineInfo } from "./line";

export const bufferChangeAnnotation = Annotation.define<boolean>();

export type BufferView = {
  content: BufferContent;
  lines: LineInfo[];
  decorations: DecorationSet;
};

export type BufferEffectValue = { content: BufferContent; rebuild: LineRange };

export const bufferContentEffect = StateEffect.define<BufferEffectValue>();

export const bufferColumns = Facet.define<ColumnDef[], ColumnDef[]>({
  combine: (values) => values.at(-1) ?? [],
});

function rebuildLines(
  decorations: DecorationSet,
  state: EditorState,
  lines: LineInfo[],
  range: LineRange,
  columns: ColumnDef[],
): DecorationSet {
  const doc = state.doc;
  const from = Math.max(0, Math.min(range.from, lines.length));
  const to = Math.max(from, Math.min(range.to, lines.length));
  const fromPos = from >= lines.length ? doc.length : doc.line(from + 1).from;
  const toPos = to >= lines.length ? doc.length : doc.line(to + 1).from;
  return decorations.update({
    filterFrom: fromPos,
    filterTo: toPos,
    filter: (position) => position < fromPos || (to < lines.length && position >= toPos),
    add: buildDecorations(state, lines, from, to, columns),
  });
}

function menuLines(state: EditorState): number[] {
  const menu = menuState(state);
  if (menu.selected === null) return [menu.cursor];
  const selected: number[] = [];
  for (let index = menu.selected[0]; index <= menu.selected[1]; index += 1) selected.push(index);
  return [menu.cursor, ...selected];
}

function refreshMenus(
  decorations: DecorationSet,
  state: EditorState,
  lines: LineInfo[],
  indices: number[],
  columns: ColumnDef[],
): DecorationSet {
  const runs = new Map<number, number>();
  for (const index of indices) {
    const run = menuRun(lines, index);
    if (run) runs.set(run.start, run.end);
  }
  let result = decorations;
  for (const [from, to] of runs) result = rebuildLines(result, state, lines, { from, to }, columns);
  return result;
}

function selectionMoved(tr: Transaction): boolean {
  const before = tr.startState.selection.main;
  const after = tr.state.selection.main;
  return before.anchor !== after.anchor || before.head !== after.head;
}

function rebuildRange(
  view: BufferView,
  tr: Transaction,
  columns: ColumnDef[],
  value: BufferEffectValue,
): BufferView {
  const lines = contentLines(value.content);
  const decorations = rebuildLines(
    view.decorations.map(tr.changes),
    tr.state,
    lines,
    value.rebuild,
    columns,
  );
  const previous = menuLines(tr.startState).map((index) => {
    const line = tr.startState.doc.line(Math.min(index + 1, tr.startState.doc.lines));
    return tr.newDoc.lineAt(tr.changes.mapPos(line.from)).number - 1;
  });
  return {
    content: value.content,
    lines,
    decorations: refreshMenus(
      decorations,
      tr.state,
      lines,
      [...previous, ...menuLines(tr.state)],
      columns,
    ),
  };
}

export const bufferField = StateField.define<BufferView>({
  create: () => ({ content: createContent([]), lines: [], decorations: Decoration.none }),
  update(value, tr) {
    const effect = tr.effects.find((item) => item.is(bufferContentEffect));
    if (effect === undefined) {
      const decorations = value.decorations.map(tr.changes);
      return {
        content: value.content,
        lines: value.lines,
        decorations: selectionMoved(tr)
          ? refreshMenus(
              decorations,
              tr.state,
              value.lines,
              [...menuLines(tr.startState), ...menuLines(tr.state)],
              tr.state.facet(bufferColumns),
            )
          : decorations,
      };
    }
    return rebuildRange(value, tr, tr.state.facet(bufferColumns), effect.value);
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

export function initialBufferView(
  state: EditorState,
  content: BufferContent,
  columns: ColumnDef[],
): BufferView {
  const lines = contentLines(content);
  return {
    content,
    lines,
    decorations: Decoration.set(buildDecorations(state, lines, 0, lines.length, columns), true),
  };
}

export type BufferTransactionOptions = {
  locateReply?: (from: number, to?: number) => number | undefined;
  revealReply?: number;
  search?: SearchMatch;
  selection?: EditorSelection;
  scrollIntoView?: boolean;
};

export function bufferTransaction(
  changes: ChangeSet,
  content: BufferContent,
  rebuild: LineRange,
  options: BufferTransactionOptions = {},
): TransactionSpec {
  const { confirmedReply, ...rendered } = content;
  const effects: StateEffect<unknown>[] = [bufferContentEffect.of({ content: rendered, rebuild })];
  if (confirmedReply && options.locateReply)
    effects.push(
      confirmReply.of({
        epoch: confirmedReply.epoch,
        seq: confirmedReply.seq,
        position: options.locateReply,
      }),
    );
  if (options.revealReply !== undefined) effects.push(revealReply.of(options.revealReply));
  const change = bufferChangeAnnotation.of(true);
  return {
    changes,
    effects,
    annotations: options.search ? [change, originalMatch.of(options.search)] : change,
    ...(options.selection === undefined ? {} : { selection: options.selection }),
    ...(options.scrollIntoView === true ? { scrollIntoView: true } : {}),
  };
}

export const bufferChangeFilter = EditorState.changeFilter.of(
  (tr) => tr.annotation(bufferChangeAnnotation) === true,
);

function linesOf(tr: Transaction): LineInfo[] {
  const effect = tr.effects.find((item) => item.is(bufferContentEffect));
  if (effect !== undefined) return contentLines(effect.value.content);
  return tr.startState.field(bufferField).lines;
}

export const restoreFoldPosition = Annotation.define<boolean>();

export type SearchMatch = { position: number; query: RegExp };
const originalMatch = Annotation.define<SearchMatch>();
export const tagPosition = StateField.define<SearchMatch | undefined>({
  create: () => undefined,
  update(value, tr) {
    const incoming = tr.annotation(originalMatch);
    if (incoming) return incoming;
    if (!value) return;
    if (tr.annotation(restoreFoldPosition)) return value;
    if (!tr.annotation(bufferChangeAnnotation))
      return tr.selection || tr.docChanged ? undefined : value;
    const { startState, state } = tr;
    const before = startState.doc.lineAt(startState.selection.main.head);
    const after = state.doc.lineAt(state.selection.main.head);
    const oldLayout = startState.field(foldField);
    const newLayout = state.field(foldField);
    const previous =
      oldLayout.headings.get(before.number - 1) ?? oldLayout.hidden.get(before.number - 1);
    const current =
      newLayout.headings.get(after.number - 1) ?? newLayout.hidden.get(after.number - 1);
    if (!previous || !current || previous.key !== current.key) return;
    const source = startState.doc.lineAt(value.position);
    const target =
      source.number - 1 === previous.end
        ? state.doc.line(current.end + 1)
        : state.doc.line(source.number + current.heading - previous.heading);
    if (target.text === source.text)
      return { ...value, position: target.from + value.position - source.from };
  },
});

export function characterAt(text: string, offset: number) {
  if (!text || offset <= 0) return 0;
  return findClusterBreak(text, Math.min(text.length, offset + 1), false);
}

function characterSelection(tr: Transaction) {
  const { from, to, head } = tr.newSelection.main;
  const { headings } = tr.state.field(foldField);
  const boundary = (pos: number, end: boolean) => {
    const line = tr.newDoc.lineAt(pos);
    const fold = headings.get(line.number - 1);
    if (fold && fold.column < 0) return line.from;
    const start = line.from + (fold?.column ?? 0);
    const text = fold?.label ?? line.text;
    const offset = Math.min(text.length, Math.max(0, pos - start));
    if (offset === 0 || offset === text.length) return start + offset;
    return start + (end ? findClusterBreak(text, offset - 1) : characterAt(text, offset));
  };
  const first = boundary(from, false);
  const last = boundary(to, true);
  if (first === from && last === to) return tr;
  const selection =
    head === to ? EditorSelection.single(first, last) : EditorSelection.single(last, first);
  return [tr, { selection, sequential: true }];
}

export function bufferCursorFilter(
  tr: Transaction,
  vim?: vimState | null,
  searching = false,
): TransactionSpec | readonly TransactionSpec[] {
  const selection = tr.newSelection;
  if (selection.ranges.length > 1 || !selection.main.empty) {
    if (tr.selection && vim?.visualMode && !vim.visualBlock && !vim.visualLine)
      return characterSelection(tr);
    return tr;
  }
  const query =
    searching && tr.selection && !tr.docChanged ? vim?.searchState_?.getQuery() : undefined;
  const match = query ? originalMatch.of({ position: selection.main.head, query }) : undefined;
  const lines = linesOf(tr);
  const line = tr.newDoc.lineAt(selection.main.head).number - 1;
  const layout = tr.startState.field(foldField, false);
  if (
    layout &&
    layout.all.length &&
    tr.selection &&
    !tr.docChanged &&
    !tr.effects.some((effect) => effect.is(changeFolds))
  ) {
    let states = layout.states;
    const restore = tr.annotation(restoreFoldPosition);
    let target = restore ? (layout.hidden.get(line) ?? layout.headings.get(line)) : undefined;
    if (!restore)
      for (const fold of layout.all) {
        if ((fold.start <= line && line <= fold.heading) || fold.end === line) target = fold;
        else if (fold.heading < line && line < fold.end && !foldOpen(states, fold))
          states = setFold(states, fold, true);
      }
    let position = selection.main.head;
    const currentColumn = position - tr.newDoc.line(line + 1).from;
    if (
      target &&
      target.heading === line &&
      target.column >= 0 &&
      currentColumn >= target.column &&
      currentColumn < target.column + target.label.length
    ) {
      const offset = currentColumn - target.column;
      position += characterAt(target.label, offset) - offset;
      target = undefined;
    }
    if (target || position !== selection.main.head || states !== layout.states) {
      const at = target
        ? tr.newDoc.line(target.heading + 1).from + Math.max(0, target.column)
        : position;
      return [
        tr,
        {
          selection: EditorSelection.single(at),
          annotations: match,
          effects: states === layout.states ? [] : [changeFolds.of(states)],
          sequential: true,
        },
      ];
    }
  }
  const current = lines[line];
  if (current === undefined || canPlaceCursor(current)) {
    if (!tr.selection || vim?.visualMode) return tr;
    const row = tr.newDoc.line(line + 1);
    const offset = selection.main.head - row.from;
    const cursor = offset >= row.length ? offset : characterAt(row.text, offset);
    if (cursor === offset && !match) return tr;
    return [
      tr,
      {
        selection: EditorSelection.single(row.from + cursor),
        annotations: match,
        sequential: true,
      },
    ];
  }
  const previous = tr.startState.doc.lineAt(tr.startState.selection.main.head).number - 1;
  const resolved = placeCursor(lines, previous, line);
  const annotated = tr.annotation(bufferChangeAnnotation) === true;
  return {
    changes: tr.changes,
    effects: tr.effects,
    ...(annotated ? { annotations: bufferChangeAnnotation.of(true) } : {}),
    selection: EditorSelection.single(tr.newDoc.line(resolved + 1).from),
    scrollIntoView: tr.scrollIntoView,
  };
}
