import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { defaultKeymap } from "./defaults";
import { resolveKeymap } from "./resolve";

test.prop([fc.constantFrom(",", "<C-b>", "<A-CR>", "/"), fc.constantFrom("normal", "visual")])(
  "（US-027）既定と Leader の追加と解除だけがプレフィックスに追従し、固定の Space と日本語入力はそのまま使える",
  (leader, context: "normal" | "visual") => {
    const before = [
      { keys: "<Leader>q", context, to: null },
      { keys: "<Leader>Q", context, to: { action: "stock.question" } },
      { keys: "<Space>T", context, to: { action: "timeline.open" } },
    ];
    const current = resolveKeymap(defaultKeymap, before, undefined, "replace", leader);
    expect(
      current.filter(
        (entry) =>
          (entry.context === context &&
            entry.to &&
            "action" in entry.to &&
            ["stock.question", "stock.instruct"].includes(entry.to.action)) ||
          entry.keys === "<Space>T" ||
          (entry.context === "prompt-ime" && entry.keys === "<Space>"),
      ),
    ).toEqual([
      { keys: leader + "c", context, to: { action: "stock.instruct" } },
      { keys: "<Space>", context: "prompt-ime", to: { action: "prompt.ime.convert" } },
      { keys: leader + "Q", context, to: { action: "stock.question" } },
      before[2],
    ]);
  },
);
