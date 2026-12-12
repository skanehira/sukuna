import type { BufferController } from "../buffer/controller";
import type { FieldDef, FieldValue, LineInfo, SaveField } from "../buffer/line";
import { copyText } from "../buffer/clipboard";
import { menuAt, menuRun, numberMenus } from "../buffer/menu";
import { initialLine } from "../buffer/no-cursor";
import { findSeqLine } from "../buffer/seq-index";
import type { SavedPosition } from "../buffer/position-store";
import { displayValue, fieldText, readNumber, readText, stepField } from "./field-value";
import {
  canPlace,
  edgeLine,
  gotoLine,
  offsetLine,
  paragraphLine,
  searchLine,
  settleLine,
  stepLines,
  unitEnd,
  unitStart,
} from "./motions";

export const FIELD_SAVE_DELAY = 500;
export const RENDER_MARGIN = 100;

type Override = {
  value: FieldValue;
  state: "pending" | "saving" | "saved";
  scope?: string;
};
export type FieldEdit =
  | { kind: "text"; name: string; index: number; draft: string; saving: boolean }
  | {
      kind: "choice";
      name: string;
      index: number;
      cursor: number;
      digits: string;
      pending: string;
    };

export type ItemSource = {
  lines: LineInfo[];
  ready: boolean;
  placement?: { id: string };
  missingCursorTarget?: string;
  initialPosition?: { line: number; pending?: boolean };
};

export type ItemEnv = {
  controller: BufferController | null;
  side: string;
  view: string;
  rowHeight: number;
  keepRowHeights: boolean;
  temporary: boolean;
  followTail: boolean;
  posKey: () => string;
  onFieldSave?: SaveField;
  changed: () => void;
  focus: () => void;
};

const COPY_FAILURE = "クリップボードに書けませんでした";
const lineOnlyViews = new Set(["issue-design", "issue-diff"]);
const lineKey = (line: LineInfo) => line.id ?? `text:${line.text}`;

export class ItemModel {
  lines: LineInfo[];
  ready: boolean;
  cursor: number;
  anchor: number | null = null;
  highlight: string | null = null;
  edit: FieldEdit | null = null;
  scroller: HTMLElement | null = null;
  private pending = "";
  private searchOrigin: number | null = null;
  private overrides = new Map<string, Override>();
  private timer: { name: string; handle: ReturnType<typeof setTimeout> } | null = null;
  private heights = new Map<number, number>();
  private cursorRevision = 0;
  private settling: number | null = null;
  private linesVersion = 0;
  private source: { lines: LineInfo[]; ready: boolean };
  private placed: { id: string } | undefined;
  private initialPlacement: "waiting" | "measuring" | "done" = "waiting";
  private registered = false;
  private latest: ItemSource | null = null;
  private outside: (() => void)[] | null = null;
  private readonly env: ItemEnv;

  constructor(env: ItemEnv, lines: LineInfo[], ready: boolean, startLine?: number) {
    this.env = env;
    this.source = { lines, ready };
    this.lines = numberMenus(lines);
    this.ready = ready;
    this.cursor = this.lines.length ? unitStart(this.lines, initialLine(this.lines, startLine)) : 0;
  }

  private reach(effect: () => void): void {
    if (this.outside) this.outside.push(effect);
    else effect();
  }

  private active(): boolean {
    const controller = this.env.controller;
    return !controller || controller.snapshot().active === this.env.side;
  }

  refresh(): void {
    this.env.changed();
  }

  revision(): number {
    return this.cursorRevision;
  }

  fieldValue(field: FieldDef): FieldValue {
    return this.overrides.get(field.name)?.value ?? field.value;
  }

  saving(name: string): boolean {
    return this.overrides.get(name)?.state === "saving";
  }

  lineText(line: LineInfo): string {
    return line.field ? fieldText(line.field, this.fieldValue(line.field)) : line.text;
  }

  selection(): [number, number] | undefined {
    if (this.anchor === null) return undefined;
    const from = Math.min(this.anchor, this.cursor);
    const to = Math.max(this.anchor, this.cursor);
    return [from, unitEnd(this.lines, unitStart(this.lines, to)) - 1];
  }

