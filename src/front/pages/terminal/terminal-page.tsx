import { useReducer, useRef, useState, useSyncExternalStore } from "react";
// oxlint-disable-next-line no-restricted-imports -- 外部システムとの同期: xterm.js と専用 WebSocket を画面の寿命に合わせて管理する
import { useEffect } from "react";
import type { OpenTerminalInput, TerminalOpened } from "../../../shared/api/terminal";
import type { StockItem } from "../../../shared/stock";
import type { BufferController } from "../../buffer/controller";
import { Frame } from "../../buffer/Frame";
import { firstKeys, resolveHints } from "../../buffer/hints";
import type { KeymapEntry } from "../../buffer/keymap/registry";
import { eventKey } from "../../buffer/keymap/notation";
import { TerminalInput, TerminalNormal, type TerminalRemoved } from "../../buffer/terminal";
import type { Conversation } from "../../lib/conversation/types";
import type { ConversationCompletion } from "../../lib/conversation/completion";
import type { StockApi } from "../../lib/stock/api";
import { StockSession } from "../../lib/stock/session";
import type { FindWorktreeLocation } from "../../lib/worktree-location";
import { parseRoute } from "../../lib/routes";
import { terminalText } from "./terminal-lines";
import {
  sendTerminalInput,
  type CreateSurface,
  type InputFrame,
  type TerminalConnect,
  type TerminalMarker,
  type TerminalSurface,
} from "./terminal-client";

export type TerminalRecord = {
  opened: TerminalOpened;
  input: OpenTerminalInput;
  projectName: string | null;
};
export function terminalTitle({ projectName, opened }: TerminalRecord): string {
  return projectName === null
    ? `ターミナル  ${opened.label}`
    : `ターミナル  ${projectName} / ${opened.label}`;
}
export type TerminalMode = "input" | "normal";
export type TerminalPort = {
  connect: TerminalConnect;
  createSurface: CreateSurface;
  exists(id: string, signal: AbortSignal): Promise<boolean>;
  restart(record: TerminalRecord): Promise<TerminalRecord>;
};
type Track = { mark: TerminalMarker; line: number };
type Status =
  | { kind: "connecting" | "ready" | "failed" | "missing" }
  | { kind: "ended"; code: number };

const viewName = "terminal-output";
function normalKeyHint(controller: BufferController, entries: KeymapEntry[]): string {
  return resolveHints([["terminal.normal", "Normal へ"]], entries, controller.actions, "terminal")
    .map(([key, label]) => `${key} ${label}`)
    .join("");
}
const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : "ターミナルを開けませんでした";

export type TerminalQuoteText = { mode: "char" | "line"; text: string };

export function createTerminalComposer(
  controller: BufferController,
  findDestination: (id: string) => Promise<Pick<Conversation, "title"> | null>,
  stock: StockApi,
  completion: ConversationCompletion,
  id: () => string,
) {
  const missing = "送り先の会話がありません。会話か issue を開いてから押してください";
  return async function compose(
    kind: StockItem["kind"],
    selected: TerminalQuoteText,
    record: TerminalRecord,
  ): Promise<"missing" | undefined> {
    const conversationId = record.opened.conversationId;
    if (!conversationId) {
      controller.notify(missing, "error");
      return;
    }
    if (!selected.text) return;
    if (Array.from(selected.text).length > 20_000) {
      controller.notify("選んだ範囲が長すぎます。20,000 文字以内で選んでください", "error");
      return;
    }
    const opening = controller.screenOpening();
    const intent = controller.interactionRevision();
    const target = await findDestination(conversationId);
    if (controller.screenOpening() !== opening || controller.interactionRevision() !== intent)
      return;
    if (!target) {
      controller.notify(missing, "error");
      return "missing";
    }
    new StockSession(conversationId, stock, controller, id, completion).compose(
      kind,
      target.title,
      {
        kind: "terminal",
        mode: selected.mode,
        text: selected.text,
      },
    );
  };
}

