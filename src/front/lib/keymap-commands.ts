import { defaultLeader, expandKeys, sourceKeys } from "../../shared/settings/key-notation";
import { findConflicts } from "../buffer/keymap/conflicts";
import { displayKeys } from "../buffer/keymap/notation";
import type { ActionRegistry, KeymapEntry } from "../buffer/keymap/registry";
import { vimBuiltins } from "../buffer/keymap/vim-builtins";

export function conflictLabel(entry: KeymapEntry, actions: ActionRegistry): string {
  const to = entry.to;
  if (!to) return "割り当て";
  if ("keys" in to) return `Vim ${displayKeys(to.keys)}`;
  return actions.describe(to.action)?.label ?? to.action;
}

function sameMapping(left: KeymapEntry, right: KeymapEntry): boolean {
  if (left.context !== right.context || sourceKeys(left.keys) !== sourceKeys(right.keys))
    return false;
  if (!left.to || !right.to) return left.to === right.to;
  return "action" in left.to
    ? "action" in right.to && left.to.action === right.to.action
    : "keys" in right.to && sourceKeys(left.to.keys) === sourceKeys(right.to.keys);
}

export function proposeChanges(
  current: KeymapEntry[],
  removed: KeymapEntry[],
  additions: KeymapEntry[],
  actions: ActionRegistry,
  leader: string,
  command = false,
) {
  const removing = new Set(removed);
  const before = current.filter((item) => !removing.has(item));
  const expanded = before.map((item) => ({ ...item, keys: expandKeys(item.keys, leader) }));
  const conflicts = new Set<KeymapEntry>();
  for (const entry of additions) {
    const keys = expandKeys(entry.keys, leader);
    if (removed.some((old) => sameMapping(old, entry))) continue;
    for (const old of findConflicts(expanded, { ...entry, keys }, actions)) {
      if (
        vimBuiltins.includes(old) &&
        ["normal", "visual"].includes(old.context) &&
        old.keys.startsWith(leader)
      )
        continue;
      conflicts.add(old);
      const index = expanded.indexOf(old);
      if (index >= 0) removing.add(before[index]);
    }
  }
  const changes: KeymapEntry[] = [];
  const cleared = new Set<string>();
  for (const item of [...removing, ...conflicts]) {
    const actual = expandKeys(item.keys, leader);
    const id = JSON.stringify([item.context, actual]);
    if (cleared.has(id)) continue;
    cleared.add(id);
    const fixed = command && additions[0]?.keys.startsWith(defaultLeader);
    changes.push({ keys: fixed ? actual : item.keys, context: item.context, to: null });
    changes.push(
      ...current.filter(
        (old) =>
          old.context === item.context &&
          expandKeys(old.keys, leader) === actual &&
          !removing.has(old),
      ),
    );
  }
  const warnings = [
    ...new Set(
      [...conflicts].map(
        (item) => `${displayKeys(item.keys)} は「${conflictLabel(item, actions)}」に使われています`,
      ),
    ),
  ];
  return {
    additions: [...changes, ...additions],
    conflicts: [...conflicts],
    confirmation: warnings.length
      ? `${warnings.join("、")}。新しい割り当てを使いますか?`
      : undefined,
  };
}

export function proposeKeymapChange(
  current: KeymapEntry[],
  entry: KeymapEntry,
  actions: ActionRegistry,
  leader = defaultLeader,
) {
  const removed =
    entry.context === "terminal" && entry.to
      ? current.filter(
          (old) =>
            old.context === "terminal" &&
            sourceKeys(old.keys) !== sourceKeys(entry.keys) &&
            old.to &&
            "action" in old.to &&
            old.to.action === "terminal.normal",
        )
      : [];
  const existing = current.some((old) => sameMapping(old, entry));
  return proposeChanges(current, removed, existing ? [] : [entry], actions, leader, true);
}
