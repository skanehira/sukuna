import type { KeymapConfig } from "../../../../shared/settings/keymap-schema";
import type { SettingsDependencies } from "../domain/ports";

export function saveKeymap(
  input: Omit<KeymapConfig, "version">,
  dependencies: Pick<SettingsDependencies, "putKeymap" | "changed">,
  revision?: string,
): KeymapConfig | null {
  const keymap = dependencies.putKeymap({ version: 1, ...input }, revision);
  if (keymap) dependencies.changed();
  return keymap;
}
