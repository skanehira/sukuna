import { foldField } from "../lib/files/markdown-decorations";
import { useContext, useRef, useSyncExternalStore } from "react";
// oxlint-disable-next-line no-restricted-imports -- CodeMirror の EditorView は要素の寿命に合わせて 1 度だけ作り、追記は dispatch で当てるため effect が要る
import { useEffect } from "react";
import {
  ChangeSet,
  Compartment,
  EditorSelection,
  EditorState,
  Facet,
  findClusterBreak,
  type Extension,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  EditorView,
  scrollPastEnd as scrollBeyondEnd,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { getCM, Vim, vim } from "@replit/codemirror-vim";
import { bufferDisclosure, type ColumnDef, type LineInfo } from "./line";
import {
  BufferControllerContext,
  ScreenOpeningContext,
  windowId,
  type WindowHandle,
} from "./controller";
import type { SavedPosition } from "./position-store";
import { menuAt, numberMenus, numberMenuOperation } from "./menu";
import { FrameContext } from "./Frame";
import { applyVim, runVisualMotion, vimCount, vimMode } from "./keymap/apply-vim";
import { canPlaceCursor, initialLine, placeCursor } from "./no-cursor";
import { findGroupLine, findSeqLine } from "./seq-index";
import {
  bufferChangeFilter,
  restoreFoldPosition,
  tagPosition,
  bufferColumns,
  bufferCursorFilter,
  bufferField,
  bufferTransaction,
  initialBufferView,
  type BufferTransactionOptions,
} from "./state";
import {
  appendLines,
  BUFFER_LINE_SEPARATOR,
  contentLines,
  contentText,
  createContent,
  replaceAllLines,
  replaceLines,
  setTailLines,
  tailPartRange,
  type BufferContent,
  type BufferOp,
  type LineRange,
  type TailPart,
} from "./tail";
import { bufferGutters } from "./gutters";
import { messageMarkdown, toggleHeading, foldKeys, foldButton } from "./markdown";
import { imageResized } from "./image-item";
import { imagesAtCursor, imagesAtElement, isMarkdownImage } from "../lib/files/markdown-images";
import {
  diagramsAtCursor,
  diagramsAtElement,
  isMermaidDiagram,
} from "../lib/files/markdown-mermaid";
import { headingLines, refreshMarks, type BufferMarks } from "./marks";
import {
  bufferTheme,
  MENU_BUTTON,
  MENU_ON_CURSOR,
  STEADY_CURSOR,
  VISUAL_CHAR,
  VISUAL_LINE_END_CURSOR,
  VISUAL_SELECTION,
  type BufferSide,
} from "./theme";

const selectedCharacters = Decoration.mark({ class: VISUAL_SELECTION });
const lineEndCursorMark = Decoration.mark({ class: VISUAL_LINE_END_CURSOR });

function visualLineEndCursor(view: EditorView) {
  const head = getCM(view)?.state.vim?.sel.head;
  const { doc } = view.state;
  if (!head || head.line < 0 || head.line >= doc.lines) return;
  const line = doc.line(head.line + 1);
  const lastCharacter = findClusterBreak(line.text, line.length, false);
  if (head.ch >= lastCharacter && head.ch < line.length)
    return lineEndCursorMark.range(line.from + lastCharacter, line.to);
}

const characterSelection = ViewPlugin.define(
  () => ({
    decorations: Decoration.none,
    update(update: ViewUpdate) {
      if (!update.selectionSet && !update.docChanged) return;
      if (vimMode(update.view) !== "VISUAL") {
        this.decorations = Decoration.none;
        return;
      }
      const ranges = update.state.selection.ranges.flatMap(({ from, to }) =>
        from === to ? [] : [selectedCharacters.range(from, to)],
      );
      const cursor = visualLineEndCursor(update.view);
      if (cursor) ranges.push(cursor);
      this.decorations = Decoration.set(ranges, true);
    },
  }),
  { decorations: (plugin) => plugin.decorations },
);

const activeLineMark = Decoration.line({ class: "cm-activeLine" });

function activeLines(view: EditorView) {
  const { state } = view;
  const lines = state.field(bufferField).lines;
  const starts = new Set<number>();
  for (const { head } of state.selection.ranges) {
    if (lines[state.doc.lineAt(head).number - 1]?.kind !== "image")
      starts.add(view.lineBlockAt(head).from);
  }
  return Decoration.set(
    [...starts].map((start) => activeLineMark.range(start)),
    true,
  );
}

const cursorLine = ViewPlugin.define(
  (view) => ({
    decorations: activeLines(view),
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet) this.decorations = activeLines(update.view);
    },
  }),
  { decorations: (plugin) => plugin.decorations },
);

