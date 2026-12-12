import { registerBoardActions } from "../board/Board";
import { conversationActionHelp } from "../../lib/conversation/keymap";
import { registerSettingsCommands } from "../../lib/settings-workspace";
import { timelineActions } from "../../lib/work-actions";
import { recapActions } from "../../lib/recap/keymap";
import { displayKeys } from "../../buffer/keymap/notation";
import { it, expect } from "vite-plus/test";
import { BufferController } from "../../buffer/controller";
import { changedTarget, keymapFields, planChange } from "./keymap-fields";
import type { KeymapConfig } from "../../buffer/keymap/registry";

const { actions } = new BufferController();
const config: KeymapConfig = { version: 1, entries: [] };

it("固定の解除が移動先の既定を消す場合だけ、その解除を外す確認を組み込みより先に出す", () => {
  const other = { keys: ",P", context: "normal", to: null } as const;
  const before = { ...config, entries: [other, { ...other, keys: ",m" }] };
  const change = { kind: "leader", value: "," } as const;
  const first = planChange(before, change, actions);
  if (first.kind !== "confirm") throw new Error(first.kind);
  expect(first.message).toBe("「, m」の解除を取り消しますか?");
  const second = planChange(before, change, actions, first.approved);
  if (second.kind !== "confirm") throw new Error(second.kind);
  expect(second.message).toBe(
    "「,」は Vim の逆方向の繰り返しに使われています。プレフィックスにしますか?",
  );
  expect(planChange(before, change, actions, second.approved)).toEqual({
    kind: "save",
    config: { version: 1, leader: ",", entries: [other] },
  });
});

it("変更件数にはプレフィックス、別名、実際に働く Vim の左辺だけを数える", () => {
  const before: KeymapConfig = {
    ...config,
    leader: ",",
    entries: [
      { context: "normal", keys: "P", to: { action: "back" } },
      { context: "normal", keys: "P", to: { keys: "gj" } },
      { context: "normal", keys: "O", to: { action: "back" } },
      { context: "normal", keys: "Y", to: { action: "future" } },
    ],
  };
  expect(keymapFields(before, actions).count).toBe(3);
});

it.each([
  ["prompt", "prompt.submit", "dd", "d d"],
  ["prompt", "prompt.interrupt", "<CR>", "Enter"],
  ["prompt", "win.up", "<CR>a", "Enter a"],
  ["prompt-completion", "prompt.completion.accept", "<Esc>", "Esc"],
  ["image-modal", "image.next", "<Esc>", "Esc"],
  ["prompt-images", "prompt.image.leave", "x<Esc>", "x Esc"],
  ["terminal", "terminal.normal", "<Leader>x", "Space x"],
  ["prompt-ime", "prompt.ime.toggle", "ab", "a b"],
] as const)("$0 で $1 に $2 は指定できない", (context, action, value, label) => {
  expect(planChange(config, { kind: "action", context, action, keys: [value] }, actions)).toEqual({
    kind: "error",
    message: `この場面では使えないキーです: ${label}`,
  });
});

it("別名の追加時には、同じキーを別の行で使う既定の操作や、そのまま残すキーを変更しない", () => {
  expect(
    planChange(
      config,
      { kind: "action", context: "normal", action: "menu.next", keys: ["l", "U"] },
      actions,
    ),
  ).toEqual({
    kind: "save",
    config: {
      version: 1,
      leader: "<Space>",
      entries: [{ context: "normal", keys: "U", to: { action: "menu.next" } }],
    },
  });
});

it("重なりの確認は個別のキーの記法が別の端末で変わったときに再度求める", () => {
  const other = { context: "normal", keys: "<Leader>U", to: { action: "back" } } as const;
  const change = {
    kind: "action",
    context: "normal",
    action: "jump.back",
    keys: ["<Leader>U"],
  } as const;
  const initial = planChange({ ...config, entries: [other] }, change, actions);
  if (initial.kind !== "confirm") throw new Error(initial.kind);
  expect(
    planChange(
      { ...config, entries: [{ ...other, keys: "<Space>U" }] },
      change,
      actions,
      initial.approved,
    ).kind,
  ).toBe("confirm");
});

