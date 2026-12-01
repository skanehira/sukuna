import type { LineInfo } from "./line";

export function findSeqLine(
  lines: readonly LineInfo[],
  seq: number,
  seqLine?: number,
): number | null {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (
      line.seqs === undefined &&
      line.seq === seq &&
      (seqLine === undefined || line.seqLine === seqLine)
    )
      return index;
  }
  return null;
}

export function findGroupLine(lines: readonly LineInfo[], seq: number): number | null {
  const index = lines.findIndex((line) => line.seqs?.includes(seq));
  return index < 0 ? null : index;
}
