import { defaultLeader } from "../../../../shared/settings/key-notation";
import { keymapSchema } from "../../../../shared/settings/keymap-schema";
import {
  backupStatusSchema,
  restoreStatusSchema,
  type Settings,
} from "../../../../shared/settings/settings-schema";
import { harnessView } from "../../../../shared/settings/harness";
import type { SettingsDependencies } from "../domain/ports";

export function readKeymap(value: unknown): Settings["keymap"] {
  const stored = keymapSchema.safeParse(value).data;
  return { version: 1, leader: stored?.leader ?? defaultLeader, entries: stored?.entries ?? [] };
}

export function readHarness(values: Map<string, unknown>): Settings["harness"] {
  const repository = values.get("harness_repository");
  return harnessView(
    typeof repository === "string" ? repository : null,
    values.get("harness_state"),
  );
}

export async function getSettings(deps: SettingsDependencies): Promise<Settings> {
  const [items, vapidPublicKey] = await Promise.all([
    deps.listBackups(),
    deps.readVapidPublicKey(),
  ]);
  const values = deps.readValues();
  return {
    keymap: readKeymap(values.get("keymap")),
    flowPaused: values.get("flow_paused") === true,
    runningAiCount: deps.countRunningAi(),
    backup: {
      ...(backupStatusSchema.safeParse(values.get("backup_status")).data ?? {
        lastAt: null,
        lastError: null,
      }),
      schedule: "03:00",
      items,
    },
    lastRestore: restoreStatusSchema.safeParse(values.get("last_restore")).data ?? null,
    push: { vapidPublicKey },
    harness: readHarness(values),
  };
}
