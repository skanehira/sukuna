import {
  useCallback,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
// oxlint-disable-next-line no-restricted-imports -- 外部システムとの同期: キー設定の配信購読を開始し、Layout の破棄時に解除する
import { useEffect } from "react";
import { BufferController, BufferControllerContext } from "./controller";
import type { RightView } from "./right-window";
import { WhichKey } from "./WhichKey";
import { ConfirmBar } from "./ConfirmBar";
import { CommandLine } from "./CommandLine";
import { StatusLine } from "./StatusLine";
import { PromptEditor } from "./PromptEditor";
import { ImageModal } from "./ImageModal";
import { RIGHT_WIDTH, shownRightWidth } from "./right-width";
const TREE_WIDTH = 15;
const rootFontSize = (): number =>
  parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
const RESIZED_WINDOWS = ["main", "right"];
export type LayoutProps = {
  tree?: ReactNode;
  main: ReactNode;
  right?: ReactNode;
  controller?: BufferController;
  renderRight?: (view: RightView) => ReactNode;
  disconnected?: boolean;
  notices?: ReactNode;
  statusText?: string;
  working?: ReactNode;
};
export function Layout({
  tree,
  main,
  right,
  controller: supplied,
  renderRight,
  disconnected,
  notices,
  statusText = "",
  working,
}: LayoutProps) {
  const [local] = useState(() => new BufferController());
  const controller = supplied ?? local;
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );
  useEffect(() => controller.start(), [controller]);
  const treeWidth = tree === undefined ? 0 : TREE_WIDTH;
  const [remembered, setRemembered] = useState(() => controller.positions.rightWidth());
  const [rowWidth, setRowWidth] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const row = useRef<HTMLDivElement | null>(null);
  const edge = useRef<HTMLDivElement | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  const pane = useRef<HTMLDivElement | null>(null);
  const shown = rowWidth === null ? remembered : shownRightWidth(remembered, rowWidth, treeWidth);
  const resizeKeepingScroll = useCallback(
    (sides: readonly string[], resize: () => void) => {
      const restore = controller.holdScroll(sides);
      flushSync(resize);
      restore();
    },
    [controller],
  );
  const remember = (width: number) => {
    setRemembered(width);
    controller.positions.setRightWidth(width);
  };
  const observeRow = useCallback(
    (element: HTMLDivElement | null) => {
      row.current = element;
      if (!element) return;
      let last: number | null = null;
      const observer = new ResizeObserver(() => {
        const width = element.getBoundingClientRect().width / rootFontSize();
        if (last === null || width === last || !pane.current) setRowWidth(width);
        else resizeKeepingScroll(["right"], () => setRowWidth(width));
        last = width;
      });
      observer.observe(element);
      return () => observer.disconnect();
    },
    [resizeKeepingScroll],
  );
  const endDragOnClose = useCallback((element: HTMLDivElement | null) => {
    pane.current = element;
    if (!element) return;
    return () => stopDrag.current?.();
  }, []);
  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = shown;
    const rem = rootFontSize();
    let moved = false;
    const follow = (move: PointerEvent) => {
      if (!moved && move.clientX === startX) return;
      moved = true;
      const rowRem = (row.current?.getBoundingClientRect().width ?? 0) / rem;
      const width = shownRightWidth(startWidth + (startX - move.clientX) / rem, rowRem, treeWidth);
      resizeKeepingScroll(RESIZED_WINDOWS, () => remember(width));
    };
    const stop = () => {
      window.removeEventListener("pointermove", follow);
      window.removeEventListener("pointerup", stop);
      stopDrag.current = null;
      setDragging(false);
    };
    window.addEventListener("pointermove", follow);
    window.addEventListener("pointerup", stop);
    stopDrag.current = stop;
    setDragging(true);
  };
  const rightNode = controller.rightClosed
    ? null
    : controller.right.current && renderRight
      ? renderRight(controller.right.current)
      : right;
  return (
    <BufferControllerContext value={controller}>
      <div
        className={`relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-surface ${dragging ? "cursor-col-resize select-none" : ""}`}
        onPointerDownCapture={(event) => {
          if (!(event.target instanceof Node && edge.current?.contains(event.target)))
            controller.recordInteraction();
        }}
        onKeyDownCapture={(event) => {
          controller.recordInteraction();
          if (controller.answer(event.nativeEvent)) {
            event.preventDefault();
            event.stopPropagation();
          } else if (
            controller.receiveImageModalKey(event.nativeEvent) ||
            controller.receiveModalKey(event.nativeEvent)
          )
            event.stopPropagation();
        }}
      >
        <div ref={observeRow} className="flex min-h-0 flex-1 overflow-hidden">
          {tree === undefined ? null : (
            <div
              className="flex min-h-0 shrink-0 flex-col bg-ground"
              style={{ width: `${TREE_WIDTH}rem` }}
            >
              {tree}
            </div>
          )}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col border-l border-line">{main}</div>
          {rightNode === undefined || rightNode === null ? null : (
            <div
              ref={endDragOnClose}
              className="relative flex min-h-0 shrink-0 flex-col border-l border-line"
              style={{ width: `${shown}rem` }}
            >
              <div
                ref={edge}
                role="separator"
                aria-orientation="vertical"
                aria-label="右のウィンドウの幅"
                className="group absolute top-0 bottom-0 -left-1 z-10 w-2 cursor-col-resize"
                onPointerDown={startDrag}
                onMouseDown={(event) => event.preventDefault()}
                onDoubleClick={() =>
                  resizeKeepingScroll(RESIZED_WINDOWS, () => remember(RIGHT_WIDTH.base))
                }
              >
                <span
                  className={`absolute top-0 bottom-0 left-[3px] w-[2px] ${dragging ? "bg-accent" : "group-hover:bg-accent"}`}
                  aria-hidden="true"
                />
              </div>
              {rightNode}
            </div>
          )}
        </div>
        {state.prompt ? (
          <PromptEditor
            key={state.promptId}
            controller={controller}
            spec={state.prompt}
            active={state.active === "prompt"}
            selectedImage={state.promptImage}
          />
        ) : null}
        {state.prefix ? <WhichKey controller={controller} prefix={state.prefix} /> : null}
        {state.command !== null ? (
          <CommandLine controller={controller} initial={state.command} />
        ) : null}
        {state.confirmation ? (
          <ConfirmBar
            text={state.confirmation.text}
            choicesInText={state.confirmation.choicesInText}
          />
        ) : null}
        {state.notice && !controller.options.notify ? (
          <div
            role="alert"
            className={`mx-2 ml-auto max-w-[calc(100%-1rem)] rounded-md border border-line bg-surface px-4 py-2 text-[13px] shadow-lg ${state.notice.kind === "error" ? "text-wait" : "text-ink"}`}
          >
            {state.notice.message}
          </div>
        ) : null}
        {state.imageModal ? <ImageModal controller={controller} modal={state.imageModal} /> : null}
        {state.modal?.content ?? null}
        {notices}
        <StatusLine state={state} disconnected={disconnected} text={statusText} working={working} />
      </div>
    </BufferControllerContext>
  );
}
