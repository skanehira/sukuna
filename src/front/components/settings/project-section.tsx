import { useCallback, useRef, useSyncExternalStore, useState } from "react";
// oxlint-disable-next-line no-restricted-imports -- バッファの操作と配信の購読を画面の表示期間に登録する
import { useEffect } from "react";
import useSWR from "swr";
import type { ModelInfo } from "../../../shared/provider";
import type { ProjectSettings } from "../../../shared/api/project";
import type { ServerMessage } from "../../../shared/ws";
import type { BufferController, BufferSnapshot } from "../../buffer/controller";
import type { ActionContext } from "../../buffer/keymap/registry";
import type { LineInfo, SaveField } from "../../buffer/line";
import type { InboxStore } from "../../lib/inbox-store";
import type { ProjectSettingsApi } from "../../lib/project-settings-api";
import type { SettingsStore } from "../../lib/settings-store";
import type { WorkspaceStore } from "../../lib/workspaces/store";
import { useInitialProjectDetails, useProjectDetails } from "./project-details";
import type { SettingsSaves } from "./field-saves";
import { projectField, projectPatch, projectSettings } from "./project-setting-values";

const flowAction = "settings.flow.toggle";
const projectFlowAction = "settings.project-flow.toggle";
const registerAction = "settings.project.register";
const removeAction = "settings.project.remove";
const importAction = "settings.project.github-import";
const usageAction = "settings.project.usage";
const registerTitle = "プロジェクトを登録する";
const removeTitle = "このプロジェクトの登録を解除する";
const importTitle = "GitHub の issue を下書きとして取り込む";
const usageTitle = "利用量を見る";

export type ProjectSectionOptions = {
  workspaces: WorkspaceStore;
  saves?: SettingsSaves;
  api: ProjectSettingsApi;
  projects: InboxStore["projects"];
  subscribeInbox: (receive: (message?: ServerMessage) => void) => () => void;
  projectForConversation?: (id: string) => string | undefined;
};

export type ProjectSection = {
  globalFlow: [LineInfo, LineInfo] | undefined;
  projectLines: LineInfo[];
  startAtProject: boolean;
  waitingForProject: boolean;
  missingProject?: { onHome: () => void; onReload: () => void };
  saves?: SettingsSaves;
  saveField?: (...args: Parameters<SaveField>) => Promise<ProjectSettings | void>;
};

export const projectSettingsUrl = (id: string) => `/settings?project=${encodeURIComponent(id)}`;
const flowLabel = (paused: boolean) =>
  paused ? "自動フローを再開する" : "自動フローを一時停止する";

function menu(action: string, label: string, detail = "", danger = false): LineInfo {
  return {
    kind: "menu",
    id: action,
    action,
    text: label,
    cols: [label, detail],
    danger,
  };
}

const forProject = (action: string, id: string) => `${action}:${id}`;

function pair(id: string, label: string, value: string): LineInfo {
  return { kind: "pair", id, colDef: "settings", text: `${label}  ${value}`, cols: [label, value] };
}

type ModelChoices = {
  entries?: ModelInfo[];
  error?: string;
  confirmationFailed: boolean;
  editScope: string | undefined;
  refresh(this: void): void;
  canEdit(this: void): boolean;
  resume(name: string, model: boolean): ReturnType<SettingsSaves["resume"]>;
};

function fieldLines(project: ProjectSettings, models: ModelChoices): LineInfo[] {
  return projectSettings.flatMap((setting) => {
    const field = projectField(setting, project, models.entries);
    field.valueFromServer = true;
    field.resumeSave = () => models.resume(field.name, setting.key === "model");
    if (setting.key === "model") {
      field.onOpen = models.refresh;
      field.editScope = models.editScope;
    }
    if (setting.key === "model" || setting.key === "provider") field.canEdit = models.canEdit;
    const line: LineInfo = {
      kind: "field",
      id: `settings.project.${setting.key}`,
      colDef: "settings",
      text: field.label,
      field,
    };
    if (setting.key === "name")
      return [
        pair(
          "settings.project.flow",
          "このプロジェクトの自動フロー",
          project.flowPaused ? "停止中" : "動作中",
        ),
        line,
      ];
    if (setting.key !== "model") return [line];
    const lines = [line];
    if (models.confirmationFailed)
      lines.push({
        kind: "note",
        text: "プロバイダーを確認できませんでした。モデルを選び直してください。",
      });
    if (models.error) lines.push({ kind: "note", text: models.error });
    return lines;
  });
}

