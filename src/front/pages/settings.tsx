import { useContext, useMemo, useSyncExternalStore } from "react";
import {
  harnessVersionParts,
  harnessVersionText,
  type HarnessView,
} from "../../shared/settings/harness";
import { defaultLeader } from "../../shared/settings/key-notation";
import { displayKeys } from "../buffer/keymap/notation";
import type { ActionRegistry } from "../buffer/keymap/registry";
import { keymapFields } from "../components/settings/keymap-fields";
import type { Settings } from "../../shared/settings/settings-schema";
import { BufferControllerContext } from "../buffer/controller";
import { columnWidth } from "../buffer/line";
import type { RefreshState } from "../components/settings/harness-refresh";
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

export const openKeymapAction = "settings.keymap-open";
export const resetKeymapAction = "settings.keymap-reset";
const harnessField = "settings.harness";

function harnessVersionRow(
  view: HarnessView,
  formatTime: (at: number) => string,
  widths: number[],
  state: RefreshState,
  blocked: boolean,
  update: () => void,
): LineInfo {
  const id = "ハーネスの版";
  if (!view.repository) {
    const value = harnessVersionText(view, formatTime);
    return { kind: "pair", id, colDef: "settings", text: `${id}  ${value}`, cols: [id, value] };
  }
  const { value, failure } = harnessVersionParts(view, formatTime);
  const pending = state.kind === "pending";
  const result =
    failure ??
    (state.kind === "done"
      ? state.result === "updated"
        ? "✓ 更新しました"
        : "✓ すでに最新版です"
      : null);
  const label = pending ? "更新中…" : "更新する";
  const text = [id, value, label, result].filter(Boolean).join("  ");
  return {
    kind: "pair",
    id,
    text,
    open: update,
    node: (mark) => (
      <span className="flex items-start">
        <span
          className="shrink-0 text-muted"
          style={{ width: columnWidth(widths, 0) ?? undefined }}
        >
          {mark(id, 0)}
        </span>
        {"  "}
        <span className="ml-2 flex min-w-0 flex-wrap items-center gap-x-3">
          {value ? <span>{mark(value, id.length + 2)}</span> : null}
          {value ? "  " : null}
          <span className="inline-flex min-w-0 flex-wrap items-center gap-x-3">
            <button
              type="button"
              tabIndex={-1}
              aria-label={pending ? "ハーネスを更新中" : "ハーネスを更新する"}
              disabled={pending || blocked}
              className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-surface px-2 text-[12px] font-medium leading-5 hover:bg-raised disabled:opacity-60"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                if (event.detail < 2) update();
              }}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              <svg
                aria-hidden="true"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M3 12a9 9 0 0 1 15-6.7L21 8M21 3v5h-5M21 12a9 9 0 0 1-15 6.7L3 16M3 21v-5h5" />
              </svg>
              {mark(label, text.indexOf(label, id.length + value.length + 2))}
            </button>
            {result ? "  " : null}
            {result ? (
              <span
                role="status"
                className={failure ? "text-wait" : "text-[12px] font-medium text-done"}
              >
                {mark(result, text.length - result.length)}
              </span>
            ) : null}
          </span>
        </span>
      </span>
    ),
  };
}

function settingsLines(
  settings: Settings,
  actions: ActionRegistry,
  formatTime: (at: number) => string,
  version: LineInfo,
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
        resumeSave: () => projectSection?.saves?.resume(harnessField),
        label: "ハーネス",
        type: "text",
        value: settings.harness.repository ?? "",
        editable: true,
        allowEmpty: true,
        emptyLabel: "未設定",
      },
    },
    version,
    ...(projectSection?.globalFlow ? [projectSection.globalFlow[1]] : []),
    {
      kind: "menu",
      id: restoreAction,
      action: restoreAction,
      text: "バックアップから復元する",
      cols: ["バックアップから復元する", "確認のうえ復元する"],
    },
    { kind: "heading", text: "キーの割り当て" },
    pair("プレフィックス", displayKeys(keymap.leader ?? defaultLeader)),
    pair("変更した項目", `${keymapFields(keymap, actions).count} 件`),
    {
      kind: "menu",
      id: openKeymapAction,
      action: openKeymapAction,
      text: "キーの割り当てを開く",
      cols: ["キーの割り当てを開く", ""],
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
  const controller = useContext(BufferControllerContext)!;
  const { actions } = controller;
  const descriptions = useSyncExternalStore(actions.subscribe, actions.snapshot);
  const settings = useSyncExternalStore(store.subscribe, store.snapshot);
  const refresh = useSyncExternalStore(store.subscribeHarness, store.refreshState);
  const saving = useSyncExternalStore(store.subscribe, store.savingHarness);
  const editing = useSyncExternalStore(
    controller.subscribe,
    () =>
      controller.snapshot().field === "text" && controller.currentLine("main")?.id === harnessField,
  );
  const displayColumns = projectSection ? projectColumns : columns;
  const lines = useMemo(() => {
    if (!settings) return waiting;
    const version = harnessVersionRow(
      settings.harness,
      formatTime,
      displayColumns[0].widths,
      refresh,
      editing || saving,
      () => {
        void store.updateHarness(editing);
      },
    );
    return settingsLines(settings, actions, formatTime, version, projectSection);
  }, [
    settings,
    actions,
    descriptions,
    formatTime,
    displayColumns,
    refresh,
    editing,
    saving,
    store,
    projectSection,
  ]);
  const saveField: SaveField = async (name, value, editScope) => {
    const send = async () => {
      if (name === harnessField) return store.saveHarness(String(value).trim() || null);
      if (!projectSection?.saveField) throw new Error("この欄は書き換えられません");
      return projectSection.saveField(name, value, editScope);
    };
    if (projectSection?.saves && !name.startsWith("workspace:"))
      return projectSection.saves.write(name, value, editScope, send);
    await send();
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
