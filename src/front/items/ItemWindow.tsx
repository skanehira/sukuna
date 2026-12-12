import type { FoldStates } from "../lib/files/markdown-fold";
import {
  memo,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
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
import { columnWidth, type ColumnDef, type LineInfo, type SaveField } from "../buffer/line";
import type { BufferMarks } from "../buffer/marks";
import { findSeqLine } from "../buffer/seq-index";
import type { BufferSide } from "../buffer/theme";
import { FieldRow } from "./FieldRow";
import { ItemModel, type ItemSource } from "./item-model";
import { DiagramRenderer, MarkdownBlock, type MarkdownImages } from "./MarkdownBlock";
import { findImages, type ImageBase } from "../lib/files/markdown-images";
import { diagramsInSource } from "../lib/files/markdown-mermaid";
import { highlighted, partMarker } from "./highlighted";
import { menuRun } from "../buffer/menu";
import { canPlace, settleLine, unitEnd } from "./motions";
import { clipsLine, fullLineRows, placeFullLine, type FullLineSpot } from "./truncated-line";

export type ItemWindowProps = {
  side: BufferSide;
  posKey?: string;
  viewName?: string;
  name?: string;
  lines: LineInfo[];
  columns?: ColumnDef[];
  widthContainer?: "items" | "frame";
  preserveRowPosition?: boolean;
  focusOnPick?: (line: LineInfo) => void;
  startLine?: number;
  marks?: BufferMarks;
  followTail?: boolean;
  restorePosition?: boolean;
  temporary?: boolean;
  ready?: boolean;
  placement?: { id: string };
  missingCursorTarget?: string;
  initialPosition?: ItemSource["initialPosition"];
  onReady: (handle: BufferHandle) => void;
  onFieldSave?: SaveField;
  imageBase?: ImageBase;
};

const METRICS: Record<BufferSide, { fontSize: number; lineHeight: number; markWidth: number }> = {
  tree: { fontSize: 13, lineHeight: 26, markWidth: 16 },
  list: { fontSize: 14, lineHeight: 26, markWidth: 24 },
  table: { fontSize: 14, lineHeight: 26, markWidth: 20 },
  main: { fontSize: 14, lineHeight: 26, markWidth: 20 },
  right: { fontSize: 13, lineHeight: 22, markWidth: 16 },
};
const PAD_RIGHT: Record<BufferSide, number> = { tree: 8, list: 16, table: 16, main: 16, right: 12 };
const FULL_PAD_LEFT = 4;
// scrollWidth は整数に丸めた値で、文字の幅の端数を切り捨てることがある
const SCROLL_WIDTH_ROUNDING = 1;
const TONE = { wait: "text-wait", doing: "text-doing", done: "text-done", muted: "text-muted" };
const CURRENT_GROUND = "bg-[color-mix(in_srgb,var(--color-sel)_55%,white)]";

function lineGround(line: LineInfo, selected: boolean, cursor: boolean): string {
  if (selected) return "bg-sel";
  if (cursor) return "bg-raised";
  return line.current ? CURRENT_GROUND : "";
}
const noSubscribe = () => () => {};
const noSnapshot = () => null;

function Columns({
  line,
  def,
  query,
}: {
  line: LineInfo;
  def: ColumnDef | undefined;
  query: string | null;
}) {
  const widths = def?.widths ?? [];
  const cols = line.cols ?? [];
  return cols.map((text, index) => {
    const width = columnWidth(widths, index);
    const classes: string[] = [];
    if (line.kind === "pair" && index === 0) classes.push("text-muted");
    if (line.kind === "section" && index === 1)
      classes.push("font-mono text-[12px] font-normal text-muted");
    if (def?.classes?.[index]) classes.push(def.classes[index]);
    const align = def?.align?.[index];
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
          {highlighted(text, query)}
        </span>
      </span>
    );
  });
}

function rowClass(line: LineInfo, side: BufferSide): string {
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
    case "row":
      classes.push("whitespace-pre");
      break;
    default:
      break;
  }
  if (line.strong || line.current) classes.push("font-bold");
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

function cursorMarkdown(model: ItemModel): string | null {
  const at = model.cursor;
  if (model.lines[at]?.markdown !== true) return null;
  return model.markdownAt(at).source;
}

