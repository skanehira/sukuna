import type { LineInfo, LineKind } from "./line";

export type Band = "you" | "ai";

export const BOUNDARY: ReadonlySet<LineKind> = new Set<LineKind>([
  "speaker",
  "separator",
  "heading",
  "section",
  "row",
  "note",
  "queued",
]);

const YOU = "あなた";

export function speakerBand(line: LineInfo): Band | null {
  if (line.kind !== "speaker") return null;
  return line.text === YOU ? "you" : "ai";
}

export function bandOf(lines: readonly LineInfo[], index: number): Band | null {
  for (let current = index; current >= 0; current -= 1) {
    const band = speakerBand(lines[current]);
    if (band !== null) return band;
    if (BOUNDARY.has(lines[current].kind)) return null;
  }
  return null;
}

export function bandAfter(lines: readonly LineInfo[], before: Band | null): Band | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const band = speakerBand(lines[index]);
    if (band !== null) return band;
    if (BOUNDARY.has(lines[index].kind)) return null;
  }
  return before;
}
