import { withNumberedActions } from "../lib/conversation/keymap";
import type { ActionInfo, ActionRegistry, HelpGroup, KeymapEntry } from "./keymap/registry";
import { displayKeys } from "./keymap/notation";
import { defaultKeymap } from "./keymap/defaults";
import { contextNames } from "../components/settings/keymap-fields";
import { vimKeys } from "./keymap/vim-builtins";
import type { LineInfo } from "./line";
import type { CommandInfo, CommandRegistry } from "./commands";
const bufferOnlyKeys = new Set([
  "h",
  "l",
  "w",
  "b",
  "e",
  "0",
  "^",
  "$",
  "f",
  "t",
  ";",
  ",",
  "*",
  "iw",
  "aw",
  'i"',
  'a"',
  "i(",
  "a(",
  "<Left>",
  "<Right>",
]);
const pagingAndArrowKeys = ["<C-f>", "<C-b>", "<Left>", "<Right>", "<Down>", "<Up>"];
const terminalKeys = new Set([
  "h",
  "j",
  "k",
  "l",
  "w",
  "b",
  "e",
  "0",
  "^",
  "$",
  "gg",
  "G",
  "<C-d>",
  "<C-u>",
  "/",
  "?",
  "n",
  "N",
  "v",
  "V",
  "y",
  ...pagingAndArrowKeys,
]);
function availableKey(keys: string): string {
  const shown = displayKeys(keys);
  if (bufferOnlyKeys.has(keys))
    return terminalKeys.has(keys)
      ? `${shown} (バッファ・ターミナルの Normal モード)`
      : `${shown} (バッファだけ)`;
  return terminalKeys.has(keys) ? `${shown} (ターミナルの Normal モードも)` : shown;
}
export const helpGroups: HelpGroup[] = [
  "開く・戻る",
  "ウィンドウ",
  "会話",
  "質問と指示",
  "状況を思い出す",
  "そのほか",
];
const actionOrder = new Map(
  [
    "open",
    "back",
    "view.prev",
    "view.next",
    "jump.back",
    "home",
    "conversation.new",
    "conversation.list",
    "conversation.close",
    "files.open-path",
    "notifications.open",
    "win.left",
    "win.right",
    "win.down",
    "win.up",
    "right.close",
    "workspace.select",
    "tree.toggle",
    "prompt.open",
    "prompt.submit",
    "prompt.interrupt",
    "prompt.prev",
    "prompt.next",
    "prompt.completion.next",
    "prompt.completion.prev",
    "prompt.completion.accept",
    "prompt.completion.close",
    "prompt.image.prev",
    "prompt.image.next",
    "prompt.image.delete",
    "prompt.image.open",
    "prompt.image.leave",
    "prompt.image.insert",
    "image.row.prev",
    "image.row.next",
    "image.prev",
    "image.next",
    "image.down",
    "image.up",
    "image.left",
    "image.right",
    "image.close",
    "agent.stop",
    "diff.expand",
    "diff.collapse",
    "stock.question",
    "stock.instruct",
    "stock.list",
    "item.edit",
    "item.delete",
    "item.undo",
    "mark.next",
    "mark.prev",
    "stock.send.all",
    "stock.send.questions",
    "stock.send.instructions",
    "stock.publish",
    "thread.list",
    "subagent.list",
    "recap.recent",
    "menu.prev",
    "menu.next",
    "cmdline",
    "issue.new",
    "timeline.open",
    "timeline.next",
    "timeline.prev",
    "files.tree",
    "files.folder-open",
    "files.folder-close",
    "files.grep",
    "search.open",
    "worktree.list",
    "terminal.open",
    "terminal.normal",
  ].map((name, index) => [name, index]),
);

