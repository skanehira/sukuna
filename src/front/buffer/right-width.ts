export const RIGHT_WIDTH = { base: 23, min: 16, mainMin: 30 } as const;

export function shownRightWidth(remembered: number, row: number, tree: number): number {
  return Math.max(RIGHT_WIDTH.min, Math.min(remembered, row - tree - RIGHT_WIDTH.mainMin));
}