  position(): SavedPosition {
    const info = this.lines[this.cursor];
    return {
      line: this.cursor,
      column: 0,
      topLine: this.topLine(),
      ...(info?.id ? { id: info.id } : {}),
      ...(info?.seq === undefined ? {} : { seq: info.seq }),
      ...(info?.seqLine === undefined ? {} : { seqLine: info.seqLine }),
    };
  }

  rowHeight(index: number): number {
    return this.heights.get(index) ?? this.env.rowHeight;
  }

  measure(index: number, height: number): void {
    if (height > 0) this.heights.set(index, height);
  }

  collapse(index: number): void {
    this.heights.set(index, 0);
  }

  offsetOf(index: number): number {
    let offset = 0;
    for (let at = 0; at < index && at < this.lines.length; at += 1) offset += this.rowHeight(at);
    return offset;
  }

  private indexAt(offset: number): number {
    let total = 0;
    for (let index = 0; index < this.lines.length; index += 1) {
      total += this.rowHeight(index);
      if (total > offset) return index;
    }
    return Math.max(0, this.lines.length - 1);
  }

  topLine(): number {
    return this.indexAt(this.scroller?.scrollTop ?? 0);
  }

  viewportRows(): number {
    const height = this.scroller?.clientHeight ?? 0;
    return Math.max(1, Math.floor(height / this.env.rowHeight));
  }

  renderRange(): [number, number] {
    const top = this.scroller?.scrollTop ?? 0;
    const height = this.scroller?.clientHeight ?? 0;
    const [start, end] =
      height === 0 || this.initialPlacement === "measuring"
        ? [this.cursor - RENDER_MARGIN, this.cursor + RENDER_MARGIN + 1]
        : [this.indexAt(top) - RENDER_MARGIN, this.indexAt(top + height - 1) + RENDER_MARGIN + 1];
    const from = Math.max(0, start);
    const to = Math.min(this.lines.length, end);
    return [menuRun(this.lines, from)?.start ?? from, to];
  }

  private scrollTo(top: number): void {
    if (this.scroller) this.scroller.scrollTop = Math.max(0, top);
  }

  scrollCursor(): void {
    this.reach(() => {
      this.revealCursor();
      this.settling = 0;
    });
  }

  finishInitialPlacement(): boolean {
    if (this.initialPlacement !== "measuring") return false;
    this.initialPlacement = "done";
    this.scrollCursor();
    return true;
  }

  settleScroll(): boolean {
    if (this.settling === null || !this.scroller) return false;
    const before = this.scroller.scrollTop;
    this.revealCursor();
    this.settling += 1;
    if (this.scroller.scrollTop !== before && this.settling < 3) return true;
    this.settling = null;
    return false;
  }

  private cursorRow(): number {
    return menuRun(this.lines, this.cursor)?.start ?? this.cursor;
  }

  private revealCursor(): void {
    const scroller = this.scroller;
    if (!scroller) return;
    const margin = 2 * this.env.rowHeight;
    const row = this.cursorRow();
    const top = this.offsetOf(row);
    const bottom = top + this.rowHeight(row);
    if (top - margin < scroller.scrollTop) this.scrollTo(top - margin);
    else if (
      scroller.clientHeight > 0 &&
      bottom + margin > scroller.scrollTop + scroller.clientHeight
    )
      this.scrollTo(bottom + margin - scroller.clientHeight);
  }

  scrollCursorTo(where: "top" | "center" | "bottom"): void {
    const height = this.scroller?.clientHeight ?? 0;
    const top = this.offsetOf(this.cursorRow());
    const row = this.rowHeight(this.cursorRow());
    this.scrollTo(
      where === "top" ? top : where === "center" ? top - (height - row) / 2 : top + row - height,
    );
  }

  remember(): void {
    this.reach(() => {
      if (!this.env.temporary)
        this.env.controller?.positions.setPosition(this.env.posKey(), this.position());
    });
  }

