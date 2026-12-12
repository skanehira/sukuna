import { withSavedActions } from "../../lib/keymap-actions";
import {
  defaultLeader,
  expandKeys,
  leaderToken,
  normalizeKeys,
  parseKeys,
  sourceKeys,
  validLeader,
  validLeaderPosition,
} from "../../../shared/settings/key-notation";
import { defaultKeymap } from "../../buffer/keymap/defaults";
import { displayKeys } from "../../buffer/keymap/notation";
import type { ActionRegistry, KeymapConfig, KeymapEntry } from "../../buffer/keymap/registry";
import { keymapViewsOverlap, keymapLinesOverlap, resolveKeymap } from "../../buffer/keymap/resolve";
import { vimBuiltins } from "../../buffer/keymap/vim-builtins";
import { conflictLabel, proposeChanges, proposeKeymapChange } from "../../lib/keymap-commands";

type Context = KeymapEntry["context"];

export const contextNames: Record<Context, string> = {
  normal: "通常操作",
  visual: "範囲選択",
  prompt: "入力欄",
  "prompt-images": "添付画像",
  "prompt-completion": "補完",
  "prompt-ime": "日本語入力",
  "image-modal": "画像表示",
  terminal: "ターミナル入力",
};

type Field = { context: Context; action: string };
export type KeymapRow = Field & { label: string; keys: string[]; changed: boolean };
export type KeymapChange =
  | { kind: "leader"; value: string }
  | ({ kind: "action"; keys: readonly string[] } & Field)
  | { kind: "reset" }
  | { kind: "command"; entry: KeymapEntry };
export type KeymapPlan =
  | { kind: "error"; message: string }
  | { kind: "confirm"; message: string; approved: string[] }
  | { kind: "save"; config: KeymapConfig };

function matches(entry: KeymapEntry, field: Field) {
  return (
    entry.context === field.context &&
    entry.to &&
    "action" in entry.to &&
    entry.to.action === field.action
  );
}
function effective(
  config: KeymapConfig,
  actions: ActionRegistry,
  unknown: "append" | "skip" = "append",
) {
  return resolveKeymap(
    defaultKeymap,
    config.entries,
    (name) => actions.describe(name),
    unknown,
    config.leader,
    "source",
  );
}

export function keymapFields(config: KeymapConfig, actions: ActionRegistry) {
  const current = effective(config, actions, "skip");
  const rows: KeymapRow[] = [];
  let count = Number((config.leader ?? defaultLeader) !== defaultLeader);
  const fields = new Map<string, Field>();
  const add = (context: Context, action: string) =>
    fields.set(`${context}:${action}`, { context, action });
  for (const { context, to } of defaultKeymap) {
    if (to && "action" in to) add(context, to.action);
  }
  for (const name of withSavedActions(actions.snapshot(), config.entries)
    .map((info) => info.name)
    .sort())
    add("normal", name);
  for (const field of fields.values()) {
    const info = actions.describe(field.action);
    if (!info) continue;
    const keysFor = (entries: KeymapEntry[]) =>
      entries.filter((item) => matches(item, field)).map((item) => item.keys);
    const keys = keysFor(current);
    const changed = keys.join(" ") !== keysFor(defaultKeymap).join(" ");
    if (changed) count++;
    rows.push({ ...field, label: info.label, keys, changed });
  }
  for (const entry of current) if (entry.to && "keys" in entry.to) count++;
  const labels = rows.map((row) => row.context + ":" + row.label);
  for (const [i, row] of rows.entries()) {
    if (labels.indexOf(labels[i]) !== labels.lastIndexOf(labels[i])) {
      row.label += `（${actions.describe(row.action)?.where}）`;
    }
  }
  return { rows, count };
}

export function changedTarget(
  base: KeymapConfig,
  latest: KeymapConfig,
  change: KeymapChange,
  actions: ActionRegistry,
) {
  const leader = normalizeKeys(latest.leader ?? defaultLeader);
  if (normalizeKeys(base.leader ?? defaultLeader) !== leader) return true;
  const targets = (config: KeymapConfig) => {
    if (change.kind === "reset") return config.entries;
    if (change.kind === "leader") return [];
    const current = effective(config, actions);
    if (change.kind === "action") return current.filter((item) => matches(item, change));
    const { entry } = change;
    const keys = expandKeys(entry.keys, leader);
    const left = config.entries.filter(
      (item) => item.context === entry.context && expandKeys(item.keys, leader) === keys,
    );
    return entry.context === "terminal" && entry.to
      ? [
          left,
          current.filter((item) =>
            matches(item, { context: "terminal", action: "terminal.normal" }),
          ),
        ]
      : left;
  };
  return JSON.stringify(targets(base)) !== JSON.stringify(targets(latest));
}