type RowProps = {
  model: ItemModel;
  line: LineInfo;
  index: number;
  rowKey: string;
  side: BufferSide;
  clip: boolean;
  def: ColumnDef | undefined;
  cursor: boolean;
  active: boolean;
  selected: boolean;
  query: string | null;
  mark: string | undefined;
  fieldState: string;
  states: FoldStates;
  numbered: boolean;
  imageBase: ImageBase | null;
  windowHeight: number;
  imageFailed: (url: string) => boolean;
  markImageFailed: (url: string) => void;
  onOpenImages: (urls: string[], index: number, kind?: "diagram") => void;
  onPick: (index: number) => void;
  onOpen: (index: number) => void;
  onHover: (key: string) => void;
  onLeave: (key: string) => void;
};

const Row = memo(function Row({
  model,
  line,
  index,
  rowKey,
  side,
  clip,
  def,
  cursor,
  active,
  selected,
  query,
  mark,
  states,
  numbered,
  imageBase,
  windowHeight,
  imageFailed,
  markImageFailed,
  onOpenImages,
  onPick,
  onOpen,
  onHover,
  onLeave,
}: RowProps) {
  const metrics = METRICS[side];
  const rowElement = useRef<HTMLDivElement | null>(null);
  const remeasure = useCallback(() => {
    if (rowElement.current) model.measure(index, rowElement.current.offsetHeight);
    model.refresh();
  }, [model, index]);
  const images = useMemo<MarkdownImages>(
    () => ({
      base: imageBase,
      onSettled: remeasure,
      onOpen: onOpenImages,
      failed: imageFailed,
      markFailed: markImageFailed,
      windowHeight,
    }),
    [imageBase, remeasure, onOpenImages, imageFailed, markImageFailed, windowHeight],
  );
  const pad = side === "tree" || side === "right" ? "4px" : "8px";
  const background = lineGround(line, selected, cursor && active);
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
  else if (line.markdown) {
    const { source, headings } = model.markdownAt(index);
    content = (
      <MarkdownBlock
        source={line.fold ? "" : source}
        query={query}
        images={images}
        headings={line.fold ? new Map([[0, line.fold]]) : headings}
        states={states}
        toggle={(fold) => model.toggleFold(index, fold)}
      />
    );
  } else if (line.kind === "skeleton")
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
        className={`item-text min-w-0 ${clip ? "overflow-hidden text-ellipsis whitespace-pre" : "whitespace-pre-wrap [overflow-wrap:anywhere]"}`}
        style={
          hang
            ? { paddingLeft: `calc(${hang}rem + 8px)`, textIndent: `calc(-${hang}rem - 8px)` }
            : undefined
        }
      >
        {line.node ? (
          line.node(partMarker(line.text, query))
        ) : line.cols ? (
          <Columns line={line} def={def} query={query} />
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
      className={`flex items-start rounded-md ${rowClass(line, side)} ${background}`}
      style={{
        minHeight: `${metrics.lineHeight}px`,
        paddingLeft: pad,
        paddingRight: `${PAD_RIGHT[side]}px`,
        ...(line.progress ? { background: progressStyle(line.progress) } : {}),
      }}
      ref={(element) => {
        rowElement.current = element;
        if (!element) return;
        model.measure(index, element.offsetHeight);
      }}
      onMouseDown={(event) => {
        if (event.target instanceof Element && event.target.closest("input")) {
          event.stopPropagation();
          return;
        }
        onPick(index);
      }}
      onDoubleClick={(event) => {
        if (event.target instanceof Element && event.target.closest('input, [role="menu"]')) return;
        onOpen(index);
      }}
      onMouseEnter={clip ? () => onHover(rowKey) : undefined}
      onMouseLeave={clip ? () => onLeave(rowKey) : undefined}
    >
      <span
        aria-hidden="true"
        className={`item-mark shrink-0 text-center font-bold text-accent ${side === "list" ? "text-[8px]" : "text-[12px]"}`}
        style={{ width: `${metrics.markWidth}px` }}
      >
        {mark ?? line.markNode ?? line.mark ?? ""}
      </span>
      {numbered ? (
        <span
          aria-hidden="true"
          className={`item-line-number w-[2.5rem] shrink-0 pr-2 text-right font-mono text-[12px] ${cursor ? "text-ink" : "text-muted"}`}
        >
          {line.lineNumber ?? ""}
        </span>
      ) : null}
      <div className="min-w-0 flex-1">
        {content}
        {line.belowImage ? <BelowImage image={line.belowImage} onSettled={remeasure} /> : null}
      </div>
    </div>
  );
});

function BelowImage({
  image,
  onSettled,
}: {
  image: NonNullable<LineInfo["belowImage"]>;
  onSettled: () => void;
}) {
  const [settled, setSettled] = useState<{ image: object; failed: boolean } | null>(null);
  const failed = settled?.image === image && settled.failed;
  useLayoutEffect(() => {
    if (settled) onSettled();
  }, [settled, onSettled]);
  if (failed) return null;
  return (
    <img
      key={imageKey(image)}
      src={image.url}
      alt={image.alt}
      referrerPolicy="no-referrer"
      className="mt-1 mb-2 ml-4 block max-h-[24rem] max-w-[calc(100%-2rem)] rounded-md border border-line object-contain"
      onLoad={() => {
        image.onLoad?.();
        setSettled({ image, failed: false });
      }}
      onError={() => {
        image.onError?.();
        setSettled({ image, failed: true });
      }}
    />
  );
}

const imageKeys = new WeakMap<object, number>();
let nextImageKey = 0;
function imageKey(image: object): number {
  let key = imageKeys.get(image);
  if (key === undefined) {
    key = ++nextImageKey;
    imageKeys.set(image, key);
  }
  return key;
}

type ButtonRunProps = {
  model: ItemModel;
  lines: LineInfo[];
  start: number;
  side: BufferSide;
  cursor: number;
  active: boolean;
  selection: [number, number] | undefined;
  query: string | null;
  mark: string | undefined;
  hideNumber: boolean;
  numbered: boolean;
  onPick: (index: number) => void;
  onRun: (index: number) => void;
  busy: () => boolean;
};

function buttonClass(line: LineInfo, cursor: boolean, selected: boolean): string {
  const filled = line.main && !selected;
  const classes = [
    "inline-flex max-w-full cursor-pointer items-center justify-center rounded-md border px-2.5 py-1 text-[13px]",
    filled
      ? `${line.danger ? "border-wait bg-wait" : "border-accent bg-accent"} font-bold text-surface`
      : `${(line.done && !line.danger) || line.main || cursor ? "border-accent" : "border-line"} ${selected || cursor ? "bg-sel" : "bg-surface"} ${line.main ? "font-bold" : "font-medium"}`,
  ];
  if (cursor) classes.push("outline-2 outline-offset-2 outline-accent");
  return classes.join(" ");
}

function nameClass(line: LineInfo, filled: boolean): string {
  const classes = ["min-w-0 text-center [overflow-wrap:anywhere]"];
  if (!filled && line.danger) classes.push("text-wait");
  else if (!filled && line.done) classes.push("text-accent");
  if (line.done) classes.push("before:content-['✓_']");
  return classes.join(" ");
}

function ButtonRun({
  model,
  lines,
  start,
  side,
  cursor,
  active,
  selection,
  query,
  mark,
  hideNumber,
  numbered,
  onPick,
  onRun,
  busy,
}: ButtonRunProps) {
  const pressed = useRef<number | null>(null);
  const metrics = METRICS[side];
  const at = cursor - start;
  const current = active && at >= 0 && at < lines.length ? lines[at] : undefined;
  const description = current?.cols?.[2] ? `${current.cols[1]}: ${current.cols[2]}` : "";
  const describedBy = `menu-description-${useId()}`;
  return (
    <div
      role="group"
      className="flex items-start"
      style={{
        paddingLeft: side === "tree" || side === "right" ? "4px" : "8px",
        paddingRight: side === "tree" ? "8px" : side === "right" ? "12px" : "16px",
      }}
      ref={(element) => {
        if (!element) return;
        model.measure(start, element.offsetHeight);
        for (let inner = start + 1; inner < start + lines.length; inner += 1) model.collapse(inner);
      }}
    >
      <span
        aria-hidden="true"
        className={`item-mark shrink-0 text-center font-bold text-accent ${side === "list" ? "text-[8px]" : "text-[12px]"}`}
        style={{ width: `${metrics.markWidth}px` }}
      >
        {mark ?? lines[0].mark ?? ""}
      </span>
      {numbered ? (
        <span aria-hidden="true" className="item-line-number w-[2.5rem] shrink-0" />
      ) : null}
      <div className="min-w-0 flex-1 pt-2 pb-1">
        <div className="flex flex-wrap gap-2">
          {lines.map((line, offset) => {
            const index = start + offset;
            const here = current !== undefined && offset === at;
            const selected =
              selection !== undefined && index >= selection[0] && index <= selection[1];
            return (
              <div
                key={line.id ?? offset}
                role="option"
                aria-selected={cursor === index}
                aria-describedby={here && description ? describedBy : undefined}
                data-line={index}
                data-visual={selected ? "" : undefined}
                data-kind="menu"
                className={buttonClass(line, here, selected)}
                onPointerDown={(event) => {
                  pressed.current = null;
                  if (busy()) event.preventDefault();
                }}
                onMouseDown={(event) => {
                  pressed.current = null;
                  if (event.button !== 0 || event.detail >= 2 || busy()) {
                    event.preventDefault();
                    return;
                  }
                  pressed.current = index;
                  onPick(index);
                }}
                onClick={(event) => {
                  const picked = pressed.current;
                  pressed.current = null;
                  if (
                    event.button === 0 &&
                    (event.detail === 0 || (event.detail === 1 && picked === index)) &&
                    !busy()
                  )
                    onRun(index);
                }}
              >
                <span className="item-text inline-flex min-w-0 items-center gap-2">
                  <span
                    className={`box-border w-[1.4rem] shrink-0 rounded border text-center font-mono text-[11px] leading-4 ${line.main && !selected ? "border-surface text-surface" : "border-line text-muted"} ${hideNumber ? "invisible" : ""}`}
                  >
                    {line.cols?.[0] ?? ""}
                  </span>
                  {"  "}
                  <span className={nameClass(line, line.main === true && !selected)}>
                    {highlighted(line.cols?.[1] ?? line.text, query)}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
        {description ? (
          <div id={describedBy} className="truncate text-[12px] leading-5 text-muted">
            {description}
          </div>
        ) : null}
      </div>
    </div>
  );
}

type FullLine = FullLineSpot & {
  key: string;
  index: number;
  top: number;
  height: number;
  markWidth: number;
};

function measureFullLines(
  scroller: HTMLElement | null,
  side: BufferSide,
  keys: Map<number, string>,
  cursor: number | null,
  hovered: number | null,
): FullLine[] {
  if (!scroller || (cursor === null && hovered === null)) return [];
  const textOf = (index: number) =>
    scroller.querySelector<HTMLElement>(`[data-line="${index}"] .item-text`);
  const box = scroller.getBoundingClientRect();
  const screenWidth = document.documentElement.clientWidth;
  const clipped = (text: HTMLElement) =>
    [...text.querySelectorAll<HTMLElement>("[data-clip]")].reduce(
      (total, element) => total + Math.max(0, element.scrollWidth - element.clientWidth),
      0,
    );
  const truncated = (index: number) => {
    const text = textOf(index);
    return text !== null && (text.scrollWidth > text.clientWidth || clipped(text) > 0);
  };
  return fullLineRows({ cursor, hovered, truncated }).flatMap((index) => {
    const text = textOf(index)!;
    const row = text.closest<HTMLElement>("[data-line]")!.getBoundingClientRect();
    if (row.top < box.top - 0.5 || row.bottom > box.bottom + 0.5) return [];
    const lineLeft = text.getBoundingClientRect().left - FULL_PAD_LEFT - 1;
    const fullWidth =
      text.scrollWidth +
      clipped(text) +
      SCROLL_WIDTH_ROUNDING +
      FULL_PAD_LEFT +
      PAD_RIGHT[side] +
      2;
    const inPlace = placeFullLine({ lineLeft, fullWidth, screenWidth });
    const markWidth = inPlace.left === lineLeft ? 0 : METRICS[side].markWidth;
    const spot = markWidth
      ? placeFullLine({
          lineLeft: lineLeft - markWidth,
          fullWidth: fullWidth + markWidth,
          screenWidth,
        })
      : inPlace;
    return [
      {
        ...spot,
        key: keys.get(index)!,
        index,
        top: row.top - 1,
        height: row.height + 2,
        markWidth,
      },
    ];
  });
}

const sameFullLines = (a: FullLine[], b: FullLine[]) => JSON.stringify(a) === JSON.stringify(b);

export function ItemWindow({
  side,
  posKey,
  viewName,
  name,
  lines,
  columns,
  widthContainer = "items",
  preserveRowPosition = false,
  focusOnPick,
  startLine,
  marks,
  followTail = false,
  restorePosition = true,
  temporary = false,
  ready = true,
  placement,
  missingCursorTarget,
  initialPosition,
  onReady,
  onFieldSave,
  imageBase,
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
  const measuring = useRef(false);
  const [windowHeight, setWindowHeight] = useState(0);
  const [observeScroller] = useState(() => (element: HTMLDivElement | null) => {
    scrollerRef.current = element;
    if (!element) return;
    setWindowHeight(element.clientHeight);
    const observer = new ResizeObserver(() => {
      setWindowHeight(element.clientHeight);
      if (measuring.current) rerender();
    });
    observer.observe(element);
    observer.observe(document.documentElement);
    return () => {
      observer.disconnect();
      scrollerRef.current = null;
    };
  });
  const [hovered, setHovered] = useState<string | null>(null);
  const [fullLines, setFullLines] = useState<FullLine[]>([]);
  const identity = useRef({});
  const saveRef = useRef(onFieldSave);
  saveRef.current = onFieldSave;
  const failedImages = useRef(new Set<string>());
  const imageFailed = useCallback((url: string) => failedImages.current.has(url), []);
  const markImageFailed = useCallback((url: string) => {
    failedImages.current.add(url);
  }, []);
  const baseRef = useRef(imageBase ?? null);
  baseRef.current = imageBase ?? null;
  const renderDiagram = useContext(DiagramRenderer);
  const renderDiagramRef = useRef(renderDiagram);
  renderDiagramRef.current = renderDiagram;
  const logicalSide = windowId(side);
  const view = viewName ?? side;
  const windowKey = useRef("");
  const [model] = useState(
    () =>
      new ItemModel(
        {
          controller,
          side: logicalSide,
          view,
          rowHeight: METRICS[side].lineHeight,
          preserveRowPosition,
          temporary,
          followTail,
          posKey: () => windowKey.current,
          onFieldSave: (...args) =>
            saveRef.current?.(...args) ?? Promise.reject(new Error("この欄は書き換えられません")),
          changed: () => rerender(),
          focus: () => scrollerRef.current?.focus(),
          cursorVisible: () => {
            const scroller = scrollerRef.current;
            const row = scroller?.querySelector('[aria-selected="true"]');
            if (!scroller || !row) return false;
            const bounds = scroller.getBoundingClientRect();
            const rect = row.getBoundingClientRect();
            return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
          },
        },
        lines,
        ready,
        startLine,
      ),
  );
  model.sync({ lines, ready, placement, missingCursorTarget, initialPosition });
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
    clearPending: () => model.clearPending(),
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
  const pickFocus = useRef(focusOnPick);
  pickFocus.current = focusOnPick;
  const [pointer] = useState(() => ({
    pick: (picked: number) => {
      if (model.edit?.kind === "choice") model.closeEdit();
      if (pickFocus.current) pickFocus.current(model.lines[picked]);
      else controller?.focusFromPointer(logicalSide);
      model.moveCursor(settleLine(model.lines, model.cursor, picked), { select: true });
    },
    open: (picked: number) => {
      if (canPlace(model.lines, picked)) controller?.openFromPointer(logicalSide, picked);
    },
    openImages: (urls: string[], index: number, kind?: "diagram") =>
      controller?.openImageModal(urls, index, kind),
    hover: (key: string) => setHovered(key),
    leave: (key: string) => setHovered((current) => (current === key ? null : current)),
  }));

  useEffect(() => {
    const scroller = scrollerRef.current;
    model.scroller = scroller;
    rerender();
    const window: WindowHandle = {
      identity: identity.current,
      ready: () => model.ready,
      contains: (target) => target instanceof Node && scroller?.contains(target) === true,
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
        });
      },
      lines: () => model.lines,
      markdownImages: () => {
        const source = cursorMarkdown(model);
        if (source === null) return null;
        const urls = findImages(source, baseRef.current).flatMap(({ url }) =>
          url !== null && !failedImages.current.has(url) ? [url] : [],
        );
        return urls.length > 0 ? { urls, index: 0 } : null;
      },
      markdownDiagrams: () => {
        const source = cursorMarkdown(model);
        return source === null
          ? null
          : diagramsInSource(source, renderDiagramRef.current, () => true);
      },
      flush: () => model.flushField(),
      position: () => model.position(),
      selectionLines: () => model.selection(),
      place: (position, options) => model.place(position, options),
      toggleFold: () => model.toggleFold(),
      moveCursor: (line) => model.moveCursor(line),
      scrollCursor: () => model.scrollCursor(),
      holdScroll: () => {
        if (!scroller) return () => {};
        const top = scroller.getBoundingClientRect().top;
        const visibleThreshold = 1;
        const rows = [...scroller.querySelectorAll<HTMLElement>("[data-line]")];
        const row = rows.find(
          (element) => element.getBoundingClientRect().bottom > top + visibleThreshold,
        );
        const line = row?.dataset.line;
        const offset = row ? row.getBoundingClientRect().top - top : 0;
        return () => {
          const same = line && scroller.querySelector<HTMLElement>(`[data-line="${line}"]`);
          if (!same) return;
          const rect = same.getBoundingClientRect();
          const visibleOffset = rect.height + offset > visibleThreshold ? offset : 0;
          if (preserveRowPosition) model.resizeRows(rows, Number(line), visibleOffset);
          else
            scroller.scrollTop += rect.top - scroller.getBoundingClientRect().top - visibleOffset;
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
    model.register(
      preserveRowPosition && scroller ? parseFloat(getComputedStyle(scroller).paddingTop) || 0 : 0,
    );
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
    if (model.finishPlacement() || model.settleScroll()) rerender();
    if (view === "settings" && model.scroller) model.resumeSaves();
    const draft = controller?.resumableField();
    if (draft && controller && view === "settings" && model.scroller) {
      const index = model.lines.findIndex((line) => line.field?.name === draft.name);
      const field = model.lines[index]?.field;
      if (field && (field.type === "text" || field.type === "number")) {
        controller.options.resumeField = undefined;
        if (!model.edit) model.resumeText(index, draft);
      }
    }
  });

  const active = snapshot ? snapshot.active === logicalSide : true;
  const busy = controller?.busy(logicalSide) ?? false;
  const choices = model.edit?.kind === "choice";
  const selection = model.selection();
  const markMap = marks ? marks.read(model.lines) : undefined;
  const [start, end] = model.renderRange();
  const numbered = model.lines.some((line) => line.lineNumber !== undefined);
  const rows: ReactNode[] = [];
  const keys = new Set<string>();
  const clipKeys = new Map<number, string>();
  for (let index = start; index < end;) {
    const line = model.lines[index];
    if (line.hiddenBy !== undefined) {
      index++;
      continue;
    }
    const run = menuRun(model.lines, index);
    if (run) {
      const key =
        line.id === undefined || keys.has(`id:${line.id}`) ? `at:${index}` : `id:${line.id}`;
      keys.add(key);
      rows.push(
        <ButtonRun
          key={key}
          model={model}
          lines={model.lines.slice(run.start, run.end)}
          start={run.start}
          side={side}
          cursor={model.cursor}
          active={active}
          selection={selection}
          query={model.highlight}
          mark={markMap?.get(index)}
          hideNumber={choices}
          numbered={numbered}
          onPick={pointer.pick}
          onRun={pointer.open}
          busy={() => controller?.busy(logicalSide) ?? false}
        />,
      );
      index = run.end;
      continue;
    }
    const last = line.markdown ? unitEnd(model.lines, index) : index + 1;
    const field = line.field;
    const key =
      line.id === undefined || keys.has(`id:${line.id}`) ? `at:${index}` : `id:${line.id}`;
    keys.add(key);
    const clip = clipsLine(side, line);
    if (clip) clipKeys.set(index, key);
    rows.push(
      <Row
        key={key}
        model={model}
        line={line}
        index={index}
        rowKey={key}
        side={side}
        clip={clip}
        def={columns?.find((column) => column.name === line.colDef)}
        cursor={model.cursor === index}
        active={active}
        selected={selection !== undefined && index >= selection[0] && index <= selection[1]}
        query={model.highlight}
        mark={markMap?.get(index)}
        fieldState={
          field
            ? `${model.display(field)}:${model.edit?.index === index ? JSON.stringify(model.edit) : ""}:${model.saving(field.name)}`
            : ""
        }
        states={model.states}
        numbered={numbered}
        imageBase={imageBase ?? null}
        windowHeight={line.markdown ? windowHeight : 0}
        imageFailed={imageFailed}
        markImageFailed={markImageFailed}
        onOpenImages={pointer.openImages}
        onPick={pointer.pick}
        onOpen={pointer.open}
        onHover={pointer.hover}
        onLeave={pointer.leave}
      />,
    );
    index = last;
  }
  const hoveredIndex = [...clipKeys].find(([, key]) => key === hovered)?.[0] ?? null;
  const cursorClips = active && clipKeys.has(model.cursor) ? model.cursor : null;
  useLayoutEffect(() => {
    measuring.current = cursorClips !== null || hoveredIndex !== null;
    const measured = measureFullLines(
      scrollerRef.current,
      side,
      clipKeys,
      cursorClips,
      hoveredIndex,
    );
    if (!sameFullLines(measured, fullLines)) setFullLines(measured);
  });
  const heldScrollTop = preserveRowPosition ? model.scrollTop() : 0;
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
        ref={observeScroller}
        role="listbox"
        aria-label={name ?? frameTitle ?? "ウィンドウ"}
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto pt-1 pb-6 text-ink outline-none"
        style={{
          overflowAnchor: preserveRowPosition ? "none" : undefined,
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
        onBlur={(event) => {
          if (event.currentTarget.closest("[inert]")) return;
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
            containerType: widthContainer === "items" ? "inline-size" : undefined,
            minHeight: heldScrollTop > 0 ? `calc(100% + ${heldScrollTop}px)` : undefined,
            maxWidth: side === "list" || side === "table" ? "64rem" : undefined,
          }}
        >
          <div style={{ height: `${topSpace}px` }} />
          {rows}
          <div style={{ height: `${bottomSpace}px` }} />
        </div>
        {fullLines.map((full) => {
          const line = model.lines[full.index];
          if (!line) return null;
          const ground =
            lineGround(
              line,
              selection !== undefined && full.index >= selection[0] && full.index <= selection[1],
              active && model.cursor === full.index,
            ) || "bg-surface";
          return (
            <div
              key={full.key}
              role="tooltip"
              className={`fixed z-[15] box-border flex items-start overflow-hidden rounded-md border border-line ${rowClass(line, side)} ${ground}`}
              style={{
                left: `${full.left}px`,
                top: `${full.top}px`,
                width: `${full.width}px`,
                height: `${full.height}px`,
                paddingLeft: `${FULL_PAD_LEFT}px`,
                paddingRight: `${PAD_RIGHT[side]}px`,
              }}
              onMouseEnter={() => pointer.hover(full.key)}
              onMouseLeave={() => pointer.leave(full.key)}
              onMouseDown={() => pointer.pick(full.index)}
              onDoubleClick={() => pointer.open(full.index)}
            >
              {full.markWidth ? (
                <span
                  aria-hidden="true"
                  className={`item-mark shrink-0 text-center font-bold text-accent ${side === "list" ? "text-[8px]" : "text-[12px]"}`}
                  style={{ width: `${full.markWidth}px` }}
                >
                  {markMap?.get(full.index) ?? line.markNode ?? line.mark ?? ""}
                </span>
              ) : null}
              <div className="item-text min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-pre">
                {line.node
                  ? line.node(partMarker(line.text, model.highlight))
                  : highlighted(line.text, model.highlight)}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