  moveCursor(next: number, scroll = true): void {
    if (this.latest?.initialPosition?.pending) this.initialPlacement = "done";
    const target = Math.max(0, Math.min(next, Math.max(0, this.lines.length - 1)));
    if (target !== this.cursor) {
      this.cursorRevision += 1;
      const field = this.lines[this.cursor]?.field;
      if (this.timer && field?.name === this.timer.name) this.flushField();
    }
    this.cursor = target;
    if (scroll) this.scrollCursor();
    this.remember();
    this.env.controller?.update({});
    this.env.changed();
  }

  place(position: SavedPosition): void {
    const byId = position.id ? this.lines.findIndex((line) => line.id === position.id) : -1;
    const bySeq =
      byId < 0 && position.seq !== undefined
        ? findSeqLine(this.lines, position.seq, position.seqLine)
        : null;
    const requested = byId >= 0 ? byId : (bySeq ?? position.line);
    const clamped = Math.max(0, Math.min(requested, this.lines.length - 1));
    this.moveCursor(settleLine(this.lines, this.cursor, clamped), false);
    this.scrollTo(this.offsetOf(Math.max(0, position.topLine + requested - position.line)));
    this.remember();
  }

  jumpTo(line: number, topLine?: number): void {
    const clamped = Math.max(0, Math.min(line, this.lines.length - 1));
    this.moveCursor(settleLine(this.lines, clamped, clamped), topLine === undefined);
    if (topLine !== undefined) this.scrollTo(this.offsetOf(topLine));
  }

  private setLines(next: LineInfo[]): void {
    this.linesVersion += 1;
    if (this.env.keepRowHeights) {
      for (const index of this.heights.keys()) {
        const id = next[index]?.id;
        if (!id || this.lines[index]?.id !== id) this.heights.delete(index);
      }
    } else this.heights.clear();
    this.lines = numberMenus(next);
  }

  private updateEdit(previous: LineInfo[]): void {
    const edit = this.edit;
    if (!edit) return;
    const index = this.lines.findIndex((line) => line.field?.name === edit.name);
    if (index < 0) {
      this.closeEdit();
      return;
    }
    if (edit.kind === "text") {
      this.edit = { ...edit, index };
      return;
    }
    const previousField = previous[edit.index]?.field;
    const nextField = this.lines[index]?.field;
    const before = previousField?.options ?? [];
    const after = nextField?.options ?? [];
    const value = before[edit.cursor]?.value;
    const cursor = after.findIndex((option) => option.value === value);
    const prefix = edit.digits.replace(/^0+/, "");
    const longerList = before.length >= after.length ? before : after;
    const renumbered =
      edit.digits &&
      longerList.some(
        (_, index) =>
          String(index + 1).startsWith(prefix) && before[index]?.value !== after[index]?.value,
      );
    if (cursor < 0 || renumbered || previousField?.editScope !== nextField?.editScope) {
      this.closeEdit();
      return;
    }
    this.edit = { ...edit, index, cursor };
  }

