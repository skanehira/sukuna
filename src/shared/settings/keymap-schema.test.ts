import { expect, it } from "vite-plus/test";
import { keymapInputSchema } from "./keymap-schema";

it("context が image-modal の行を含む割り当てを受け付ける", () => {
  const entries = [{ keys: "<C-j>", context: "image-modal", to: { action: "image.next" } }];
  expect(keymapInputSchema.safeParse({ entries })).toEqual({ success: true, data: { entries } });
});
