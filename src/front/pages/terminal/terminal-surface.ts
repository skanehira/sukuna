import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { terminalRowsOf } from "../../buffer/terminal-motions";
import type { CreateSurface } from "./terminal-client";

const terminalOptions = {
  cols: 120,
  rows: 40,
  fontFamily: '"JetBrains Mono", "Symbols Nerd Font Mono", monospace',
  fontSize: 13,
  scrollback: 10_000,
  theme: {
    background: "#16181d",
    foreground: "#e1e4ea",
    cursor: "#e1e4ea",
    selectionBackground: "#3b4282",
  },
} as const;

export const createTerminalSurface: CreateSurface = (host, input) => {
  const term = new Terminal(terminalOptions);
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  const data = term.onData(input);
  const binary = term.onBinary(input);
  const buffer = () => term.buffer.active;
  return {
    focus: () => term.focus(),
    blur: () => term.blur(),
    fit: () => {
      const size = fit.proposeDimensions();
      if (size) {
        const cols = Math.max(2, Math.min(500, size.cols));
        const rows = Math.max(1, Math.min(200, size.rows));
        if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
      }
      return { cols: term.cols, rows: term.rows };
    },
    resize: (cols, rows) => term.resize(cols, rows),
    write: (text, done) => term.write(text, done),
    reset: () => term.reset(),
    scrollToBottom: () => term.scrollToBottom(),
    rows: () => terminalRowsOf(buffer()),
    cursor: () => ({ row: buffer().baseY + buffer().cursorY, col: buffer().cursorX }),
    viewport: () => ({ top: buffer().viewportY, height: term.rows }),
    cols: () => term.cols,
    alternate: () => buffer().type === "alternate",
    scrollToLine: (line) => term.scrollToLine(line),
    select: (col, row, length) => term.select(col, row, length),
    selectLines: (start, end) => term.selectLines(start, end),
    clearSelection: () => term.clearSelection(),
    mouseReporting: () => term.modes.mouseTrackingMode !== "none",
    selectionRange() {
      const range = term.getSelectionPosition();
      if (!range) return undefined;
      // xterm.js の getSelectionPosition は、型の説明と違って 0 から数え、終わりの桁を含まない
      const end =
        range.end.x > 0
          ? { row: range.end.y, col: range.end.x - 1 }
          : { row: range.end.y - 1, col: term.cols - 1 };
      return { start: { row: range.start.y, col: range.start.x }, end };
    },
    onSelectionChange(handler) {
      const listener = term.onSelectionChange(handler);
      return () => listener.dispose();
    },
    onChange(handler) {
      const listeners = [
        term.onResize(() => handler("resize")),
        term.buffer.onBufferChange(() => handler("buffer")),
        term.onScroll(() => handler("scroll")),
      ];
      return () => listeners.forEach((listener) => listener.dispose());
    },
    marker(row) {
      if (buffer().type === "alternate") return null;
      const marker = term.registerMarker(row - (buffer().baseY + buffer().cursorY));
      return {
        line: () => marker.line,
        disposed: () => marker.isDisposed,
        dispose: () => marker.dispose(),
      };
    },
    setNormal(on) {
      term.options.disableStdin = on;
      term.options.cursorInactiveStyle = on ? "none" : "outline";
      term.options.macOptionClickForcesSelection = on;
      if (on) term.blur();
    },
    geometry() {
      const screen = host.querySelector<HTMLElement>(".xterm-screen");
      if (!screen || !term.cols || !term.rows) return null;
      const outer = host.getBoundingClientRect();
      const inner = screen.getBoundingClientRect();
      return {
        left: inner.left - outer.left,
        top: inner.top - outer.top,
        width: inner.width / term.cols,
        height: inner.height / term.rows,
      };
    },
    observe(resize) {
      const observer = new ResizeObserver(resize);
      observer.observe(host);
      return () => observer.disconnect();
    },
    onKey: (handler) => term.attachCustomKeyEventHandler(handler),
    dispose: () => {
      binary.dispose();
      data.dispose();
      term.dispose();
    },
  };
};