function allowed(entry: KeymapEntry, leader: string) {
  const { keys, context, to } = entry;
  if (!validLeaderPosition(keys, context)) return false;
  if (!to) return true;
  const tokens = parseKeys(keys);
  if (!tokens) return false;
  const escape = tokens.includes("<Esc>");
  const enter = tokens.includes("<CR>");
  const action = "action" in to ? to.action : "";
  switch (context) {
    case "normal":
    case "visual":
      return !escape && !/^[1-9]/.test(keys) && normalizeKeys(keys) !== leader;
    case "prompt":
      return (
        !escape &&
        (action.startsWith("win.")
          ? !enter
          : tokens.length === 1 && (!enter || action === "prompt.submit"))
      );
    case "prompt-completion":
      return !escape && tokens.length === 1;
    case "prompt-ime":
      return tokens.length === 1;
    case "image-modal":
    case "prompt-images":
    case "terminal":
      if (tokens.some((token) => /^<(?:[CA]-)*M-/.test(token))) return false;
      return (
        !escape ||
        (keys === "<Esc>" && (action === "image.close" || action === "prompt.image.leave"))
      );
  }
}

const error = (message: string): KeymapPlan => ({ kind: "error", message });
const invalid = (key: string) => error(`この場面では使えないキーです: ${key}`);
const unreadable = (key: string) => error(`キーの書き方が読めません: ${key}`);
const overlap = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

function confirmation(
  message: string,
  target: unknown,
  approved: string[],
): KeymapPlan | undefined {
  const id = JSON.stringify(target);
  if (!approved.includes(id)) return { kind: "confirm", message, approved: [...approved, id] };
}

function planLeader(
  config: KeymapConfig,
  value: string,
  actions: ActionRegistry,
  approved: string[],
): KeymapPlan {
  const raw = value.trim();
  if (!raw || (parseKeys(raw)?.length ?? 1) !== 1)
    return error("プレフィックスは 1 打で指定してください");
  if (!parseKeys(raw)) return unreadable(raw);
  if (!validLeader(raw)) return invalid(raw);
  const leader = normalizeKeys(raw);
  if (leader === normalizeKeys(config.leader ?? defaultLeader)) return { kind: "save", config };
  const follows = (entry: KeymapEntry) => entry.keys.startsWith(leaderToken);
  const describe = (name: string) => actions.describe(name);
  const moving = resolveKeymap(
    defaultKeymap.filter(follows),
    config.entries.filter(follows),
    describe,
    "append",
    leader,
  );
  const fixed = resolveKeymap(
    defaultKeymap.filter((item) => !follows(item)),
    config.entries.filter((item) => !follows(item)),
    describe,
    "append",
    leader,
  );
  const after = resolveKeymap(defaultKeymap, config.entries, describe, "append", leader);
  const lost = (item: KeymapEntry) =>
    !after.some(
      (other) =>
        item.context === other.context &&
        item.keys === other.keys &&
        JSON.stringify(item.to) === JSON.stringify(other.to),
    );
  const collisions = fixed.filter(
    (item) =>
      (item.context === "normal" || item.context === "visual") &&
      (item.keys === leader ||
        lost(item) ||
        moving.some(
          (other) =>
            other.context === item.context &&
            overlap(other.keys, item.keys) &&
            keymapViewsOverlap(item, other, describe) &&
            (other.keys !== item.keys || keymapLinesOverlap(item, other, describe)),
        )),
  );
  if (collisions.length) {
    const labels = new Set(
      collisions.map(
        (item) => `${displayKeys(item.keys)} は「${conflictLabel(item, actions)}」に使われています`,
      ),
    );
    return error(`${[...labels].join("、")}。先に個別の割り当てを変更してください`);
  }
  const hidden = moving.filter(lost);
  const removals = config.entries.filter(
    (item) =>
      !item.to &&
      !follows(item) &&
      hidden.some(
        (other) => other.context === item.context && other.keys === normalizeKeys(item.keys),
      ),
  );
  if (removals.length) {
    const keys = [...new Set(removals.map(({ keys }) => displayKeys(keys)))];
    const ask = confirmation(
      `「${keys.join("、")}」の解除を取り消しますか?`,
      [leader, removals, moving.filter((item) => keys.includes(displayKeys(item.keys)))],
      approved,
    );
    if (ask) return ask;
  }
  const builtins = vimBuiltins.filter(
    (item) =>
      (item.context === "normal" || item.context === "visual") && item.keys.startsWith(leader),
  );
  if (builtins.length) {
    const label =
      leader === ","
        ? "逆方向の繰り返し"
        : [...new Set(builtins.map(({ keys }) => displayKeys(keys)))].join("、");
    const ask = confirmation(
      `「${displayKeys(leader)}」は Vim の${label}に使われています。プレフィックスにしますか?`,
      [leader, builtins],
      approved,
    );
    if (ask) return ask;
  }
  const history = new Set<KeymapEntry>();
  const restore = new Set<KeymapEntry>();
  for (const removal of removals) {
    const keys = sourceKeys(removal.keys);
    const fixedHere = (item: KeymapEntry) =>
      item.context === removal.context && sourceKeys(item.keys) === keys;
    const previous = config.entries.slice(0, config.entries.indexOf(removal)).filter(fixedHere);
    if (!previous.some((item) => item.to) && !defaultKeymap.some(fixedHere)) continue;
    for (const item of previous) history.add(item);
    history.add(removal);
    for (const item of defaultKeymap)
      if (
        follows(item) &&
        item.context === removal.context &&
        expandKeys(item.keys, leader) === keys
      )
        restore.add(item);
  }
  const entries = [
    ...config.entries.filter((item) => history.has(item)),
    ...defaultKeymap.filter((item) => restore.has(item)),
    ...config.entries.filter((item) => !history.has(item) && !removals.includes(item)),
  ];
  return { kind: "save", config: { version: 1, leader, entries } };
}

