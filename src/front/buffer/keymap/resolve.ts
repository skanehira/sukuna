import type { ActionInfo, KeymapEntry } from "./registry";
import { normalizeKeys } from "./notation";
function normalized(entry: KeymapEntry): KeymapEntry {
  return {
    ...entry,
    keys: normalizeKeys(entry.keys),
    to: entry.to && "keys" in entry.to ? { keys: normalizeKeys(entry.to.keys) } : entry.to,
  };
}
type DescribeAction = (name: string) => ActionInfo | undefined;
const noActionInfo: DescribeAction = () => undefined;

export function keymapViews(entry: KeymapEntry, describe: DescribeAction): string[] | undefined {
  return entry.to !== null && "action" in entry.to ? describe(entry.to.action)?.views : undefined;
}

export function keymapViewsOverlap(
  previous: KeymapEntry,
  next: KeymapEntry,
  describe: DescribeAction,
): boolean {
  const first = keymapViews(previous, describe);
  const second = keymapViews(next, describe);
  return first === undefined || second === undefined || first.some((view) => second.includes(view));
}

function keymapLines(entry: KeymapEntry, describe: DescribeAction): string[] | undefined {
  return entry.to !== null && "action" in entry.to ? describe(entry.to.action)?.lines : undefined;
}

export function keymapLinesOverlap(
  previous: KeymapEntry,
  next: KeymapEntry,
  describe: DescribeAction,
): boolean {
  const first = keymapLines(previous, describe);
  const second = keymapLines(next, describe);
  if (first === undefined || second === undefined) return first === second;
  return first.some((kind) => second.includes(kind));
}

function isUnknownAction(entry: KeymapEntry, describe: DescribeAction): boolean {
  return entry.to !== null && "action" in entry.to && describe(entry.to.action) === undefined;
}

export function resolveKeymap(
  defaults: KeymapEntry[],
  configured: KeymapEntry[],
  describe: DescribeAction = noActionInfo,
  unknownActions: "replace" | "append" | "skip" = "replace",
): KeymapEntry[] {
  let result = defaults.map(normalized);
  const appended = new Set<KeymapEntry>();
  for (const value of configured) {
    const entry = normalized(value);
    if (unknownActions !== "replace" && isUnknownAction(entry, describe)) {
      if (unknownActions === "append") {
        result.push(entry);
        appended.add(entry);
      }
      continue;
    }
    result = result.filter(
      (current) =>
        current.keys !== entry.keys ||
        current.context !== entry.context ||
        (entry.to !== null &&
          (appended.has(current) ||
            !(
              keymapViewsOverlap(current, entry, describe) &&
              keymapLinesOverlap(current, entry, describe)
            ))),
    );
    if (entry.to !== null) result.push(entry);
  }
  return result;
}
