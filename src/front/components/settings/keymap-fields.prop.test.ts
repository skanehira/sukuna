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
      { kind: "action", context: "normal", action: "stock.question", value },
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
