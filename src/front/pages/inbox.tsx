import { useSyncExternalStore } from "react";
import { formatStageElapsed } from "../../shared/activity/stage";
import { formatElapsed } from "../../shared/inbox/elapsed";
import { compareInboxRows } from "../../shared/inbox/order";
import { sectionNames, type InboxResponse, type InboxRow } from "../../shared/inbox/schema";
import type { BufferController } from "../buffer/controller";
import type { ActionContext } from "../buffer/keymap/registry";
import { Frame } from "../buffer/Frame";
import type { ColumnDef, LineInfo } from "../buffer/line";
import { ListingBuffer } from "../components/listing-buffer";
import type { InboxStore } from "../lib/inbox-store";
import { Skeleton } from "../shell/loading";
import { WindowError } from "../shell/ShellBoundary";

export type RowActions = {
  openClosing(id: string, title: string, origin: string): void;
  withdraw(id: string): Promise<{ stoppedDependents: number[] }>;
};
const sectionLabels = { decision: "判断待ち", instruction: "指示待ち", working: "作業中" };
const columns: ColumnDef[] = [
  {
    name: "inbox",
    widths: [22, 22, 8, 5],
    heads: ["題名", "状況", "プロジェクト", "経過"],
    classes: ["", "text-muted text-[13px]", "text-muted text-[13px]", "text-muted text-[12px]"],
    align: ["left", "left", "left", "right"],
  },
];
export function activityStatus(row: Pick<InboxRow, "activity" | "status">, now: number) {
  const activity = row.activity;
  return activity
    ? `${activity.stageLabel} ${formatStageElapsed(activity.stageStartedAt, { now: () => now })} · ${activity.lastAction}`
    : row.status;
}
export function listingRow(
  key: string,
  title: string,
  status: string,
  lastActivityAt: number,
  unread: boolean,
  now: number,
  url: string,
  project?: string,
): LineInfo {
  const cols = [
    title,
    status,
    ...(project === undefined ? [] : [project]),
    formatElapsed(lastActivityAt, { now: () => now }),
  ];
  return {
    kind: "row",
    id: key,
    text: cols.join("  "),
    cols,
    colDef: project === undefined ? "project" : "inbox",
    target: { url },
    ...(unread ? { mark: "●", strong: true } : {}),
  };
}
function inboxLines(data: InboxResponse, now: number): LineInfo[] {
  return sectionNames.flatMap((name) => {
    const rows = (data.sections.find((section) => section.name === name)?.rows ?? []).toSorted(
      compareInboxRows,
    );
    return [
      { kind: "section" as const, text: `${sectionLabels[name]}  ${rows.length}` },
      ...(rows.length
        ? rows.map((row) =>
            listingRow(
              row.key,
              row.title,
              activityStatus(row, now),
              row.lastActivityAt,
              row.unread,
              now,
              `/${row.kind === "issue" ? "issues" : "conversations"}/${encodeURIComponent(row.id)}${name === "working" ? "?tail=1" : ""}`,
              row.project.name,
            ),
          )
        : [{ kind: "note" as const, text: `${sectionLabels[name]}はありません` }]),
    ];
  });
}
export function InboxPage({
  store,
  controller,
}: {
  store: InboxStore;
  controller: BufferController;
}) {
  const state = useSyncExternalStore(store.inbox.subscribe, store.inbox.snapshot);
  const projects = useSyncExternalStore(store.projects.subscribe, store.projects.snapshot);
  const noProjects = projects.data?.projects.length === 0;
  const lines: LineInfo[] = noProjects
    ? [{ kind: "note", text: "プロジェクトがありません。:set からプロジェクトを登録します。" }]
    : state.data
      ? inboxLines(state.data, state.now)
      : [];
  const failure = state.error ?? projects.error;
  const status = state.data
    ? sectionNames
        .map(
          (name) =>
            `${sectionLabels[name]} ${state.data!.sections.find((section) => section.name === name)?.rows.length ?? 0}`,
        )
        .join("|")
    : "";
  return (
    <Frame title="一覧" side="list" active columns={columns}>
      {state.loading && !state.data ? (
        <Skeleton side="main" />
      ) : (
        <ListingBuffer
          lines={lines}
          columns={columns}
          side="list"
          viewName="inbox"
          posKey="/:main:inbox"
          controller={controller}
          status={status}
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
export function withdrawnNotice(stoppedDependents: number[]) {
  return `issue を取り下げて閉じました${stoppedDependents.length ? `。依存する ${stoppedDependents.map((number) => `#${number}`).join("、")} を停止中にしました` : ""}`;
}
export function confirmWithdraw(
  controller: BufferController,
  store: InboxStore,
  rows: RowActions,
  context: ActionContext,
  issue: { id: string; label: string },
) {
  controller.confirm(`${issue.label} を取り下げて閉じますか?`, context, async () => {
    const result = await rows.withdraw(issue.id);
    controller.notify(withdrawnNotice(result.stoppedDependents));
    await store.reload();
  });
}
export function registerInboxActions(
  controller: BufferController,
  store: InboxStore,
  rows: RowActions,
) {
  controller.setHints("inbox", [
    ["open", "開く"],
    ["item.delete", "締めくくる・取り下げる"],
  ]);
  const remove = controller.registerActionInterceptor("item.delete", {
    views: ["inbox"],
    run(context) {
      const key = controller.windowLines(context.window)[context.line]?.id;
      const row = store.inbox
        .snapshot()
        .data?.sections.flatMap((section) => section.rows)
        .find((value) => value.key === key);
      if (row?.kind === "conversation")
        rows.openClosing(row.id, row.title.replace(/^会話: /, ""), context.window);
      else if (row?.issue?.state === "done" || row?.issue?.state === "withdrawn")
        controller.notify(
          `#${row.issue.number} は閉じています。スレッドに答えるか、スレッドを終えると一覧から外れます`,
        );
      else if (row)
        confirmWithdraw(controller, store, rows, context, { id: row.id, label: row.title });
      return true;
    },
  });
  return () => {
    remove();
    controller.setHints("inbox", []);
  };
}
