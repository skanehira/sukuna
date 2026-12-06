export type BoardCursor = { column: number; index: number };
export type BoardShape = readonly number[];

const clamp = (value: number, size: number) => Math.max(0, Math.min(value, size - 1));

export function vertical(shape: BoardShape, at: BoardCursor, delta: number): BoardCursor {
  return { column: at.column, index: clamp(at.index + delta, shape[at.column] ?? 0) };
}

export function horizontal(
  shape: BoardShape,
  at: BoardCursor,
  direction: 1 | -1,
  count: number,
): BoardCursor {
  let reached = at.column;
  let left = count;
  for (
    let column = at.column + direction;
    column >= 0 && column < shape.length && left > 0;
    column += direction
  ) {
    if (shape[column]! > 0) {
      reached = column;
      left -= 1;
    }
  }
  return reached === at.column ? at : { column: reached, index: clamp(at.index, shape[reached]!) };
}

export function outerColumn(shape: BoardShape, at: BoardCursor, last: boolean): BoardCursor {
  return horizontal(shape, at, last ? 1 : -1, shape.length);
}

export function columnEdge(shape: BoardShape, at: BoardCursor, last: boolean): BoardCursor {
  return { column: at.column, index: last ? Math.max(0, (shape[at.column] ?? 1) - 1) : 0 };
}

export function firstCursor(shape: BoardShape): BoardCursor | null {
  const column = shape.findIndex((count) => count > 0);
  return column < 0 ? null : { column, index: 0 };
}

export function followCursor(
  before: readonly (readonly string[])[],
  after: readonly (readonly string[])[],
  at: BoardCursor,
): BoardCursor | null {
  const key = before[at.column]?.[at.index];
  for (const [column, keys] of after.entries()) {
    const index = key === undefined ? -1 : keys.indexOf(key);
    if (index >= 0) return { column, index };
  }
  const shape = after.map((keys) => keys.length);
  const nearest = [
    ...Array.from({ length: at.column + 1 }, (_, n) => at.column - n),
    ...Array.from({ length: shape.length - at.column - 1 }, (_, n) => at.column + 1 + n),
  ].find((column) => shape[column]! > 0);
  return nearest === undefined
    ? null
    : { column: nearest, index: clamp(at.index, shape[nearest]!) };
}
