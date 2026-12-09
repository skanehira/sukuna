import { readHarnessRepository } from "../../../../shared/settings/harness";
import type { Settings } from "../../../../shared/settings/settings-schema";
import type { SettingsDependencies } from "../domain/ports";
import { readHarness } from "./get-settings";

export const invalidHarnessMessage =
  "ハーネスのリポジトリは、owner/repo、git の URL、/ か ~/ で始まる絶対パスのどれかで書いてください。";

export async function saveHarness(
  input: string | null,
  dependencies: Pick<
    SettingsDependencies,
    "putHarnessRepository" | "refreshHarness" | "changed" | "readValues"
  >,
): Promise<{ harness: Settings["harness"] } | null> {
  const read = readHarnessRepository(input);
  if (!read.ok) return null;
  dependencies.putHarnessRepository(read.value);
  await dependencies.refreshHarness();
  dependencies.changed();
  return { harness: readHarness(dependencies.readValues()) };
}
