import { useContext, useSyncExternalStore, type ReactNode } from "react";
import type { CardSign, ProjectsResponse } from "../../shared/inbox/schema";
import { BufferControllerContext, type BufferController } from "../buffer/controller";
import { Frame } from "../buffer/Frame";
import type { LineInfo, PartMarker } from "../buffer/line";
import { ConversationApiError } from "../lib/conversation/api";
import type { InboxStore } from "../lib/inbox-store";
import { projectColor } from "../lib/project-color";
import { routeUrl, type Route } from "../lib/routes";
import type { RowActions } from "../pages/inbox";
import { closedIssueNotice, confirmWithdraw } from "./board/board-actions";
import { signWords } from "./board/inbox-board";
import { ListingBuffer } from "./listing-buffer";
import { WorkingMark, type MotionPreference, type Schedule } from "./working-line";

const treeSigns: Record<CardSign, { mark: string; tone: string }> = {
  decision: { mark: "?", tone: "text-wait" },
  instruction: { mark: "›", tone: "text-accent" },
  working: { mark: "✻", tone: "text-doing" },
  waiting: { mark: "○", tone: "text-muted" },
  done: { mark: "✓", tone: "text-done" },
  withdrawn: { mark: "✕", tone: "text-muted" },
  draft: { mark: "~", tone: "text-muted" },
};
const counted = [
  ["decision", "判断待ち"],
  ["instruction", "指示待ち"],
  ["working", "作業中"],
] as const;

type TreeMotion = { motion: MotionPreference; schedule: Schedule };

function Sign({ sign, marked, motion }: { sign: CardSign; marked: ReactNode; motion: TreeMotion }) {
  const still = useSyncExternalStore(motion.motion.subscribe, motion.motion.snapshot);
  const spinning = sign === "working" && typeof marked === "string";
  return (
    <span
      role="img"
      aria-label={signWords[sign]}
      className={`mr-1.5 inline-block w-[1em] text-center font-mono font-bold ${treeSigns[sign].tone}`}
    >
      {spinning ? <WorkingMark still={still} schedule={motion.schedule} /> : marked}
    </span>
  );
}

type TerminalTarget = {
  projectId: string | null;
  projectName: string | null;
  worktreeId: string | null;
};
export type TreeTerminalActions = {
  open(target: TerminalTarget, beforeShow: () => void): Promise<void>;
  end(id: string): Promise<void>;
};

async function reloadWhenMissing(store: InboxStore, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    if (error instanceof ConversationApiError && error.status === 404) await store.reload();
    throw error;
  }
}

function joined(parts: string[]): { text: string; at: number[] } {
  const at: number[] = [];
  let text = "";
  for (const part of parts) {
    at.push(text.length);
    text += part;
  }
  return { text, at };
}

function Heading({ label, right }: { label: ReactNode; right: ReactNode }) {
  return (
    <span className="flex items-center gap-2 text-[13px] font-bold text-ink">
      <span data-clip="" className="min-w-0 flex-1 overflow-hidden text-ellipsis">
        {label}
      </span>
      <span className="flex flex-none gap-[7px] font-mono text-[11.5px] leading-none font-bold">
        {right}
      </span>
    </span>
  );
}

