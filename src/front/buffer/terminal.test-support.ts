import { Terminal } from "@xterm/headless";
import { terminalRowsOf, type TerminalPoint, type TerminalRows } from "./terminal-motions";

export type WrittenTerminal = {
  terminal: Terminal;
  rows: () => TerminalRows;
  cursor: () => TerminalPoint;
  write: (text: string) => Promise<void>;
};

export async function writeTerminal(
  text: string,
  size: { cols: number; rows?: number; scrollback?: number },
): Promise<WrittenTerminal> {
  const terminal = new Terminal({
    cols: size.cols,
    rows: size.rows ?? 10,
    scrollback: size.scrollback ?? 1000,
    allowProposedApi: true,
  });
  const write = (value: string) =>
    new Promise<void>((written) => terminal.write(value, () => written()));
  await write(text);
  return {
    terminal,
    write,
    rows: () => terminalRowsOf(terminal.buffer.active),
    cursor: () => ({
      row: terminal.buffer.active.baseY + terminal.buffer.active.cursorY,
      col: terminal.buffer.active.cursorX,
    }),
  };
}