  replaceAll(
    next: LineInfo[],
    options: { missingCursorTarget?: string; ready?: boolean; position?: { line: number } } = {},
  ): void {
    const previous = this.lines;
    const cursorId = previous[this.cursor]?.id;
    const anchorId = this.anchor === null ? undefined : previous[this.anchor]?.id;
    const range = this.selection();
    const selectedKeys = range ? previous.slice(range[0], range[1] + 1).map(lineKey) : [];
    for (const [name, override] of this.overrides) {
      if (
        (override.state === "saved" && this.edit?.name !== name) ||
        (override.scope !== undefined &&
          next.find((line) => line.field?.name === name)?.field?.editScope !== override.scope)
      ) {
        this.overrides.delete(name);
      }
    }
    this.setLines(next);
    this.ready = options.ready ?? true;
    this.updateEdit(previous);
    let cursor: number;
    if (options.position && this.lines.length) {
      cursor = initialLine(this.lines, Math.min(options.position.line, this.lines.length - 1));
    } else {
      const byId =
        cursorId === undefined ? -1 : this.lines.findIndex((line) => line.id === cursorId);
      const fallback =
        byId < 0 && options.missingCursorTarget
          ? this.lines.findIndex((line) => line.id === options.missingCursorTarget)
          : -1;
      cursor =
        byId >= 0
          ? byId
          : fallback >= 0
            ? fallback
            : Math.min(this.cursor, Math.max(0, this.lines.length - 1));
    }
    const controller = this.env.controller;
    const number = Number(controller?.snapshot().number);
    const menuId = number ? menuAt(previous, number)?.line.id : undefined;
    if (options.missingCursorTarget && menuId && menuAt(this.lines, number)?.line.id !== menuId) {
      const fallback = this.lines.findIndex((line) => line.id === options.missingCursorTarget);
      if (fallback >= 0) cursor = fallback;
      if (controller?.snapshot().active === this.env.side)
        this.reach(() => controller.update({ number: "" }));
    }
    if (this.anchor !== null) {
      const anchor =
        anchorId === undefined ? -1 : this.lines.findIndex((line) => line.id === anchorId);
      const head =
        cursorId === undefined ? -1 : this.lines.findIndex((line) => line.id === cursorId);
      const from = Math.min(anchor, head);
      const to = Math.max(anchor, head);
      const same =
        anchor >= 0 &&
        head >= 0 &&
        this.lines
          .slice(from, to + 1)
          .map(lineKey)
          .join("\n") === selectedKeys.join("\n");
      if (!same) this.exitVisual();
      else {
        this.anchor = anchor;
        cursor = head;
      }
    }
    this.cursor = this.lines.length ? settleLine(this.lines, cursor, cursor) : 0;
    if (options.position && this.initialPlacement !== "measuring") this.scrollCursor();
    this.remember();
    this.reach(() => this.env.changed());
  }

  sync(next: ItemSource): void {
    this.latest = next;
    const placement = next.placement;
    const placed =
      this.registered && placement && placement !== this.placed
        ? next.lines.findIndex((line) => line.id === placement.id)
        : -1;
    const initial =
      this.registered &&
      this.initialPlacement === "waiting" &&
      next.initialPosition &&
      !next.initialPosition.pending &&
      next.lines.length
        ? Math.min(next.initialPosition.line, next.lines.length - 1)
        : -1;
    if (initial >= 0) this.initialPlacement = "measuring";
    const target = placed >= 0 ? placed : initial;
    if (next.lines === this.source.lines && next.ready === this.source.ready && target < 0) return;
    this.source = { lines: next.lines, ready: next.ready };
    if (placed >= 0) this.placed = placement;
    this.outside ??= [];
    this.replaceAll(next.lines, {
      ready: next.ready,
      missingCursorTarget: next.missingCursorTarget,
      ...(target >= 0 ? { position: { line: target } } : {}),
    });
  }

  register(): void {
    this.registered = true;
    if (this.latest) this.sync(this.latest);
  }

  flushOutside(): boolean {
    const effects = this.outside;
    if (!effects) return false;
    this.outside = null;
    effects.forEach((effect) => effect());
    return true;
  }

  append(more: LineInfo[]): void {
    const onLast = this.lines.length === 0 || this.cursor >= this.lines.length - 1;
    const follow = this.env.followTail && onLast && this.anchor === null && !this.pending;
    this.setLines([...this.lines, ...more]);
    if (follow && this.lines.length) this.moveCursor(edgeLine(this.lines, "last"));
    else this.env.changed();
  }

  replace(from: number, to: number, more: LineInfo[]): void {
    const start = Math.max(0, Math.min(from, this.lines.length));
    const end = Math.max(start, Math.min(to, this.lines.length));
    const next = [...this.lines.slice(0, start), ...more, ...this.lines.slice(end)];
    let cursor = this.cursor;
    if (cursor >= start && cursor < end)
      cursor = Math.min(cursor, start + Math.max(0, more.length - 1));
    else if (cursor >= end) cursor += more.length - (end - start);
    this.setLines(next);
    this.cursor = this.lines.length ? settleLine(this.lines, cursor, cursor) : 0;
    this.env.changed();
  }

  enterVisual(): void {
    this.anchor = this.cursor;
    this.env.controller?.update({ mode: "VISUAL LINE" });
    this.env.changed();
  }

  exitVisual(): void {
    if (this.anchor === null) return;
    this.anchor = null;
    this.reach(() => {
      if (this.active()) this.env.controller?.update({ mode: "NORMAL" });
      this.env.changed();
    });
  }