it("同じ欄でキーを並べ直しても、以前の割り当てとの重なりを確認の対象にしない", () => {
  const change = {
    kind: "action",
    context: "normal",
    action: "prompt.open",
    keys: ["a", "i"],
  } as const;
  const plan = planChange(config, change, actions);
  if (plan.kind !== "save") throw new Error(plan.kind);
  expect(
    keymapFields(plan.config, actions).rows.find((row) => row.action === "prompt.open")?.keys,
  ).toEqual(["a", "i"]);
});

it("プレフィックスの変更前の解除が、後から追加した割り当てを消さない場合は確認も削除もしない", () => {
  const entries: KeymapConfig["entries"] = [
    { context: "normal", keys: "YQ", to: null },
    { context: "normal", keys: "<Leader>Q", to: { action: "open" } },
  ];
  expect(planChange({ ...config, entries }, { kind: "leader", value: "Y" }, actions)).toEqual({
    kind: "save",
    config: { ...config, leader: "Y", entries },
  });
});

it("固定の解除を取り消しても過去の割り当ては復活せず別の場面は残る", () => {
  const target = { keys: "Qm", context: "normal" } as const;
  const entries: KeymapConfig["entries"] = [
    { ...target, to: { action: "back" } },
    { ...target, to: { action: "future" } },
    { ...target, to: null },
    { ...target, context: "visual", to: { action: "back" } },
  ];
  const change = { kind: "leader", value: "Q" } as const;
  const before = { ...config, entries };
  const ask = planChange(before, change, actions);
  if (ask.kind !== "confirm") throw new Error(ask.kind);
  const result = planChange(before, change, actions, ask.approved);
  if (result.kind !== "save") throw new Error(result.kind);
  const rows = keymapFields(result.config, actions).rows;
  expect(
    rows
      .filter((row) => row.action === "tree.toggle" || row.action === "back")
      .map((row) => [row.context, row.action, row.keys]),
  ).toEqual([
    ["normal", "back", ["-"]],
    ["normal", "tree.toggle", ["<Leader>m"]],
  ]);
  expect(result.config.entries).toContainEqual(entries.at(-1));
  expect(result.config.entries).toContainEqual(entries[1]);
});

it("コマンドは別端末で固定から追従に変えた解除指定を変更とみなす", () => {
  const entry = { context: "normal", keys: "<Space>m", to: null } as const;
  expect(
    changedTarget(
      { ...config, entries: [entry] },
      { ...config, entries: [{ ...entry, keys: "<Leader>m" }] },
      { kind: "command", entry },
      actions,
    ),
  ).toBe(true);
});

it.each([
  [{ action: "back" }, { action: "back" }],
  [{ keys: "<S-j>" }, { keys: "J" }],
  [null, null],
] as const)("登録済みの別表記の左辺と右辺 %o へのコマンドは履歴を増やさない", (saved, to) => {
  const entry = { context: "normal", keys: "Q", to } as const;
  const current = { ...config, entries: [{ ...entry, keys: "<S-q>", to: saved }] };
  const plan = planChange(current, { kind: "command", entry }, actions);
  if (plan.kind !== "save") throw new Error(plan.kind);
  expect(plan.config).toBe(current);
});

it("tmap が同じキーの別表記を指定したら、その行を残してほかの戻るキーだけを外す", () => {
  const entry = { context: "terminal", keys: "Q", to: { action: "terminal.normal" } } as const;
  const saved = { ...entry, keys: "<S-q>" };
  expect(planChange({ ...config, entries: [saved] }, { kind: "command", entry }, actions)).toEqual({
    kind: "save",
    config: {
      ...config,
      leader: "<Space>",
      entries: [saved, { keys: "<C-]>", context: "terminal", to: null }],
    },
  });
});

it("保存済みのプレフィックスの別表記でも単打への割り当てを拒否する", () => {
  expect(
    planChange(
      { ...config, leader: "<S-q>" },
      { kind: "action", context: "normal", action: "back", keys: ["Q"] },
      actions,
    ),
  ).toEqual({ kind: "error", message: "この場面では使えないキーです: Q" });
});

