import { expect } from "vite-plus/test";
import { fc, test } from "@fast-check/vitest";
import type { ProjectSettings } from "../../../shared/api/project";
import { readNumber } from "../../items/field-value";
import { projectField, projectPatch, projectSettings } from "./project-setting-values";

const nameArbitrary = fc
  .array(fc.constantFrom("a", "7", "-", "_", "東", "京"), { minLength: 1, maxLength: 40 })
  .map((characters) => characters.join(""));

const editable = fc.record({
  model: fc.constantFrom(null, "opus", "sonnet", "haiku"),
  permissionMode: fc.constantFrom("bypassPermissions", "acceptEdits", "default"),
  autoStages: fc.uniqueArray(fc.constantFrom("triage", "design", "impl")),
  implConcurrency: fc.integer({ min: 1, max: 20 }),
  confirmBeforeMergeDefault: fc.boolean(),
  designMergeMode: fc.constantFrom("direct", "pr"),
  name: nameArbitrary,
  usesGithub: fc.boolean(),
  defaultBranch: nameArbitrary.map((value) => `feature/${value}`),
});

test.prop([editable])("設定の欄の値を変えずに保存すると、元と同じ値を送る", (input) => {
  const project: ProjectSettings = {
    ...input,
    id: "fixture",
    path: "/tmp/fixture",
    flowPaused: false,
    globalFlowPaused: false,
    stopTargetCount: 0,
  };
  for (const setting of projectSettings) {
    if (setting.key === "path") continue;
    const field = projectField(setting, project);
    expect(projectPatch(field.name, field.value)).toEqual({
      id: "fixture",
      patch: { [setting.key]: input[setting.key] },
    });
  }
});

test.prop([fc.integer({ min: 21, max: Number.MAX_SAFE_INTEGER })])(
  "同時実行の上限を超える数は、欄に書いても受け付けない",
  (count) => {
    const setting = projectSettings.find((entry) => entry.key === "implConcurrency")!;
    const project = { implConcurrency: 5 } as ProjectSettings;
    expect(readNumber(projectField(setting, project), String(count))).toEqual({
      ok: false,
      message: "実装の同時実行に書ける値: 1〜20 の整数",
    });
  },
);
