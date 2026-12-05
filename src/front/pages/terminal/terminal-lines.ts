import {
  logicalEnd,
  logicalStart,
  widePadding,
  type TerminalPoint,
  type TerminalRows,
  type TerminalSelection,
} from "../../buffer/terminal-motions";

const ordered = (a: TerminalPoint, b: TerminalPoint): [TerminalPoint, TerminalPoint] =>
  a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a];

export function terminalText(rows: TerminalRows, selection: TerminalSelection): string {
  let [from, to] = ordered(selection.from, selection.to);
  if (selection.mode === "line") {
    const end = logicalEnd(rows, to.row);
    from = { row: logicalStart(rows, from.row), col: 0 };
    to = { row: end, col: Number.MAX_SAFE_INTEGER };
  }
  const lines: string[] = [];
  let current = "";
  for (let row = from.row; row <= to.row; row++) {
    const line = rows.at(row);
    if (!line) break;
    if (row > from.row && !line.wrapped) {
      lines.push(current.trimEnd());
      current = "";
    }
    line.cells.forEach((cell, col) => {
      if (cell.width === 0 || widePadding(rows, row, col)) return;
      if (row === from.row && col < from.col) return;
      if (row === to.row && col > to.col) return;
      current += cell.char || " ";
    });
  }
  lines.push(current.trimEnd());
  return lines.join("\n");
}
