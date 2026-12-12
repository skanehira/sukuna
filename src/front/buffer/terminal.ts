import type { BufferController, ItemKeyTarget } from "./controller";
import type { SelectedQuote } from "./keymap/registry";
import { copyText } from "./clipboard";
import { eventKey } from "./keymap/notation";
import {
  findTerminal,
  lastOutputRow,
  logicalEnd,
  logicalStart,
  moveTerminal,
  settleTerminal,
  terminalMatches,
  type TerminalMatch,
  type TerminalPoint,
  type TerminalRows,
  type TerminalSelection,
} from "./terminal-motions";
export class TerminalInput {
  private controller: BufferController;
  private send: (text: string) => void;
  private prefix = "";
  private pending = "";
  private awaitingData = false;
  data = (text: string): void => {
    if (this.awaitingData) {
      this.awaitingData = false;
      this.pending += text;
    } else {
      this.flush();
      this.send(text);
    }
  };
  private unsubscribe?: () => void;
  flush = (): void => {
    this.awaitingData = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    const text = this.pending;
    this.prefix = "";
    this.pending = "";
    if (text) this.send(text);
  };
  constructor(controller: BufferController, send: (text: string) => void) {
    this.controller = controller;
    this.send = send;
  }
  enter(): void {
    this.controller.update({ mode: "TERMINAL" });
  }
  receive(event: KeyboardEvent): boolean {
    if (this.controller.snapshot().mode !== "TERMINAL" || event.metaKey) return false;
    if (this.intercept(event)) return true;
    if (eventKey(event)) this.data(terminalText(event));
    return !!this.prefix;
  }
  intercept(event: KeyboardEvent): boolean {
    if (this.controller.snapshot().mode !== "TERMINAL" || event.metaKey) return false;
    const token = eventKey(event);
    if (!token) return false;
    const keys = `${this.prefix}${token}`;
    const entries = this.controller
      .entries()
      .filter(
        (entry) =>
          entry.context === "terminal" &&
          entry.to !== null &&
          "action" in entry.to &&
          entry.to.action === "terminal.normal",
      );

    const hold = (keys: string) => {
      if (event.isComposing || !entries.some((entry) => entry.keys.startsWith(keys))) return false;
      this.prefix = keys;
      if (entries.some((entry) => entry.keys === keys)) {
        event.preventDefault();
        this.pending = "";
        this.flush();
        this.controller.update({ mode: "NORMAL" });
      } else {
        this.awaitingData = true;
        this.unsubscribe ??= this.controller.onKeymapChange(this.flush);
      }
      return true;
    };
    if (!hold(keys)) {
      this.flush();
      if (!hold(token)) return false;
    }
    return !this.awaitingData;
  }
}

function terminalText(event: KeyboardEvent): string {
  if (event.ctrlKey && event.key === "[") return "\u001b";
  if (event.ctrlKey && event.key.length === 1)
    return String.fromCharCode(event.key.toUpperCase().charCodeAt(0) & 31);
  const controls: Record<string, string> = {
    Enter: "\r",
    Escape: "\u001b",
    Backspace: "\u007f",
    Tab: "\t",
    ArrowUp: "\u001b[A",
    ArrowDown: "\u001b[B",
    ArrowRight: "\u001b[C",
    ArrowLeft: "\u001b[D",
  };
  const text = controls[event.key] ?? event.key;
  return event.altKey ? `\u001b${text}` : text;
}

export type TerminalView = {
  rows(): TerminalRows;
  cursor(): TerminalPoint;
  viewport(): { top: number; height: number };
  cols(): number;
  alternate(): boolean;
  scrollToLine(line: number): void;
  select(col: number, row: number, length: number): void;
  selectLines(start: number, end: number): void;
  clearSelection(): void;
  mouseReporting(): boolean;
};

export type TerminalRemoved = number | "gone";

export type TerminalNormalOptions = {
  side: string;
  changed(): void;
  text(rows: TerminalRows, selection: TerminalSelection): string;
};

const COPY_FAILURE = "クリップボードに書けませんでした";
const ignored = new Set(["<C-v>", "f", "t", ";", ",", "o", "*", "{", "}"]);
const same = (a: TerminalPoint, b: TerminalPoint) => a.row === b.row && a.col === b.col;

export class TerminalNormal {
  cursor: TerminalPoint = { row: 0, col: 0 };
  anchor: TerminalPoint | null = null;
  visual: "char" | "line" | null = null;
  highlight: string | null = null;
  readonly target: ItemKeyTarget;
  private want: number | undefined;
  private pending = "";
  private searchOrigin: TerminalPoint | null = null;
  private following = false;
  private readonly controller: BufferController;
  private readonly view: TerminalView;
  private readonly options: TerminalNormalOptions;

