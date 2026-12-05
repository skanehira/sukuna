export type TerminalCell = { char: string; width: number };
export type TerminalRow = { wrapped: boolean; cells: readonly TerminalCell[] };
export type TerminalRows = { readonly length: number; at(index: number): TerminalRow | undefined };
export type TerminalPoint = { row: number; col: number };
export type TerminalMove = { point: TerminalPoint; want?: number };
export type TerminalMatch = { row: number; col: number; width: number };
export type TerminalSelection = {
  mode: "char" | "line";
  from: TerminalPoint;
  to: TerminalPoint;
};

type BufferCell = { getChars(): string; getWidth(): number };
type BufferLine = {
  length: number;
  isWrapped: boolean;
  getCell(index: number, cell?: BufferCell): BufferCell | undefined;
};
type BufferSource = { length: number; getLine(index: number): BufferLine | undefined };

export function terminalRowsOf(buffer: BufferSource): TerminalRows {
  const cache = new Map<number, TerminalRow>();
  return {
    length: buffer.length,
    at(index) {
      const cached = cache.get(index);
      if (cached) return cached;
      const line = index >= 0 ? buffer.getLine(index) : undefined;
      if (!line) return undefined;
      const cells: TerminalCell[] = [];
      let reused: BufferCell | undefined;
      for (let col = 0; col < line.length; col++) {
        reused = line.getCell(col, reused);
        cells.push({ char: reused?.getChars() ?? "", width: reused?.getWidth() ?? 1 });
      }
      const row = { wrapped: line.isWrapped, cells };
      cache.set(index, row);
      return row;
    },
  };
}

export function logicalStart(rows: TerminalRows, row: number): number {
  let start = row;
  while (start > 0 && rows.at(start)?.wrapped) start--;
  return start;
}

export function logicalEnd(rows: TerminalRows, row: number): number {
  let end = row;
  while (rows.at(end + 1)?.wrapped) end++;
  return end;
}

export function widePadding(rows: TerminalRows, row: number, col: number): boolean {
  const line = rows.at(row);
  const cell = line?.cells[col];
  if (!line || !cell || col !== line.cells.length - 1 || cell.char !== "" || cell.width !== 1)
    return false;
  const next = rows.at(row + 1);
  return next?.wrapped === true && next.cells[0]?.width === 2;
}

const blank = (cell: TerminalCell | undefined) => !cell || cell.char.trim() === "";

function rowEnd(row: TerminalRow | undefined): number {
  if (!row) return 0;
  for (let col = row.cells.length - 1; col >= 0; col--)
    if (row.cells[col].width > 0 && !blank(row.cells[col])) return col;
  return 0;
}

function rowStops(row: TerminalRow | undefined): number[] {
  if (!row) return [0];
  const end = rowEnd(row);
  const stops: number[] = [];
  for (let col = 0; col <= end && col < row.cells.length; col++)
    if (row.cells[col].width > 0) stops.push(col);
  return stops.length ? stops : [0];
}

export function settleTerminal(rows: TerminalRows, point: TerminalPoint): TerminalPoint {
  return settle(rows, point.row, point.col);
}

function settle(rows: TerminalRows, row: number, col: number): TerminalPoint {
  const stops = rowStops(rows.at(row));
  let found = stops[0];
  for (const stop of stops) if (stop <= col) found = stop;
  return { row, col: found };
}

function firstNonBlank(rows: TerminalRows, row: number): number {
  const line = rows.at(row);
  const stop = rowStops(line).find((col) => !blank(line?.cells[col]));
  return stop ?? 0;
}

export function lastOutputRow(rows: TerminalRows, cursorRow: number): number {
  for (let row = rows.length - 1; row > cursorRow; row--)
    if (rows.at(row)?.cells.some((cell) => !blank(cell))) return row;
  return Math.max(0, Math.min(cursorRow, rows.length - 1));
}

type CharClass = "blank" | "word" | "wide" | "punct";
type Token = { row: number; col: number; kind: CharClass };