export function registerTerminalOpen(
  controller: BufferController,
  locate: FindWorktreeLocation,
  open: (input: OpenTerminalInput) => Promise<TerminalOpened>,
  show: (record: TerminalRecord) => void | Promise<void>,
  current?: (id: string) => TerminalRecord | undefined,
): () => void {
  let running = false;
  return controller.actions.register({
    name: "terminal.open",
    label: "ターミナル",
    group: "そのほか",
    where: "共通",
    async run() {
      if (running) return;
      running = true;
      const opening = controller.screenOpening();
      try {
        const route = parseRoute(controller.options.url ?? "/");
        if (route.kind === "terminal" && route.id) {
          const record = current?.(route.id);
          if (record) await controller.run("prompt.open");
          return;
        }
        const found = await locate(route, "terminal");
        if (controller.screenOpening() !== opening) return;
        const input = {
          projectId: found?.projectId ?? null,
          worktreeId: found?.source === "project" ? found.worktreeId : null,
          conversationId: found?.conversationId ?? null,
          cols: 120,
          rows: 40,
        };
        const opened = await open(input);
        if (controller.screenOpening() !== opening) return;
        await show({ opened, input, projectName: found?.projectName ?? null });
      } finally {
        running = false;
      }
    },
  });
}

function NormalOverlay({ normal, surface }: { normal: TerminalNormal; surface: TerminalSurface }) {
  const geometry = surface.geometry();
  if (!geometry) return null;
  const { top, height } = surface.viewport();
  const rows = surface.rows();
  const box = (row: number, col: number, width: number) => ({
    left: geometry.left + col * geometry.width,
    top: geometry.top + (row - top) * geometry.height,
    width: width * geometry.width,
    height: geometry.height,
    lineHeight: `${geometry.height}px`,
  });
  const { row, col } = normal.cursor;
  const cell = rows.at(row)?.cells[col];
  return (
    <>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-10 overflow-hidden mix-blend-screen"
      >
        {normal.matches().map((match) => (
          <span
            key={`${match.row}:${match.col}`}
            data-terminal-match=""
            className="absolute bg-sel"
            style={box(match.row, match.col, match.width)}
          />
        ))}
      </div>
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
        {row >= top && row < top + height ? (
          <span
            data-terminal-cursor=""
            className="absolute bg-accent text-center font-mono text-[13px] text-surface"
            style={box(row, col, Math.max(1, cell?.width ?? 1))}
          >
            {cell?.char ?? ""}
          </span>
        ) : null}
      </div>
    </>
  );
}

