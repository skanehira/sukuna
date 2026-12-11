import type { EditorState, Range } from "@codemirror/state";
import { Decoration, type EditorView, WidgetType } from "@codemirror/view";
import { BOUNDARY, bandOf, speakerBand, type Band } from "./band";
import {
  columnSpans,
  columnWidth,
  imageRun,
  type ColumnDef,
  type LineInfo,
  type LineKind,
} from "./line";
import { menuRun } from "./menu";
import {
  BAND_AI,
  BAND_FIRST,
  BAND_LAST,
  BAND_YOU,
  COLUMN,
  COLUMN_HANG,
  KIND_CLASS,
  MENU,
  MENU_BUTTON,
  MENU_BUTTON_DANGER,
  MENU_BUTTON_DONE,
  MENU_BUTTON_MAIN,
  MENU_CURSOR,
  MENU_DANGER,
  MENU_DESCRIPTION,
  MENU_DONE,
  MENU_GAP,
  MENU_MAIN,
  MENU_NAME,
  MENU_NUMBER,
  MENU_SELECTED,
  STRONG,
  TOOL_ELBOW,
  speakerTagClass,
  toneClass,
} from "./theme";

const PAD: Partial<Record<LineKind, number>> = { heading: 14, speaker: 4, section: 8 };

const TOOL_RESULT_HEAD = "  ⎿";

export function isBody(line: LineInfo | undefined): boolean {
  return line !== undefined && !BOUNDARY.has(line.kind) && line.kind !== "menu";
}

function paddingStyle(lines: LineInfo[], index: number): string | null {
  const base = PAD[lines[index].kind] ?? 0;
  return base === 0 ? null : `padding-top:${base}px`;
}

function columnClasses(def: ColumnDef | undefined, index: number): string[] {
  const classes = [COLUMN];
  for (const name of def?.classes?.[index]?.split(" ") ?? []) {
    if (name !== "") classes.push(name);
  }
  return classes;
}

function columnStyle(def: ColumnDef | undefined, index: number): string | null {
  const width = columnWidth(def?.widths ?? [], index);
  const align = def?.align?.[index];
  const parts: string[] = [];
  if (width !== null) parts.push(`width:${width}`);
  if (align === "right") parts.push("text-align:right");
  if (def?.wrap) parts.push("vertical-align:top");
  if (def?.wrap?.[index]) parts.push("white-space:pre-wrap", "overflow-wrap:anywhere");
  return parts.length === 0 ? null : parts.join(";");
}

function mark(
  lineFrom: number,
  span: { from: number; to: number },
  classes: string[],
  style: string | null,
): Range<Decoration> {
  if (span.from === span.to) {
    return Decoration.widget({ widget: new EmptyColumn(classes.join(" "), style), side: 1 }).range(
      lineFrom + span.from,
    );
  }
  return Decoration.mark({
    class: classes.join(" "),
    ...(style === null ? {} : { attributes: { style } }),
  }).range(lineFrom + span.from, lineFrom + span.to);
}

class EmptyColumn extends WidgetType {
  private readonly classes: string;
  private readonly style: string | null;

  constructor(classes: string, style: string | null) {
    super();
    this.classes = classes;
    this.style = style;
  }