function classOf(cell: TerminalCell): CharClass {
  if (blank(cell)) return "blank";
  if (cell.width === 2) return "wide";
  return /^[\p{L}\p{N}_]+$/u.test(cell.char) ? "word" : "punct";
}

function rowTokens(rows: TerminalRows, row: number): Token[] {
  const line = rows.at(row);
  if (!line) return [];
  const tokens: Token[] = line.wrapped ? [] : [{ row, col: -1, kind: "blank" }];
  line.cells.forEach((cell, col) => {
    if (cell.width === 0 || widePadding(rows, row, col)) return;
    tokens.push({ row, col, kind: classOf(cell) });
  });
  return tokens;
}

function* forward(rows: TerminalRows, from: TerminalPoint, last: number) {
  for (let row = from.row; row <= last; row++)
    for (const token of rowTokens(rows, row))
      if (row > from.row || token.col >= from.col) yield token;
}

function* backward(rows: TerminalRows, from: TerminalPoint) {
  for (let row = from.row; row >= 0; row--)
    for (const token of rowTokens(rows, row).reverse())
      if (row < from.row || token.col <= from.col) yield token;
}

function wordForward(rows: TerminalRows, from: TerminalPoint, last: number): TerminalPoint {
  const here = backward(rows, from).next();
  let kind: CharClass = here.done ? "blank" : here.value.kind;
  for (const token of forward(rows, { row: from.row, col: from.col + 1 }, last)) {
    if (token.kind !== "blank" && token.kind !== kind) return token;
    kind = token.kind;
  }
  return { row: last, col: rowEnd(rows.at(last)) };
}

function wordEnd(rows: TerminalRows, from: TerminalPoint, last: number): TerminalPoint {
  let found: Token | undefined;
  for (const token of forward(rows, { row: from.row, col: from.col + 1 }, last)) {
    if (found && token.kind !== found.kind) break;
    if (token.kind !== "blank") found = token;
  }
  return found ?? settle(rows, from.row, from.col);
}

function wordBack(rows: TerminalRows, from: TerminalPoint): TerminalPoint {
  let found: Token | undefined;
  for (const token of backward(rows, { row: from.row, col: from.col - 1 })) {
    if (found && token.kind !== found.kind) break;
    if (token.kind !== "blank") found = token;
  }
  return found ?? settle(rows, from.row, from.col);
}

function repeat(
  count: number,
  start: TerminalPoint,
  step: (point: TerminalPoint) => TerminalPoint,
) {
  let point = start;
  for (let index = 0; index < count; index++) point = step(point);
  return point;
}

export function moveTerminal(
  rows: TerminalRows,
  from: TerminalPoint,
  key: string,
  count: number | undefined,
  last: number,
  want?: number,
  height = 0,
): TerminalMove | null {
  const times = Math.max(1, count ?? 1);
  const clampRow = (row: number) => Math.max(0, Math.min(last, row));
  const vertical = (row: number): TerminalMove => {
    const target = clampRow(row);
    return { point: settle(rows, target, want ?? from.col), want: want ?? from.col };
  };
  const along = (step: number) => {
    const stops = rowStops(rows.at(from.row));
    let at = 0;
    stops.forEach((col, index) => {
      if (col <= from.col) at = index;
    });
    const index = Math.max(0, Math.min(stops.length - 1, at + step));
    return { point: { row: from.row, col: stops[index] } };
  };
  switch (key) {
    case "h":
    case "<Left>":
      return along(-times);
    case "l":
    case "<Right>":
      return along(times);
    case "j":
    case "<Down>":
      return vertical(from.row + times);
    case "k":
    case "<Up>":
      return vertical(from.row - times);
    case "<C-d>":
      return vertical(from.row + Math.max(1, Math.floor(height / 2)) * times);
    case "<C-u>":
      return vertical(from.row - Math.max(1, Math.floor(height / 2)) * times);
    case "<C-f>":
      return vertical(from.row + Math.max(1, height) * times);
    case "<C-b>":
      return vertical(from.row - Math.max(1, height) * times);
    case "0":
      return { point: { row: from.row, col: 0 } };
    case "^":
      return { point: { row: from.row, col: firstNonBlank(rows, from.row) } };
    case "$":
      return { point: { row: from.row, col: rowEnd(rows.at(from.row)) } };
    case "gg":
    case "G": {
      const row = clampRow(count !== undefined ? count - 1 : key === "gg" ? 0 : last);
      return { point: { row, col: firstNonBlank(rows, row) } };
    }
    case "w":
      return { point: plain(repeat(times, from, (point) => wordForward(rows, point, last))) };
    case "b":
      return { point: plain(repeat(times, from, (point) => wordBack(rows, point))) };
    case "e":
      return { point: plain(repeat(times, from, (point) => wordEnd(rows, point, last))) };
    default:
      return null;
  }
}

