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
      const source = before[expanded.indexOf(old)];
      conflicts.add(source ?? old);
      if (source) removing.add(source);
    }
  }
  const changes: KeymapEntry[] = [];
  const cleared = new Set<string>();
  const affected = new Set<string>();
  const actual = (item: KeymapEntry) =>
    JSON.stringify([item.context, expandKeys(item.keys, leader)]);
  for (const item of new Set([...removing, ...conflicts])) {
    const id = JSON.stringify([item.context, sourceKeys(item.keys)]);
    if (cleared.has(id)) continue;
    cleared.add(id);
    affected.add(actual(item));
    changes.push({ keys: item.keys, context: item.context, to: null });
  }
  const restoring = new Set<string>();
  for (const item of current) {
    if (removing.has(item)) continue;
    const action = item.to && "action" in item.to ? item.to.action : undefined;
    const field =
      action && actions.describe(action) ? JSON.stringify([item.context, action]) : undefined;
    if (affected.has(actual(item))) {
      if (field) restoring.add(field);
    } else if (!field || !restoring.has(field)) continue;
    changes.push(item);
  }
  const warnings = [
    ...new Set(
      [...conflicts].map(
        (item) =>
          `${displayKeys(expandKeys(item.keys, leader))} は「${conflictLabel(item, actions)}」に使われています`,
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
  return proposeChanges(current, removed, existing ? [] : [entry], actions, leader);
}