function treeLines(
  data: ProjectsResponse | null,
  route: Route,
  openTerminal: (target: TerminalTarget) => void,
  motion: TreeMotion,
  register?: () => void,
): LineInfo[] {
  const current = routeUrl({ kind: route.kind, id: route.id });
  const row = (
    id: string,
    title: string,
    url: string,
    state?: { sign: CardSign; unread: boolean; project?: string },
  ): LineInfo => {
    const sign = state ? treeSigns[state.sign].mark : "";
    const project = state?.project ?? "";
    const { text, at } = joined(["  ", sign, sign ? " " : "", title, project ? "  " : "", project]);
    return {
      kind: "tree",
      id,
      text,
      target: { url },
      node: (mark) => (
        <span className="flex items-center gap-2 pl-3.5">
          <span data-clip="" className="min-w-0 flex-1 overflow-hidden text-ellipsis">
            {state ? <Sign sign={state.sign} marked={mark(sign, at[1]!)} motion={motion} /> : null}
            {mark(title, at[3]!)}
          </span>
          {project ? (
            <span className="flex-none text-[11px] leading-none font-normal text-muted">
              {mark(project, at[5]!)}
            </span>
          ) : null}
        </span>
      ),
      ...(url === current ? { current: true as const } : {}),
      ...(state?.unread ? { strong: true } : {}),
    };
  };
  const urgent = data?.urgent ?? [];
  const urgentHeading = joined(["要対応", "  ", String(urgent.length)]);
  const none = joined(["  ", "要対応はありません"]);
  return [
    {
      kind: "tree",
      id: "home",
      text: "一覧",
      target: { url: "/" },
      ...("/" === current ? { current: true as const } : {}),
    },
    {
      kind: "heading",
      id: "urgent",
      text: urgentHeading.text,
      node: (mark) => (
        <Heading
          label={mark("要対応", urgentHeading.at[0]!)}
          right={
            <span className="text-wait">{mark(String(urgent.length), urgentHeading.at[2]!)}</span>
          }
        />
      ),
    },
    ...(urgent.length
      ? urgent.map((value) =>
          row(
            `urgent:${value.key}`,
            value.title,
            `/${value.kind === "issue" ? "issues" : "conversations"}/${encodeURIComponent(value.id)}`,
            { sign: value.sign, unread: value.unread, project: value.project.name },
          ),
        )
      : [
          {
            kind: "note" as const,
            text: none.text,
            node: (mark: PartMarker) => (
              <span className="pl-3.5">{mark("要対応はありません", none.at[1]!)}</span>
            ),
          },
        ]),
    ...(data?.projects.flatMap((project, order) => {
      const name = `${project.name}${project.flowPaused ? " (自動フロー停止中)" : ""}`;
      const url = `/projects/${encodeURIComponent(project.id)}`;
      const counts = counted.filter(([sign]) => project.counts[sign] > 0);
      const heading = joined([
        name,
        ...counts.flatMap(([sign]) => ["  ", treeSigns[sign].mark, String(project.counts[sign])]),
      ]);
      return [
        {
          kind: "heading" as const,
          id: `project:${project.id}`,
          text: heading.text,
          target: { url },
          markNode: (
            <span
              aria-hidden="true"
              className="inline-block h-2 w-2 rounded-[2px] align-[-1px]"
              style={{ background: projectColor(order) }}
            />
          ),
          node: (mark: PartMarker) => (
            <Heading
              label={mark(name, heading.at[0]!)}
              right={counts.map(([sign, word], i) => (
                <span
                  key={sign}
                  className={treeSigns[sign].tone}
                  title={`${word} ${project.counts[sign]} 件`}
                >
                  {mark(treeSigns[sign].mark, heading.at[2 + i * 3]!)}
                  {mark(String(project.counts[sign]), heading.at[3 + i * 3]!)}
                </span>
              ))}
            />
          ),
          ...(url === current ? { current: true as const } : {}),
        },
        ...project.conversations.map((conversation) =>
          row(
            `conversation:${conversation.id}`,
            `会話: ${conversation.title || "(題名なし)"}`,
            `/conversations/${encodeURIComponent(conversation.id)}`,
            conversation,
          ),
        ),
        ...project.issues.map((issue) =>
          row(
            `issue:${issue.id}`,
            `#${issue.number} ${issue.title}`,
            `/issues/${encodeURIComponent(issue.id)}`,
            issue,
          ),
        ),
        ...project.terminals.map((terminal) =>
          terminalRow(terminal, routeUrl({ kind: "terminal", id: terminal.id }) === current, () =>
            openTerminal({
              projectId: project.id,
              projectName: project.name,
              worktreeId: terminal.worktreeId,
            }),
          ),
        ),
      ];
    }) ?? []),
    ...(data?.homeTerminals.length
      ? [
          {
            kind: "heading" as const,
            id: "home-terminals",
            text: "ホーム",
            node: (mark: PartMarker) => <Heading label={mark("ホーム", 0)} right={null} />,
          },
          ...data.homeTerminals.map((terminal) =>
            terminalRow(terminal, routeUrl({ kind: "terminal", id: terminal.id }) === current, () =>
              openTerminal({ projectId: null, projectName: null, worktreeId: null }),
            ),
          ),
        ]
      : []),
    ...(register
      ? [
          {
            kind: "tree" as const,
            id: "register",
            text: "プロジェクトを登録する",
            open: register,
            node: (mark: PartMarker) => (
              <span className="font-bold text-accent">
                <span aria-hidden="true">＋ </span>
                {mark("プロジェクトを登録する", 0)}
              </span>
            ),
          },
        ]
      : []),
    { kind: "heading", text: "アプリ" },
    row("settings", "設定", "/settings"),
    row("help", "ヘルプ", "/help"),
  ];
}
function terminalRow(
  terminal: ProjectsResponse["homeTerminals"][number],
  current: boolean,
  open: () => void | Promise<void>,
): LineInfo {
  const title = `ターミナル: ${terminal.name}`;
  const { text, at } = joined(["  ", "$", " ", title]);
  return {
    kind: "tree",
    id: `terminal:${terminal.id}`,
    text,
    open,
    node: (mark) => (
      <span className="flex items-center gap-2 pl-3.5">
        <span data-clip="" className="min-w-0 flex-1 overflow-hidden text-ellipsis">
          <span className="mr-1.5 inline-block w-[1em] text-center font-mono font-bold text-muted">
            {mark("$", at[1]!)}
          </span>
          {mark(title, at[3]!)}
        </span>
      </span>
    ),
    ...(current ? { current: true as const } : {}),
  };
}