it.each([
  ["board.left", "dd", "inbox", "item.delete"],
  ["project.conversation.start", "cc", "project", "item.edit"],
  ["stock.publish", "u", "stock-list", "item.undo"],
  ["design.approve", "zo", "issue-design", "diff.expand"],
  ["design.reject", "zc", "issue-design", "diff.collapse"],
  ["design.approve", "<Leader>x", "issue-design", "agent.stop"],
])("%s を %s に変えると %s の %s を外す前に確認する", async (action, keys, view, original) => {
  const controller = new BufferController();
  registerSettingsCommands(controller);
  registerBoardActions(controller, ["inbox", "project"]);
  controller.actions.declareHelp([
    ...conversationActionHelp([]),
    ...["files.folder-open", "files.folder-close"].map((name) => ({
      name,
      label: name,
      group: "そのほか" as const,
      where: "ファイル",
      views: ["file-tree"],
    })),
  ]);
  const change = { kind: "command", entry: { context: "normal", keys, to: { action } } } as const;
  const ask = planChange(config, change, controller.actions);
  if (ask.kind !== "confirm") throw new Error(ask.kind);
  expect(ask.message).toBe(
    `${displayKeys(keys.replace("<Leader>", "<Space>"))} は「${controller.actions.describe(original)!.label}」に使われています。新しい割り当てを使いますか?`,
  );
  const result = planChange(config, change, controller.actions, ask.approved);
  if (result.kind !== "save") throw new Error(result.kind);
  controller.options.keymap = {
    load: async () => result.config,
    save: async () => {},
    subscribe: () => () => {},
  };
  controller.registerActionInterceptor(original, { views: [view], run: () => true });
  controller.registerActionInterceptor(action, { views: [view], run: () => true });
  const stop = controller.start();
  await Promise.resolve();
  expect(
    controller.matchKeys("normal", view, keys.replace("<Leader>", "<Space>")).exact?.to,
  ).toEqual({ action });
  stop();
  const rows = keymapFields(result.config, controller.actions).rows;
  expect(
    rows
      .filter((row) => row.context === "normal" && row.keys.includes(keys))
      .map((row) => row.action),
  ).toEqual(
    keys === "zo"
      ? ["files.folder-open", action]
      : keys === "zc"
        ? ["files.folder-close", action]
        : [action],
  );
});

it("会話を開く前でも固定名の割り当てが一覧と変更件数に含まれる", () => {
  const controller = new BufferController();
  registerSettingsCommands(controller);
  controller.actions.declareHelp([
    ...conversationActionHelp([]),
    ...Object.values(recapActions),
    ...Object.values(timelineActions),
  ]);
  const names = [
    "board.expand",
    "recap.jump",
    "recap.draft",
    "recap.stock",
    "recap.threads",
    "timeline.continue",
    "timeline.consult",
    "timeline.task",
    "conversation.permission.allow",
    "conversation.permission.deny",
  ];
  const entries = names.map((action, i) => ({
    context: "normal" as const,
    keys: "Q" + i,
    to: { action },
  }));
  const fields = keymapFields({ ...config, entries }, controller.actions);
  expect(fields.rows.filter((row) => row.changed).map((row) => row.action)).toEqual(
    [...names].sort(),
  );
  expect(fields.count).toBe(names.length);
});

it("固定の :map と途中まで重なる割り当てが連動から固定へ変わったら再確認する", () => {
  const other = { context: "normal", keys: "<Leader>Pp", to: { action: "open" } } as const;
  const change = {
    kind: "command",
    entry: { context: "normal", keys: "<Space>P", to: { action: "back" } },
  } as const;
  const ask = planChange({ ...config, entries: [other] }, change, actions);
  if (ask.kind !== "confirm") throw new Error(ask.kind);
  expect(
    planChange(
      { ...config, entries: [{ ...other, keys: "<Space>Pp" }] },
      change,
      actions,
      ask.approved,
    ).kind,
  ).toBe("confirm");
});

it("メニューの右移動を解除しても、ボードの先頭キーと変更件数に別の変更が加わらない", () => {
  const controller = new BufferController();
  registerBoardActions(controller, ["inbox", "project"]);
  const result = planChange(
    config,
    { kind: "action", context: "normal", action: "menu.next", keys: [] },
    controller.actions,
  );
  if (result.kind !== "save") throw new Error(result.kind);
  const fields = keymapFields(result.config, controller.actions);
  expect({
    keys: fields.rows.find((row) => row.action === "board.right")?.keys,
    count: fields.count,
  }).toEqual({ keys: ["l", "<Right>"], count: 1 });
});