  constructor(controller: BufferController, view: TerminalView, options: TerminalNormalOptions) {
    this.controller = controller;
    this.view = view;
    this.options = options;
    this.target = {
      clearPending: () => {
        this.pending = "";
      },
      visual: () => this.visual !== null,
      builtin: (key, count) => this.builtin(key, count),
      escape: () => this.escape(),
      exitVisual: () => this.exitVisual(),
      openField: () => false,
      editField: () => false,
      stepField: () => false,
      search: (query, direction, preview) => this.search(query, direction, preview),
      endSearch: () => this.endSearch(),
    };
  }

  enter(): void {
    this.reset();
    this.following = true;
    this.controller.update({ mode: "NORMAL", number: "", prefix: "" });
  }

  reset(): void {
    this.cursor = this.view.cursor();
    this.want = undefined;
    this.pending = "";
    if (this.visual !== null) this.exitVisual();
    else this.options.changed();
  }

  private last(): number {
    return lastOutputRow(this.view.rows(), this.view.cursor().row);
  }

  place(line: number): void {
    const moved = moveTerminal(this.view.rows(), this.cursor, "G", line + 1, this.last());
    if (moved) this.moveTo(moved.point);
  }

  private moveTo(point: TerminalPoint, want?: number): void {
    this.cursor = point;
    this.want = want;
    this.following = this.atOutputEnd();
    this.reveal();
    this.drawSelection();
    this.options.changed();
  }

  private reveal(): void {
    const { top, height } = this.view.viewport();
    const { row } = this.cursor;
    if (row < top) this.view.scrollToLine(Math.max(0, row - 2));
    else if (row > top + height - 1) this.view.scrollToLine(row - height + 3);
  }

  private drawSelection(): void {
    const anchor = this.anchor;
    if (!anchor || !this.visual) return;
    const rows = this.view.rows();
    if (this.visual === "line") {
      const from = Math.min(anchor.row, this.cursor.row);
      const to = Math.max(anchor.row, this.cursor.row);
      this.view.selectLines(logicalStart(rows, from), logicalEnd(rows, to));
      return;
    }
    const [start, end] =
      anchor.row < this.cursor.row ||
      (anchor.row === this.cursor.row && anchor.col <= this.cursor.col)
        ? [anchor, this.cursor]
        : [this.cursor, anchor];
    const width = Math.max(1, rows.at(end.row)?.cells[end.col]?.width ?? 1);
    const cols = this.view.cols();
    this.view.select(
      start.col,
      start.row,
      (end.row - start.row) * cols + end.col + width - start.col,
    );
  }

  private startVisual(kind: "char" | "line"): void {
    if (this.visual === kind) {
      this.exitVisual();
      return;
    }
    this.anchor ??= this.cursor;
    this.visual = kind;
    this.controller.update({ mode: kind === "char" ? "VISUAL" : "VISUAL LINE" });
    this.drawSelection();
    this.options.changed();
  }

  exitVisual(): void {
    if (this.visual === null) return;
    this.anchor = null;
    this.visual = null;
    this.view.clearSelection();
    if (this.controller.snapshot().active === this.options.side)
      this.controller.update({ mode: "NORMAL" });
    this.options.changed();
  }

  escape(): void {
    this.pending = "";
    this.highlight = null;
    this.exitVisual();
    this.options.changed();
  }

  selection(): TerminalSelection | undefined {
    if (!this.anchor || !this.visual) return undefined;
    return { mode: this.visual, from: this.anchor, to: this.cursor };
  }

  selectedQuote(): SelectedQuote | undefined {
    const selection = this.selection();
    return selection && this.quoteOf(selection);
  }

  quote(): SelectedQuote {
    return this.quoteOf(this.selection() ?? { mode: "line", from: this.cursor, to: this.cursor });
  }

  private quoteOf(selection: TerminalSelection): SelectedQuote {
    return { mode: selection.mode, text: this.options.text(this.view.rows(), selection) };
  }

  private copy(text: string): void {
    const clipboard = this.controller.options.clipboard;
    if (clipboard) void copyText(text, clipboard, COPY_FAILURE);
  }

  matches(): TerminalMatch[] {
    if (!this.highlight) return [];
    const { top, height } = this.view.viewport();
    return terminalMatches(this.view.rows(), top, top + height - 1, this.highlight);
  }

  search(query: string, direction: 1 | -1, preview: boolean): boolean {
    this.searchOrigin ??= this.cursor;
    const origin = this.searchOrigin;
    if (!preview) this.searchOrigin = null;
    this.highlight = query || null;
    const found = query ? findTerminal(this.view.rows(), origin, query, direction) : null;
    if (found) this.moveTo(found.point);
    else if (preview) this.moveTo(origin);
    else this.options.changed();
    if (!preview) this.notifySearch(query, direction, found);
    return found !== null;
  }

