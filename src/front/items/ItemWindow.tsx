import {
  memo,
  useCallback,
  useContext,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
// oxlint-disable-next-line no-restricted-imports -- 外部システムとの同期: ウィンドウを画面の土台 (BufferController) に登録し、外すときに保存を待つ値を送る
import { useEffect } from "react";
import type { BufferHandle } from "../buffer/Buffer";
import {
  BufferControllerContext,
  ScreenOpeningContext,
  windowId,
  type ItemKeyTarget,
  type WindowHandle,
} from "../buffer/controller";
import { FrameContext } from "../buffer/Frame";
import { eventKey } from "../buffer/keymap/notation";
import { columnWidth, type ColumnDef, type FieldValue, type LineInfo } from "../buffer/line";
import type { BufferMarks } from "../buffer/marks";
import type { SavedPosition } from "../buffer/position-store";
import { findSeqLine } from "../buffer/seq-index";
import type { BufferSide } from "../buffer/theme";
import { FieldRow } from "./FieldRow";
import { ItemModel } from "./item-model";
import { MarkdownBlock } from "./MarkdownBlock";
import { highlighted } from "./highlighted";
import { settleLine, unitEnd } from "./motions";

export type ItemWindowProps = {
  side: BufferSide;
  posKey?: string;
  viewName?: string;
  name?: string;
  lines: LineInfo[];
  columns?: ColumnDef[];
  startLine?: number;
  marks?: BufferMarks;
  followTail?: boolean;
  restorePosition?: boolean;
  temporary?: boolean;
  ready?: boolean;
  placement?: { id: string };
  missingCursorTarget?: string;
  onReady: (handle: BufferHandle) => void;
  onFieldSave?: (name: string, value: FieldValue) => Promise<void>;
};

const METRICS: Record<BufferSide, { fontSize: number; lineHeight: number; markWidth: number }> = {
  tree: { fontSize: 13, lineHeight: 26, markWidth: 16 },
  list: { fontSize: 14, lineHeight: 26, markWidth: 24 },
  table: { fontSize: 14, lineHeight: 26, markWidth: 20 },
  main: { fontSize: 14, lineHeight: 26, markWidth: 20 },
  right: { fontSize: 13, lineHeight: 22, markWidth: 16 },
};
const MENU_WIDTHS = [1.4, 17, 13];
const MENU_SHARE = 76;
const TONE = { wait: "text-wait", doing: "text-doing", done: "text-done", muted: "text-muted" };
const noSubscribe = () => () => {};
const noSnapshot = () => null;

function Columns({
  line,
  def,
  query,
  hideNumber,
}: {
  line: LineInfo;
  def: ColumnDef | undefined;
  query: string | null;
  hideNumber: boolean;
}) {
  const menu = line.kind === "menu";
  const widths = def?.widths ?? (menu ? MENU_WIDTHS : []);
  const cols = line.cols ?? [];
  return cols.map((text, index) => {
    const width = columnWidth(widths, index, menu ? MENU_SHARE : undefined);
    const classes: string[] = [];
    if (menu && index === 0)
      classes.push(
        `box-border rounded border text-center font-mono text-[11px] ${line.main ? "border-accent text-accent" : "border-line text-muted"}`,
      );
    if (menu && index === 1)
      classes.push(
        `text-[13px] ${line.main ? "font-bold" : "font-medium"} ${line.danger ? "text-wait" : line.done ? "text-accent" : ""}`,
      );
    if (menu && index === 2) classes.push("text-[12px] text-muted");
    if (line.kind === "pair" && index === 0) classes.push("text-muted");
    if (line.kind === "section" && index === 1)
      classes.push("font-mono text-[12px] font-normal text-muted");
    if (def?.classes?.[index]) classes.push(def.classes[index]);
    const align = menu ? undefined : def?.align?.[index];
    return (
      <span key={index}>
        {index > 0 ? "  " : null}
        <span
          className={classes.join(" ")}
          style={{
            display: "inline-block",
            textIndent: 0,
            verticalAlign: "bottom",
            whiteSpace: def?.wrap?.[index] ? "pre-wrap" : "pre",
            ...(def?.wrap?.[index] ? { overflowWrap: "anywhere" as const } : {}),
            overflow: "hidden",
            textOverflow: "ellipsis",
            ...(width ? { width } : {}),
            ...(align === "right" ? { textAlign: "right" as const } : {}),
            ...(def?.wrap ? { verticalAlign: "top" } : {}),
          }}
        >
          {menu && index === 0 && hideNumber ? "" : highlighted(text, query)}
        </span>
      </span>
    );
  });
}

function rowClass(
  line: LineInfo,
  previous: LineInfo | undefined,
  next: LineInfo | undefined,
  side: BufferSide,
): string {
  const classes: string[] = [];
  switch (line.kind) {
    case "heading":
      classes.push(
        side === "tree"
          ? "text-[12px] text-muted"
          : "rounded-none border-b border-line pt-[14px] pb-0.5 text-[13px] font-bold",
      );
      break;
    case "section":
      classes.push("whitespace-pre pt-2 text-[13px] font-bold");
      break;
    case "colhead":
      classes.push("rounded-none border-b border-line text-[12px] text-muted");
      break;
    case "note":
      classes.push("text-[13px] text-muted");
      break;
    case "separator":
      classes.push("text-[12px] font-medium text-accent");
      break;
    case "add":
      classes.push("rounded-none bg-add font-mono text-[12px]");
      break;
    case "del":
      classes.push("rounded-none bg-del font-mono text-[12px]");
      break;
    case "code":
    case "tree":
      classes.push("whitespace-pre font-mono text-[13px]");
      break;
    case "menu":
      classes.push(
        "mr-4 ml-2 rounded-none border-x border-t border-line bg-surface whitespace-pre",
        previous?.kind === "menu" ? "" : "mt-1.5 rounded-t-md",
        next?.kind === "menu" ? "" : "mb-1.5 rounded-b-md border-b",
      );
      break;
    case "row":
      classes.push("whitespace-pre");
      break;
    default:
      break;
  }
  if (line.strong) classes.push("font-bold");
  if (line.tone) classes.push(TONE[line.tone]);
  return classes.join(" ");
}

function progressStyle(parts: number[]): string {
  let at = 0;
  const colors = ["done", "doing", "wait", "line"];
  const stops = colors.map((color, index) => {
    const from = at;
    at = Math.min(100, at + Math.max(0, parts[index] ?? 0) * 100);
    return `var(--color-${color}) ${from}% ${at}%`;
  });
  return `linear-gradient(to right,${stops.join(",")}) center / 100% 6px no-repeat`;
}

type RowProps = {
  model: ItemModel;
  line: LineInfo;
  index: number;
  end: number;
  previous: LineInfo | undefined;
  next: LineInfo | undefined;
  side: BufferSide;
  def: ColumnDef | undefined;
  cursor: boolean;
  active: boolean;
  selected: boolean;
  query: string | null;
  mark: string | undefined;
  hideNumber: boolean;
  fieldState: string;
  source: string;
  onPick: (index: number) => void;
  onOpen: () => void;
};

const Row = memo(function Row({
  model,
  line,
  index,
  end,
  previous,
  next,
  side,
  def,
  cursor,
  active,
  selected,
  query,
  mark,
  hideNumber,
  source,
  onPick,
  onOpen,
}: RowProps) {
  const metrics = METRICS[side];
  const pad = side === "tree" || side === "right" ? "4px" : "8px";
  const background = selected
    ? "bg-sel"
    : cursor && active
      ? line.kind === "menu"
        ? "bg-sel"
        : "bg-raised"
      : "";
  const hang = line.kind === "pair" && (def?.widths[0] ?? 0) > 0 ? def!.widths[0] : 0;
  let content: ReactNode;
  if (line.field)
    content = (
      <FieldRow
        model={model}
        field={line.field}
        index={index}
        cursor={cursor}
        active={active}
        labelWidth={columnWidth(def?.widths ?? [], 0)}
        query={query}
      />
    );
  else if (line.markdown) content = <MarkdownBlock source={source} query={query} />;
  else if (line.kind === "skeleton")
    content = (
      <span
        className="item-text flex items-center"
        style={{ height: `${metrics.lineHeight}px` }}
        aria-label={line.text}
      >
        <span className="h-3 w-3/5 animate-pulse rounded bg-raised" />
      </span>
    );
  else
    content = (
      <div
        className="item-text min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
        style={
          hang
            ? { paddingLeft: `calc(${hang}rem + 8px)`, textIndent: `calc(-${hang}rem - 8px)` }
            : undefined
        }
      >
        {line.cols ? (
          <Columns line={line} def={def} query={query} hideNumber={hideNumber} />
        ) : (
          highlighted(line.text, query)
        )}
      </div>
    );
  return (
    <div
      role="option"
      aria-selected={cursor}
      data-line={index}
      data-visual={selected ? "" : undefined}
      data-kind={line.kind}
      className={`flex items-start rounded-md ${rowClass(line, previous, next, side)} ${background}`}
      style={{
        minHeight: `${metrics.lineHeight}px`,
        paddingLeft: pad,
        paddingRight: side === "tree" ? "8px" : side === "right" ? "12px" : "16px",
        ...(line.progress ? { background: progressStyle(line.progress) } : {}),
      }}
      ref={(element) => {
        if (!element) return;
        model.measure(index, element.offsetHeight);
        for (let inner = index + 1; inner < end; inner += 1) model.measure(inner, 0);
      }}
      onMouseDown={(event) => {
        if (event.target instanceof Element && event.target.closest("input")) {
          event.stopPropagation();
          return;
        }
        onPick(index);
      }}
      onDoubleClick={onOpen}
    >
      <span
        aria-hidden="true"
        className={`item-mark shrink-0 text-center font-bold text-accent ${side === "list" ? "text-[8px]" : "text-[12px]"}`}
        style={{ width: `${metrics.markWidth}px` }}
      >
        {mark ?? line.mark ?? ""}
      </span>
      <div className="min-w-0 flex-1">{content}</div>
    </div>
  );
});

export function ItemWindow({
  side,
  posKey,
  viewName,
  name,
  lines,
  columns,
  startLine,
  marks,
  followTail = false,
  restorePosition = true,
  temporary = false,
  ready = true,
  placement,
  missingCursorTarget,
  onReady,
  onFieldSave,
}: ItemWindowProps) {
  const controller = useContext(BufferControllerContext);
  const frameTitle = useContext(FrameContext);
  const opening = useContext(ScreenOpeningContext);
  const snapshot = useSyncExternalStore(
    controller?.subscribe ?? noSubscribe,
    controller?.snapshot ?? noSnapshot,
  );
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const identity = useRef({});
  const saveRef = useRef(onFieldSave);
  saveRef.current = onFieldSave;
  const logicalSide = windowId(side);
  const view = viewName ?? side;
  const windowKey = useRef("");
  const [model] = useState(
    () =>
      new ItemModel(
        {
          controller,
          side: logicalSide,
          rowHeight: METRICS[side].lineHeight,
          temporary,
          followTail,
          posKey: () => windowKey.current,
          onFieldSave: (field, value) =>
            saveRef.current
              ? saveRef.current(field, value)
              : Promise.reject(new Error("この欄は書き換えられません")),
          changed: () => rerender(),
          focus: () => scrollerRef.current?.focus(),
        },
        lines,
        ready,
        startLine,
      ),
  );
  model.sync({ lines, ready, placement, missingCursorTarget });
  const [markStore] = useState(() => ({ version: 0 }));
  const subscribeMarks = useCallback(
    (notify: () => void) =>
      marks
        ? marks.subscribe(() => {
            markStore.version += 1;
            notify();
          })
        : () => {},
    [marks, markStore],
  );
  useSyncExternalStore(subscribeMarks, () => markStore.version);
  const windowRef = useRef<WindowHandle | null>(null);
  const [target] = useState<ItemKeyTarget>(() => ({
    visual: () => model.anchor !== null,
    builtin: (key, count) => model.builtin(key, count),
    escape: () => model.escape(),
    exitVisual: () => model.exitVisual(),
    openField: () => model.openField(),
    editField: () => model.editField(),
    stepField: (delta) => model.stepField(delta),
    search: (query, direction, preview) => model.search(query, direction, preview),
    endSearch: () => model.endSearch(),
  }));
  const [pointer] = useState(() => ({
    pick: (picked: number) => {
      if (model.edit?.kind === "choice") model.closeEdit();
      controller?.focus(logicalSide);
      model.moveCursor(settleLine(model.lines, model.cursor, picked));
    },
    open: () => controller?.open(),
  }));

  useEffect(() => {
    const scroller = scrollerRef.current;
    model.scroller = scroller;
    rerender();
    const window: WindowHandle = {
      identity: identity.current,
      ready: () => model.ready,
      name: name ?? frameTitle ?? side,
      url: controller?.options.url ?? "/",
      opening: logicalSide === "main" ? (opening ?? controller?.screenOpening()) : undefined,
      entry: controller?.options.entry,
      restorePosition,
      historyKey: logicalSide === "main" ? undefined : posKey,
      temporary,
      view,
      posKey: posKey ?? `${controller?.options.url ?? "/"}:${logicalSide}:${view}`,
      focus: () => {
        scroller?.focus();
        controller?.update({
          mode:
            model.edit?.kind === "text"
              ? "INSERT"
              : model.anchor === null
                ? "NORMAL"
                : "VISUAL LINE",
          number: "",
        });
      },
      lines: () => model.lines,
      flush: () => {},
      position: () => model.position(),
      selectionLines: () => model.selection(),
      place: (position: SavedPosition) => model.place(position),
      scrollCursor: () => model.scrollCursor(),
      holdScroll: () => {
        if (!scroller) return () => {};
        const top = scroller.getBoundingClientRect().top;
        const row = [...scroller.querySelectorAll<HTMLElement>("[data-line]")].find(
          (element) => element.getBoundingClientRect().bottom > top + 1,
        );
        const line = row?.dataset.line;
        const offset = row ? row.getBoundingClientRect().top - top : 0;
        return () => {
          const same = line && scroller.querySelector<HTMLElement>(`[data-line="${line}"]`);
          if (same)
            scroller.scrollTop +=
              same.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
        };
      },
      items: target,
    };
    windowKey.current = window.posKey;
    windowRef.current = window;
    const handle: BufferHandle = {
      append: (more) => {
        model.append(more);
        controller?.windowChanged(logicalSide, window);
      },
      replace: (from, to, more) => model.replace(from, to, more),
      setTail: () => {},
      replaceAll: (next, options) => {
        model.replaceAll(next, options);
        controller?.windowChanged(logicalSide, window);
      },
      jumpTo: (line, options) => {
        if (options?.remember !== false) controller?.pushJump(logicalSide, model.cursor);
        model.jumpTo(line, options?.topLine);
      },
      cursorRevision: () => model.revision(),
      pushJump: (line) => controller?.pushJump(logicalSide, line),
      findSeq: (seq, seqLine) => findSeqLine(model.lines, seq, seqLine),
    };
    const initialize = () => onReady(handle);
    const unregister = controller?.registerWindow(logicalSide, window, initialize);
    if (!controller) initialize();
    model.register();
    if (model.flushOutside()) controller?.windowChanged(logicalSide, window);
    return () => {
      model.flushField();
      model.closeEdit();
      unregister?.();
      model.scroller = null;
    };
  }, []);

  useLayoutEffect(() => {
    if (model.flushOutside() && windowRef.current)
      controller?.windowChanged(logicalSide, windowRef.current);
    if (model.settleScroll()) rerender();
  });

  const active = snapshot ? snapshot.active === logicalSide : true;
  const busy = controller?.busy(logicalSide) ?? false;
  const choices = model.edit?.kind === "choice";
  const selection = model.selection();
  const markMap = marks ? marks.read(model.lines) : undefined;
  const [start, end] = model.renderRange();
  const rows: ReactNode[] = [];
  const keys = new Set<string>();
  for (let index = start; index < end;) {
    const line = model.lines[index];
    const last = line.markdown ? unitEnd(model.lines, index) : index + 1;
    const field = line.field;
    const key =
      line.id === undefined || keys.has(`id:${line.id}`) ? `at:${index}` : `id:${line.id}`;
    keys.add(key);
    rows.push(
      <Row
        key={key}
        model={model}
        line={line}
        index={index}
        end={last}
        previous={model.lines[index - 1]}
        next={model.lines[last]}
        side={side}
        def={columns?.find((column) => column.name === line.colDef)}
        cursor={model.cursor === index}
        active={active}
        selected={selection !== undefined && index >= selection[0] && index <= selection[1]}
        query={model.highlight}
        mark={markMap?.get(index)}
        hideNumber={choices}
        fieldState={
          field
            ? `${model.display(field)}:${model.edit?.index === index ? JSON.stringify(model.edit) : ""}:${model.saving(field.name)}`
            : ""
        }
        source={
          line.markdown
            ? model.lines
                .slice(index, last)
                .map((value) => value.text)
                .join("\n")
            : ""
        }
        onPick={pointer.pick}
        onOpen={pointer.open}
      />,
    );
    index = last;
  }
  const topSpace = model.offsetOf(start);
  const bottomSpace = model.offsetOf(model.lines.length) - model.offsetOf(end);
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {busy ? (
        <div
          role="progressbar"
          aria-label="操作の実行中"
          className="absolute top-2 right-3 z-10 h-4 w-4 animate-spin rounded-full border-2 border-line border-t-accent"
        />
      ) : null}
      <div
        ref={scrollerRef}
        role="listbox"
        aria-label={name ?? frameTitle ?? "ウィンドウ"}
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto pt-1 pb-6 text-ink outline-none"
        style={{
          fontSize: `${METRICS[side].fontSize}px`,
          lineHeight: `${METRICS[side].lineHeight}px`,
        }}
        onScroll={() => {
          model.remember();
          rerender();
        }}
        onFocus={(event) => {
          if (event.target !== scrollerRef.current) return;
          controller?.positions.setActive(logicalSide);
          controller?.update({
            active: logicalSide,
            mode: model.anchor === null ? "NORMAL" : "VISUAL LINE",
          });
        }}
        onBlur={() => {
          if (model.edit?.kind === "choice") model.closeEdit(false);
        }}
        onKeyDown={(event) => {
          if (event.target !== scrollerRef.current) return;
          const native = event.nativeEvent;
          if (model.edit?.kind === "choice" && !native.isComposing && !snapshot?.confirmation) {
            const token = eventKey(native);
            if (token && /^\d$/.test(token)) {
              event.preventDefault();
              model.typeChoiceDigit(token);
              return;
            }
            if (token === "<CR>") {
              event.preventDefault();
              const { digits, cursor } = model.edit;
              model.choose(digits ? Number(digits) - 1 : cursor);
              return;
            }
            if (token === "<Esc>") {
              event.preventDefault();
              model.closeEdit();
              return;
            }
            if (token && model.moveChoice(token)) {
              event.preventDefault();
              return;
            }
            if (token) model.closeEdit();
          }
          controller?.receiveItemKey(native, logicalSide, view, target);
        }}
      >
        <div
          style={{
            containerType: "inline-size",
            maxWidth: side === "list" || side === "table" ? "64rem" : undefined,
          }}
        >
          <div style={{ height: `${topSpace}px` }} />
          {rows}
          <div style={{ height: `${bottomSpace}px` }} />
        </div>
      </div>
    </div>
  );
}
