import { stageLabels } from "../pages/issue/issue-head-lines";
import { SWRConfig } from "swr";
import type { ReadyScreen, ScreenContent } from "../App";
import type { BufferController } from "../buffer/controller";
import {
  projectSettingsUrl,
  setGlobalFlowPaused,
  useProjectSection,
  useProjectSelection,
  type ProjectSectionOptions,
} from "../components/settings/project-section";
import { HelpPage } from "../pages/help";
import { KeymapSettings } from "../components/settings/KeymapSettings";
import { openKeymapAction, resetKeymapAction, SettingsPage } from "../pages/settings";
import { parseRoute, routeUrl, type Route } from "./routes";
import type { SettingsStore } from "./settings-store";

async function openSettings(
  controller: BufferController,
  options: ProjectSectionOptions,
  name: string | undefined,
) {
  const opening = controller.screenOpening();
  const route = parseRoute(controller.options.url ?? "/");
  await options.projects.load();
  if (controller.screenOpening() !== opening) return;
  const { data, error } = options.projects.snapshot();
  if (name && error) throw new Error(error.message);
  const listed = data?.projects ?? [];
  const projectId =
    route.kind === "settings"
      ? new URLSearchParams(route.query).get("project")
      : route.kind === "project"
        ? route.id
        : route.kind === "conversation" && route.id
          ? options.projectForConversation?.(route.id)
          : undefined;
  let matched = name
    ? listed.find((project) => project.name === name)
    : listed.find(
        (project) =>
          project.id === projectId ||
          (route.kind === "conversation" &&
            project.conversations.some((item) => item.id === route.id)) ||
          (route.kind === "issue" && project.issues.some((item) => item.id === route.id)),
      );
  if (name && !matched) throw new Error(`${name} が見つかりません`);
  if (!matched && route.kind === "issue" && route.id) {
    const issueProject = await options.api.issueProject(route.id).catch(() => undefined);
    if (controller.screenOpening() !== opening) return;
    matched = listed.find((project) => project.id === issueProject);
  }
  await controller.navigate(matched ? projectSettingsUrl(matched.id) : "/settings");
}

export function registerSettingsCommands(
  controller: BufferController,
  projects?: ProjectSectionOptions,
  settings?: SettingsStore,
): () => void {
  const issue = {
    group: "そのほか" as const,
    where: "issue",
    views: ["issue", "conversation", "issue-design", "issue-diff"],
  };
  const remove = [
    controller.actions.declareHelp([
      {
        name: "board.expand",
        label: "完了したカードをさらに表示する",
        group: "そのほか",
        where: "一覧とプロジェクトのボード",
        views: ["inbox", "project"],
      },
      { ...issue, name: "view.next", label: "次の表示", group: "開く・戻る" },
      { ...issue, name: "issue.edit", label: "編集の画面を開く" },
      { ...issue, name: "issue.diff", label: "差分の表示を開く" },
      { ...issue, name: "issue.reopen", label: "この issue を再開する" },
      ...Object.entries(stageLabels).map(([kind, label]) => ({
        ...issue,
        name: `issue.conversation.${kind}`,
        label: `${label}の会話`,
      })),
      {
        name: "design.approve",
        label: "承認して実装へ進める",
        where: "設計",
        views: ["issue-design"],
        group: "そのほか",
      },
      {
        name: "design.reject",
        label: "指摘を書いて差し戻す",
        where: "設計",
        views: ["issue-design"],
        group: "そのほか",
      },
      {
        name: "issue.confirm",
        label: "確定する",
        where: "issue の作成・編集",
        views: ["issue-form"],
        group: "そのほか",
      },
      {
        name: "issue.save-draft",
        label: "下書きとして保存する",
        where: "issue の作成・編集",
        views: ["issue-form"],
        group: "そのほか",
      },
      {
        name: "project.conversation.start",
        label: "会話を始める",
        where: "プロジェクト",
        views: ["project"],
        group: "開く・戻る",
      },
      {
        name: "lifecycle.open-thread",
        label: "元の会話とスレッドを開く",
        where: "会話とスレッドの一覧",
        views: ["conversation-list"],
        group: "開く・戻る",
      },
      {
        name: "stock.publish",
        label: "PR のレビューコメントを GitHub に投稿する",
        where: "ストックの一覧",
        views: ["stock-list"],
        range: true,
        group: "質問と指示",
      },
      {
        name: "settings.flow.toggle",
        label: "自動フローを一時停止・再開する",
        where: "設定",
        views: ["settings"],
        group: "そのほか",
      },
      {
        name: "settings.project.register",
        label: "プロジェクトを登録する",
        where: "設定",
        views: ["settings"],
        group: "そのほか",
      },
      {
        name: "settings.project.usage",
        label: "利用量を見る",
        where: "設定",
        views: ["settings"],
        group: "そのほか",
      },
    ]),
    controller.commands.register({
      name: "h",
      label: "ヘルプ",
      run: () => controller.navigate("/help"),
    }),
    controller.commands.register({
      name: "help",
      label: "ヘルプ",
      run: () => controller.navigate("/help"),
    }),
    controller.commands.register({
      name: "set",
      label: "設定",
      run: (args) => {
        if (args.length > 1) throw new Error("使い方: :set <プロジェクト>");
        return projects
          ? openSettings(controller, projects, args[0])
          : controller.navigate("/settings");
      },
    }),
    controller.actions.register({
      name: openKeymapAction,
      label: "キーの割り当てを開く",
      group: "そのほか",
      where: "設定",
      views: ["settings"],
      run: () => {
        const query = new URLSearchParams(parseRoute(controller.options.url ?? "/settings").query);
        query.set("section", "keymap");
        return controller.navigate(routeUrl({ kind: "settings", query: query.toString() }));
      },
    }),
    controller.actions.register({
      name: resetKeymapAction,
      label: "キーの割り当てを既定に戻す",
      group: "そのほか",
      where: "設定",
      views: ["settings"],
      run: (context) => controller.confirmKeymapReset(context),
    }),
  ];
  if (projects && settings) {
    remove.push(
      ...(
        [
          ["pause", true, "自動フローを一時停止する"],
          ["flow-resume", false, "自動フローを再開する"],
        ] as const
      ).map(([name, paused, label]) =>
        controller.commands.register({
          name,
          label,
          run: () => setGlobalFlowPaused(projects.api, settings, paused),
        }),
      ),
    );
  }
  return () => remove.forEach((unregister) => unregister());
}

