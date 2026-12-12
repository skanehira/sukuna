import type { ActionInfo, KeymapEntry } from "./registry";
import { normalizeKeys, parseKeys } from "./notation";
import { defaultLeader, expandKeys, leaderToken } from "../../../shared/settings/key-notation";

function normalized(entry: KeymapEntry, leader: string): KeymapEntry {
  return {
    ...entry,
    keys: expandKeys(entry.keys, leader),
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
  leader = defaultLeader,
  notation: "actual" | "source" = "actual",
): KeymapEntry[] {
  const source = new Map<KeymapEntry, KeymapEntry>();
  const expand = (value: KeymapEntry) => {
    const entry = normalized(value, leader);
    source.set(entry, value);
    return entry;
  };
  const original = defaults.map(expand);
  let result = [...original];
  const following = new Set(
    original.filter((item) => source.get(item)!.keys.startsWith(leaderToken)),
  );
  const appended = new Set<KeymapEntry>();
  for (const value of configured) {
    const entry = expand(value);
    if (!parseKeys(entry.keys, notation === "source" ? "stored" : "new")) continue;
    if (value.keys.startsWith(leaderToken)) {
      const sameKey = [...following].filter(
        (item) => item.context === entry.context && item.keys === entry.keys,
      );
      const restored = sameKey.find(
        (item) =>
          source.get(item)!.keys === value.keys &&
          JSON.stringify(item.to) === JSON.stringify(entry.to),
      );
      const overridden = result.some(
        (item) =>
          item.context === entry.context && item.keys === entry.keys && !original.includes(item),
      );
      if (restored && !overridden) {
        if (!result.includes(restored)) {
          const earlier = original.slice(0, original.indexOf(restored));
          result.splice(result.findLastIndex((item) => earlier.includes(item)) + 1, 0, restored);
        }
        continue;
      }
      for (const item of sameKey) following.delete(item);
    }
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
  return notation === "source" ? result.map((entry) => source.get(entry)!) : result;
}
