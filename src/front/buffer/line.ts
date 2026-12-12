import type { MarkdownFold, FoldStates } from "../lib/files/markdown-fold";
import type { ReactNode } from "react";

export type LineKind =
  | "heading"
  | "section"
  | "colhead"
  | "speaker"
  | "text"
  | "ask"
  | "tool"
  | "image"
  | "add"
  | "del"
  | "code"
  | "note"
  | "separator"
  | "menu"
  | "row"
  | "pair"
  | "queued"
  | "tree"
  | "skeleton"
  | "field";

export const bufferDisclosure = "[data-buffer-disclosure]";

export type OpenTarget = { url: string };

export type FieldValue = string | number | boolean | string[];

export type SaveField = (name: string, value: FieldValue, editScope?: string) => Promise<void>;

export type FieldDef = {
  name: string;
  label: string;
  type: "text" | "number" | "choice" | "multi" | "toggle";
  value: FieldValue;
  options?: { value: string; label: string }[];
  onOpen?: () => void;
  canEdit?: () => boolean;
  resumeSave?: () => { value: FieldValue; scope?: string; result: Promise<void> } | undefined;
  editScope?: string;
  valueFromServer?: boolean;
  min?: number;
  max?: number;
  unit?: string;
  editable: boolean;
  allowEmpty?: boolean;
  emptyLabel?: string;
  note?: string;
};

export type PartMarker = (part: string, at: number) => ReactNode;

export type LineInfo = {
  kind: LineKind;
  text: string;
  cols?: string[];
  colDef?: string;
  id?: string;
  target?: OpenTarget;
  open?: () => void | Promise<void>;
  disclosure?: boolean;
  cursor?: true;
  action?: string;
  menuTarget?: string;
  editLabel?: string;
  main?: boolean;
  danger?: boolean;
  done?: boolean;
  group?: string;
  mark?: string;
  markNode?: ReactNode;
  node?: (mark: PartMarker) => ReactNode;
  current?: true;
  progress?: number[];
  tone?: "wait" | "doing" | "done" | "muted";
  strong?: boolean;
  seq?: number;
  seqLine?: number;
  seqs?: number[];
  lineNumber?: number;
  belowImage?: { url: string; alt: string; onLoad?: () => void; onError?: () => void };
  designDiff?: { path: string; newNo?: number; row?: { side: "old" | "new"; line: number } };
  noQuote?: true;
  markdown?: true;
  foldScope?: string;
  fold?: MarkdownFold;
  foldSource?: readonly string[];
  foldParents?: readonly MarkdownFold[];
  hiddenBy?: number;
  openEvidence?: (states: FoldStates) => void;
  field?: FieldDef;
};

export type ColumnDef = {
  name: string;
  widths: number[];
  heads?: string[];
  align?: ("left" | "right")[];
  wrap?: boolean[];
  classes?: string[];
};

export type ColumnSpan = { from: number; to: number };

const COLUMN_GAP = "  ";

export function columnSpans(line: LineInfo): ColumnSpan[] {
  const cols = line.cols;
  if (cols === undefined) return [];
  const spans: ColumnSpan[] = [];
  let from = 0;
  for (let index = 0; index < cols.length; index += 1) {
    const to = from + cols[index].length;
    spans.push({ from, to });
    from = to + COLUMN_GAP.length;
  }
  return spans;
}

export type ImageRun = { start: number; end: number };

function sameImageRun(left: LineInfo | undefined, right: LineInfo | undefined): boolean {
  return left?.kind === "image" && right?.kind === "image" && left.seq === right.seq;
}

export function imageRun(lines: readonly LineInfo[], index: number): ImageRun | null {
  if (lines[index]?.kind !== "image") return null;
  let start = index;
  while (sameImageRun(lines[start - 1], lines[start])) start -= 1;
  let end = index + 1;
  while (sameImageRun(lines[end - 1], lines[end])) end += 1;
  return { start, end };
}

export type OpenImages = (urls: readonly string[], index: number) => void;

export function withImageModal<T extends LineInfo & { image?: { url: string } }>(
  lines: readonly T[],
  open: OpenImages,
): T[] {
  const urls = lines.flatMap(({ image }) => (image ? [image.url] : []));
  let index = 0;
  return lines.map((line) => {
    if (!line.image) return line;
    const at = index++;
    return { ...line, open: () => open(urls, at) };
  });
}

export function isWhitespaceOnly(line: LineInfo): boolean {
  return line.kind !== "skeleton" && line.text.trim() === "";
}

export function columnWidth(
  widths: number[],
  index: number,
  share = widths.includes(0) ? 55 : 86,
): string | null {
  const width = widths[index];
  if (!width) return null;
  const total = widths.reduce((sum, value) => sum + value, 0);
  const ratio = (width / total) * share;
  return `min(${width}rem, ${ratio.toFixed(1)}cqw)`;
}