function projectLines(
  project: ProjectSettings,
  models: ModelChoices,
  workspaces: ReturnType<WorkspaceStore["snapshot"]>,
  store: WorkspaceStore,
): LineInfo[] {
  return [
    { kind: "heading", id: "settings.project", text: `プロジェクト ${project.name}` },
    {
      kind: "field",
      id: "settings.project.workspace",
      text: "ワークスペース",
      colDef: "settings",
      field: {
        label: "ワークスペース",
        name: "workspace:" + project.id,
        canEdit: () => !store.saving(),
        type: "choice",
        value: workspaces.selected?.id ?? "",
        valueFromServer: true,
        options: workspaces.spaces.map((space) => ({ value: space.id, label: space.name })),
        editable: true,
      },
    },
    ...fieldLines(project, models),
    menu(
      forProject(projectFlowAction, project.id),
      `このプロジェクトの${flowLabel(project.flowPaused)}`,
      "",
      !project.flowPaused,
    ),
    menu(forProject(importAction, project.id), importTitle),
    menu(usageAction, usageTitle),
    menu(registerAction, registerTitle),
    menu(forProject(removeAction, project.id), removeTitle, "", true),
  ];
}

export async function setGlobalFlowPaused(
  api: ProjectSettingsApi,
  store: SettingsStore,
  paused: boolean,
) {
  await api.pause(paused);
  await store.refreshAfterSave();
}

function selectedProjectId(
  index: ReturnType<InboxStore["projects"]["snapshot"]>,
  requestedId: string | null,
): string | undefined {
  const listed = index.data?.projects;
  if (requestedId === null) return listed?.[0]?.id;
  if (!listed || index.error || listed.some((item) => item.id === requestedId)) return requestedId;
}

const savingModelSettings = new WeakMap<ProjectSettingsApi, Set<string>>();

type Removal = {
  isCurrent: () => boolean;
  confirmation: BufferSnapshot["confirmation"];
  cancel?: () => void;
};

function useProjectRemoval(
  controller: BufferController,
  { api, projects }: ProjectSectionOptions,
  selectedId: string | null,
  missing: boolean,
) {
  const pending = useRef<Removal | null>(null);
  useEffect(() => {
    if (missing) return;
    const clear = () => {
      const operation = pending.current;
      pending.current = null;
      operation?.cancel?.();
    };
    const recheck = () => {
      const operation = pending.current;
      if (
        operation &&
        (!operation.isCurrent() || controller.snapshot().confirmation !== operation.confirmation)
      )
        clear();
    };
    const unsubscribeController = controller.subscribe(recheck);
    const unsubscribeProjects = projects.subscribe(recheck);
    return () => {
      unsubscribeController();
      unsubscribeProjects();
      clear();
    };
  }, [controller, missing, projects, selectedId]);

  return useCallback(
    async ({ id, name }: ProjectSettings, context: ActionContext) => {
      const opening = controller.screenOpening();
      const interaction = controller.interactionRevision();
      const { promptId } = controller.snapshot();
      const currentRow = () => {
        const { id, line } = controller.windowPosition(context.window) ?? {};
        return id ?? line;
      };
      const row = currentRow();
      const isCurrent = () => {
        const state = controller.snapshot();
        return (
          controller.screenOpening() === opening &&
          state.active === context.window &&
          state.mode === "NORMAL" &&
          state.promptId === promptId &&
          !state.prompt &&
          state.command === null &&
          row !== undefined &&
          currentRow() === row &&
          selectedProjectId(projects.snapshot(), selectedId) === id
        );
      };
      const isStillWaiting = () => isCurrent() && controller.interactionRevision() === interaction;
      if (missing || !isCurrent() || controller.snapshot().confirmation) return;
      const operation: Removal = { isCurrent: isStillWaiting, confirmation: null };
      pending.current = operation;
      try {
        const { stopTargetCount } = await api.get(id);
        if (pending.current !== operation || !isStillWaiting()) return;
        const count =
          stopTargetCount > 0 ? ` AI を止める会話 ${stopTargetCount} 件があります。` : "";
        pending.current = null;
        const cancel = controller.confirm(
          `プロジェクト「${name}」の登録を解除しますか?${count} リポジトリのファイルは消しません。`,
          context,
          async () => {
            if (!isCurrent()) return;
            await api.remove(id);
            await projects.refresh();
          },
        );
        pending.current = { isCurrent, confirmation: controller.snapshot().confirmation, cancel };
      } catch (error) {
        if (pending.current === operation && isStillWaiting()) throw error;
      } finally {
        if (pending.current === operation) pending.current = null;
      }
    },
    [api, controller, missing, projects, selectedId],
  );
}