export function helpLines(
  entries: KeymapEntry[],
  actions: ActionRegistry | ActionInfo[],
  commands: CommandRegistry | CommandInfo[],
  column?: string,
  leader?: string,
  savedEntries: readonly KeymapEntry[] = entries,
): LineInfo[] {
  const lines: LineInfo[] = [
    { kind: "note", text: "Ctrl を使うキーは macOS のブラウザを前提にしています。" },
    {
      kind: "note",
      text: "名前の列の値を :map <キー> <動作> の <動作> に書くと、その動作にキーを割り当てられます。",
    },
  ];
  if (leader)
    lines.push({
      kind: "note",
      text: `プレフィックスは「${displayKeys(leader)}」です。:set の「キーの割り当てを開く」で変更できます。`,
    });
  const allActions = withNumberedActions(
    Array.isArray(actions) ? actions : actions.snapshot(),
    savedEntries,
  );
  for (const group of helpGroups) {
    lines.push({ kind: "heading", text: group });
    const groupActions = allActions
      .filter((value) => value.group === group)
      .sort(
        (a, b) => (actionOrder.get(a.name) ?? Infinity) - (actionOrder.get(b.name) ?? Infinity),
      );
    for (const action of groupActions) {
      const forAction = (entry: KeymapEntry) =>
        entry.to && "action" in entry.to && entry.to.action === action.name;
      const bound = entries.filter(forAction);
      const contexts = new Set(
        (column ? [...defaultKeymap.filter(forAction), ...bound] : bound).map(
          (entry) => entry.context,
        ),
      );
      const groups = new Map<string, string[]>();
      for (const context of contexts) {
        const label =
          bound
            .filter((entry) => entry.context === context)
            .map((entry) => displayKeys(entry.keys))
            .join("、") || "—";
        groups.set(label, [...(groups.get(label) ?? []), contextNames[context]]);
      }
      if (!groups.size) groups.set("—", []);
      let first = true;
      for (const [keys, places] of groups) {
        const where = groups.size === 1 ? action.where : `${action.where}（${places.join("、")}）`;
        const cols = [keys, action.label, action.name, where];
        lines.push({
          kind: "pair",
          text: cols.join("  "),
          cols,
          ...(column
            ? { id: first ? action.name : `${action.name}:${places[0]}`, colDef: column }
            : {}),
        });
        first = false;
      }
    }
  }
  lines.push({ kind: "heading", text: "コマンド" });
  const allCommands = Array.isArray(commands) ? commands : commands.all();
  for (const command of allCommands) {
    const cols = [`:${command.name}`, command.label, "—", command.where ?? "共通"];
    lines.push(
      column
        ? { kind: "pair", id: `:${command.name}`, colDef: column, text: cols.join("  "), cols }
        : { kind: "text", text: `:${command.name}  ${command.label}` },
    );
  }
  if (column) {
    for (const [keys, label] of [
      [":q", "右を閉じる・前の画面へ戻る"],
      [":map <キー> <動作>", "Normal のキーを割り当てる"],
      [":unmap <キー>", "Normal の割り当てを外す"],
      [":tmap <キー> <動作>", "ターミナルのキーを割り当てる"],
      [":tunmap <キー>", "ターミナルの割り当てを外す"],
    ]) {
      const cols = [keys, label, "—", "共通"];
      lines.push({ kind: "pair", id: keys, colDef: column, text: cols.join("  "), cols });
    }
  }
  lines.push({ kind: "heading", text: "移動と選択 (Vim と同じ)" });
  const labels: Record<KeymapEntry["context"], string> = {
    normal: "Normal",
    visual: "Visual",
    prompt: "入力欄",
    "prompt-images": "入力欄の画像の段",
    "prompt-completion": "入力欄の補完のウィンドウ",
    "prompt-ime": "入力欄の日本語入力",
    "image-modal": "画像のモーダル",
    terminal: "ターミナル",
  };
  for (const entry of entries) {
    if (!entry.to || !("keys" in entry.to)) continue;
    const cols = [
      displayKeys(entry.keys),
      `Vim: ${displayKeys(entry.to.keys)}`,
      "—",
      labels[entry.context],
    ];
    lines.push({
      kind: "pair",
      text: cols.join("  "),
      cols,
      ...(column ? { id: `vim:${entry.context}:${entry.keys}`, colDef: column } : {}),
    });
  }
  const globalMappings = entries.filter(({ context, to }) => {
    if (context !== "normal" || to === null) return false;
    return (
      "keys" in to ||
      allActions.some((action) => action.name === to.action && !action.views && !action.lines)
    );
  });
  const available = [...vimKeys, ...pagingAndArrowKeys].filter(
    (keys) =>
      (!leader || !keys.startsWith(leader)) &&
      !globalMappings.some((entry) => keys.startsWith(entry.keys)),
  );
  lines.push({
    kind: "text",
    text: available.map(availableKey).join("、"),
  });
  return lines;
}