export function Tree({
  store,
  route,
  terminals,
  motion,
  schedule,
}: {
  store: InboxStore;
  route: Route;
  terminals: Pick<TreeTerminalActions, "open">;
} & TreeMotion) {
  const state = useSyncExternalStore(store.projects.subscribe, store.projects.snapshot);
  const controller = useContext(BufferControllerContext);
  const openTerminal = (target: TerminalTarget) => {
    const line = controller?.windowPosition("tree")?.line ?? 0;
    return reloadWhenMissing(store, () =>
      terminals.open(target, () => controller?.pushJump("tree", line)),
    );
  };
  return (
    <Frame title="sukuna" side="tree">
      <ListingBuffer
        ready={state.data !== null}
        side="tree"
        viewName="tree"
        posKey="tree"
        lines={treeLines(
          state.data,
          route,
          openTerminal,
          { motion, schedule },
          controller?.options.workspace?.register,
        )}
      />
      {state.error ? (
        <div role="alert" className="px-3 py-2 text-xs text-wait">
          {state.error.message}
        </div>
      ) : null}
    </Frame>
  );
}
export function registerInboxNavigation(controller: BufferController, store: InboxStore) {
  const home = () => controller.navigate("/");
  const removers = [
    controller.actions.register({
      name: "home",
      label: "一覧",
      group: "開く・戻る",
      where: "どこでも",
      run: home,
    }),
    ...["home", "ls"].map((name) =>
      controller.commands.register({ name, label: "一覧", run: home }),
    ),
    controller.commands.register({
      name: "project",
      label: "プロジェクトを開く",
      run: async (args) => {
        const prefix = args.join(" ");
        if (!prefix) {
          controller.notify("使い方: :project <名前>", "error");
          return;
        }
        await store.projects.load();
        const state = store.projects.snapshot();
        if (state.error) {
          controller.notify(state.error.message, "error");
          return;
        }
        const matches =
          state.data?.projects.filter((project) => project.name.startsWith(prefix)) ?? [];
        if (matches.length !== 1) {
          controller.notify(matches.length === 0 ? "プロジェクトが見つかりません" : "複数あります");
          return;
        }
        await controller.navigate(`/projects/${encodeURIComponent(matches[0].id)}`);
      },
    }),
  ];
  return () => removers.forEach((remove) => remove());
}
export function registerTreeActions(
  controller: BufferController,
  store: InboxStore,
  rows: RowActions,
  terminals: Pick<TreeTerminalActions, "end">,
) {
  const remove = controller.registerActionInterceptor("item.delete", {
    views: ["tree"],
    run(context) {
      const line = controller.windowLines(context.window)[context.line]?.id;
      const data = store.projects.snapshot().data;
      const urgent = data?.urgent.find((value) => `urgent:${value.key}` === line);
      const id = urgent?.key ?? line;
      const conversation = data?.projects
        .flatMap((project) =>
          project.conversations.map((value) => ({ ...value, projectId: project.id })),
        )
        .find((value) => `conversation:${value.id}` === id);
      const issue = data?.projects
        .flatMap((project) => project.issues)
        .find((value) => `issue:${value.id}` === id);
      const terminal = [
        ...(data?.projects.flatMap((project) => project.terminals) ?? []),
        ...(data?.homeTerminals ?? []),
      ].find((value) => `terminal:${value.id}` === id);
      if (urgent?.issue && (urgent.issue.state === "done" || urgent.issue.state === "withdrawn"))
        controller.notify(closedIssueNotice(urgent.issue.number), "error");
      else if (conversation)
        rows.closeConversation(
          conversation.id,
          conversation.title || "(題名なし)",
          conversation.projectId,
        );
      else if (issue)
        confirmWithdraw(
          controller,
          context,
          { id: issue.id, label: `#${issue.number} ${issue.title}` },
          rows.withdraw,
          store.reload,
        );
      else if (terminal) {
        const label = `ターミナル: ${terminal.name}`;
        controller.confirm(
          `${label} を終了しますか? 動いているコマンドも止まります`,
          context,
          async () => {
            await reloadWhenMissing(store, () => terminals.end(terminal.id));
            controller.notify(`${label} を終了しました`);
            await store.reload();
          },
        );
      }
      return true;
    },
  });
  return () => {
    remove();
  };
}