  endSearch(): void {
    if (this.searchOrigin) this.moveTo(this.searchOrigin);
    this.searchOrigin = null;
    this.highlight = null;
    this.options.changed();
  }

  private notifySearch(query: string, direction: 1 | -1, found: { wrapped: boolean } | null) {
    if (!found) this.controller.notify(`見つかりません: ${query}`);
    else if (found.wrapped)
      this.controller.notify(
        direction === 1
          ? "末尾まで検索したので先頭から続けます"
          : "先頭まで検索したので末尾から続けます",
      );
  }

  private repeatSearch(reverse: boolean): void {
    const last = this.controller.lastSearch;
    if (!last) return;
    const direction = (reverse ? -last.direction : last.direction) as 1 | -1;
    this.highlight = last.query;
    const found = findTerminal(this.view.rows(), this.cursor, last.query, direction);
    if (found) this.moveTo(found.point);
    else this.options.changed();
    this.notifySearch(last.query, direction, found);
  }

  private scroll(delta: number): void {
    const { top } = this.view.viewport();
    this.view.scrollToLine(Math.max(0, top + delta));
  }

  builtin(key: string, count: number | undefined): boolean {
    const done = (handled = true) => {
      this.pending = "";
      if (this.controller.snapshot().number) this.controller.update({ number: "" });
      return handled;
    };
    const pending = this.pending;
    if (pending) {
      this.pending = "";
      const combo = pending + key;
      if (combo === "yy") {
        this.copy(this.quote().text);
        return done();
      }
      if (combo === "gg") key = "gg";
      else return done();
    }
    if ((key === "g" || key === "y") && !(key === "y" && this.visual)) {
      this.pending = key;
      return true;
    }
    if (key === "y") {
      const selected = this.selectedQuote();
      if (selected) this.copy(selected.text);
      this.exitVisual();
      return done();
    }
    if (key === "v" || key === "V") {
      this.startVisual(key === "v" ? "char" : "line");
      return done();
    }
    if (key === "/" || key === "?") {
      this.controller.openItemSearch(this.options.side, key === "/" ? 1 : -1);
      return done();
    }
    if (key === "n" || key === "N") {
      this.repeatSearch(key === "N");
      return done();
    }
    if (ignored.has(key)) return done();
    const height = this.view.viewport().height;
    const vertical = ["j", "k", "<Down>", "<Up>", "<C-d>", "<C-u>", "<C-f>", "<C-b>"].includes(key);
    const moved = moveTerminal(
      this.view.rows(),
      this.cursor,
      key,
      count,
      this.last(),
      vertical ? this.want : undefined,
      height,
    );
    if (!moved) return done(false);
    const paging = { "<C-d>": 0.5, "<C-u>": -0.5, "<C-f>": 1, "<C-b>": -1 }[key];
    if (paging !== undefined) this.scroll(moved.point.row - this.cursor.row);
    this.moveTo(moved.point, vertical ? moved.want : undefined);
    return done();
  }

  private atOutputEnd(): boolean {
    return this.visual === null && this.cursor.row >= this.last();
  }

  beforeOutput(): void {
    this.following = this.atOutputEnd();
  }

  afterOutput(): void {
    if (this.following && this.visual === null) {
      const cursor = this.view.cursor();
      if (!same(cursor, this.cursor)) {
        this.cursor = cursor;
        this.want = undefined;
      }
    }
    this.following = this.atOutputEnd();
    this.drawSelection();
    this.options.changed();
  }

  shift(cursor: TerminalRemoved, anchor: TerminalRemoved): void {
    if (cursor === 0 && (anchor === 0 || this.anchor === null)) return;
    if (anchor === "gone") this.exitVisual();
    else if (this.anchor) this.anchor = { ...this.anchor, row: this.anchor.row - anchor };
    this.cursor =
      cursor === "gone" ? { row: 0, col: 0 } : { ...this.cursor, row: this.cursor.row - cursor };
    this.drawSelection();
    this.options.changed();
  }

  click(point: TerminalPoint): void {
    if (this.view.mouseReporting()) return;
    this.exitVisual();
    const { top, height } = this.view.viewport();
    const row = Math.min(top + height - 1, point.row);
    this.moveTo(settleTerminal(this.view.rows(), { ...point, row }));
  }

  dragged(start: TerminalPoint, end: TerminalPoint): void {
    if (this.anchor && this.visual === "char" && same(this.anchor, start) && same(this.cursor, end))
      return;
    this.anchor = start;
    this.cursor = end;
    this.visual = "char";
    this.controller.update({ mode: "VISUAL" });
    this.options.changed();
  }
}