export function useProjectSelection(
  { api, projects }: ProjectSectionOptions,
  selectedId: string | null,
) {
  const index = useSyncExternalStore(projects.subscribe, projects.snapshot);
  const id = selectedProjectId(index, selectedId);
  const details = useProjectDetails(api, id);
  return { id, index, details };
}

export function useProjectSection(
  options: ProjectSectionOptions,
  controller: BufferController,
  store: SettingsStore,
  selectedId: string | null,
  { id, index, details }: ReturnType<typeof useProjectSelection>,
): ProjectSection {
  const { api, projects, subscribeInbox, workspaces } = options;
  const membership = useSyncExternalStore(workspaces.subscribe, workspaces.snapshot);
  const [operation] = useState(() => workspaces.operation());
  const settings = useSyncExternalStore(store.subscribe, store.snapshot);
  const { data, error, modelEditScope, refresh: refreshProject, update: updateProject } = details;
  useInitialProjectDetails(id, refreshProject);
  const detailMissing = data?.project === null;
  const missing = selectedId !== null && (!id || detailMissing);
  const project = missing ? undefined : (data?.project ?? undefined);
  const provider = project?.provider;
  const {
    data: models,
    error: modelError,
    mutate: refreshModels,
  } = useSWR(provider ? (["provider-models", provider] as const) : null, ([, selectedProvider]) =>
    api.models(selectedProvider),
  );
  const listErrorPrefix = "Codex のモデルの一覧を読めませんでした:";
  const modelListError =
    provider === "codex" && modelError instanceof Error
      ? modelError.message.startsWith(listErrorPrefix)
        ? modelError.message
        : `${listErrorPrefix} ${modelError.message}`
      : undefined;
  const confirmRemoval = useProjectRemoval(
    controller,
    options,
    selectedId,
    detailMissing || missing,
  );
  useEffect(() => {
    if (!id) return;
    const stopInbox = subscribeInbox((message) => {
      if (!message || (message.type === "changed" && message.payload.project_ids?.includes(id)))
        void refreshProject(id);
    });
    return stopInbox;
  }, [id, refreshProject, subscribeInbox]);

  useEffect(() => {
    if (!settings) return;
    const act = (
      name: string,
      label: string,
      run: Parameters<BufferController["actions"]["register"]>[0]["run"],
    ) =>
      controller.actions.register({
        name,
        label,
        group: "そのほか",
        where: "設定",
        views: ["settings"],
        run,
      });
    const remove = [
      act(flowAction, flowLabel(settings.flowPaused), () =>
        setGlobalFlowPaused(api, store, !settings.flowPaused),
      ),
      act(registerAction, registerTitle, () => controller.options.workspace?.register()),
    ];
    if (project) {
      const { id } = project;
      remove.push(
        act(
          forProject(projectFlowAction, id),
          `このプロジェクトの${flowLabel(project.flowPaused)}`,
          async () => {
            const paused = !project.flowPaused;
            await updateProject(id, { flowPaused: paused });
            await projects.refresh();
          },
        ),
        act(forProject(importAction, id), importTitle, () =>
          controller.navigate(`/projects/${encodeURIComponent(id)}/import`),
        ),
        act(usageAction, usageTitle, () => controller.navigate("/usage")),
        act(forProject(removeAction, id), removeTitle, (context) =>
          confirmRemoval(project, context),
        ),
      );
    }
    return () => remove.forEach((unregister) => unregister());
  }, [
    api,
    confirmRemoval,
    controller,
    project,
    projects,
    selectedId,
    settings,
    store,
    updateProject,
  ]);

  const saveField = useCallback<NonNullable<ProjectSection["saveField"]>>(
    async (name, value, editScope) => {
      if (name.startsWith("workspace:")) {
        const id = name.slice("workspace:".length);
        const current = membership.selected;
        if (typeof value !== "string" || !current?.projectIds.includes(id) || value === current.id)
          return;
        const sent = await workspaces.move(
          value,
          async () => {
            await api.update(id, { workspaceId: value, expectedWorkspaceId: current.id });
            return id;
          },
          operation,
          current.id,
        );
        if (!sent) throw new Error("登録か移動の保存中です。保存後にもう一度お試しください。");
        return;
      }
      const target = projectPatch(name, value);
      if (!target) return;
      const { id, patch } = target;
      if (selectedId !== null && selectedProjectId(projects.snapshot(), selectedId) !== id)
        throw new Error("プロジェクトが見つかりません");
      if (patch.model === undefined && patch.provider === undefined) {
        return updateProject(id, patch);
      }
      const saving = savingModelSettings.get(api) ?? new Set<string>();
      if (saving.has(id)) throw new Error("プロバイダーかモデルを保存しています");
      savingModelSettings.set(api, saving);
      saving.add(id);
      try {
        return await updateProject(id, patch, editScope);
      } finally {
        saving.delete(id);
      }
    },
    [api, projects, selectedId, updateProject, workspaces, operation, membership.selected],
  );

  const listingError = index.error?.message;
  const detailError =
    (data?.project === null ? data.missingMessage : undefined) ??
    (error instanceof Error ? error.message : undefined);
  const problem = detailError ?? (!index.data ? listingError : undefined);
  const waiting = !problem && !project && (!index.data || id !== undefined);
  return {
    globalFlow: settings
      ? [
          pair("settings.flow", "自動フロー", settings.flowPaused ? "停止中" : "動作中"),
          menu(
            flowAction,
            flowLabel(settings.flowPaused),
            "全プロジェクトに効く",
            !settings.flowPaused,
          ),
        ]
      : undefined,
    saves: options.saves,
    projectLines: project
      ? projectLines(
          project,
          {
            entries: modelError ? undefined : models?.models,
            confirmationFailed: data?.modelConfirmationFailed ?? false,
            editScope: modelEditScope,
            error: modelListError,
            refresh: () => void refreshModels().catch(() => undefined),
            canEdit: () =>
              !savingModelSettings.get(api)?.has(project.id) &&
              !options.saves?.savingModel(project.id),
            resume: (name, model) =>
              options.saves?.resume(name, details.applySaved, () => {
                if (model) void refreshProject(project.id);
              }),
          },
          membership,
          workspaces,
        )
      : waiting
        ? [{ kind: "skeleton", text: "プロジェクトを読み込み中" }]
        : [
            { kind: "note", text: problem ?? "プロジェクトはまだありません" },
            menu(registerAction, registerTitle),
          ],
    startAtProject: selectedId !== null && project !== undefined,
    saveField,
    waitingForProject: selectedId !== null && waiting,
    ...(missing
      ? {
          missingProject: {
            onHome: () => void controller.navigate("/"),
            onReload: () => {
              void projects.refresh();
              if (id) void refreshProject(id).catch(() => undefined);
            },
          },
        }
      : {}),
  };
}