  selectedText(): string {
    const [from, to] = this.selection() ?? [this.cursor, unitEnd(this.lines, this.cursor) - 1];
    return this.lines
      .slice(from, to + 1)
      .map((line) => this.lineText(line))
      .join("\n");
  }

  private copy(): void {
    const clipboard = this.env.controller?.options.clipboard;
    if (clipboard) void copyText(this.selectedText(), clipboard, COPY_FAILURE);
    this.exitVisual();
  }

  private searchTexts(): string[] {
    return this.lines.map((line) => this.lineText(line));
  }

  search(query: string, direction: 1 | -1, preview: boolean): boolean {
    this.searchOrigin ??= this.cursor;
    const origin = this.searchOrigin;
    if (!preview) this.searchOrigin = null;
    this.highlight = query || null;
    const found = query ? searchLine(this.searchTexts(), origin, query, direction) : null;
    if (found) this.moveCursor(unitStart(this.lines, found.index));
    else if (preview) this.moveCursor(origin);
    else this.env.changed();
    if (!preview) this.notifySearch(query, direction, found);
    return found !== null;
  }

  endSearch(): void {
    if (this.searchOrigin !== null) this.moveCursor(this.searchOrigin);
    this.searchOrigin = null;
    this.highlight = null;
    this.env.changed();
  }

  private notifySearch(query: string, direction: 1 | -1, found: { wrapped: boolean } | null): void {
    const controller = this.env.controller;
    if (!found) controller?.notify(`見つかりません: ${query}`);
    else if (found.wrapped)
      controller?.notify(
        direction === 1
          ? "末尾まで検索したので先頭から続けます"
          : "先頭まで検索したので末尾から続けます",
      );
  }

  private repeatSearch(reverse: boolean): void {
    const last = this.env.controller?.lastSearch;
    if (!last) return;
    const direction = (reverse ? -last.direction : last.direction) as 1 | -1;
    this.highlight = last.query;
    const found = searchLine(this.searchTexts(), this.cursor, last.query, direction);
    if (found) this.moveCursor(unitStart(this.lines, found.index));
    else this.env.changed();
    this.notifySearch(last.query, direction, found);
  }

  escape(): void {
    this.pending = "";
    this.highlight = null;
    this.exitVisual();
    this.env.changed();
  }

  builtin(key: string, count: number | undefined): boolean {
    const controller = this.env.controller;
    const done = (handled = true) => {
      this.pending = "";
      if (controller?.snapshot().number) controller.update({ number: "" });
      return handled;
    };
    const pending = this.pending;
    if (pending) {
      this.pending = "";
      const combo = pending + key;
      if (combo === "gg") {
        this.moveCursor(
          count ? gotoLine(this.lines, this.cursor, count) : edgeLine(this.lines, "first"),
        );
        return done();
      }
      if (combo === "zt" || combo === "zz" || combo === "zb") {
        this.scrollCursorTo(combo === "zt" ? "top" : combo === "zz" ? "center" : "bottom");
        this.env.changed();
        return done();
      }
      if (combo === "yy") {
        this.copy();
        return done();
      }
      done();
    }
    const rows = this.viewportRows();
    switch (key) {
      case "j":
      case "<Down>":
        this.moveCursor(stepLines(this.lines, this.cursor, count ?? 1));
        return done();
      case "k":
      case "<Up>":
        this.moveCursor(stepLines(this.lines, this.cursor, -(count ?? 1)));
        return done();
      case "G":
        this.moveCursor(
          count ? gotoLine(this.lines, this.cursor, count) : edgeLine(this.lines, "last"),
        );
        return done();
      case "<C-d>":
      case "<C-u>":
      case "<C-f>":
      case "<C-b>": {
        const size = key === "<C-d>" || key === "<C-u>" ? Math.max(1, Math.floor(rows / 2)) : rows;
        const delta = key === "<C-d>" || key === "<C-f>" ? size : -size;
        this.scrollTo((this.scroller?.scrollTop ?? 0) + delta * this.env.rowHeight);
        this.moveCursor(offsetLine(this.lines, this.cursor, delta));
        return done();
      }
      case "{":
      case "}":
        this.moveCursor(paragraphLine(this.lines, this.cursor, key === "}" ? 1 : -1));
        return done();
      case "/":
      case "?":
        controller?.openItemSearch(this.env.side, key === "/" ? 1 : -1);
        return done();
      case "n":
      case "N":
        this.repeatSearch(key === "N");
        return done();
      case "V":
      case "v":
      case "<C-v>":
        if (key === "v" && lineOnlyViews.has(this.env.view)) return done();
        if (this.anchor === null) this.enterVisual();
        else this.exitVisual();
        return done();
      case "y":
        if (this.anchor !== null) {
          this.copy();
          return done();
        }
        this.pending = "y";
        return true;
      case "g":
      case "z":
        this.pending = key;
        return true;
      case "h":
      case "l":
      case "w":
      case "b":
      case "e":
      case "0":
      case "^":
      case "$":
      case "f":
      case "t":
      case ";":
      case ",":
      case "*":
        return done();
      default:
        return done(false);
    }
  }