type ProjectSettingsScreenProps = {
  controller: BufferController;
  store: SettingsStore;
  formatTime: (at: number) => string;
  projects: ProjectSectionOptions;
  selectedProject: string | null;
};

const settingsVisit = {
  provider: () => new Map(),
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  shouldRetryOnError: false,
};

function SettingsWithProjectSection(props: ProjectSettingsScreenProps) {
  const selection = useProjectSelection(props.projects, props.selectedProject);
  return (
    <SWRConfig value={settingsVisit}>
      <ProjectSettingsScreen {...props} selection={selection} />
    </SWRConfig>
  );
}

function ProjectSettingsScreen({
  controller,
  store,
  formatTime,
  projects,
  selectedProject,
  selection,
}: ProjectSettingsScreenProps & { selection: ReturnType<typeof useProjectSelection> }) {
  const section = useProjectSection(projects, controller, store, selectedProject, selection);
  return <SettingsPage store={store} formatTime={formatTime} projectSection={section} />;
}

export function loadSettingsScreen(
  route: Route,
  controller: BufferController,
  store: SettingsStore,
  formatTime: (at: number) => string,
  projects?: ProjectSectionOptions,
): Promise<ScreenContent> | undefined {
  if (route.kind === "help")
    return Promise.resolve({
      kind: "ready",
      title: "ヘルプ",
      fullWindow: true,
      content: <HelpPage controller={controller} />,
    });
  if (route.kind === "settings") {
    const query = new URLSearchParams(route.query);
    const keymap = query.get("section") === "keymap";
    const back = () => {
      query.delete("section");
      const url = routeUrl({ kind: "settings", query: query.toString() });
      controller.positions.setPosition(`${url}:main:settings`, {
        id: openKeymapAction,
        line: 0,
        column: 0,
        topLine: 0,
      });
      return controller.navigate(url);
    };
    const screen: ReadyScreen = {
      kind: "ready",
      title: "設定",
      fullWindow: true,
      content: keymap ? (
        <KeymapSettings controller={controller} store={store} back={back} />
      ) : projects ? (
        <SettingsWithProjectSection
          controller={controller}
          store={store}
          formatTime={formatTime}
          projects={projects}
          selectedProject={query.get("project")}
        />
      ) : (
        <SettingsPage store={store} formatTime={formatTime} />
      ),
    };
    return store.open().then(
      () => screen,
      (error: unknown) => {
        const revision = store.readRevision();
        return {
          kind: "error",
          error: {
            code: "network_error",
            message: error instanceof Error ? error.message : "設定を読み込めませんでした。",
          },
          cached: store.snapshot() ? screen : undefined,
          recovery: {
            subscribe: store.subscribe,
            snapshot: () => (store.readRevision() === revision ? undefined : screen),
          },
        };
      },
    );
  }
}
