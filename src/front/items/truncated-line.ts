import type { LineInfo } from "../buffer/line";
import type { BufferSide } from "../buffer/theme";

export type FullLineSpot = { left: number; width: number };

const SCREEN_MARGIN = 8;

export function clipsLine(side: BufferSide, line: LineInfo): boolean {
  return side === "tree" || line.kind === "tree";
}

export function fullLineRows({
  cursor,
  hovered,
  truncated,
}: {
  cursor: number | null;
  hovered: number | null;
  truncated: (index: number) => boolean;
}): number[] {
  const rows = cursor === hovered ? [cursor] : [cursor, hovered];
  return rows.filter((index): index is number => index !== null && truncated(index));
}

export function placeFullLine({
  lineLeft,
  fullWidth,
  screenWidth,
}: {
  lineLeft: number;
  fullWidth: number;
  screenWidth: number;
}): FullLineSpot {
  const room = screenWidth - 2 * SCREEN_MARGIN;
  if (fullWidth > room) return { left: SCREEN_MARGIN, width: room };
  const left = Math.min(lineLeft, screenWidth - SCREEN_MARGIN - fullWidth);
  return { left: Math.max(SCREEN_MARGIN, left), width: fullWidth };
}
