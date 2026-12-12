import { useContext, useState, useSyncExternalStore } from "react";
import {
  BufferControllerContext,
  NOTIFICATIONS_SIDE,
  type BufferController,
  type ItemKeyTarget,
  type WindowHandle,
} from "../buffer/controller";
import { eventKey } from "../buffer/keymap/notation";
import type { LineInfo } from "../buffer/line";
import {
  formatNotificationTime,
  type CenterItem,
  type CenterSnapshot,
  type NotificationCenterPort,
} from "../lib/notifications";

const VIEW = "notifications";

export function createNotificationArea(
  controller: BufferController,
  center: NotificationCenterPort,
  deps: { navigate(url: string): void; reload(): void },
) {
  let previous = "main";
  const leave = (side: string) => {
    if (controller.snapshot().active !== NOTIFICATIONS_SIDE) return;
    if (side === "prompt" || side === "tree" || side === "main" || side === "right")
      controller.focus(side);
    else controller.update({ active: "main" });
  };
  const area = {
    open() {
      const active = controller.snapshot().active;
      if (active !== NOTIFICATIONS_SIDE) previous = active;
      center.open();
      controller.update({ active: NOTIFICATIONS_SIDE, mode: "NORMAL", prefix: "" });
    },
    close() {
      center.collapse();
      leave(previous);
    },
    outside() {
      center.collapse();
      if (controller.snapshot().active === NOTIFICATIONS_SIDE)
        controller.update({ active: previous });
    },
    choose(id: string) {
      const result = center.choose(id);
      if (result.kind === "reload") deps.reload();
      if (result.kind !== "open") return;
      controller.positions.setActive("main");
      controller.update({ active: "main" });
      deps.navigate(result.url);
    },
    register() {
      const dispose = [
        controller.actions.register({
          name: "notifications.open",
          label: "通知の領域へ移る",
          group: "開く・戻る",
          where: "どこでも",
          run: () => area.open(),
        }),
        controller.registerActionInterceptor("item.delete", {
          views: [VIEW],
          run: () => {
            const cursor = center.snapshot().cursor;
            if (center.snapshot().items.some(({ id }) => id === cursor)) center.dismiss(cursor);
            return true;
          },
        }),
        controller.registerActionInterceptor("right.close", {
          views: [VIEW],
          run: () => {
            area.close();
            return true;
          },
        }),
      ];
      return () => dispose.forEach((unregister) => unregister());
    },
  };
  return area;
}

export type NotificationArea = ReturnType<typeof createNotificationArea>;

function linesOf(state: CenterSnapshot, area: NotificationArea, center: NotificationCenterPort) {
  const header: LineInfo[] = [
    {
      kind: "menu",
      group: "header",
      id: "collapse",
      text: "表示を減らす",
      open: () => area.close(),
    },
  ];
  if (state.items.length > 0)
    header.push({
      kind: "menu",
      group: "header",
      id: "dismiss-all",
      text: "すべて消す",
      open: () => center.dismissAll(),
    });
  return [
    ...header,
    ...state.items.map((item): LineInfo => ({
      kind: "row",
      id: item.id,
      text: `${item.title}  ${item.body}`,
      open: () => area.choose(item.id),
    })),
  ];
}

const MARKS = {
  decision: { sign: "?", className: "text-wait bg-wait/10" },
  instruction: { sign: "›", className: "text-accent bg-accent/10" },
  error: { sign: "!", className: "text-wait bg-wait/10" },
  info: { sign: "i", className: "text-muted bg-muted/10" },
};

function markOf(item: CenterItem) {
  if (item.kind === "decision" || item.kind === "instruction") return MARKS[item.kind];
  return item.level === "error" && item.local === undefined ? MARKS.error : MARKS.info;
}

