import {
  claudeModelList,
  providerNames,
  providerSchema,
  type ModelInfo,
} from "../../../shared/provider";
import type { ProjectPatch, ProjectSettings } from "../../../shared/api/project";
import type { FieldDef, FieldValue } from "../../buffer/line";

export type EditableProjectSetting = Exclude<keyof ProjectPatch, "flowPaused">;

type Setting = {
  key: EditableProjectSetting | "path";
  field: (project: ProjectSettings, models: ModelInfo[] | undefined) => Omit<FieldDef, "name">;
  toPatch?: (value: FieldValue) => unknown;
};

const options = (entries: [string, string][]) =>
  entries.map(([value, label]) => ({ value, label }));

export const projectSettings: readonly Setting[] = [
  {
    key: "provider",
    field: (project) => ({
      label: "プロバイダー",
      type: "choice",
      value: project.provider,
      options: options(
        providerSchema.options.map((provider) => [provider, providerNames[provider]]),
      ),
      editable: true,
    }),
  },
  {
    key: "model",
    field: (project, models) => ({
      label: "モデル",
      type: "choice",
      value: project.model ?? "",
      options: options([
        ["", `${providerNames[project.provider]} の既定`],
        ...(project.provider === "claude" ? claudeModelList : (models ?? [])).map(
          (model): [string, string] => [model.id, model.displayName],
        ),
        ...(project.provider === "codex" && models === undefined && project.model
          ? [[project.model, project.model] as [string, string]]
          : []),
      ]),
      editable: true,
    }),
    toPatch: (value) => (value === "" ? null : value),
  },
  {
    key: "permissionMode",
    field: (project) => ({
      label: "許可の扱い",
      type: "choice",
      value: project.permissionMode,
      options: options([
        ["bypassPermissions", "確認しない (bypassPermissions)"],
        ["acceptEdits", "編集だけ確認しない (acceptEdits)"],
        ["default", "毎回確認する (default)"],
      ]),
      editable: true,
    }),
  },
  {
    key: "autoStages",
    field: (project) => ({
      label: "自動で処理する段階",
      type: "multi",
      value: project.autoStages,
      options: options([
        ["triage", "精査"],
        ["design", "設計"],
        ["impl", "実装"],
      ]),
      editable: true,
    }),
  },
  {
    key: "implConcurrency",
    field: (project) => ({
      label: "実装の同時実行",
      type: "number",
      value: project.implConcurrency,
      min: 1,
      max: 20,
      unit: "件まで",
      editable: true,
    }),
  },
  {
    key: "confirmBeforeMergeDefault",
    field: (project) => ({
      label: "merge",
      type: "choice",
      value: String(project.confirmBeforeMergeDefault),
      options: options([
        ["false", "自動"],
        ["true", "確認する"],
      ]),
      editable: true,
    }),
    toPatch: (value) => value === "true",
  },
  {
    key: "designMergeMode",
    field: (project) => ({
      label: "設計書の反映のしかた",
      type: "choice",
      value: project.designMergeMode,
      options: options([
        ["direct", "直接"],
        ["pr", "PR"],
      ]),
      editable: true,
    }),
  },
  {
    key: "name",
    field: (project) => ({ label: "名前", type: "text", value: project.name, editable: true }),
  },
  {
    key: "path",
    field: (project) => ({ label: "パス", type: "text", value: project.path, editable: false }),
  },
  {
    key: "usesGithub",
    field: (project) => ({
      label: "GitHub を使う",
      type: "toggle",
      value: project.usesGithub,
      options: options([
        ["true", "使う"],
        ["false", "使わない"],
      ]),
      editable: true,
    }),
  },
  {
    key: "defaultBranch",
    field: (project) => ({
      label: "既定ブランチ",
      type: "text",
      value: project.defaultBranch,
      editable: true,
    }),
  },
];

export function projectField(
  setting: Setting,
  project: ProjectSettings,
  models?: ModelInfo[],
): FieldDef {
  return { name: `project.${project.id}.${setting.key}`, ...setting.field(project, models) };
}

const fieldName = /^project\.(.+)\.([^.]+)$/;
export function fieldProjectId(name: string) {
  return fieldName.exec(name)?.[1];
}

export function projectPatch(
  name: string,
  value: FieldValue,
): { id: string; patch: ProjectPatch } | null {
  const match = fieldName.exec(name);
  const setting = projectSettings.find((entry) => entry.key === match?.[2]);
  if (!match || !setting || setting.key === "path") return null;
  const patch = { [setting.key]: setting.toPatch ? setting.toPatch(value) : value };
  return {
    id: match[1],
    patch: (setting.key === "provider" ? { ...patch, model: null } : patch) as ProjectPatch,
  };
}
