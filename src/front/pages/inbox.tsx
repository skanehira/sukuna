import { useSyncExternalStore } from "react";
import { useSWRConfig } from "swr";
// oxlint-disable-next-line no-restricted-imports -- 外部システムとの同期: 一覧のカードの操作を画面の土台に登録し、画面を離れたら外す
import { useEffect } from "react";
import type { BufferController } from "../buffer/controller";
import { Frame } from "../buffer/Frame";
import { Board } from "../components/board/Board";
import { registerCardActions, type CardActions } from "../components/board/board-actions";
import { boardColumns } from "../components/board/inbox-board";
import type { MotionPreference, Schedule } from "../components/working-line";
import { isWorktreeListOf } from "../components/worktree-window";
import type { InboxStore } from "../lib/inbox-store";
import { projectColor } from "../lib/project-color";
import type { WorktreeSelection } from "../lib/worktree-location";
import { Skeleton } from "../shell/loading";
import { WindowError } from "../shell/ShellBoundary";

export type RowActions = Pick<CardActions, "closeConversation" | "withdraw">;
export type BoardPageOptions = {
  store: InboxStore;
  controller: BufferController;
  rows: RowActions;
  removeWorktree: CardActions["removeWorktree"];
  worktreeSelection: WorktreeSelection;
  motion: MotionPreference;
  schedule: Schedule;
};

export function worktreeForgetter(
  selection: WorktreeSelection,
  mutate: ReturnType<typeof useSWRConfig>["mutate"],
) {
  return (projectId: string, worktreeId: string) => {
    if (selection.read(projectId) === worktreeId) selection.write(projectId, null);
    void mutate(isWorktreeListOf(projectId));
  };
}

export function useProjectColors(store: InboxStore) {
  const projects = useSyncExternalStore(store.projects.subscribe, store.projects.snapshot);
  const order = projects.data?.projects.map((project) => project.id) ?? [];
  return (id: string) => projectColor(Math.max(0, order.indexOf(id)));
}

export function InboxPage({
  store,
  controller,
  rows,
  removeWorktree,
  worktreeSelection,
  motion,
  schedule,
}: BoardPageOptions) {
  const state = useSyncExternalStore(store.inbox.subscribe, store.inbox.snapshot);
  const projects = useSyncExternalStore(store.projects.subscribe, store.projects.snapshot);
  const colorOf = useProjectColors(store);
  const { mutate } = useSWRConfig();
  useEffect(
    () =>
      registerCardActions(controller, {
        view: "inbox",
        data: () => store.inbox.snapshot().data,
        actions: {
          ...rows,
          removeWorktree,
          forgetWorktree: worktreeForgetter(worktreeSelection, mutate),
        },
        refresh: () => store.inbox.refresh(),
        reload: store.reload,
        expand: () => store.expandClosed(),
      }),
    [controller, store, rows, removeWorktree, worktreeSelection, mutate],
  );
  const noProjects = projects.data?.projects.length === 0;
  const failure = state.error ?? projects.error;
  return (
    <Frame title="一覧" side="list" active>
      {state.loading && !state.data ? (
        <Skeleton side="main" />
      ) : (
        <Board
          label="一覧のボード"
          empty={
            noProjects ? (
              <div className="flex h-full flex-col items-center justify-center gap-4">
                <p className="font-bold text-ink">プロジェクトはまだありません</p>
                <button
                  className="rounded-md bg-accent px-4 py-2 text-sm font-bold text-white"
                  onClick={() => controller.options.workspace?.register()}
                >
                  プロジェクトを登録する
                </button>
              </div>
            ) : null
          }
          viewName="inbox"
          posKey="/:main:inbox"
          columns={
            state.data && !noProjects
              ? boardColumns(state.data, {
                  now: state.now,
                  showProject: true,
                  colorOf,
                  motion,
                  schedule,
                })
              : []
          }
        />
      )}
      {failure ? (
        <WindowError
          message={failure.message}
          onHome={() => {
            void controller.navigate("/");
          }}
          onReload={() => {
            void store.reload();
          }}
        />
      ) : null}
    </Frame>
  );
}