const plain = ({ row, col }: TerminalPoint): TerminalPoint => ({ row, col: Math.max(0, col) });

type LogicalLine = { text: string; places: TerminalPoint[]; widths: number[]; last: number };

function logicalLine(rows: TerminalRows, row: number): LogicalLine {
  let start = row;
  while (start > 0 && rows.at(start)?.wrapped) start--;
  let text = "";
  const places: TerminalPoint[] = [];
  const widths: number[] = [];
  let end = start;
  for (let at = start; at < rows.length; at++) {
    const line = rows.at(at);
    if (!line || (at > start && !line.wrapped)) break;
    end = at;
    line.cells.forEach((cell, col) => {
      if (cell.width === 0 || widePadding(rows, at, col)) return;
      const char = cell.char || " ";
      for (let unit = 0; unit < char.length; unit++) {
        places.push({ row: at, col });
        widths.push(Math.max(1, cell.width));
      }
      text += char;
    });
  }
  return { text, places, widths, last: end };
}

function searchable(query: string) {
  const sensitive = query !== query.toLowerCase();
  return (text: string) => (sensitive ? text : text.toLowerCase());
}

function matchesIn(line: LogicalLine, query: string): number[] {
  const fold = searchable(query);
  const haystack = fold(line.text);
  const needle = fold(query);
  const found: number[] = [];
  if (!needle) return found;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1))
    found.push(at);
  return found;
}

const before = (a: TerminalPoint, b: TerminalPoint) =>
  a.row < b.row || (a.row === b.row && a.col < b.col);

export function findTerminal(
  rows: TerminalRows,
  from: TerminalPoint,
  query: string,
  direction: 1 | -1,
): { point: TerminalPoint; wrapped: boolean } | null {
  const heads: TerminalPoint[] = [];
  for (let row = 0; row < rows.length;) {
    const line = logicalLine(rows, row);
    for (const at of matchesIn(line, query)) heads.push(line.places[at]);
    row = line.last + 1;
  }
  if (!heads.length) return null;
  if (direction === 1) {
    const next = heads.find((point) => before(from, point));
    return next ? { point: next, wrapped: false } : { point: heads[0], wrapped: true };
  }
  const previous = heads.findLast((point) => before(point, from));
  return previous
    ? { point: previous, wrapped: false }
    : { point: heads[heads.length - 1], wrapped: true };
}

export function terminalMatches(
  rows: TerminalRows,
  fromRow: number,
  toRow: number,
  query: string,
): TerminalMatch[] {
  const found: TerminalMatch[] = [];
  for (let row = Math.max(0, fromRow); row <= toRow && row < rows.length;) {
    const line = logicalLine(rows, row);
    for (const at of matchesIn(line, query)) {
      let segment: TerminalMatch | undefined;
      let previous: TerminalPoint | undefined;
      for (let unit = at; unit < at + query.length; unit++) {
        const place = line.places[unit];
        if (previous && previous.row === place.row && previous.col === place.col) continue;
        previous = place;
        if (place.row < fromRow || place.row > toRow) {
          segment = undefined;
          continue;
        }
        if (segment && segment.row === place.row && segment.col + segment.width === place.col)
          segment.width += line.widths[unit];
        else {
          segment = { row: place.row, col: place.col, width: line.widths[unit] };
          found.push(segment);
        }
      }
    }
    row = line.last + 1;
  }
  return found;
}
