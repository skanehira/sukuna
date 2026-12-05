import {
  EditorSelection,
  StateField,
  Transaction,
  type EditorState,
  type Range,
} from "@codemirror/state";
import { getCM } from "@replit/codemirror-vim";
import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";
import type { ConversationLine } from "../../lib/conversation/lines";
import { revealTailAfterResize } from "../../buffer/Buffer";
import { runVisualMotion } from "../../buffer/keymap/apply-vim";
import { imageRun, type ImageRun } from "../../buffer/line";
import { bufferChangeAnnotation, bufferField } from "../../buffer/state";

const IMAGE_ITEM = "cm-image-item";
const IMAGE_LOADING = "cm-image-loading";
const IMAGE_MISSING = "cm-image-missing";
const IMAGE_NUMBER = "cm-image-number";
const IMAGE_CURSOR = "cm-image-cursor";
const IMAGE_SELECTED = "cm-image-selected";

type RowImageInfo = NonNullable<ConversationLine["image"]>;

class RowImage extends WidgetType {
  private readonly image: RowImageInfo;
  private readonly number: number;

  constructor(image: RowImageInfo, number: number) {
    super();
    this.image = image;
    this.number = number;
  }

  eq(other: RowImage): boolean {
    return (
      this.image.url === other.image.url &&
      this.image.alt === other.image.alt &&
      this.number === other.number
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const item = document.createElement("span");
    item.className = `${IMAGE_ITEM} ${IMAGE_LOADING}`;
    const image = document.createElement("img");
    image.alt = this.image.alt;
    const settled = () => {
      item.classList.remove(IMAGE_LOADING);
      view.requestMeasure();
      revealTailAfterResize(view);
      view.plugin(imageRows)?.resized(item);
    };
    image.addEventListener("load", settled, { once: true });
    image.addEventListener(
      "error",
      () => {
        const missing = document.createElement("span");
        missing.textContent = "画像が見つかりません";
        image.replaceWith(missing);
        item.classList.add(IMAGE_MISSING);
        settled();
      },
      { once: true },
    );
    image.src = this.image.url;
    const number = document.createElement("span");
    number.className = IMAGE_NUMBER;
    number.textContent = String(this.number);
    item.append(image, number);
    item.addEventListener("click", () => {
      const line = view.state.doc.lineAt(view.posAtDOM(item));
      view.focus();
      view.dispatch({ selection: EditorSelection.single(line.from), userEvent: "select.pointer" });
    });
    return item;
  }
}

function rows(state: EditorState) {
  const lines: ConversationLine[] = state.field(bufferField).lines;
  return Decoration.set(
    lines.flatMap(({ image }, index): Range<Decoration>[] => {
      const run = imageRun(lines, index);
      if (!image || !run) return [];
      const line = state.doc.line(index + 1);
      return [
        Decoration.replace({ widget: new RowImage(image, index - run.start + 1) }).range(
          line.from,
          line.to,
        ),
        ...(index + 1 < run.end
          ? [Decoration.replace({}).range(line.to, state.doc.line(index + 2).from)]
          : []),
      ];
    }),
    true,
  );
}

const imageRowDecorations = StateField.define({
  create: rows,
  update: (current, { state, startState }) =>
    state.field(bufferField).lines === startState.field(bufferField).lines ? current : rows(state),
  provide: (field) => EditorView.decorations.from(field),
});

function lineOf(view: EditorView, element: Element): number {
  return view.state.doc.lineAt(view.posAtDOM(element)).number - 1;
}

function selectedSpans({ doc, selection }: EditorState): [number, number][] {
  if (selection.ranges.length === 1 && selection.main.empty) return [];
  return selection.ranges.map((range) => [
    doc.lineAt(range.from).number - 1,
    doc.lineAt(Math.max(range.from, range.to - 1)).number - 1,
  ]);
}

function selectRowLine(view: EditorView, line: number): void {
  const vim = getCM(view)?.state.vim;
  if (!vim?.visualMode) {
    view.dispatch({ selection: EditorSelection.single(view.state.doc.line(line + 1).from) });
    return;
  }
  const { ch } = vim.sel.head;
  runVisualMotion(view, () => ({ line, ch }));
}

const VERTICAL_MOTIONS: ReadonlySet<string> = new Set(["moveByLines", "moveByDisplayLines"]);

function verticalMotion(view: EditorView): boolean {
  const motion: unknown = getCM(view)?.state.vim?.lastMotion;
  return typeof motion === "function" && VERTICAL_MOTIONS.has(motion.name);
}

type RowEntry = { from: number; run: ImageRun };

function rowEntry(view: EditorView, transaction: Transaction): RowEntry | null {
  if (transaction.annotation(Transaction.userEvent) !== undefined || !verticalMotion(view))
    return null;
  const { state, startState } = transaction;
  const lines = state.field(bufferField).lines;
  const run = imageRun(lines, state.doc.lineAt(state.selection.main.head).number - 1);
  const from = startState.selection.main.head;
  const before = startState.doc.lineAt(from).number - 1;
  return run && (before < run.start || before >= run.end) ? { from, run } : null;
}

class ImageRows {
  private readonly view: EditorView;
  private followed = false;
  private reveal = false;
  private entry: RowEntry | null = null;
  private row: Element | null = null;
  private width = 0;
  private force = false;

  constructor(view: EditorView) {
    this.view = view;
  }

  update(update: ViewUpdate): void {
    for (const transaction of update.transactions) {
      if (!transaction.selection) continue;
      this.followed = transaction.annotation(bufferChangeAnnotation) === true;
      this.reveal = !this.followed;
      this.entry = this.followed ? null : rowEntry(this.view, transaction);
    }
  }