export function planChange(
  config: KeymapConfig,
  change: KeymapChange,
  actions: ActionRegistry,
  approved: string[] = [],
): KeymapPlan {
  if (change.kind === "leader") return planLeader(config, change.value, actions, approved);
  if (change.kind === "reset") {
    return (
      confirmation(
        "プレフィックスとすべてのキーの割り当てを既定に戻しますか?",
        [config.leader ?? defaultLeader, config.entries],
        approved,
      ) ?? { kind: "save", config: { version: 1, leader: defaultLeader, entries: [] } }
    );
  }
  const leader = normalizeKeys(config.leader ?? defaultLeader);
  const current = effective(config, actions);
  let proposal;
  if (change.kind === "command") {
    const { entry } = change;
    if (entry.to && "keys" in entry.to && entry.to.keys.includes(leaderToken))
      return invalid(entry.to.keys);
    if (!allowed(entry, leader)) return invalid(entry.keys);
    if (
      !entry.to &&
      !current.some(
        (item) =>
          item.context === entry.context &&
          expandKeys(item.keys, leader) === expandKeys(entry.keys, leader),
      )
    ) {
      const last = config.entries.findLast(
        (item) =>
          item.context === entry.context &&
          expandKeys(item.keys, leader) === expandKeys(entry.keys, leader),
      );
      if (last?.to === null && sourceKeys(last.keys) === sourceKeys(entry.keys))
        return { kind: "save", config };
    }
    proposal = proposeKeymapChange(current, entry, actions, leader);
    if (!proposal.additions.length) return { kind: "save", config };
  } else {
    const own = current.filter((item) => matches(item, change));
    const additions: KeymapEntry[] = [];
    for (const raw of change.keys) {
      const keys = normalizeKeys(raw);
      const entry = { keys, context: change.context, to: { action: change.action } };
      const existing = own.find((old) => sourceKeys(old.keys) === sourceKeys(raw));
      if (!existing) {
        if (!keys) return unreadable(raw);
        if (!allowed(entry, leader)) return invalid(displayKeys(expandKeys(raw, leader)));
      } else entry.keys = existing.keys;
      if (
        additions.some((old) =>
          overlap(expandKeys(old.keys, leader), expandKeys(entry.keys, leader)),
        )
      )
        return error("同じ欄でキーが重なっています");
      additions.push(entry);
    }
    let keep = 0;
    const remove = own.filter((item) => {
      if (item.keys !== additions[keep]?.keys) return true;
      keep++;
      return false;
    });
    if (!remove.length && keep === additions.length) return { kind: "save", config };
    proposal = proposeChanges(current, remove, additions.slice(keep), actions, leader);
  }
  if (proposal.confirmation) {
    const ask = confirmation(
      proposal.confirmation,
      [change, proposal.conflicts, proposal.additions],
      approved,
    );
    if (ask) return ask;
  }
  return {
    kind: "save",
    config: { version: 1, leader, entries: [...config.entries, ...proposal.additions] },
  };
}