function Card({
  item,
  now,
  selected,
  onChoose,
  onDismiss,
}: {
  item: CenterItem;
  now: number;
  selected: boolean;
  onChoose: () => void;
  onDismiss: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const mark = markOf(item);
  return (
    <div
      role="option"
      aria-selected={selected}
      aria-label={item.title}
      data-notification={item.id}
      className={`relative flex cursor-pointer gap-3 rounded-[12px] border bg-surface p-3 shadow-lg ${selected ? "border-accent" : "border-line"}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onChoose}
    >
      <span
        aria-hidden="true"
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md font-mono text-[13px] font-bold ${mark.className}`}
      >
        {mark.sign}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate text-[13px] font-bold">{item.title}</span>
          <span className="shrink-0 text-[12px] text-muted">
            {formatNotificationTime(Date.parse(item.created_at), now)}
          </span>
        </div>
        <div className="line-clamp-2 text-[13px] break-words">{item.body}</div>
      </div>
      {hovered || selected ? (
        <button
          type="button"
          aria-label="通知を消す"
          className="button-content absolute -top-2 -left-2 h-5 w-5 rounded-full border border-line bg-surface text-muted"
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            onDismiss();
          }}
        >
          <span aria-hidden="true" className="button-icon button-icon-close" />
        </button>
      ) : null}
    </div>
  );
}

const PLACE =
  "absolute top-11 right-2 z-20 w-[360px] max-w-[calc(100vw-16px)] max-[399px]:w-[calc(100vw-16px)]";

export function NotificationCenter({
  center,
  area,
}: {
  center: NotificationCenterPort;
  area: NotificationArea;
}) {
  const state = useSyncExternalStore(center.subscribe, center.snapshot);
  if (state.mode === "hidden") return null;
  if (state.mode === "banner" && state.banner) {
    const banner = state.banner;
    const behind = Math.min(2, state.items.length - 1);
    return (
      <section
        aria-label="新しい通知"
        className={PLACE}
        onMouseEnter={() => center.hover(true)}
        onMouseLeave={() => center.hover(false)}
      >
        {Array.from({ length: behind }, (_, index) => (
          <div
            key={index}
            aria-hidden="true"
            className="absolute inset-x-0 top-0 bottom-0 cursor-pointer rounded-[12px] border border-line bg-surface shadow-lg"
            style={{
              transform: `translateY(${(index + 1) * 6}px)`,
              margin: `0 ${(index + 1) * 8}px`,
            }}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => area.open()}
          />
        ))}
        <div className="relative">
          <Card
            item={banner}
            now={state.now}
            selected={false}
            onChoose={() => area.choose(banner.id)}
            onDismiss={() => center.dismiss(banner.id)}
          />
        </div>
      </section>
    );
  }
  return <OpenList center={center} area={area} state={state} />;
}