type LinePosition = { line: number; column?: number };
type LinePositionOptions = { remember?: boolean; topLine?: number; column?: number };

export type BufferHandle = {
  append(lines: LineInfo[], clearTail?: TailPart[]): void;
  replace(from: number, to: number, lines: LineInfo[]): void;
  setTail(part: TailPart, lines: LineInfo[]): void;
  replaceAll(
    lines: LineInfo[],
    options?: { missingCursorTarget?: string; ready?: boolean; position?: LinePosition },
  ): void;
  setDisplay?(extension: Extension): void;
  jumpTo(line: number, options?: LinePositionOptions): void;
  cursorRevision?(): number;
  pushJump(line: number, record?: { seq: number }): void;
  findSeq(seq: number, seqLine?: number): number | null;
};

export type BufferProps = {
  side: BufferSide;
  posKey?: string;
  viewName?: string;
  name?: string;
  lines: LineInfo[];
  columns?: ColumnDef[];
  startLine?: number;
  display?: Extension;
  marks?: BufferMarks;
  followTail?: boolean;
  scrollPastEnd?: boolean;
  restorePosition?: boolean;
  temporary?: boolean;
  ready?: boolean;
  onReady: (handle: BufferHandle) => void;
};

type CursorIntent =
  | { kind: "append" }
  | { kind: "setTail"; from: number; to: number; count: number }
  | { kind: "replace"; from: number; to: number; count: number }
  | { kind: "replaceAll"; position?: LinePosition; missingCursorTarget?: string };

type Batch = {
  ready?: boolean;
  changes: ChangeSet;
  content: BufferContent;
  rebuild: LineRange;
  operations: { intent: CursorIntent; op: BufferOp; changes: ChangeSet }[];
};

function lineStart(lines: LineInfo[], index: number): number {
  let offset = 0;
  for (let current = 0; current < index && current < lines.length; current += 1) {
    offset += lines[current].text.length + 1;
  }
  return offset;
}

function unionRange(left: LineRange, right: LineRange, added: number): LineRange {
  return {
    from: Math.min(left.from, right.from),
    to: Math.max(left.to + Math.max(0, added), right.to),
  };
}

const tailFollowing = Facet.define<boolean, boolean>({
  combine: (values) => values.some(Boolean),
});

function lastVisibleLine(state: EditorState) {
  const { hidden } = state.field(foldField);
  const { lines } = state.field(bufferField);
  let line = state.doc.lines - 1;
  while (line > 0 && (hidden.has(line) || !canPlaceCursor(lines[line]))) line--;
  return line;
}

export function revealTailAfterResize(view: EditorView): void {
  const { state } = view;
  if (
    !state.facet(tailFollowing) ||
    isBusy(view) ||
    state.doc.lineAt(state.selection.main.head).number - 1 !== lastVisibleLine(state)
  )
    return;
  view.requestMeasure({
    key: revealTailAfterResize,
    read: (view) =>
      (view.contentDOM.lastElementChild?.getBoundingClientRect().bottom ?? 0) -
      view.scrollDOM.getBoundingClientRect().bottom,
    write: (overflow, view) => {
      if (overflow > 0) view.scrollDOM.scrollTop += overflow;
    },
  });
}

function isBusy(view: EditorView): boolean {
  const vimState = getCM(view)?.state.vim;
  if (vimState === undefined || vimState === null) return false;
  const input = vimState.inputState;
  return (
    vimState.visualMode ||
    vimState.insertMode ||
    vimState.status !== "" ||
    input.keyBuffer.length > 0 ||
    input.operator != null ||
    input.motion != null
  );
}

