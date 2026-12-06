import { useSyncExternalStore } from "react";
import { useSWRConfig } from "swr";
// oxlint-disable-next-line no-restricted-imports -- 外部システムとの同期: プロジェクトのカードの操作を画面の土台に登録し、画面を離れたら外す
import { useEffect } from "react";
import { Frame } from "../buffer/Frame";
import { Board } from "../components/board/Board";
import { registerCardActions } from "../components/board/board-actions";
import { actionItem, boardColumns } from "../components/board/inbox-board";
import type { StartProject } from "../lib/conversation/start-modal";
import type { InboxStore } from "../lib/inbox-store";
import type { Route } from "../lib/routes";
import { Skeleton } from "../shell/loading";
import { WindowError } from "../shell/ShellBoundary";
import { useProjectColors, worktreeForgetter, type BoardPageOptions } from "./inbox";

type StartConversation = (
  projectId: string,
  worktree: boolean,
) => Promise<{ conversation: { id: string } }>;
const startCard = actionItem("start", "＋ 会話を始める", "project.conversation.start");

export function shownProject(store: InboxStore, route: Route): StartProject | null {
  if (route.kind !== "project" || !route.id || route.view) return null;
  const project = store.projects.snapshot().data?.projects.find((value) => value.id === route.id);
  return project ? { id: project.id, name: project.name } : null;
}

export function ProjectPage({
  store,
  id,
  controller,
  rows,
  startConversation,
  removeWorktree,
  worktreeSelection,
  motion,
  schedule,
  onProjectShown,
}: BoardPageOptions & {
  id: string;
  startConversation: StartConversation;
  onProjectShown?: (id: string) => void;
}) {
  const resource = store.board(id);
  const state = useSyncExternalStore(resource.subscribe, resource.snapshot);
  const projects = useSyncExternalStore(store.projects.subscribe, store.projects.snapshot);
  const project = projects.data?.projects.find((value) => value.id === id);
  const colorOf = useProjectColors(store);
  const { mutate } = useSWRConfig();
  const loaded = state.data !== null;
  const name = project?.name;
  useEffect(() => {
    if (loaded) onProjectShown?.(id);
    const removers = [
      registerCardActions(controller, {
        view: "project",
        data: () => resource.snapshot().data,
        actions: {
          ...rows,
          removeWorktree,
          forgetWorktree: worktreeForgetter(worktreeSelection, mutate),
        },
        refresh: () => resource.refresh(),
        reload: store.reload,
        expand: () => store.expandClosed(id),
      }),
      controller.actions.register({
        name: "project.conversation.start",
        label: "会話を始める",
        group: "会話",
        where: "プロジェクト",
        views: ["project"],
        run: async () => {
          const { conversation } = await startConversation(id, false);
          await controller.navigate(`/conversations/${encodeURIComponent(conversation.id)}`);
          controller.notify(`${name ?? ""} で会話を始めました (プロジェクトのディレクトリ)`);
        },
      }),
    ];
    return () => removers.forEach((remove) => remove());
  }, [
    controller,
    store,
    resource,
    id,
    name,
    rows,
    startConversation,
    removeWorktree,
    worktreeSelection,
    mutate,
    loaded,
    onProjectShown,
  ]);
  const missing = state.error?.code === "not_found";
  return (
    <Frame title={missing ? "見つかりません" : (name ?? "プロジェクト")} side="table" active>
      {state.loading && !state.data ? (
        <Skeleton side="main" />
      ) : missing ? null : (
        <Board
          label={`${name ?? "プロジェクト"}のボード`}
          viewName="project"
          posKey={`/projects/${id}:main:project`}
          columns={
            state.data
              ? boardColumns(
                  state.data,
                  { now: state.now, showProject: false, colorOf, motion, schedule },
                  { start: startCard },
                )
              : []
          }
        />
      )}
      {state.error ? (
        <WindowError
          message={state.error.message}
          onHome={() => {
            void controller.navigate("/");
          }}
          onReload={() => {
            void resource.load();
          }}
        />
      ) : null}
    </Frame>
  );
}