  toDOM(view: EditorView): HTMLElement {
    const span = view.dom.ownerDocument.createElement("span");
    span.className = this.classes;
    if (this.style !== null) span.setAttribute("style", this.style);
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function progressStyle(parts: number[]): string {
  let cursor = 0;
  const colors = ["done", "doing", "wait", "line"];
  const gradient = colors.map((color, index) => {
    const from = cursor;
    cursor = Math.min(100, cursor + Math.max(0, parts[index] ?? 0) * 100);
    return `var(--color-${color}) ${from}% ${cursor}%`;
  });
  return `background:linear-gradient(to right,${gradient.join(",")}) center / 100% 6px no-repeat`;
}

function lineDecoration(
  lines: LineInfo[],
  index: number,
  band: Band | null,
  def: ColumnDef | undefined,
  end = index + 1,
): Decoration {
  const line = lines[index];
  const classes = [`${KIND_CLASS}${line.kind}`];
  if (line.kind === "menu") {
    classes.push(MENU);
  } else if (isBody(line) && band !== null) {
    classes.push(band === "you" ? BAND_YOU : BAND_AI);
    if (!isBody(lines[index - 1])) classes.push(BAND_FIRST);
    if (!isBody(lines[end])) classes.push(BAND_LAST);
  }
  const disclosure = line.disclosure !== undefined && line.id !== undefined;
  if (disclosure)
    classes.push("cursor-pointer", "focus-visible:outline", "focus-visible:-outline-offset-1");
  if (line.strong === true) classes.push(STRONG);
  if (line.tone !== undefined) classes.push(toneClass(line.tone));
  if (line.kind === "pair" && (def?.widths[0] ?? 0) > 0) classes.push(COLUMN_HANG);

  const style = [
    paddingStyle(lines, index),
    line.progress ? progressStyle(line.progress) : null,
    line.kind === "pair" && (def?.widths[0] ?? 0) > 0
      ? `padding-left:calc(${def?.widths[0]}rem + 16px);text-indent:calc(-${def?.widths[0]}rem - 8px)`
      : null,
  ]
    .filter((value): value is string => value !== null)
    .join(";");

  return Decoration.line({
    class: classes.join(" "),
    attributes: {
      ...(style === "" ? {} : { style }),
      ...(disclosure
        ? {
            role: "button",
            tabindex: "0",
            "aria-expanded": String(line.disclosure),
            "data-buffer-disclosure": line.id!,
          }
        : {}),
    },
  });
}

class MenuDescription extends WidgetType {
  private readonly text: string;

  constructor(text: string) {
    super();
    this.text = text;
  }

  eq(other: MenuDescription): boolean {
    return other.text === this.text;
  }

  toDOM(view: EditorView): HTMLElement {
    const element = view.dom.ownerDocument.createElement("div");
    element.className = MENU_DESCRIPTION;
    element.textContent = this.text;
    return element;
  }
}

type MenuState = { cursor: number; selected: [number, number] | null };

export function menuState(state: EditorState): MenuState {
  const { main } = state.selection;
  const cursor = state.doc.lineAt(main.head).number - 1;
  if (main.empty) return { cursor, selected: null };
  return {
    cursor,
    selected: [state.doc.lineAt(main.from).number - 1, state.doc.lineAt(main.to - 1).number - 1],
  };
}

function menuDecorations(
  state: EditorState,
  lines: LineInfo[],
  index: number,
  menu: MenuState,
): Range<Decoration>[] {
  const line = lines[index];
  const run = menuRun(lines, index)!;
  const docLine = state.doc.line(index + 1);
  const [number, name] = columnSpans(line);
  const ranges: Range<Decoration>[] = [];
  if (index === run.start)
    ranges.push(lineDecoration(lines, index, null, undefined).range(docLine.from));
  if (number === undefined || name === undefined) return ranges;
  const cursor = menu.cursor >= run.start && menu.cursor < run.end ? menu.cursor : null;
  const selected = menu.selected !== null && index >= menu.selected[0] && index <= menu.selected[1];
  const button = [MENU_BUTTON];
  if (line.main === true) button.push(MENU_BUTTON_MAIN);
  if (line.danger === true) button.push(MENU_BUTTON_DANGER);
  if (line.done === true && line.danger !== true) button.push(MENU_BUTTON_DONE);
  if (cursor === index) button.push(MENU_CURSOR);
  if (selected) button.push(MENU_SELECTED);
  const nameClasses = [MENU_NAME];
  if (line.main === true) nameClasses.push(MENU_MAIN);
  if (line.danger === true) nameClasses.push(MENU_DANGER);
  if (line.done === true) nameClasses.push(MENU_DONE);
  const at = (offset: number) => docLine.from + offset;
  ranges.push(Decoration.mark({ class: button.join(" ") }).range(at(number.from), at(name.to)));
  if (number.to > number.from)
    ranges.push(
      Decoration.mark({
        class: line.main === true ? `${MENU_NUMBER} ${MENU_MAIN}` : MENU_NUMBER,
      }).range(at(number.from), at(number.to)),
    );
  if (name.from > number.to)
    ranges.push(Decoration.mark({ class: MENU_GAP }).range(at(number.to), at(name.from)));
  if (name.to > name.from)
    ranges.push(
      Decoration.mark({ class: nameClasses.join(" ") }).range(at(name.from), at(name.to)),
    );
  const hiddenTo = index + 1 < run.end ? state.doc.line(index + 2).from : docLine.to;
  if (hiddenTo > at(name.to)) ranges.push(Decoration.replace({}).range(at(name.to), hiddenTo));
  const description = cursor === null ? undefined : lines[cursor].cols;
  if (index === run.end - 1 && description?.[2])
    ranges.push(
      Decoration.widget({
        widget: new MenuDescription(`${description[1]}: ${description[2]}`),
        block: true,
        side: 1,
      }).range(docLine.to),
    );
  return ranges;
}

export function buildDecorations(
  state: EditorState,
  lines: LineInfo[],
  from: number,
  to: number,
  columns: ColumnDef[],
): Range<Decoration>[] {
  const ranges: Range<Decoration>[] = [];
  let band = from === 0 ? null : bandOf(lines, from - 1);
  const menu = menuState(state);

  for (let index = from; index < to && index < lines.length; index += 1) {
    if (index + 1 > state.doc.lines) break;
    const line = lines[index];
    const docLine = state.doc.line(index + 1);
    const def = columns.find((column) => column.name === line.colDef);

    if (line.kind === "menu") {
      ranges.push(...menuDecorations(state, lines, index, menu));
      continue;
    }

    if (line.kind === "speaker") {
      band = speakerBand(line);
    } else if (BOUNDARY.has(line.kind)) {
      band = null;
    }

    const images = imageRun(lines, index);
    if (images) {
      if (index === images.start)
        ranges.push(lineDecoration(lines, index, band, def, images.end).range(docLine.from));
      continue;
    }

    ranges.push(lineDecoration(lines, index, band, def).range(docLine.from));

    if (line.kind === "speaker" && docLine.length > 0 && band !== null) {
      ranges.push(
        Decoration.mark({ class: speakerTagClass(band) }).range(docLine.from, docLine.to),
      );
    }

    if (line.kind === "tool" && line.text.startsWith(TOOL_RESULT_HEAD)) {
      const elbow = docLine.from + TOOL_RESULT_HEAD.length - 1;
      ranges.push(Decoration.mark({ class: TOOL_ELBOW }).range(elbow, elbow + 1));
    }

    const spans = columnSpans(line);
    spans.forEach((span, columnIndex) => {
      ranges.push(
        mark(docLine.from, span, columnClasses(def, columnIndex), columnStyle(def, columnIndex)),
      );
    });
  }

  return ranges;
}
