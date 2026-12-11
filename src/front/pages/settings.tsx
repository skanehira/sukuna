import { useMemo, useSyncExternalStore } from "react";
import { harnessVersionText } from "../../shared/settings/harness";
import type { Settings } from "../../shared/settings/settings-schema";
import { Frame } from "../buffer/Frame";
import type { ColumnDef, LineInfo, SaveField } from "../buffer/line";
import { SettingsBuffer } from "../components/settings/SettingsBuffer";
import type { SettingsStore } from "../lib/settings-store";
import { restoreAction } from "../lib/settings-restore";
import type { ProjectSection } from "../components/settings/project-section";
import type { StartProject } from "../lib/conversation/start-modal";
import type { ListingResource } from "../lib/inbox-store";
import type { Route } from "../lib/routes";
import type { ProjectsResponse } from "../../shared/inbox/schema";
import { Skeleton } from "../shell/loading";
import { WindowError } from "../shell/ShellBoundary";

const columns: ColumnDef[] = [{ name: "settings", widths: [12, 38], heads: ["項目", "値"] }];
const projectColumns: ColumnDef[] = [{ ...columns[0], widths: [18, 36] }];
const waiting: LineInfo[] = [{ kind: "skeleton", text: "読み込み中" }];

export const resetKeymapAction = "settings.keymap-reset";
const harnessField = "settings.harness";

function settingsLines(
  settings: Settings,
  formatTime: (at: number) => string,
  projectSection?: ProjectSection,
): LineInfo[] {
  const { backup, keymap } = settings;
  const days = backup.items.filter((item) => item.kind === "daily").length;
  const detail =
    backup.lastError !== null
      ? `最終: 失敗${backup.lastAt === null ? "" : ` ${formatTime(backup.lastAt)}`} ${backup.lastError}`
      : backup.lastAt === null || backup.items.length === 0
        ? "まだありません"
        : `最終: ${formatTime(backup.lastAt)}、${days} 日分`;
  const pair = (name: string, value: string): LineInfo => ({
    kind: "pair",
    id: name,
    colDef: "settings",
    text: `${name}  ${value}`,
    cols: [name, value],
  });
  return [
    { kind: "heading", text: "全体" },
    ...(projectSection?.globalFlow ? [projectSection.globalFlow[0]] : []),
    pair("バックアップ", `毎日 ${backup.schedule}  (${detail})`),
    {
      kind: "field",
      id: harnessField,
      colDef: "settings",
      text: "ハーネス",
      field: {
        name: harnessField,
        label: "ハーネス",
        type: "text",
        value: settings.harness.repository ?? "",
        editable: true,
        allowEmpty: true,
        emptyLabel: "未設定",
      },
    },
    pair("ハーネスの版", harnessVersionText(settings.harness, formatTime)),
    ...(projectSection?.globalFlow ? [projectSection.globalFlow[1]] : []),
    pair(
      "キーの割り当て",
      keymap.entries.length === 0
        ? "既定のまま"
        : `既定から ${keymap.entries.length} 件を変更 (:map で変える)`,
    ),
    {
      kind: "menu",
      id: resetKeymapAction,
      action: resetKeymapAction,
      text: "キーの割り当てを既定に戻す",
      cols: ["キーの割り当てを既定に戻す", ""],
    },
    {
      kind: "menu",
      id: restoreAction,
      action: restoreAction,
      text: "バックアップから復元する",
      cols: ["バックアップから復元する", "確認のうえ復元する"],
    },
    ...(projectSection?.projectLines ?? []),
  ];
}

export function settingsProject(
  projects: Pick<ListingResource<ProjectsResponse>, "snapshot">,
  route: Route,
): StartProject | null {
  if (route.kind !== "settings") return null;
  const id = new URLSearchParams(route.query).get("project");
  const found = projects.snapshot().data?.projects.find((project) => project.id === id);
  return found ? { id: found.id, name: found.name } : null;
}

export function SettingsPage({
  store,
  formatTime,
  projectSection,
}: {
  store: SettingsStore;
  formatTime: (at: number) => string;
  projectSection?: ProjectSection;
}) {
  const settings = useSyncExternalStore(store.subscribe, store.snapshot);
  const lines = useMemo(
    () => (settings ? settingsLines(settings, formatTime, projectSection) : waiting),
    [settings, formatTime, projectSection],
  );
  const displayColumns = projectSection ? projectColumns : columns;
  const saveField: SaveField = async (name, value, editScope) => {
    if (name === harnessField) return store.saveHarness(String(value).trim() || null);
    if (!projectSection?.saveField) throw new Error("この欄は書き換えられません");
    return projectSection.saveField(name, value, editScope);
  };
  const startLine = projectSection?.startAtProject
    ? lines.findIndex((line) => line.id === "settings.project")
    : undefined;
  return (
    <Frame title="設定" side="main" columns={displayColumns}>
      {projectSection?.missingProject ? (
        <WindowError
          message="プロジェクトが見つかりません。一覧から選び直してください。"
          {...projectSection.missingProject}
        />
      ) : projectSection?.waitingForProject ? (
        <Skeleton side="main" />
      ) : (
        <SettingsBuffer
          view="settings"
          columns={displayColumns}
          lines={lines}
          startLine={startLine}
          onFieldSave={saveField}
        />
      )}
    </Frame>
  );
}