function OpenList({
  center,
  area,
  state,
}: {
  center: NotificationCenterPort;
  area: NotificationArea;
  state: CenterSnapshot;
}) {
  const controller = useContext(BufferControllerContext);
  const snapshot = useSyncExternalStore(
    controller?.subscribe ?? noSubscribe,
    controller?.snapshot ?? noSnapshot,
  );
  const active = snapshot?.active === NOTIFICATIONS_SIDE;
  const [attach] = useState(() => {
    const lines = () => linesOf(center.snapshot(), area, center);
    let pending = "";
    let host: HTMLDivElement | null = null;
    const target: ItemKeyTarget = {
      clearPending: () => {
        pending = "";
      },
      visual: () => false,
      escape: () => area.close(),
      exitVisual: () => {},
      openField: () => false,
      editField: () => false,
      stepField: () => false,
      search: () => false,
      endSearch: () => {},
      builtin: (key, count) => {
        const step = count ?? 1;
        const combo = pending + key;
        pending = "";
        if (combo === "gg") center.moveTo("first");
        else if (key === "g") pending = "g";
        else if (key === "j" || key === "<Down>") center.move(step);
        else if (key === "k" || key === "<Up>") center.move(-step);
        else if (key === "G") center.moveTo("last");
        else if (key === "<C-d>") center.move(halfPage(host));
        else if (key === "<C-u>") center.move(-halfPage(host));
        else return false;
        if (controller?.snapshot().number) controller.update({ number: "" });
        return true;
      },
    };
    return (element: HTMLDivElement | null) => {
      host = element;
      if (!element || !controller) return;
      const place = (line: number) => {
        const id = lines()[line]?.id;
        if (id) center.focus(id);
      };
      const handle: WindowHandle = {
        identity: target,
        ready: () => true,
        name: "通知",
        url: controller.options.url ?? "/",
        view: VIEW,
        temporary: true,
        posKey: VIEW,
        focus: () => {
          element.focus();
          controller.update({ mode: "NORMAL", number: "" });
        },
        lines,
        position: () => ({
          line: Math.max(
            0,
            lines().findIndex(({ id }) => id === center.snapshot().cursor),
          ),
          column: 0,
          topLine: 0,
        }),
        place: ({ line }) => place(line),
        moveCursor: place,
        scrollCursor: () => {},
        items: target,
      };
      const unregister = controller.registerWindow(NOTIFICATIONS_SIDE, handle);
      const outside = (event: PointerEvent) => {
        if (event.target instanceof Node && element.parentElement?.contains(event.target)) return;
        area.outside();
      };
      const keys = (event: KeyboardEvent) => {
        if (event.target !== element) return;
        if (
          !controller.snapshot().prefix &&
          (eventKey(event) === controller.leader || ["/", "?"].includes(event.key))
        ) {
          event.preventDefault();
          return;
        }
        controller.receiveItemKey(event, NOTIFICATIONS_SIDE, VIEW, target);
      };
      element.addEventListener("keydown", keys);
      document.addEventListener("pointerdown", outside, true);
      return () => {
        element.removeEventListener("keydown", keys);
        document.removeEventListener("pointerdown", outside, true);
        unregister();
      };
    };
  });
  const cursor = state.cursor;
  const buttons = linesOf(state, area, center).filter(({ kind }) => kind === "menu");
  return (
    <section aria-label="通知" className={`${PLACE} flex max-h-[calc(100%-52px)] flex-col`}>
      <div
        ref={attach}
        role="listbox"
        aria-label="通知の一覧"
        tabIndex={0}
        className="flex min-h-0 flex-col gap-2 overflow-auto rounded-[12px] border border-line bg-ground p-2 shadow-lg outline-none"
        onFocus={(event) => {
          if (event.target !== event.currentTarget || !controller) return;
          controller.update({ active: NOTIFICATIONS_SIDE, mode: "NORMAL" });
        }}
      >
        <div className="flex items-center gap-2 px-1">
          <span className="flex-1 text-[13px] font-bold">通知</span>
          {buttons.map((button) => (
            <button
              key={button.id}
              type="button"
              tabIndex={-1}
              aria-current={active && cursor === button.id ? "true" : undefined}
              className={`button-content rounded-md border px-2 py-0.5 text-[12px] ${active && cursor === button.id ? "border-accent bg-accent text-surface" : "border-line bg-surface"}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void button.open?.()}
            >
              {button.text}
            </button>
          ))}
        </div>
        {state.items.length === 0 ? (
          <div className="px-1 text-[13px] text-muted">通知はありません</div>
        ) : (
          state.items.map((item) => (
            <Card
              key={item.id}
              item={item}
              now={state.now}
              selected={cursor === item.id}
              onChoose={() => area.choose(item.id)}
              onDismiss={() => center.dismiss(item.id)}
            />
          ))
        )}
      </div>
    </section>
  );
}

const noSubscribe = () => () => {};
const noSnapshot = () => null;

function halfPage(element: HTMLElement | null): number {
  const card = element?.querySelector<HTMLElement>("[data-notification]");
  if (!element || !card) return 1;
  return Math.max(1, Math.floor(element.clientHeight / 2 / (card.offsetHeight + 8)));
}