export function TerminalPage({
  initial,
  initialMode,
  terminal,
  controller,
  remember,
  rememberMode,
  compose,
}: {
  initial: TerminalRecord;
  initialMode: TerminalMode;
  terminal: TerminalPort;
  controller: BufferController;
  remember(this: void, record: TerminalRecord): void;
  rememberMode(this: void, mode: TerminalMode): void;
  compose(
    this: void,
    kind: StockItem["kind"],
    selected: TerminalQuoteText,
    record: TerminalRecord,
  ): Promise<"missing" | undefined>;
}) {
  const [record, setRecord] = useState(initial);
  const [mode, setMode] = useState(initialMode);
  const entries = useSyncExternalStore(controller.subscribe, controller.bindingSnapshot);
  const outputMode = useRef(initialMode);
  const [status, setStatus] = useState<Status>({ kind: "connecting" });
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const host = useRef<HTMLDivElement>(null);
  const keys = useRef<HTMLDivElement>(null);
  const surface = useRef<TerminalSurface>(null);
  const normalState = useRef<TerminalNormal>(null);
  const retry = useRef<() => void>(() => {});
  const reopening = useRef(false);
  const title = terminalTitle(record);
  const id = record.opened.id;

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const abort = new AbortController();
    let channel: ReturnType<TerminalConnect> | null = null;
    let ready = false;
    let ended = false;
    let generation = 0;
    let runningCheck = false;
    let drawing = false;
    let resized: { cols: number; rows: number } | null = null;
    let writing = 0;
    let epoch = 0;
    let tracks: { cursor: Track | null; anchor: Track | null } | null = null;
    const send = (frame: InputFrame) => {
      if (ready) channel?.send(frame);
    };
    const input = (value: string) => sendTerminalInput(send, value);
    const keyboard = new TerminalInput(controller, input);
    const term = terminal.createSurface(element, keyboard.data);
    surface.current = term;
    const guard = (draw: () => void) => {
      drawing = true;
      try {
        draw();
      } finally {
        drawing = false;
      }
    };
    const normalMode = new TerminalNormal(
      controller,
      {
        ...term,
        select: (col, row, length) => guard(() => term.select(col, row, length)),
        selectLines: (from, to) => guard(() => term.selectLines(from, to)),
        clearSelection: () => guard(() => term.clearSelection()),
      },
      {
        side: "main",
        changed: () => {
          retrack();
          rerender();
        },
        text: terminalText,
      },
    );
    const track = (row: number): Track | null => {
      const mark = term.marker(row);
      return mark ? { mark, line: mark.line() } : null;
    };
    const untrack = () => {
      tracks?.cursor?.mark.dispose();
      tracks?.anchor?.mark.dispose();
      tracks = null;
    };
    function retrack() {
      untrack();
      if (writing === 0) return;
      tracks = {
        cursor: track(normalMode.cursor.row),
        anchor: normalMode.anchor ? track(normalMode.anchor.row) : null,
      };
    }
    const removed = (tracked: Track | null | undefined): TerminalRemoved =>
      !tracked ? 0 : tracked.mark.disposed() ? "gone" : tracked.line - tracked.mark.line();
    normalState.current = normalMode;

    const inNormal = () => outputMode.current === "normal";
    if (inNormal()) term.setNormal(true);
    const normal = () => {
      const entering = !inNormal();
      outputMode.current = "normal";
      term.setNormal(true);
      if (entering) normalMode.enter();
      setMode("normal");
      rememberMode("normal");
    };
    term.onKey((event) => {
      if (event.metaKey) return false;
      if (inNormal()) return false;
      if (event.type !== "keydown") return true;
      if (keyboard.intercept(event)) {
        if (controller.snapshot().mode === "NORMAL") normal();
        return false;
      }
      if (event.ctrlKey && event.key === "[") {
        event.preventDefault();
        input("\u001b");
        return false;
      }
      return true;
    });
    const stopChanges = term.onChange((change) => {
      if (!inNormal()) return;
      if (change === "scroll") rerender();
      else normalMode.reset();
    });
    const stopSelection = term.onSelectionChange(() => {
      if (!inNormal() || drawing) return;
      const range = term.selectionRange();
      if (range) normalMode.dragged(range.start, range.end);
    });
    const covered = () => {
      const { prefix, command, confirmation, notice } = controller.snapshot();
      return (
        prefix.startsWith(controller.leader) ||
        command !== null ||
        confirmation !== null ||
        notice !== null
      );
    };
    const resize = () => {
      if (!ready || element.hidden || covered()) return;
      const size = term.fit();
      if (resized?.cols === size.cols && resized.rows === size.rows) return;
      resized = size;
      send({ type: "resize", ...size });
    };
    const stopResizing = term.observe(resize);
    const output = (data: string) => {
      const written = epoch;
      writing++;
      if (inNormal()) {
        if (writing === 1) retrack();
        normalMode.beforeOutput();
      }
      term.write(data, () => {
        if (abort.signal.aborted || written !== epoch) return;
        writing--;
        if (!inNormal()) {
          untrack();
          return;
        }
        const cursor = removed(tracks?.cursor);
        const anchor = removed(tracks?.anchor);
        untrack();
        normalMode.shift(cursor, anchor);
        normalMode.afterOutput();
      });
    };

    async function reconnect(afterSnapshot: boolean) {
      if (runningCheck || abort.signal.aborted || ended) return;
      runningCheck = true;
      try {
        const exists = await terminal.exists(id, abort.signal);
        if (abort.signal.aborted) return;
        if (!exists) setStatus({ kind: "missing" });
        else if (afterSnapshot) start();
        else setStatus({ kind: "failed" });
        if (!exists || !afterSnapshot) normal();
      } catch {
        if (!abort.signal.aborted) {
          setStatus({ kind: "failed" });
          normal();
        }
      } finally {
        runningCheck = false;
      }
    }
    function start() {
      const connected = ++generation;
      ready = false;
      resized = null;
      channel?.close();
      setStatus({ kind: "connecting" });
      channel = terminal.connect(id, {
        frame(frame) {
          if (abort.signal.aborted || generation !== connected) return;
          if (frame.type === "snapshot") {
            epoch++;
            writing = 0;
            untrack();
            term.reset();
            term.resize(frame.cols, frame.rows);
            term.write(frame.data, () => {
              if (abort.signal.aborted || generation !== connected) return;
              if (inNormal()) normalMode.reset();
              if (ended) return;
              ready = true;
              setStatus({ kind: "ready" });
              resize();
            });
          } else if (frame.type === "output") output(frame.data);
          else if (frame.type === "exit") {
            ended = true;
            ready = false;
            setStatus({ kind: "ended", code: frame.code });
            normal();
          } else controller.notify(frame.message, "error");
        },
        close() {
          if (generation !== connected || abort.signal.aborted) return;
          const afterSnapshot = ready;
          ready = false;
          void reconnect(afterSnapshot);
        },
      });
    }
    retry.current = () => {
      void reconnect(true);
    };
    start();
    return () => {
      abort.abort();
      keyboard.flush();
      stopResizing();
      stopChanges();
      stopSelection();
      channel?.close();
      untrack();
      term.dispose();
      surface.current = null;
      normalState.current = null;
      retry.current = () => {};
    };
  }, [controller, id, rememberMode, terminal]);

  useEffect(() => {
    if (mode !== "input") return;
    const focus = () => {
      surface.current?.focus();
      controller.update({ mode: "TERMINAL" });
    };
    return controller.registerWindow("main", {
      identity: surface.current ?? undefined,
      focus,
      lines: () => [],
      position: () => ({ line: 0, column: 0, topLine: 0 }),
      place() {},
      view: "terminal-input",
      name: title,
      posKey: `terminal-input:${id}`,
      url: controller.options.url ?? "/",
      scrollCursor() {},
      temporary: true,
    });
  }, [controller, id, mode, title]);

  useEffect(() => {
    const normal = normalState.current;
    if (mode !== "normal" || !normal) return;
    return controller.registerWindow("main", {
      identity: normal,
      focus() {
        keys.current?.focus();
        controller.update({
          mode:
            normal.visual === "char"
              ? "VISUAL"
              : normal.visual === "line"
                ? "VISUAL LINE"
                : "NORMAL",
        });
      },
      lines: () => [],
      position: () => ({
        line: normal.cursor.row,
        column: normal.cursor.col,
        topLine: surface.current?.viewport().top ?? 0,
      }),
      place: (position) => normal.place(position.line),
      selectedQuote: () => normal.selectedQuote(),
      view: viewName,
      name: title,
      posKey: `terminal:${id}`,
      url: controller.options.url ?? "/",
      scrollCursor() {},
      temporary: true,
      items: normal.target,
    });
  }, [controller, id, mode, title]);

  useEffect(() => {
    const input = async () => {
      if (status.kind === "failed") {
        retry.current();
        return true;
      }
      if (status.kind === "missing" || status.kind === "ended") {
        if (reopening.current) return true;
        reopening.current = true;
        const opening = controller.screenOpening();
        try {
          const next = await terminal.restart(record);
          if (controller.screenOpening() !== opening) return true;
          remember(next);
          if (next.opened.id !== record.opened.id) {
            await controller.replace("/terminals/" + encodeURIComponent(next.opened.id));
            return true;
          }
          setRecord(next);
        } catch (error) {
          controller.notify(messageOf(error), "error");
          return true;
        } finally {
          reopening.current = false;
        }
      }
      normalState.current?.escape();
      surface.current?.setNormal(false);
      outputMode.current = "input";
      setMode("input");
      rememberMode("input");
      surface.current?.scrollToBottom();
      return true;
    };
    const remove = [
      controller.registerActionInterceptor("prompt.open", { views: [viewName], run: input }),
      ...(["question", "instruction"] as const).map((kind) =>
        controller.registerActionInterceptor(
          kind === "question" ? "stock.question" : "stock.instruct",
          {
            views: [viewName],
            async run(context) {
              const normal = normalState.current;
              if (!normal) return true;
              if ((await compose(kind, context.quote ?? normal.quote(), record)) === "missing") {
                const next = {
                  ...record,
                  opened: { ...record.opened, conversationId: null },
                  input: { ...record.input, conversationId: null },
                };
                remember(next);
                setRecord(next);
              }
              return true;
            },
          },
        ),
      ),
    ];
    return () => remove.forEach((stop) => stop());
  }, [compose, controller, record, remember, rememberMode, status.kind, terminal]);

  const openKey = firstKeys(entries, "normal", "prompt.open");
  const guide =
    status.kind === "ended"
      ? `[終了しました (コード ${status.code})]`
      : status.kind === "missing"
        ? "ターミナルは終了しています (画面のサーバーが再起動しました)。" +
          (openKey ? `${openKey} で新しく開きます` : "")
        : status.kind === "failed"
          ? "ターミナルにつながりません"
          : undefined;
  const normal = normalState.current;
  const pointAt = (event: React.MouseEvent) => {
    const geometry = surface.current?.geometry();
    const view = surface.current?.viewport();
    const element = host.current;
    if (!geometry || !view || !element) return null;
    const bounds = element.getBoundingClientRect();
    return {
      row: view.top + Math.floor((event.clientY - bounds.top - geometry.top) / geometry.height),
      col: Math.max(0, Math.floor((event.clientX - bounds.left - geometry.left) / geometry.width)),
    };
  };

  return (
    <div className="terminal-dark flex min-h-0 min-w-0 flex-1 flex-col bg-surface text-ink">
      <Frame
        title={title}
        side="main"
        aside={mode === "input" ? normalKeyHint(controller, entries) : undefined}
      >
        <div
          ref={keys}
          tabIndex={-1}
          aria-label="ターミナルの出力"
          className="relative flex min-h-0 flex-1 flex-col outline-none"
          onKeyDown={(event) => {
            if (mode !== "normal" || !normal) return;
            const native = event.nativeEvent;
            const snapshot = controller.snapshot();
            if (
              status.kind === "failed" &&
              !snapshot.prefix &&
              !snapshot.number &&
              eventKey(native) === "<CR>"
            ) {
              event.preventDefault();
              retry.current();
              return;
            }
            controller.receiveItemKey(native, "main", viewName, normal.target);
          }}
          onMouseDown={(event) => {
            if (mode !== "normal" || !normal) return;
            controller.focus("main");
            const point = pointAt(event);
            if (point) normal.click(point);
          }}
          onMouseUp={() => {
            if (mode === "normal") keys.current?.focus();
          }}
        >
          <div
            ref={host}
            tabIndex={-1}
            className="min-h-0 flex-1 overflow-hidden px-3 pb-2"
            onFocus={() => {
              if (mode === "input" && controller.snapshot().mode !== "TERMINAL")
                controller.update({ active: "main", mode: "TERMINAL" });
            }}
          />
          {mode === "normal" && normal && surface.current ? (
            <NormalOverlay normal={normal} surface={surface.current} />
          ) : null}
        </div>
        {guide ? (
          <div className="flex shrink-0 items-center gap-3 border-t border-line px-3 py-1 text-[13px] text-muted">
            <span>{guide}</span>
            {status.kind === "failed" ? (
              <button
                type="button"
                className="rounded-md border border-accent bg-accent px-3 py-0.5 font-bold text-surface"
                onClick={() => retry.current()}
              >
                再読み込み
              </button>
            ) : null}
          </div>
        ) : null}
      </Frame>
    </div>
  );
}
