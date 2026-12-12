import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { resolveKeymap } from "../../buffer/keymap/resolve";
import { defaultKeymap } from "../../buffer/keymap/defaults";
import { BufferController } from "../../buffer/controller";
import { keymapFields, planChange } from "./keymap-fields";

test.prop([fc.constantFrom(",", "<C-b>", "<Space>"), fc.constantFrom("", "<Leader>Q", "<Space>T")])(
  "（US-027）質問を変更、解除しても別の表示と別の場面で使う同じキーと未知の動作は残る",
  (leader, value) => {
    const { actions } = new BufferController();
    actions.declareHelp(
      ["stock.question", "files.diff-question"].map((name) => ({
        name,
        label: "質問",
        where: name,
        views: [name],
        group: "質問と指示",
      })),
    );
    const unknown = {
      keys: "<Leader>q",
      context: "normal",
      to: { action: "future.action" },
    } as const;
    const config = { version: 1 as const, entries: [unknown], leader };
    const proposal = planChange(
      config,
      { kind: "action", context: "normal", action: "stock.question", keys: value ? [value] : [] },
      actions,
    );
    if (proposal.kind !== "save") throw new Error(proposal.kind);
    const fields = keymapFields(proposal.config, actions);
    expect(
      fields.rows
        .filter(({ action }) => ["stock.question", "files.diff-question"].includes(action))
        .map(({ context, action, keys }) => [context, action, keys]),
    ).toEqual([
      ["normal", "stock.question", value ? [value] : []],
      ["normal", "files.diff-question", ["<Leader>q"]],
      ["visual", "stock.question", ["<Leader>q"]],
      ["visual", "files.diff-question", ["<Leader>q"]],
    ]);
    const effective = resolveKeymap(
      defaultKeymap,
      proposal.config.entries,
      (name) => actions.describe(name),
      "append",
      leader,
      "source",
    );
    expect(
      effective.filter(
        (entry) => entry.to && "action" in entry.to && entry.to.action === "future.action",
      ),
    ).toEqual([unknown]);
  },
);

test.prop([fc.constantFrom("back", "future", "vim"), fc.constantFrom("normal", "visual")])(
  "固定の解除を取り消し、再び移動しても既定と追加した追従キーの記法と並びが保たれる",
  (previous, context: "normal" | "visual") => {
    const { actions } = new BufferController();
    actions.declareHelp(
      ["stock.question", "files.diff-question"].map((name) => ({
        name,
        label: name,
        where: name,
        views: [name],
        group: "質問と指示",
      })),
    );
    const to = previous === "vim" ? { keys: "<S-j>" } : { action: previous };
    const custom = [
      { context, keys: "<Leader><S-p>", to: { keys: "<S-j>" } },
      { context, keys: "Z", to: { action: "stock.question" } },
    ];
    const history = ["Qq", "QP"].flatMap((keys) => [
      { keys, context, to },
      { keys, context, to: null },
    ]);
    const before = { version: 1 as const, entries: [...custom, ...history] };
    const change = { kind: "leader", value: "Q" } as const;
    const ask = planChange(before, change, actions);
    if (ask.kind !== "confirm") throw new Error(ask.kind);
    const first = planChange(before, change, actions, ask.approved);
    if (first.kind !== "save") throw new Error(first.kind);
    const next = planChange(first.config, { kind: "leader", value: "Y" }, actions);
    if (next.kind !== "save") throw new Error(next.kind);
    for (const { leader, entries } of [first.config, next.config]) {
      const source = resolveKeymap(
        defaultKeymap,
        entries,
        (name) => actions.describe(name),
        "append",
        leader,
        "source",
      );
      expect(source).toEqual([...defaultKeymap, ...custom]);
      expect(entries).toEqual(expect.arrayContaining(history.filter((item) => item.to)));
    }
  },
);

test.prop([fc.constantFrom("stock.question", "files.diff-question"), fc.boolean()])(
  "固定と連動を同時に解除したらプレフィックスを変えても両方が外れたままになる",
  (fixed, command) => {
    const { actions } = new BufferController();
    const names = ["stock.question", "files.diff-question"];
    actions.declareHelp(
      names.map((name) => ({
        name,
        label: name,
        where: name,
        views: [name],
        group: "質問と指示",
      })),
    );
    const context = "normal";
    const before = planChange(
      { version: 1, entries: [] },
      { kind: "action", context, action: fixed, keys: ["<Space>q"] },
      actions,
    );
    if (before.kind !== "save") throw new Error(before.kind);
    const change = command
      ? ({ kind: "command", entry: { context, keys: "<Space>q", to: { action: "back" } } } as const)
      : ({ kind: "action", context, action: "back", keys: ["<Leader>q"] } as const);
    const ask = planChange(before.config, change, actions);
    if (ask.kind !== "confirm") throw new Error(ask.kind);
    const saved = planChange(before.config, change, actions, ask.approved);
    if (saved.kind !== "save") throw new Error(saved.kind);
    const moved = planChange(saved.config, { kind: "leader", value: "Q" }, actions);
    if (moved.kind !== "save") throw new Error(moved.kind);
    expect(
      keymapFields(moved.config, actions)
        .rows.filter((row) => row.context === context && names.includes(row.action))
        .map((row) => row.keys),
    ).toEqual([[], []]);
  },
);

test.prop([fc.constantFrom("normal", "visual"), fc.constantFrom("cmdline", "future", "vim")])(
  "連動する解除に消される固定キーだけを拒み、解除後に戻した割り当ては保つ",
  (context: "normal" | "visual", action) => {
    const { actions } = new BufferController();
    const suffix = context === "normal" ? "m" : "sg";
    const to = action === "vim" ? { keys: "<S-j>" } : { action };
    const fixed = { context, keys: "Q" + suffix, to };
    const removal = { context, keys: "<Leader>" + suffix, to: null };
    const change = { kind: "leader", value: "Q" } as const;
    const label = action === "vim" ? "Vim J" : action === "cmdline" ? "コマンド" : "future";
    const key = context === "normal" ? "Q m" : "Q s g";
    expect(planChange({ version: 1, entries: [fixed, removal] }, change, actions)).toEqual({
      kind: "error",
      message: `${key} は「${label}」に使われています。先に個別の割り当てを変更してください`,
    });
    const entries = [removal, fixed];
    expect(planChange({ version: 1, entries }, change, actions)).toEqual({
      kind: "save",
      config: { version: 1, leader: "Q", entries },
    });
  },
);