  private currentField(): { line: LineInfo; field: FieldDef } | null {
    const line = this.lines[this.cursor];
    return line?.field ? { line, field: line.field } : null;
  }

  private canEditField(field: FieldDef): boolean {
    return field.editable && !this.saving(field.name) && (field.canEdit?.() ?? true);
  }

  openField(): boolean {
    const current = this.currentField();
    if (!current || !this.canEditField(current.field)) return Boolean(current);
    const { field } = current;
    if (field.type === "toggle") {
      void this.save(field, !this.fieldValue(field));
      return true;
    }
    return this.editField();
  }

  editField(): boolean {
    const current = this.currentField();
    if (!current) return false;
    const { field } = current;
    if (!field.editable || field.type === "toggle") return true;
    this.flushField();
    if (!this.canEditField(field)) return true;
    const value = this.fieldValue(field);
    if (field.type === "text" || field.type === "number") {
      this.edit = {
        kind: "text",
        name: field.name,
        index: this.cursor,
        draft: String(value),
        saving: false,
      };
      this.env.controller?.update({ mode: "INSERT", field: "text" });
    } else {
      field.onOpen?.();
      const options = field.options ?? [];
      const at = options.findIndex((option) =>
        Array.isArray(value) ? value.includes(option.value) : option.value === String(value),
      );
      this.edit = {
        kind: "choice",
        name: field.name,
        index: this.cursor,
        cursor: Math.max(0, at),
        digits: "",
        pending: "",
      };
      this.env.controller?.update({ field: "choice" });
    }
    this.env.changed();
    return true;
  }

  setDraft(draft: string): void {
    if (this.edit?.kind !== "text") return;
    this.edit = { ...this.edit, draft };
    this.env.changed();
  }

  closeEdit(refocus = true): void {
    if (!this.edit) return;
    const text = this.edit.kind === "text";
    this.edit = null;
    this.reach(() => {
      if (this.active())
        this.env.controller?.update(text ? { mode: "NORMAL", field: null } : { field: null });
      this.env.changed();
      if (refocus && this.active()) this.env.focus();
    });
  }

  async submitText(): Promise<void> {
    const edit = this.edit;
    const line = edit && this.lines[edit.index];
    if (edit?.kind !== "text" || edit.saving || !line?.field) return;
    const field = line.field;
    const read =
      field.type === "number" ? readNumber(field, edit.draft) : readText(field, edit.draft);
    if (!read.ok) {
      this.env.controller?.notify(read.message, "error");
      return;
    }
    this.edit = { ...edit, saving: true };
    this.env.changed();
    const saved = await this.save(field, read.value);
    if (this.edit?.kind !== "text" || this.edit.name !== field.name) return;
    if (saved) this.closeEdit();
    else {
      this.edit = { ...this.edit, saving: false };
      this.env.changed();
    }
  }

