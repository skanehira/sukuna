import { useSyncExternalStore } from "react";
import { useSWRConfig } from "swr";
// oxlint-disable-next-line no-restricted-imports -- 外部システムとの同期: プロジェクトのキー操作を登録し、画面を離れたら解除する
import { useEffect } from "react";
import type { OverviewResponse } from "../../shared/inbox/schema";
import type { IssueState } from "../../shared/issue/state";
import type { BufferController } from "../buffer/controller";
import { Frame } from "../buffer/Frame";
import type { ColumnDef, LineInfo } from "../buffer/line";
import { ListingBuffer } from "../components/listing-buffer";
import { isWorktreeListOf } from "../components/worktree-window";
import { ConversationApiError } from "../lib/conversation/api";
import type { InboxStore } from "../lib/inbox-store";
import type { WorktreeSelection } from "../lib/worktree-location";
import { Skeleton } from "../shell/loading";
import { WindowError } from "../shell/ShellBoundary";
import { activityStatus, listingRow, withdrawnNotice, type RowActions } from "./inbox";

const sections: [IssueState, string][] = [
  ["stopped", "停止中"],
  ["design_review", "設計レビュー"],
  ["implementing", "実装中"],
  ["design", "設計待ち"],
  ["triage", "精査待ち"],
  ["ready", "実装待ち"],
  ["draft", "下書き"],
  ["done", "完了"],
  ["withdrawn", "取り下げ"],
];
const columns: ColumnDef[] = [
  {
    name: "project",
    widths: [28, 26, 5],
    heads: ["題名", "状況", "経過"],
    classes: ["", "text-muted text-[13px]", "text-muted text-[12px]"],
    align: ["left", "left", "right"],
  },
];
type Withdraw = RowActions["withdraw"];
type StartConversation = (
  projectId: string,
  worktree: boolean,
) => Promise<{ conversation: { id: string } }>;
function projectLines(data: OverviewResponse, now: number, store: InboxStore): LineInfo[] {
  const lines: LineInfo[] = [];
  for (const [state, label] of sections) {
    const section = data.issueSections.find((section) => section.state === state);
    if (!section || section.total === 0) continue;
    const closed = state === "done" || state === "withdrawn";
    const rows =
      closed && !store.isExpanded(data.project.id, state)
        ? section.rows.slice(0, 10)
        : section.rows;
    lines.push({ kind: "section", text: `${label}  ${section.total}` });
    lines.push(
      ...rows.map((row) =>
        listingRow(
          row.key,
          `#${row.number} ${row.title}`,
          activityStatus(row, now),
          row.lastActivityAt,
          row.unread,
          now,
          `/issues/${encodeURIComponent(row.id)}${state === "draft" ? "/edit" : row.activity ? "?tail=1" : ""}`,
        ),
      ),
    );
    if (section.total > rows.length)
      lines.push({
        kind: "menu",
        text: `ほか ${section.total - rows.length} 件を表示する`,
        id: `expand:${state}`,
        action: `project.expand.${state}`,
      });
  }
  if (data.conversations.length) {
    lines.push({ kind: "section", text: `会話  ${data.conversations.length}` });
    lines.push(
      ...data.conversations.map((row) =>
        listingRow(
          row.key,
          `会話: ${row.title || "(題名なし)"}`,
          activityStatus(row, now),
          row.lastActivityAt,
          row.unread,
          now,
          `/conversations/${encodeURIComponent(row.id)}${row.activity ? "?tail=1" : ""}`,
        ),
      ),
    );
  }
  if (!lines.length)
    lines.push({ kind: "note", text: "issue はまだありません。Space o で作ります。" });
  lines.push({
    kind: "menu",
    text: "会話を始める  プロジェクトのディレクトリで始める",
    id: "start",
    action: "project.conversation.start",
  });
  return lines;
}
export function ProjectPage({
  store,
  id,
  controller,
  withdraw,
  startConversation,
  openClosing,
  removeWorktree,
  worktreeSelection,
  onProjectShown,
}: {
  store: InboxStore;
  id: string;
  controller: BufferController;
  withdraw: Withdraw;
  startConversation: StartConversation;
  openClosing: RowActions["openClosing"];
  removeWorktree: (id: string) => Promise<unknown>;
  worktreeSelection: WorktreeSelection;
  onProjectShown?: (id: string) => void;
}) {
  const resource = store.overview(id);
  const state = useSyncExternalStore(resource.subscribe, resource.snapshot);
  const data = state.data;
  const { mutate } = useSWRConfig();
  useEffect(() => {
    if (data) onProjectShown?.(data.project.id);
    const rows =
      data?.issueSections.flatMap((section) =>
        section.rows.map((row) => ({
          ...row,
          closed: section.state === "done" || section.state === "withdrawn",
        })),
      ) ?? [];
    const current = () => rows.find((row) => row.key === controller.currentLine()?.id);
    const forget = (worktreeId: string) => {
      if (worktreeSelection.read(id) === worktreeId) worktreeSelection.write(id, null);
      void mutate(isWorktreeListOf(id));
    };
    const removeKept = async (worktree: { id: string; path: string }) => {
      try {
        await removeWorktree(worktree.id);
      } catch (error) {
        if (error instanceof ConversationApiError && error.status === 404) forget(worktree.id);
        await resource.refresh();
        throw error;
      }
      forget(worktree.id);
      controller.notify(`worktree ${worktree.path.split("/").at(-1)} を消しました`);
      await resource.refresh();
    };
    const removers = [
      ...["done", "withdrawn"].map((closedState) =>
        controller.actions.register({
          name: `project.expand.${closedState}`,
          label: "残りを表示する",
          group: "そのほか",
          where: "プロジェクト",
          views: ["project"],
          run: () => store.expandClosed(id, closedState),
        }),
      ),
      ...(data
        ? [
            controller.actions.register({
              name: "project.conversation.start",
              label: "会話を始める",
              group: "会話",
              where: "プロジェクト",
              views: ["project"],
              run: async () => {
                const { conversation } = await startConversation(data.project.id, false);
                await controller.navigate(`/conversations/${encodeURIComponent(conversation.id)}`);
                controller.notify(
                  `${data.project.name} で会話を始めました (プロジェクトのディレクトリ)`,
                );
              },
            }),
          ]
        : []),
      controller.actions.register({
        name: "item.edit",
        label: "issue を編集する",
        group: "そのほか",
        where: "プロジェクト",
        views: ["project"],
        run: () => {
          const row = current();
          if (row) return controller.navigate(`/issues/${encodeURIComponent(row.id)}/edit`);
        },
      }),
      controller.actions.register({
        name: "item.delete",
        label: "issue を取り下げる",
        group: "そのほか",
        where: "プロジェクト",
        views: ["project"],
        run: (context) => {
          const row = current();
          if (row?.closed) {
            const kept = row.keptWorktree;
            if (!kept) controller.notify(`#${row.number} に残した worktree はありません`);
            else
              controller.confirm(
                `#${row.number} に残した worktree ${kept.path} を消しますか?`,
                context,
                () => removeKept(kept),
              );
            return;
          }
          if (row) return controller.run(`project.withdraw.${row.id}`);
          const conversation = data?.conversations.find(
            (value) => value.key === controller.currentLine()?.id,
          );
          if (conversation)
            openClosing(conversation.id, conversation.title || "(題名なし)", context.window);
        },
      }),
      ...(data?.issueSections
        .filter((section) => section.state !== "done" && section.state !== "withdrawn")
        .flatMap((section) =>
          section.rows.map((row) =>
            controller.actions.register({
              name: `project.withdraw.${row.id}`,
              label: "issue を取り下げる",
              group: "そのほか",
              where: "プロジェクト",
              views: ["project"],
              confirm: `#${row.number} ${row.title} を取り下げて閉じますか?`,
              run: async () => {
                const result = await withdraw(row.id);
                controller.notify(withdrawnNotice(result.stoppedDependents));
                await store.reload();
              },
            }),
          ),
        ) ?? []),
    ];
    controller.setHints("project", [
      ["open", "開く"],
      ["item.edit", "編集"],
      ["item.delete", "締めくくる・取り下げる"],
    ]);
    return () => {
      removers.forEach((remove) => remove());
      controller.setHints("project", []);
    };
  }, [
    data,
    store,
    resource,
    id,
    controller,
    withdraw,
    startConversation,
    openClosing,
    removeWorktree,
    worktreeSelection,
    mutate,
    onProjectShown,
  ]);
  const missing = state.error?.code === "not_found";
  return (
    <Frame
      title={missing ? "見つかりません" : (data?.project.name ?? "プロジェクト")}
      side="table"
      active
      columns={columns}
    >
      {state.loading && !data ? (
        <Skeleton side="main" />
      ) : missing ? null : (
        <ListingBuffer
          side="table"
          viewName="project"
          posKey={`/projects/${id}:main:project`}
          lines={data ? projectLines(data, state.now, store) : []}
          columns={columns}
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