function cursorSelection(
  doc: Text,
  selection: EditorSelection,
  lines: LineInfo[],
  intent: CursorIntent,
  content: BufferContent,
  followTail: boolean,
): EditorSelection | undefined {
  const head = selection.main.head;
  const cursorLine = doc.lineAt(head).number - 1;
  const nextLines = contentLines(content);

  if (intent.kind === "append" || intent.kind === "setTail") {
    if (followTail && nextLines.length > 0) {
      return EditorSelection.single(lineStart(nextLines, nextLines.length - 1));
    }
    if (intent.kind === "append") return undefined;
  }

  if (intent.kind === "replace" || intent.kind === "setTail") {
    const from = Math.max(0, Math.min(intent.from, lines.length));
    const to = Math.max(from, Math.min(intent.to, lines.length));
    if (cursorLine < from || cursorLine >= to || nextLines.length === 0) return undefined;
    const offset = Math.min(cursorLine - from, Math.max(0, intent.count - 1));
    const target = Math.min(from + offset, nextLines.length - 1);
    const column = head - doc.line(cursorLine + 1).from;
    const start = lineStart(nextLines, target);
    return EditorSelection.single(Math.min(start + column, start + nextLines[target].text.length));
  }

  if (intent.kind === "replaceAll" && intent.position && nextLines.length > 0) {
    const requested = Math.max(0, Math.min(intent.position.line, nextLines.length - 1));
    const target = initialLine(nextLines, requested);
    return EditorSelection.single(
      lineStart(nextLines, target) +
        Math.min(intent.position.column ?? 0, nextLines[target].text.length),
    );
  }

  const previous = lines[cursorLine];
  const id = previous?.id;
  const position = (index: number) => {
    const next = nextLines[index];
    const same =
      previous &&
      previous.id === next.id &&
      previous.seq === next.seq &&
      previous.text === next.text;
    return EditorSelection.single(
      lineStart(nextLines, index) + (same ? head - doc.line(cursorLine + 1).from : 0),
    );
  };
  if (id !== undefined) {
    const index = nextLines.findIndex((line) => line.id === id);
    if (index >= 0) return position(index);
  }
  if (nextLines.length === 0) return EditorSelection.single(0);
  const target = Math.max(0, Math.min(cursorLine, nextLines.length - 1));
  const positional = nextLines[target];
  if (
    intent.kind === "replaceAll" &&
    intent.missingCursorTarget &&
    (id !== undefined || positional.action || positional.target)
  ) {
    const fallback = nextLines.findIndex((line) => line.id === intent.missingCursorTarget);
    if (fallback >= 0) return EditorSelection.single(lineStart(nextLines, fallback));
  }
  return position(target);
}

function carryVisualSelection(
  doc: Text,
  selection: EditorSelection,
  previous: LineInfo[],
  next: LineInfo[],
  linewise: boolean,
): EditorSelection | undefined {
  const starts: number[] = [];
  const ids = new Map<string, number>();
  let offset = 0;
  for (const [index, line] of next.entries()) {
    starts.push(offset);
    offset += line.text.length + 1;
    if (line.id !== undefined) ids.set(line.id, index);
  }
  const findNextLine = (index: number) => {
    const old = previous[index];
    return old?.id !== undefined
      ? ids.get(old.id)
      : old?.text === next[index]?.text
        ? index
        : undefined;
  };
  const mapPosition = (position: number) => {
    const line = doc.lineAt(position);
    const target = findNextLine(line.number - 1);
    if (target === undefined || next[target] === undefined) return;
    const column =
      linewise && position === line.to ? next[target].text.length : position - line.from;
    return starts[target] + Math.min(next[target].text.length, column);
  };
  const ranges = [];
  for (const range of selection.ranges) {
    const first = doc.lineAt(range.from).number - 1;
    const last = doc.lineAt(range.to).number - 1;
    const firstNext = findNextLine(first);
    if (firstNext === undefined) return;
    for (let index = first + 1; index <= last; index++)
      if (findNextLine(index) !== firstNext + index - first) return;
    const anchor = mapPosition(range.anchor);
    const head = mapPosition(range.head);
    if (anchor === undefined || head === undefined) return;
    ranges.push(EditorSelection.range(anchor, head));
  }
  return EditorSelection.create(ranges, selection.mainIndex);
}