  resized(item: Element): void {
    if (!this.followed && item.closest(".cm-line") === this.row) this.scrollToCursor(true);
  }

  sync(update: ViewUpdate): void {
    const { state } = this.view;
    const { main } = state.selection;
    const cursor = state.doc.lineAt(main.head).number - 1;
    const selected = selectedSpans(state);
    let row: Element | null = null;
    for (const item of this.view.contentDOM.querySelectorAll(`.${IMAGE_ITEM}`)) {
      const line = lineOf(this.view, item);
      item.classList.toggle(IMAGE_CURSOR, line === cursor);
      item.classList.toggle(
        IMAGE_SELECTED,
        selected.some(([first, last]) => line >= first && line <= last),
      );
      if (line === cursor) row = item.closest(".cm-line");
    }
    const redrawn = row !== null && row !== this.row;
    this.row = row;
    const entry = this.entry;
    this.entry = null;
    if (entry) this.placeEntry(entry);
    else if (this.reveal || (redrawn && !this.followed)) this.scrollToCursor(true);
    else if (update.geometryChanged && !this.followed) this.scrollToCursor(false);
    this.reveal = false;
  }

  private placeEntry({ from, run }: RowEntry): void {
    this.view.requestMeasure({
      read: (view) => {
        const x = view.coordsAtPos(from)?.left;
        const items = [...view.contentDOM.querySelectorAll(`.${IMAGE_ITEM}`)]
          .map((element) => ({
            line: lineOf(view, element),
            rect: element.getBoundingClientRect(),
            row: element.closest(".cm-line"),
          }))
          .filter(({ line }) => line >= run.start && line < run.end);
        const row = items[0]?.row;
        if (x === undefined || !row) return null;
        const left = row.getBoundingClientRect().left + row.clientLeft;
        const right = left + row.clientWidth;
        const shown = items.filter(({ rect }) => rect.right > left && rect.left < right);
        const distance = ({ rect }: { rect: DOMRect }) =>
          x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
        return (shown.length ? shown : items).reduce((best, item) =>
          distance(item) < distance(best) ? item : best,
        ).line;
      },
      write: (line, view) => {
        const { doc, selection } = view.state;
        const cursor = doc.lineAt(selection.main.head).number - 1;
        if (line === null || line === cursor || line >= doc.lines) this.scrollToCursor(true);
        else queueMicrotask(() => selectRowLine(view, line));
      },
    });
  }

  private scrollToCursor(always: boolean): void {
    this.force ||= always;
    this.view.requestMeasure({
      key: this,
      read: (view) => {
        const always = this.force;
        this.force = false;
        const width = view.contentDOM.clientWidth;
        const resized = width !== this.width;
        this.width = width;
        const cursor = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
        const item = [...view.contentDOM.querySelectorAll(`.${IMAGE_ITEM}`)].find(
          (element) => lineOf(view, element) === cursor,
        );
        const row = item?.closest(".cm-line");
        if (!item || !(row instanceof HTMLElement) || !(always || resized)) return null;
        const pad = parseFloat(getComputedStyle(row).paddingLeft) || 0;
        const box = row.getBoundingClientRect();
        const left = box.left + row.clientLeft + pad;
        const right = box.left + row.clientLeft + row.clientWidth - pad;
        const rect = item.getBoundingClientRect();
        const shift =
          rect.left < left || rect.width > right - left
            ? rect.left - left
            : rect.right > right
              ? rect.right - right
              : 0;
        return shift === 0 ? null : { row, shift };
      },
      write: (target) => {
        if (target) target.row.scrollLeft += target.shift;
      },
    });
  }
}

const imageRows = ViewPlugin.fromClass(ImageRows);

export const toolImageDisplay = [
  imageRowDecorations,
  imageRows,
  EditorView.updateListener.of((update) => update.view.plugin(imageRows)?.sync(update)),
  EditorView.theme({
    [`.${IMAGE_ITEM}`]: {
      display: "inline-block",
      position: "relative",
      verticalAlign: "top",
      marginRight: "8px",
      border: "1px solid var(--color-line)",
      borderRadius: "6px",
      overflow: "hidden",
      lineHeight: "0",
      cursor: "pointer",
    },
    [`.${IMAGE_ITEM}:last-of-type`]: { marginRight: "16px" },
    [`.${IMAGE_ITEM} > img`]: {
      display: "block",
      maxWidth: "calc(100cqw - 18px)",
      maxHeight: "16rem",
      objectFit: "contain",
    },
    [`.${IMAGE_LOADING}`]: { width: "6rem", height: "4rem", boxSizing: "border-box" },
    [`.${IMAGE_LOADING} > img`]: { position: "absolute" },
    [`.${IMAGE_MISSING}`]: {
      display: "inline-flex",
      alignItems: "center",
      boxSizing: "border-box",
      height: "4rem",
      minWidth: "6rem",
      padding: "0 12px",
      fontSize: "13px",
      lineHeight: "normal",
      color: "var(--color-muted)",
    },
    [`.${IMAGE_NUMBER}`]: {
      position: "absolute",
      top: "0",
      left: "0",
      padding: "0 4px",
      borderBottomRightRadius: "4px",
      backgroundColor: "var(--color-raised)",
      color: "var(--color-ink)",
      fontFamily: "var(--font-mono)",
      fontSize: "11px",
      lineHeight: "16px",
    },
    [`.${IMAGE_SELECTED}`]: { outline: "2px solid var(--color-sel)", outlineOffset: "-1px" },
    [`&.cm-focused .${IMAGE_CURSOR}`]: {
      outline: "2px solid var(--color-accent)",
      outlineOffset: "-1px",
    },
  }),
];