  stepField(delta: number): boolean {
    const current = this.currentField();
    if (!current) return false;
    const { field } = current;
    if (!this.canEditField(field)) return true;
    if (field.type !== "number" && field.type !== "choice") return true;
    const value = stepField(field, this.fieldValue(field), delta);
    if (value === this.fieldValue(field)) return true;
    this.overrides.set(field.name, { value, state: "pending", scope: field.editScope });
    if (this.timer) clearTimeout(this.timer.handle);
    this.timer = {
      name: field.name,
      handle: setTimeout(() => this.flushField(), FIELD_SAVE_DELAY),
    };
    this.env.changed();
    return true;
  }

  flushField(): void {
    const timer = this.timer;
    if (!timer) return;
    clearTimeout(timer.handle);
    this.timer = null;
    const line = this.lines.find((value) => value.field?.name === timer.name);
    const override = this.overrides.get(timer.name);
    if (!override) return;
    if (!line?.field || override.scope !== line.field.editScope || !this.canEditField(line.field)) {
      this.overrides.delete(timer.name);
      this.env.changed();
      return;
    }
    void this.save(line.field, override.value);
  }

  choose(index: number): void {
    const edit = this.edit;
    const field = edit?.kind === "choice" ? this.lines[edit.index]?.field : undefined;
    const option = field?.options?.[index];
    if (edit?.kind !== "choice" || !field || !option) {
      if (edit?.kind === "choice" && edit.digits)
        this.env.controller?.notify(`${edit.digits} 番の操作は、この画面にありません`, "error");
      if (edit?.kind === "choice") this.edit = { ...edit, digits: "" };
      this.env.changed();
      return;
    }
    if (!this.canEditField(field)) {
      if (field.type !== "multi") this.closeEdit();
      return;
    }
    if (field.type === "multi") {
      const chosen = this.fieldValue(field);
      const current = Array.isArray(chosen) ? chosen : [];
      const next = (field.options ?? [])
        .map((item) => item.value)
        .filter((value) =>
          value === option.value ? !current.includes(value) : current.includes(value),
        );
      this.edit = { ...edit, cursor: index, digits: "" };
      void this.save(field, next);
      this.env.changed();
      return;
    }
    this.closeEdit();
    void this.save(field, option.value);
  }

  moveChoice(key: string): boolean {
    const edit = this.edit;
    if (edit?.kind !== "choice") return false;
    const count = this.lines[edit.index]?.field?.options?.length ?? 0;
    const pending = edit.pending;
    let cursor = edit.cursor;
    if (key === "j" || key === "<Down>") cursor += 1;
    else if (key === "k" || key === "<Up>") cursor -= 1;
    else if (key === "G") cursor = count - 1;
    else if (key === "g" && pending === "g") cursor = 0;
    else if (key === "g") {
      this.edit = { ...edit, pending: "g" };
      return true;
    } else return false;
    this.edit = {
      ...edit,
      cursor: Math.max(0, Math.min(count - 1, cursor)),
      pending: "",
      digits: "",
    };
    this.env.changed();
    return true;
  }

  typeChoiceDigit(digit: string): void {
    if (this.edit?.kind !== "choice") return;
    this.edit = { ...this.edit, digits: this.edit.digits + digit };
    this.env.changed();
  }

  private async save(field: FieldDef, value: FieldValue): Promise<boolean> {
    const save = this.env.onFieldSave;
    if (!save || !this.canEditField(field)) return false;
    const saving: Override = { value, state: "saving", scope: field.editScope };
    this.overrides.set(field.name, saving);
    this.env.changed();
    const version = this.linesVersion;
    try {
      if (field.editScope === undefined) await save(field.name, value);
      else await save(field.name, value, field.editScope);
      if (this.overrides.get(field.name) === saving) {
        if (!field.valueFromServer && this.linesVersion === version)
          this.overrides.set(field.name, { ...saving, state: "saved" });
        else this.overrides.delete(field.name);
      }
      return true;
    } catch (error) {
      if (this.overrides.get(field.name) === saving) this.overrides.delete(field.name);
      this.env.controller?.notify(
        error instanceof Error ? error.message : `${field.label}を書き換えられませんでした`,
        "error",
      );
      return false;
    } finally {
      this.env.changed();
    }
  }

  display(field: FieldDef): string {
    return displayValue(field, this.fieldValue(field));
  }

  canPlaceAt(index: number): boolean {
    return canPlace(this.lines, index);
  }
}