type BlockColumns = { anchor: number; head: number };

function restoreVisualBlock(view: EditorView, columns: BlockColumns): void {
  if (!getCM(view)?.state.vim?.visualBlock) return;
  const { doc, selection } = view.state;
  const { ranges, mainIndex } = selection;
  const row = (index: number) => doc.lineAt(ranges[index].from).number - 1;
  const anchor = { line: row(mainIndex === 0 ? ranges.length - 1 : 0), ch: columns.anchor };
  const head = { line: row(mainIndex), ch: columns.head };
  runVisualMotion(view, () => [anchor, head], { scroll: false });
}

export function Buffer({
  side,
  posKey,
  viewName,
  name,
  lines,
  columns,
  startLine,
  display,
  marks,
  followTail = false,
  scrollPastEnd = false,
  restorePosition = true,
  temporary = false,
  ready = true,
  onReady,
}: BufferProps) {
  const controller = useContext(BufferControllerContext);
  const frameTitle = useContext(FrameContext);
  const opening = useContext(ScreenOpeningContext);
  useSyncExternalStore(
    controller?.subscribe ?? (() => () => {}),
    controller?.snapshot ?? (() => null),
  );
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const gutters = useRef(new Compartment()).current;
  const batchRef = useRef<Batch | null>(null);
  const frameRef = useRef<number | null>(null);
  const identity = useRef({});
  const previousAttachment = useRef<SavedPosition | null>(null);
  const configRef = useRef({
    side,
    lines,
    columns: columns ?? [],
    startLine,
    display,
    followTail,
    scrollPastEnd,
    onReady,
  });

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    const config = configRef.current;
    let contentReady = ready;
    const content = createContent(numberMenus(config.lines));
    const initial = initialLine(config.lines, config.startLine);
    const display = new Compartment();
    let rememberSelection = () => {};
    let cursorRevision = 0;
    const extensions: Extension[] = [
      EditorView.updateListener.of((update) => {
        if (
          !update.docChanged &&
          update.selectionSet &&
          update.startState.selection.main.head !== update.state.selection.main.head
        )
          cursorRevision++;
        if (update.selectionSet || update.docChanged) {
          updateMenuCursor();
          rememberSelection();
        }
      }),
      vim(),
      characterSelection,
      drawSelection(),
      cursorLine,
      EditorView.lineWrapping,
      ...(config.scrollPastEnd ? [scrollBeyondEnd()] : []),
      EditorState.allowMultipleSelections.of(true),
      EditorState.lineSeparator.of(BUFFER_LINE_SEPARATOR),
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      bufferChangeFilter,
      EditorState.transactionFilter.of((tr) =>
        bufferCursorFilter(tr, viewRef.current ? getCM(viewRef.current)?.state.vim : undefined),
      ),
      bufferColumns.of(config.columns),
      bufferField.init((state) => initialBufferView(state, content, config.columns)),
      gutters.of(bufferGutters()),
      bufferTheme(config.side),
      messageMarkdown,
      imageResized.of(revealTailAfterResize),
      display.of(config.display ?? []),
      tailFollowing.of(config.followTail),
      EditorView.contentAttributes.of({ tabindex: "0", "aria-label": "バッファ" }),
    ];
    const state = EditorState.create({
      doc: contentText(content),
      selection: EditorSelection.single(
        config.lines.length === 0 ? 0 : lineStart(contentLines(content), initial),
      ),
      extensions,
    });
    const view = new EditorView({ parent: host, state });
    const cm = getCM(view);
    const updateCursorMode = () => {
      const mode = vimMode(view);
      view.scrollDOM.classList.toggle(VISUAL_CHAR, mode === "VISUAL");
      view.scrollDOM.classList.toggle(STEADY_CURSOR, mode === "NORMAL" || mode === "VISUAL");
    };
    const updateMenuCursor = () => {
      const { state } = view;
      const line = state.doc.lineAt(state.selection.main.head).number - 1;
      view.scrollDOM.classList.toggle(
        MENU_ON_CURSOR,
        ["menu", "image"].includes(state.field(bufferField).lines[line]?.kind ?? ""),
      );
    };
    cm?.on("vim-mode-change", updateCursorMode);
    updateCursorMode();
    updateMenuCursor();
    viewRef.current = view;
    if (view.state.field(foldField).all.length) view.dispatch({ selection: view.state.selection });
    if (config.startLine !== undefined)
      view.dispatch({
        effects: EditorView.scrollIntoView(view.state.selection.main.head),
      });

    const flush = (): void => {
      frameRef.current = null;
      const batch = batchRef.current;
      if (batch === null || viewRef.current !== view) return;
      batchRef.current = null;
      const options: BufferTransactionOptions = {};
      let doc = view.state.doc;
      let selection = view.state.selection;
      let currentLines = view.state.field(bufferField).lines;
      const mayFollow = config.followTail && !isBusy(view) && selection.main.empty;
      let follow =
        mayFollow && doc.lineAt(selection.main.head).number - 1 === lastVisibleLine(view.state);
      let followed = false;
      let explicit = false;
      const vimState = getCM(view)?.state.vim;
      const number = Number(vimCount(view));
      const blockColumns: BlockColumns | undefined = vimState?.visualBlock
        ? { anchor: vimState.sel.anchor.ch, head: vimState.sel.head.ch }
        : undefined;
      let menuChanged = false;
      for (const { intent, op, changes } of batch.operations) {
        const nextLines = contentLines(op.content);
        const visual =
          intent.kind === "replaceAll" && intent.position === undefined && vimState?.visualMode
            ? carryVisualSelection(doc, selection, currentLines, nextLines, vimState.visualLine)
            : undefined;
        if (follow && (intent.kind === "append" || intent.kind === "setTail")) followed = true;
        let resolved =
          visual ?? cursorSelection(doc, selection, currentLines, intent, op.content, follow);
        if (!menuChanged && number && intent.kind === "replaceAll" && intent.missingCursorTarget) {
          const menuId = menuAt(currentLines, number)?.line.id;
          if (menuId && menuAt(nextLines, number)?.line.id !== menuId) {
            const fallback = nextLines.findIndex((line) => line.id === intent.missingCursorTarget);
            if (fallback >= 0) {
              resolved = EditorSelection.single(lineStart(nextLines, fallback));
              menuChanged = true;
            }
          }
        }
        selection = resolved ?? selection.map(changes);
        if (resolved !== undefined) {
          options.selection = selection;
          if (
            (follow && (intent.kind === "append" || intent.kind === "setTail")) ||
            (intent.kind === "replaceAll" && intent.position !== undefined)
          ) {
            options.scrollIntoView = true;
          }
        } else if (options.selection !== undefined) {
          options.selection = selection;
        }
        doc = changes.apply(doc);
        currentLines = nextLines;
        if (intent.kind === "replaceAll") {
          explicit ||= intent.position !== undefined;
          if (explicit || !changes.empty) {
            follow = mayFollow && !explicit && doc.lineAt(selection.main.head).number === doc.lines;
            followed = false;
          }
        }
      }
      const confirmation = batch.content.confirmedReply;
      if (confirmation && !followed && !explicit && view.state.field(tagPosition)) {
        const partial = view.state
          .field(foldField)
          .sources.find((source) => source.partial === confirmation.epoch);
        const first = currentLines.findIndex(
          (line) => line.markdown && line.seq === confirmation.seq,
        );
        const line = view.state.doc.lineAt(view.state.selection.main.head);
        if (
          partial &&
          first >= 0 &&
          line.number > partial.first &&
          line.number <= partial.last + 1
        ) {
          const target = first + line.number - 1 - partial.first;
          if (
            currentLines[target]?.seq === confirmation.seq &&
            currentLines[target].text === line.text
          )
            options.selection = EditorSelection.single(lineStart(currentLines, target));
        }
      }
      view.dispatch(bufferTransaction(batch.changes, batch.content, batch.rebuild, options));
      const layout = view.state.field(foldField);
      if (layout.all.length && view.state.selection.main.empty) {
        const line = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
        if (followed || layout.hidden.has(line) || layout.headings.has(line)) {
          view.dispatch({
            selection: followed
              ? EditorSelection.single(view.state.doc.line(lastVisibleLine(view.state) + 1).from)
              : view.state.selection,
            scrollIntoView: followed,
            annotations: restoreFoldPosition.of(!explicit),
          });
        }
      }
      if (options.selection !== undefined && blockColumns) restoreVisualBlock(view, blockColumns);
      if (menuChanged) {
        const cm = getCM(view);
        if (cm) Vim.handleKey(cm, "<Esc>", "mapping");
        if (controller?.snapshot().active === logicalSide) controller.update({ number: "" });
      }
      contentReady = batch.ready ?? contentReady;
      controller?.windowChanged(logicalSide, window);
    };
    const flushNow = (): void => {
      if (batchRef.current === null) return;
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      flush();
    };

    const enqueue = (
      intent: CursorIntent | ((base: BufferContent) => CursorIntent),
      build: (base: BufferContent) => BufferOp,
      ready?: boolean,
    ): void => {
      if (viewRef.current !== view) return;
      const batch = batchRef.current;
      const base = batch?.content ?? view.state.field(bufferField).content;
      const op = numberMenuOperation(base, build(base));
      const changes = ChangeSet.of(op.specs, contentText(base).length, BUFFER_LINE_SEPARATOR);
      const operation = {
        intent: typeof intent === "function" ? intent(base) : intent,
        op,
        changes,
      };
      batchRef.current = {
        ready: ready ?? batch?.ready,
        changes: batch === null ? changes : batch.changes.compose(changes),
        content: op.content,
        rebuild:
          batch === null
            ? op.rebuild
            : unionRange(
                batch.rebuild,
                op.rebuild,
                contentLines(op.content).length - contentLines(base).length,
              ),
        operations: [...(batch?.operations ?? []), operation],
      };
      if (frameRef.current === null) frameRef.current = requestAnimationFrame(flush);
    };

    const logicalSide = windowId(side);
    const window: WindowHandle = {
      identity: identity.current,
      ready: () => contentReady,
      contains: (target) => target instanceof Node && view.dom.contains(target),
      name: name ?? frameTitle ?? side,
      url: controller?.options.url ?? "/",
      opening: logicalSide === "main" ? (opening ?? controller?.screenOpening()) : undefined,
      entry: controller?.options.entry,
      restorePosition,
      historyKey: logicalSide === "main" ? undefined : posKey,
      temporary,
      view: viewName ?? side,
      posKey: posKey ?? `${controller?.options.url ?? "/"}:${logicalSide}:${viewName ?? side}`,
      focus: () => {
        view.focus();
        controller?.update({ mode: vimMode(view), number: vimCount(view) });
      },
      cancelVimSearch: () => {
        const state = getCM(view)?.state;
        if (!/[/?]$/.test(state?.vim?.status ?? "")) return;
        state?.dialog
          ?.querySelector("input:focus")
          ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      },
      lines: () => view.state.field(bufferField).lines,
      markdownImages: () => imagesAtCursor(view),
      markdownDiagrams: () => diagramsAtCursor(view),
      flush: () => flushNow(),
      position: () => {
        const line = view.state.doc.lineAt(view.state.selection.main.head);
        const info = view.state.field(bufferField).lines[line.number - 1];
        return {
          line: line.number - 1,
          column: view.state.selection.main.head - line.from,
          topLine:
            view.state.doc.lineAt(view.lineBlockAtHeight(view.scrollDOM.scrollTop).from).number - 1,
          ...(info?.id ? { id: info.id } : {}),
          ...(info?.seq === undefined ? {} : { seq: info.seq }),
          ...(info?.seqLine === undefined ? {} : { seqLine: info.seqLine }),
        };
      },
      selectionLines() {
        const selection = view.state.selection.main;
        if (selection.empty) return undefined;
        return [
          view.state.doc.lineAt(selection.from).number - 1,
          view.state.doc.lineAt(selection.to - 1).number - 1,
        ];
      },
      markLines: (line) => headingLines(view.state, line),
      toggleFold: () => toggleHeading(view),
      place: (position, { restore = false } = {}) => {
        const lines = view.state.field(bufferField).lines;
        const byId = position.id ? lines.findIndex((line) => line.id === position.id) : -1;
        const bySeq =
          byId < 0 && position.seq !== undefined
            ? (findSeqLine(lines, position.seq, position.seqLine) ??
              findGroupLine(lines, position.seq))
            : null;
        const requested = byId >= 0 ? byId : (bySeq ?? position.line);
        const target = Math.max(0, Math.min(requested, view.state.doc.lines - 1));
        const line = view.state.doc.line(target + 1);
        view.dispatch({
          annotations: restoreFoldPosition.of(restore),
          selection: EditorSelection.single(Math.min(line.to, line.from + position.column)),
          effects: EditorView.scrollIntoView(
            view.state.doc.line(
              Math.max(
                1,
                Math.min(position.topLine + requested - position.line + 1, view.state.doc.lines),
              ),
            ).from,
            { y: "start" },
          ),
        });
      },
      moveCursor: (line) =>
        view.dispatch({
          selection: EditorSelection.single(view.state.doc.line(line + 1).from),
          scrollIntoView: true,
        }),
      scrollCursor: () =>
        view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head) }),
      holdScroll: () => {
        const snapshot = view.scrollSnapshot();
        return () => view.dispatch({ effects: snapshot });
      },
    };
    const remember = () => {
      if (!temporary) controller?.positions.setPosition(window.posKey, window.position());
    };
    const focus = (event: FocusEvent) => {
      if (event.target !== view.contentDOM) return;
      controller?.positions.setActive(logicalSide);
      controller?.update({ active: logicalSide, mode: vimMode(view), number: vimCount(view) });
    };
    const onButton = (event: Event) =>
      event.target instanceof Element ? event.target.closest(`.${MENU_BUTTON}`) : null;
    const pressFold = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest(foldButton))
        event.preventDefault();
    };
    const keyFold = (event: KeyboardEvent) => {
      if (!controller?.snapshot().prefix) foldKeys(view, event);
    };
    const doubleClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest(foldButton)) {
        event.stopPropagation();
        return;
      }
      if (event.target instanceof Element && isMarkdownImage(event.target)) {
        const images = imagesAtElement(view, event.target);
        if (images) controller?.openImageModal(images.urls, images.index);
        return;
      }
      if (event.target instanceof Element && isMermaidDiagram(event.target)) {
        const diagrams = diagramsAtElement(view, event.target);
        if (diagrams) controller?.openImageModal(diagrams.urls, diagrams.index, "diagram");
        return;
      }
      if (!onButton(event)) controller?.open();
    };
    const click = (event: MouseEvent) => {
      if (event.detail >= 2) return;
      const heading =
        event.target instanceof Element ? event.target.closest<HTMLElement>(foldButton) : null;
      if (heading) {
        event.stopPropagation();
        const index = Number(heading.dataset.mdFold);
        const focused = heading === view.dom.ownerDocument.activeElement;
        if (!focused) view.focus();
        toggleHeading(view, index);
        if (focused)
          view.contentDOM.querySelectorAll<HTMLElement>(foldButton).forEach((button) => {
            if (Number(button.dataset.mdFold) === index) button.focus({ preventScroll: true });
          });
        return;
      }
      if (!controller) {
        if (!(event.target instanceof Element)) return;
        const button = event.target.closest<HTMLElement>(bufferDisclosure);
        if (!button) return;
        const id = button.dataset.bufferDisclosure;
        const line = view.state.field(bufferField).lines.find((line) => line.id === id);
        void line?.open?.();
        flushNow();
        Array.from(view.contentDOM.querySelectorAll<HTMLElement>(bufferDisclosure))
          .find((element) => element.dataset.bufferDisclosure === id)
          ?.focus();
        return;
      }
      const button = onButton(event);
      if (!button) return;
      const line = view.state.doc.lineAt(view.posAtDOM(button));
      view.dispatch({ selection: EditorSelection.single(line.from) });
      controller.focus(logicalSide);
      controller.open();
    };
    const handle: BufferHandle = {
      append(appendLines_, clearTail) {
        enqueue({ kind: "append" }, (base) => appendLines(base, appendLines_, clearTail ?? []));
      },
      replace(from, to, replaceLines_) {
        enqueue({ kind: "replace", from, to, count: replaceLines_.length }, (base) =>
          replaceLines(base, from, to, replaceLines_),
        );
      },
      setTail(part, tailLines) {
        enqueue(
          (base) => ({ kind: "setTail", ...tailPartRange(base, part), count: tailLines.length }),
          (base) => setTailLines(base, part, tailLines),
        );
      },
      replaceAll(allLines, { ready = true, missingCursorTarget, position } = {}) {
        enqueue(
          { kind: "replaceAll", missingCursorTarget, position },
          (base) => replaceAllLines(base, numberMenus(allLines)),
          ready,
        );
      },
      setDisplay(extension) {
        if (viewRef.current === view) view.dispatch({ effects: display.reconfigure(extension) });
      },
      jumpTo(line, options) {
        if (viewRef.current !== view) return;
        flushNow();
        if (options?.remember !== false) controller?.pushJump(logicalSide, window.position().line);
        const currentLines = view.state.field(bufferField).lines;
        if (currentLines.length === 0) return;
        const index = Math.max(0, Math.min(line, currentLines.length - 1));
        const target = canPlaceCursor(currentLines[index])
          ? index
          : placeCursor(currentLines, index, index);
        view.dispatch({
          selection: EditorSelection.single(
            lineStart(currentLines, target) +
              Math.min(options?.column ?? 0, currentLines[target].text.length),
          ),
          effects: EditorView.scrollIntoView(lineStart(currentLines, options?.topLine ?? target), {
            y: options?.topLine === undefined ? "nearest" : "start",
          }),
        });
      },
      cursorRevision: () => cursorRevision,
      pushJump(line, record) {
        flushNow();
        controller?.pushJump(logicalSide, line, record);
      },
      findSeq(seq, seqLine) {
        flushNow();
        return findSeqLine(view.state.field(bufferField).lines, seq, seqLine);
      },
    };
    const initialize = () => {
      config.onReady(handle);
      flushNow();
      if (previousAttachment.current) window.place(previousAttachment.current, { restore: true });
    };
    const unregister = controller?.registerWindow(logicalSide, window, initialize);
    if (!controller) initialize();
    const unmap = controller
      ? applyVim(view, controller, logicalSide, viewName ?? side)
      : undefined;
    rememberSelection = () => {
      remember();
      controller?.update({});
    };
    view.dom.addEventListener("mousedown", pressFold, true);
    view.dom.addEventListener("keydown", keyFold, true);
    view.dom.addEventListener("focusin", focus);
    view.dom.addEventListener("dblclick", doubleClick);
    view.dom.addEventListener("click", click);
    view.dom.addEventListener("keyup", remember);
    view.scrollDOM.addEventListener("scroll", remember);

    return () => {
      if (!temporary) previousAttachment.current = window.position();
      unregister?.();
      unmap?.();
      cm?.off("vim-mode-change", updateCursorMode);
      view.dom.removeEventListener("focusin", focus);
      view.dom.removeEventListener("mousedown", pressFold, true);
      view.dom.removeEventListener("keydown", keyFold, true);
      view.dom.removeEventListener("dblclick", doubleClick);
      view.dom.removeEventListener("click", click);
      view.dom.removeEventListener("keyup", remember);
      view.scrollDOM.removeEventListener("scroll", remember);
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      batchRef.current = null;
      viewRef.current = null;
      view.destroy();
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: gutters.reconfigure(bufferGutters(marks)) });
    return marks?.subscribe(() => view.dispatch({ effects: refreshMarks.of(null) }));
  }, [gutters, marks]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {controller?.busy(windowId(side)) ? (
        <div
          role="progressbar"
          aria-label="操作の実行中"
          className="absolute right-3 top-2 z-10 h-4 w-4 animate-spin rounded-full border-2 border-line border-t-accent"
        />
      ) : null}
      <div ref={hostRef} className="flex min-h-0 flex-1 flex-col [&>.cm-editor]:flex-1" />
    </div>
  );
}
