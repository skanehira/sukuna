import { createHash } from "node:crypto";
import { defaultLeader, normalizeKeys } from "../../../../shared/settings/key-notation";
import type { KeymapConfig } from "../../../../shared/settings/keymap-schema";

export function keymapRevision(keymap: KeymapConfig): string {
  return `"${createHash("sha256")
    .update(
      JSON.stringify([
        keymap.version,
        normalizeKeys(keymap.leader ?? defaultLeader),
        keymap.entries,
      ]),
    )
    .digest("hex")}"`;
}
