import { describe, expect, it } from "vite-plus/test";
import type { ProjectSettings } from "../../../shared/api/project";
import type { FieldValue } from "../../buffer/line";
import { displayValue } from "../../items/field-value";
import { projectField, projectPatch, projectSettings } from "./project-setting-values";

const project: ProjectSettings = {
  id: "p1",
  name: "shop-api",
  path: "/Users/me/src/shop-api",
  usesGithub: true,
  defaultBranch: "main",
  provider: "claude",
  model: "opus",
  permissionMode: "bypassPermissions",
  autoStages: ["triage", "design", "impl"],
  implConcurrency: 5,
  confirmBeforeMergeDefault: false,
  designMergeMode: "direct",
  flowPaused: false,
  settingsRevision: 0,
  globalFlowPaused: false,
  stopTargetCount: 0,
};
const choices = (entries: [string, string][]) =>
  entries.map(([value, label]) => ({ value, label }));

describe("設定の項目の値の欄", () => {
  it.each<{
    label: string;
    definition: Record<string, unknown>;
    shown: string;
    write: FieldValue;
    sent: unknown;
  }>([
    {
      label: "モデル",
      definition: {
        type: "choice",
        options: choices([
          ["", "Claude Code の既定"],
          ["opus", "opus"],
          ["sonnet", "sonnet"],
          ["haiku", "haiku"],
        ]),
        editable: true,
      },
      shown: "opus",
      write: "",
      sent: { model: null },
    },
    {
      label: "許可の扱い",
      definition: {
        type: "choice",
        options: choices([
          ["bypassPermissions", "確認しない (bypassPermissions)"],
          ["acceptEdits", "編集だけ確認しない (acceptEdits)"],
          ["default", "毎回確認する (default)"],
        ]),
        editable: true,
      },
      shown: "確認しない (bypassPermissions)",
      write: "acceptEdits",
      sent: { permissionMode: "acceptEdits" },
    },
    {
      label: "自動で処理する段階",
      definition: {
        type: "multi",
        options: choices([
          ["triage", "精査"],
          ["design", "設計"],
          ["impl", "実装"],
        ]),
        editable: true,
      },
      shown: "精査 / 設計 / 実装",
      write: [],
      sent: { autoStages: [] },
    },
    {
      label: "実装の同時実行",
      definition: { type: "number", min: 1, max: 20, unit: "件まで", editable: true },
      shown: "5 件まで",
      write: 7,
      sent: { implConcurrency: 7 },
    },
    {
      label: "merge",
      definition: {
        type: "choice",
        options: choices([
          ["false", "自動"],
          ["true", "確認する"],
        ]),
        editable: true,
      },
      shown: "自動",
      write: "true",
      sent: { confirmBeforeMergeDefault: true },
    },
    {
      label: "設計書の反映のしかた",
      definition: {
        type: "choice",
        options: choices([
          ["direct", "直接"],
          ["pr", "PR"],
        ]),
        editable: true,
      },
      shown: "直接",
      write: "pr",
      sent: { designMergeMode: "pr" },
    },
    {
      label: "名前",
      definition: { type: "text", editable: true },
      shown: "shop-api",
      write: "shop",
      sent: { name: "shop" },
    },
    {
      label: "パス",
      definition: { type: "text", editable: false },
      shown: "/Users/me/src/shop-api",
      write: "/tmp/other",
      sent: null,
    },
    {
      label: "GitHub を使う",
      definition: {
        type: "toggle",
        options: choices([
          ["true", "使う"],
          ["false", "使わない"],
        ]),
        editable: true,
      },
      shown: "使う",
      write: false,
      sent: { usesGithub: false },
    },
    {
      label: "既定ブランチ",
      definition: { type: "text", editable: true },
      shown: "main",
      write: "develop",
      sent: { defaultBranch: "develop" },
    },
  ])(
    "$label の欄の定義と、書いた値から API に送る値",
    ({ label, definition, shown, write, sent }) => {
      const setting = projectSettings.find(
        (entry) => projectField(entry, project).label === label,
      )!;
      const { name, value: _value, ...field } = projectField(setting, project);

      expect(field).toEqual({ label, ...definition });
      expect(displayValue(projectField(setting, project))).toBe(shown);
      expect(projectPatch(name, write)).toEqual(sent === null ? null : { id: "p1", patch: sent });
    },
  );
});
