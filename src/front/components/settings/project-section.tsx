import { useCallback, useRef, useSyncExternalStore } from "react";
// oxlint-disable-next-line no-restricted-imports -- バッファの操作と配信の購読を画面の表示期間に登録する
import { useEffect } from "react";
import useSWR, { useSWRConfig } from "swr";
import type { ModelInfo } from "../../../shared/provider";
import type { ProjectPatch, ProjectSettings } from "../../../shared/api/project";
import type { ServerMessage } from "../../../shared/ws";
import type { BufferController, BufferSnapshot } from "../../buffer/controller";
import type { ActionContext } from "../../buffer/keymap/registry";
import type { FieldValue, LineInfo } from "../../buffer/line";
import type { InboxStore } from "../../lib/inbox-store";
import {
  ProjectSettingsRequestError,
  type ProjectSettingsApi,
} from "../../lib/project-settings-api";
import type { SettingsStore } from "../../lib/settings-store";
import { createPathCompletion } from "./path-completion";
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
  api: ProjectSettingsApi;
  projects: InboxStore["projects"];
  subscribeApp?: (receive: (message?: ServerMessage) => void) => () => void;
  subscribeInbox: (receive: (message?: ServerMessage) => void) => () => void;
  projectForConversation?: (id: string) => string | undefined;
};

export type ProjectSection = {
  globalFlow: [LineInfo, LineInfo] | undefined;
  projectLines: LineInfo[];
  startAtProject: boolean;
  waitingForProject: boolean;
  missingProject?: { onHome: () => void; onReload: () => void };
  saveField?: (name: string, value: FieldValue) => Promise<void>;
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
  refresh(this: void): void;
  canEdit(this: void): boolean;
};

function fieldLines(project: ProjectSettings, models: ModelChoices): LineInfo[] {
  return projectSettings.flatMap((setting) => {
    const field = projectField(setting, project, models.entries);
    field.valueFromServer = true;
    if (setting.key === "model") {
      field.onOpen = models.refresh;
      field.editScope = project.provider;
    }
    if (setting.key === "model" || setting.key === "provider") field.canEdit = models.canEdit;
    const line: LineInfo = {
      kind: "field",
      id: `settings.project.${setting.key}`,
      colDef: "settings",
      text: field.label,
      field,
    };
    return setting.key === "name"
      ? [
          pair(
            "settings.project.flow",
            "このプロジェクトの自動フロー",
            project.flowPaused ? "停止中" : "動作中",
          ),
          line,
        ]
      : setting.key === "model" && models.error
        ? [line, { kind: "note", text: models.error }]
        : [line];
  });
}

function projectLines(project: ProjectSettings, models: ModelChoices): LineInfo[] {
  return [
    { kind: "heading", id: "settings.project", text: `プロジェクト ${project.name}` },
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
  await store.refresh();
}

function selectedProjectId(
  index: ReturnType<InboxStore["projects"]["snapshot"]>,
  requestedId: string | null,
): string | undefined {
  const listed = index.data?.projects;
  if (requestedId === null) return listed?.[0]?.id;
  if (!listed || index.error || listed.some((item) => item.id === requestedId)) return requestedId;
}

const projectKey = (id: string) => ["project-settings", id] as const;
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

export function useProjectSection(
  options: ProjectSectionOptions,
  controller: BufferController,
  store: SettingsStore,
  selectedId: string | null,
): ProjectSection {
  const { api, projects, subscribeApp, subscribeInbox } = options;
  const settings = useSyncExternalStore(store.subscribe, store.snapshot);
  const index = useSyncExternalStore(projects.subscribe, projects.snapshot);
  const id = selectedProjectId(index, selectedId);
  const { mutate: updateCache } = useSWRConfig();
  const refreshProject = useCallback((id: string) => updateCache(projectKey(id)), [updateCache]);
  const updateProject = useCallback(
    async (id: string, patch: ProjectPatch) => {
      await api.update(id, patch);
      await refreshProject(id);
    },
    [api, refreshProject],
  );
  const { data, error } = useSWR(
    id ? projectKey(id) : null,
    ([, projectId]) => api.get(projectId),
    {
      dedupingInterval: 0,
      revalidateOnMount: true,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false,
    },
  );

  const detailMissing = error instanceof ProjectSettingsRequestError && error.status === 404;
  const missing = selectedId !== null && (!id || detailMissing);
  const project = detailMissing || missing ? undefined : data;
  const provider = project?.provider;
  const {
    data: models,
    error: modelError,
    mutate: refreshModels,
  } = useSWR(
    provider ? (["provider-models", provider] as const) : null,
    ([, selectedProvider]) => api.models(selectedProvider),
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      shouldRetryOnError: false,
    },
  );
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
        void refreshProject(id).catch(() => undefined);
    });
    const stopApp = subscribeApp?.((message) => {
      if (message?.type === "settings_changed") void refreshProject(id).catch(() => undefined);
    });
    return () => {
      stopInbox();
      stopApp?.();
    };
  }, [id, refreshProject, subscribeApp, subscribeInbox]);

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
    const opening = controller.screenOpening();
    const remove = [
      act(flowAction, flowLabel(settings.flowPaused), () =>
        setGlobalFlowPaused(api, store, !settings.flowPaused),
      ),
      act(registerAction, registerTitle, () =>
        controller.openPrompt({
          label: "プロジェクトのパス",
          target: "Git リポジトリ",
          verb: "登録する",
          singleLine: true,
          completion: createPathCompletion(api.pathCandidates),
          async submit(path) {
            const promptId = controller.snapshot().promptId;
            const result = await api.register(path);
            if (result.notes.length) controller.notify(result.notes.join(" / "));
            await projects.refresh();
            const current = controller.snapshot();
            if (
              controller.screenOpening() === opening &&
              current.prompt &&
              current.promptId === promptId &&
              controller.promptText() === path
            )
              await controller.navigate(projectSettingsUrl(result.project.id));
          },
          close() {},
        }),
      ),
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

  const saveField = useCallback(
    async (name: string, value: FieldValue) => {
      const target = projectPatch(name, value);
      if (!target) return;
      const { id, patch } = target;
      if (selectedId !== null && selectedProjectId(projects.snapshot(), selectedId) !== id)
        throw new Error("プロジェクトが見つかりません");
      if (patch.model === undefined && patch.provider === undefined) {
        await updateProject(id, patch);
        return;
      }
      const saving = savingModelSettings.get(api) ?? new Set<string>();
      if (saving.has(id)) throw new Error("プロバイダーかモデルを保存しています");
      savingModelSettings.set(api, saving);
      saving.add(id);
      try {
        await updateProject(id, patch);
      } finally {
        saving.delete(id);
      }
    },
    [api, projects, selectedId, updateProject],
  );

  const listingError = index.error?.message;
  const detailError = error instanceof Error ? error.message : undefined;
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
    projectLines: project
      ? projectLines(project, {
          entries: modelError ? undefined : models?.models,
          ...(project.provider === "codex" && modelError instanceof Error
            ? {
                error: modelError.message.startsWith("Codex のモデルの一覧を読めませんでした:")
                  ? modelError.message
                  : `Codex のモデルの一覧を読めませんでした: ${modelError.message}`,
              }
            : {}),
          refresh: () => void refreshModels().catch(() => undefined),
          canEdit: () => !savingModelSettings.get(api)?.has(project.id),
        })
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
