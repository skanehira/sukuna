import {
  useCallback,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
// oxlint-disable-next-line no-restricted-imports -- 外部システムとの同期: キー設定の配信と、ページ全体のキー入力・ポインターの購読を開始し、Layout の破棄時に解除する。溜めたキーを渡す DOM のフォーカスの場所は、子の部品の effect の登録で決まるので、その後に次のキーを渡す
import { useEffect } from "react";
import { BufferController, BufferControllerContext } from "./controller";
import type { RightView } from "./right-window";
import { WhichKey } from "./WhichKey";
import { StatusLine } from "./StatusLine";
import { PromptEditor } from "./PromptEditor";
import { ImageModal } from "./ImageModal";
import { RIGHT_WIDTH, shownRightWidth } from "./right-width";
import { MessageLine } from "../shell/MessageLine";
const TREE_WIDTH = 15;
const rootFontSize = (): number =>
  parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
const RESIZED_WINDOWS = ["main", "right"];
const focusNowhere = (target: EventTarget | null): boolean => target === document.body;
export type LayoutProps = {
  tree?: ReactNode;
  main: ReactNode;
  right?: ReactNode;
  controller?: BufferController;
  renderRight?: (view: RightView) => ReactNode;
  disconnected?: boolean;
  notifications?: ReactNode;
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
  notifications,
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
  const edge = useRef<HTMLDivElement | null>(null);
  const [renders, setRenders] = useState(0);
  const afterRender = useRef<(() => void)[]>([]);
  useEffect(() => {
    afterRender.current.splice(0).forEach((run) => run());
  }, [renders]);
  useEffect(() => {
    const unregister = controller.registerKeyDelivery({
      deliver: (key) =>
        (document.activeElement ?? document.body).dispatchEvent(
          new KeyboardEvent("keydown", { ...key, bubbles: true, cancelable: true }),
        ),
      focusInField: () => document.activeElement instanceof HTMLInputElement,
      afterRender: (run) => {
        afterRender.current.push(run);
        setRenders((count) => count + 1);
      },
    });
    const keydown = (event: KeyboardEvent) => {
      if (!controller.holdKey(event, focusNowhere(event.target))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const pointerdown = (event: PointerEvent) => {
      if (!(event.target instanceof Node && edge.current?.contains(event.target)))
        controller.discardHeldKeys();
    };
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("pointerdown", pointerdown, true);
    return () => {
      unregister();
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("pointerdown", pointerdown, true);
    };
  }, [controller]);
  const treeShown = tree !== undefined && state.treeOpen;
  const treeWidth = treeShown ? TREE_WIDTH : 0;
  const [remembered, setRemembered] = useState(() => controller.positions.rightWidth());
  const [rowWidth, setRowWidth] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const row = useRef<HTMLDivElement | null>(null);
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
      const unregister = controller.registerTreeResize((change) =>
        resizeKeepingScroll(RESIZED_WINDOWS, change),
      );
      return () => {
        observer.disconnect();
        unregister();
      };
    },
    [controller, resizeKeepingScroll],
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
      const width = shownRightWidth(
        startWidth + (startX - move.clientX) / rem,
        rowRem,
        tree !== undefined && controller.snapshot().treeOpen ? TREE_WIDTH : 0,
      );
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
  const editor = state.prompt ? (
    <PromptEditor
      key={state.promptId}
      controller={controller}
      spec={state.prompt}
      active={state.active === "prompt"}
      selectedImage={state.promptImage}
    />
  ) : null;
  const blockedPress = useRef(false);
  const focused = useRef<EventTarget | null>(null);
  const blockConfirmationClick = (event: ReactMouseEvent) => {
    if (!controller.snapshot().confirmation && !(blockedPress.current && event.detail)) return;
    if (event.target instanceof Element && event.target.closest("[data-workspace-toggle]")) return;
    event.preventDefault();
    event.stopPropagation();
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
        onFocusCapture={(event) => {
          if (
            focused.current !== event.target &&
            event.target.matches("input, textarea, select, button")
          )
            controller.changeKeymapInput();
          focused.current = event.target;
        }}
        onPointerDownCapture={(event) => {
          blockedPress.current = !!controller.snapshot().confirmation;
          if (blockedPress.current) return blockConfirmationClick(event);
          if (!(event.target instanceof Node && edge.current?.contains(event.target)))
            controller.recordInteraction();
        }}
        onMouseDownCapture={blockConfirmationClick}
        onClickCapture={blockConfirmationClick}
        onDoubleClickCapture={blockConfirmationClick}
        onKeyDownCapture={(event) => {
          controller.recordInteraction();
          controller.clearMessage(event.nativeEvent);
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
        <div ref={observeRow} className="relative flex min-h-0 flex-1 overflow-hidden">
          {!treeShown && state.workspaceMenu ? (
            <div className="absolute top-0 left-0 w-60 z-40">
              {controller.options.workspace?.picker}
            </div>
          ) : null}
          {treeShown ? (
            <div
              className="flex min-h-0 shrink-0 flex-col bg-ground"
              style={{ width: `${TREE_WIDTH}rem` }}
            >
              {controller.options.workspace?.picker}
              {tree}
            </div>
          ) : null}
          <div
            className={`flex min-h-0 min-w-0 flex-1 flex-col ${treeShown ? "border-l border-line" : ""}`}
          >
            {main}
          </div>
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
          {notifications}
        </div>
        {state.prompt?.registration ? state.prompt.registration(editor) : editor}
        {state.prefix ? <WhichKey controller={controller} prefix={state.prefix} /> : null}
        <MessageLine controller={controller} state={state} />
        {state.imageModal ? <ImageModal controller={controller} modal={state.imageModal} /> : null}
        {state.modal?.content ?? null}
        <StatusLine
          state={state}
          workspaceName={controller.options.workspace?.name}
          disconnected={disconnected}
          text={statusText}
          working={working}
        />
      </div>
    </BufferControllerContext>
  );
}
