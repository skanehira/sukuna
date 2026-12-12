import { err } from "neverthrow";
import type { SettingsDependencies } from "../domain/ports";

export async function refreshHarness(
  repository: string,
  deps: Pick<SettingsDependencies, "readValues" | "refreshHarnessAndWait">,
) {
  const matches = () => deps.readValues().get("harness_repository") === repository;
  if (!matches()) return err("conflict" as const);
  const result = await deps.refreshHarnessAndWait(repository);
  if (!matches()) return err("conflict" as const);
  if (result.isOk() && result.value.repository !== repository) return err("internal" as const);
  return result;
}
