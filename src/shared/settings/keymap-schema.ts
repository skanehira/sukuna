import { z } from "zod";
import { leaderToken, normalizeKeys, validLeader, validLeaderPosition } from "./key-notation";

const keys = z.string().refine((value) => value.trim().length > 0 && !/[\r\n]/.test(value));

export const keymapEntrySchema = z.strictObject({
  keys,
  context: z.enum([
    "normal",
    "visual",
    "prompt",
    "prompt-images",
    "prompt-completion",
    "prompt-ime",
    "image-modal",
    "terminal",
  ]),
  to: z.union([z.strictObject({ action: z.string().min(1) }), z.strictObject({ keys }), z.null()]),
});

const keymap = z.strictObject({
  leader: z.string().refine(validLeader).transform(normalizeKeys).optional(),
  entries: z.array(keymapEntrySchema),
});
export const keymapSchema = keymap.extend({ version: z.literal(1) });
export const keymapInputSchema = keymap.refine(({ entries }) =>
  entries.every(
    ({ keys, context, to }) =>
      validLeaderPosition(keys, context) && !(to && "keys" in to && to.keys.includes(leaderToken)),
  ),
);

export type KeymapEntry = z.infer<typeof keymapEntrySchema>;
export type KeymapConfig = z.infer<typeof keymapSchema>;
