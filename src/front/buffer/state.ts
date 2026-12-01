import {
  Annotation,
  EditorSelection,
  EditorState,
  Facet,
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
  selection?: EditorSelection;
  scrollIntoView?: boolean;
};

export function bufferTransaction(
  changes: ChangeSet,
  content: BufferContent,
  rebuild: LineRange,
  options: BufferTransactionOptions = {},
): TransactionSpec {
  return {
    changes,
    effects: bufferContentEffect.of({ content, rebuild }),
    annotations: bufferChangeAnnotation.of(true),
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

export const bufferCursorFilter = EditorState.transactionFilter.of((tr) => {
  const selection = tr.newSelection;
  if (!selection.main.empty) return tr;
  const lines = linesOf(tr);
  const line = tr.newDoc.lineAt(selection.main.head).number - 1;
  const current = lines[line];
  if (current === undefined || canPlaceCursor(current)) return tr;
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
});
