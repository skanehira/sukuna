import type { BufferController } from "./controller";
import type { ActionRegistry, KeymapEntry } from "./keymap/registry";
import { displayKeys } from "./keymap/notation";
export type DiffKeys = { openKey?: string | null; expandKey?: string | null };
export function diffKeys(
  entries: KeymapEntry[],
  menu?: { controller: BufferController; view: string },
): DiffKeys {
  const available = (entry: KeymapEntry) =>
    !menu ||
    menu.controller.matchKeys("normal", menu.view, entry.keys, false, "menu").exact === entry;
  return {
    openKey: firstKeys(entries, "normal", "open", available),
    expandKey: firstKeys(entries, "normal", "diff.expand", available),
  };
}
export function foldedDiff(
  count: number,
  { openKey = "Enter", expandKey = "zo" }: DiffKeys = {},
): string {
  const keys = [openKey, expandKey === "z o" ? "zo" : expandKey].filter(Boolean).join(" か ");
  return `残り ${count} 行` + (keys ? ` (${keys} で開く)` : "");
}

export type Hint = [string, string];
export function resolveHints(
  hints: Hint[],
  entries: KeymapEntry[],
  registry: ActionRegistry,
  context: KeymapEntry["context"] = "normal",
): Hint[] {
  return hints.flatMap(([name, description]): Hint[] => {
    const entry = entries.find(
      (value) =>
        value.context === context &&
        value.to !== null &&
        "action" in value.to &&
        value.to.action === name,
    );
    if (entry) return [[displayKeys(entry.keys), description]];
    return registry.get(name) ? [] : [[name, description]];
  });
}

export function firstKeys(
  entries: KeymapEntry[],
  context: KeymapEntry["context"],
  action: string,
  available?: (entry: KeymapEntry) => boolean,
) {
  const entry = entries.find(
    (candidate) =>
      candidate.context === context &&
      candidate.to !== null &&
      "action" in candidate.to &&
      candidate.to.action === action &&
      (!available || available(candidate)),
  );
  return entry ? displayKeys(entry.keys) : null;
}
