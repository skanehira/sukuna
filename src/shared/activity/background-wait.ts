import { z } from "zod";
import { formatStageElapsed } from "./stage";

export const backgroundWaitKinds = ["subagent", "workflow", "command", "monitor", "other"] as const;
export type BackgroundWaitKind = (typeof backgroundWaitKinds)[number];

export const backgroundWaitSchema = z.object({
  tasks: z.array(
    z.object({
      kind: z.enum(backgroundWaitKinds),
      alive: z.boolean(),
      started_at: z.number(),
      last_activity_at: z.number().nullable(),
    }),
  ),
});
export type BackgroundWait = z.infer<typeof backgroundWaitSchema>;

const kindLabels: Record<BackgroundWaitKind, (count: number) => string> = {
  subagent: (count) => `サブエージェント ${count} 体`,
  workflow: (count) => `ワークフロー ${count} 件`,
  command: (count) => `コマンド ${count} 件`,
  monitor: (count) => `Monitor ${count} 件`,
  other: (count) => `そのほかの作業 ${count} 件`,
};

export function waitBreakdown(tasks: readonly { kind: BackgroundWaitKind }[]): string {
  return backgroundWaitKinds
    .map((kind) => [kind, tasks.filter((task) => task.kind === kind).length] as const)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => kindLabels[kind](count))
    .join("、");
}

export function unresponsiveTasks(wait: BackgroundWait | null): BackgroundWait["tasks"] {
  return wait?.tasks.filter((task) => !task.alive) ?? [];
}

export type WaitTaskView = {
  kind: BackgroundWaitKind;
  alive: boolean;
  startedAt: number;
  lastActivityAt: number | null;
};

export function waitTaskViews(wait: BackgroundWait): WaitTaskView[] {
  return wait.tasks.map((task) => ({
    kind: task.kind,
    alive: task.alive,
    startedAt: task.started_at,
    lastActivityAt: task.last_activity_at,
  }));
}

function waitElapsed(tasks: readonly WaitTaskView[], now: () => number): string {
  const clock = { now };
  const started = formatStageElapsed(Math.min(...tasks.map((task) => task.startedAt)), clock);
  const activities = tasks.flatMap((task) =>
    (task.kind === "subagent" || task.kind === "workflow") && task.lastActivityAt !== null
      ? [task.lastActivityAt]
      : [],
  );
  return activities.length
    ? `起動から ${started} · 最後の活動から ${formatStageElapsed(Math.max(...activities), clock)}`
    : `起動から ${started}`;
}

export function waitingLineText(tasks: readonly WaitTaskView[], now: () => number): string {
  const alive = tasks.filter((task) => task.alive);
  const unresponsive = tasks.filter((task) => !task.alive);
  if (!alive.length)
    return `裏の作業が反応しません: ${waitBreakdown(unresponsive)} (${waitElapsed(unresponsive, now)})`;
  const rest = unresponsive.length ? ` / 反応なし: ${waitBreakdown(unresponsive)}` : "";
  return `${waitBreakdown(alive)}の終わりを待っています (${waitElapsed(alive, now)})${rest}`;
}

export function waitingStatusText(tasks: readonly { kind: BackgroundWaitKind; alive: boolean }[]) {
  const alive = tasks.filter((task) => task.alive);
  return alive.length
    ? `裏の作業を待っています: ${waitBreakdown(alive)}`
    : `裏の作業が反応しません: ${waitBreakdown(tasks)}`;
}
