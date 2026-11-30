import type { DesignCarryReason } from "../../../../shared/api/design";

const rangeStart = "<<<<<<<";
const rangeEnd = ">>>>>>>";

function lines(text: string) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export type ConflictLabels = { ours: string; theirs: string };

const withoutNewline = (row: string) => row.replace(/\n$/, "");

function outsideSegments(merged: string, labels: ConflictLabels) {
  const marks = (marker: string, label: string) => (row: string) => {
    const value = row.replace(/\r?\n$/, "");
    return value === `${marker} ${label}` || value.startsWith(`${marker} ${label}:`);
  };
  const starts = marks(rangeStart, labels.ours);
  const ends = marks(rangeEnd, labels.theirs);
  const segments: string[][] = [[]];
  let inRange = false;
  for (const row of lines(merged)) {
    if (!inRange && starts(row)) {
      inRange = true;
      continue;
    }
    if (inRange) {
      if (ends(row)) {
        inRange = false;
        segments.push([]);
      }
      continue;
    }
    segments.at(-1)!.push(row);
  }
  return inRange ? null : segments;
}

function matchesAt(rows: string[], segment: string[], at: number) {
  return segment.every((row, index) => rows[at + index] === row);
}

export function replacesOnlyConflictRanges(
  merged: string,
  resolved: string,
  labels: ConflictLabels,
): boolean {
  const segments = outsideSegments(merged, labels);
  if (!segments) return false;
  const rows = lines(resolved);
  const first = segments[0]!;
  if (segments.length === 1) return rows.length === first.length && matchesAt(rows, first, 0);
  const last = segments.at(-1)!;
  if (!matchesAt(rows, first, 0)) return false;
  const tail = rows.length - last.length;
  if (tail < first.length || !matchesAt(rows, last, tail)) return false;
  let cursor = first.length;
  for (const segment of segments.slice(1, -1)) {
    let found = -1;
    for (let at = cursor; at + segment.length <= tail; at++)
      if (matchesAt(rows, segment, at)) {
        found = at;
        break;
      }
    if (found < 0) return false;
    cursor = found + segment.length;
  }
  return true;
}

export function leftoverConflictMarkers(
  resolved: string,
  approved: string | null,
  base: string | null,
): boolean {
  const known = new Set(
    [approved ?? "", base ?? ""].flatMap((text) => lines(text).map(withoutNewline)),
  );
  return lines(resolved).some((row) => {
    const value = withoutNewline(row);
    return (value.startsWith(rangeStart) || value.startsWith(rangeEnd)) && !known.has(value);
  });
}

export type ConflictCarryFacts = {
  directMode: boolean;
  fileConflicts: string[];
  changedOutside: string[];
  textConflicts: {
    path: string;
    merged: string;
    resolved: string | null;
    labels: ConflictLabels;
  }[];
  empty: boolean;
  reserved: boolean;
};
export type ConflictCarryDecision =
  | { carried: true; reason: null; changedPaths: string[] }
  | { carried: false; reason: DesignCarryReason; changedPaths: string[] };

export function decideConflictCarry(facts: ConflictCarryFacts): ConflictCarryDecision {
  const refuse = (reason: DesignCarryReason, changedPaths: string[] = []) => ({
    carried: false as const,
    reason,
    changedPaths,
  });
  if (!facts.directMode) return refuse("mode_changed");
  if (facts.fileConflicts.length) return refuse("file_conflict", facts.fileConflicts);
  if (facts.changedOutside.length) return refuse("changed", facts.changedOutside);
  const rewritten = facts.textConflicts
    .filter(
      ({ merged, resolved, labels }) =>
        resolved === null || !replacesOnlyConflictRanges(merged, resolved, labels),
    )
    .map(({ path }) => path);
  if (rewritten.length) return refuse("changed", rewritten);
  if (facts.empty) return refuse("empty");
  if (!facts.reserved) return refuse("unregistering");
  return { carried: true, reason: null, changedPaths: [] };
}
