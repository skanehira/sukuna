import type {
  BackgroundWait,
  BackgroundWaitKind,
} from "../../../../shared/activity/background-wait";
import type { BackgroundTaskCounted, StoredEvent } from "../../../../shared/events";
import type { BackgroundTaskEntry } from "./agent-port";

export const finishedTasksWaitMs = 60_000;
export const unresponsiveSubagentMs = 15 * 60_000;
export const unresponsiveCommandMs = 30 * 60_000;
export const waitActivityStepMs = 60_000;
export const backgroundTasksStoppedNote =
  "裏で動かしていた作業 (サブエージェント、Monitor、バックグラウンドのコマンド) も止まり、その結果は届きません。必要なら起動し直してください。";

type HeldTask = {
  taskId: string;
  taskType: string;
  setParent: string | null;
  startedAt: number;
  lastActivityAt: number;
  alive: boolean;
};

export type BackgroundTasks = {
  set: readonly BackgroundTaskEntry[];
  held: readonly HeldTask[];
  finished: readonly { taskId: string; untilTurn: number }[];
  stopped: readonly string[];
  parents: Readonly<Record<string, string>>;
  launches: Readonly<Record<string, string>>;
  turn: number;
  turnActive: boolean;
  idleSince: number;
  quietSince: number;
};

export type BackgroundTaskInput =
  | { kind: "tasks"; tasks: readonly BackgroundTaskEntry[] }
  | {
      kind: "task_started";
      taskId: string;
      toolUseId: string | null;
      parentTaskId: string | null;
    }
  | { kind: "activity"; taskId: string | null; parentToolUseId: string | null }
  | { kind: "turn_started"; instructed: boolean }
  | { kind: "turn_ended" }
  | { kind: "elapsed" }
  | { kind: "stopped" };

export type BackgroundTasksRecord = {
  tasks: {
    task_id: string;
    task_type: string;
    subagent_type: string | null;
    parent_task_id: string | null;
    description: string;
    counted: BackgroundTaskCounted;
    started_at: number | null;
    last_activity_at: number | null;
  }[];
};

export function emptyBackgroundTasks(now: number): BackgroundTasks {
  return {
    set: [],
    held: [],
    finished: [],
    stopped: [],
    parents: {},
    launches: {},
    turn: 0,
    turnActive: false,
    idleSince: now,
    quietSince: now,
  };
}

function isSubagentType(taskType: string): boolean {
  return taskType === "local_agent" || taskType === "local_workflow";
}

function parentLink(state: BackgroundTasks, taskId: string): string | null {
  return (
    state.set.find((task) => task.taskId === taskId)?.parentTaskId ?? state.parents[taskId] ?? null
  );
}

function heldParent(state: BackgroundTasks, task: HeldTask): string | null {
  const seen = new Set([task.taskId]);
  let next: string | null = task.setParent ?? state.parents[task.taskId] ?? null;
  while (next !== null && !seen.has(next)) {
    const ancestor = next;
    if (state.held.some((held) => held.taskId === ancestor)) return ancestor;
    seen.add(ancestor);
    next = parentLink(state, ancestor);
  }
  return null;
}

function rootTasks(state: BackgroundTasks): HeldTask[] {
  return state.held.filter((task) => heldParent(state, task) === null);
}

function aliveRoots(state: BackgroundTasks): number {
  return rootTasks(state).filter((task) => task.alive).length;
}

export function countedTaskIds(state: BackgroundTasks): string[] {
  return [
    ...rootTasks(state)
      .filter((task) => task.alive)
      .map((task) => task.taskId),
    ...state.finished.map((task) => task.taskId),
  ];
}

export function backgroundTaskCount(state: BackgroundTasks): number {
  return countedTaskIds(state).length;
}

export function stoppedTaskCount(state: BackgroundTasks): number {
  return rootTasks(state).length + state.finished.length;
}

function quieted(previous: BackgroundTasks, next: BackgroundTasks, now: number): BackgroundTasks {
  return aliveRoots(previous) > 0 && aliveRoots(next) === 0 ? { ...next, quietSince: now } : next;
}

function aliveAt(state: BackgroundTasks, task: HeldTask, now: number): boolean {
  if (isSubagentType(task.taskType)) return now - task.lastActivityAt <= unresponsiveSubagentMs;
  return (
    task.alive &&
    (state.turnActive ||
      now < Math.max(state.idleSince, task.lastActivityAt) + unresponsiveCommandMs)
  );
}

function settle(state: BackgroundTasks, now: number): BackgroundTasks {
  const judged = quieted(
    state,
    { ...state, held: state.held.map((task) => ({ ...task, alive: aliveAt(state, task, now) })) },
    now,
  );
  const finishedExpired =
    !judged.turnActive &&
    aliveRoots(judged) === 0 &&
    judged.finished.length > 0 &&
    now >= Math.max(judged.idleSince, judged.quietSince) + finishedTasksWaitMs;
  return finishedExpired ? { ...judged, finished: [] } : judged;
}

function receiveTasks(
  state: BackgroundTasks,
  tasks: readonly BackgroundTaskEntry[],
  now: number,
): BackgroundTasks {
  const stopped = state.stopped.filter((id) => tasks.some((task) => task.taskId === id));
  const incoming = tasks.filter((task) => !task.ambient && !stopped.includes(task.taskId));
  const held = incoming.map((task): HeldTask => {
    const existing = state.held.find((held) => held.taskId === task.taskId);
    return existing
      ? { ...existing, taskType: task.taskType, setParent: task.parentTaskId }
      : {
          taskId: task.taskId,
          taskType: task.taskType,
          setParent: task.parentTaskId,
          startedAt: now,
          lastActivityAt: now,
          alive: true,
        };
  });
  const left = rootTasks(state).filter(
    (task) => !incoming.some((entry) => entry.taskId === task.taskId),
  );
  const finished = [
    ...state.finished.filter((task) => !incoming.some((entry) => entry.taskId === task.taskId)),
    ...left.map((task) => ({ taskId: task.taskId, untilTurn: state.turn + 1 })),
  ];
  return {
    ...state,
    set: tasks,
    held,
    finished,
    stopped,
    quietSince: left.length ? now : state.quietSince,
  };
}

function activityTarget(
  state: BackgroundTasks,
  input: { taskId: string | null; parentToolUseId: string | null },
): string | null {
  if (input.taskId !== null) return input.taskId;
  return input.parentToolUseId === null ? null : (state.launches[input.parentToolUseId] ?? null);
}

function receiveActivity(
  state: BackgroundTasks,
  input: { taskId: string | null; parentToolUseId: string | null },
  now: number,
): BackgroundTasks {
  const chain = new Set<string>();
  for (
    let next = activityTarget(state, input);
    next !== null && !chain.has(next);
    next = parentLink(state, next)
  )
    chain.add(next);
  return {
    ...state,
    held: state.held.map((task) =>
      chain.has(task.taskId) ? { ...task, lastActivityAt: now, alive: true } : task,
    ),
  };
}

function apply(state: BackgroundTasks, input: BackgroundTaskInput, now: number): BackgroundTasks {
  switch (input.kind) {
    case "tasks":
      return receiveTasks(state, input.tasks, now);
    case "task_started":
      return {
        ...state,
        parents:
          input.parentTaskId === null
            ? state.parents
            : { ...state.parents, [input.taskId]: input.parentTaskId },
        launches:
          input.toolUseId === null
            ? state.launches
            : { ...state.launches, [input.toolUseId]: input.taskId },
      };
    case "activity":
      return receiveActivity(state, input, now);
    case "turn_started":
      return {
        ...state,
        turn: state.turn + 1,
        turnActive: true,
        stopped: input.instructed ? [] : state.stopped,
      };
    case "turn_ended":
      return {
        ...state,
        finished: state.finished.filter((task) => task.untilTurn > state.turn),
        turnActive: false,
        idleSince: now,
      };
    case "elapsed":
      return state;
    case "stopped":
      return {
        ...state,
        held: [],
        finished: [],
        stopped: [...state.stopped, ...state.held.map((task) => task.taskId)],
        quietSince: now,
      };
  }
}

export function nextBackgroundTasks(
  state: BackgroundTasks,
  input: BackgroundTaskInput,
  now: number,
): BackgroundTasks {
  const settled = settle(state, now);
  return quieted(settled, apply(settled, input, now), now);
}

export function backgroundTasksDeadline(state: BackgroundTasks): number | null {
  const roots = rootTasks(state);
  const deadlines = roots.flatMap((task) => {
    if (!task.alive) return [];
    if (isSubagentType(task.taskType)) return [task.lastActivityAt + unresponsiveSubagentMs + 1];
    return state.turnActive
      ? []
      : [Math.max(state.idleSince, task.lastActivityAt) + unresponsiveCommandMs];
  });
  if (!state.turnActive && state.finished.length && !roots.some((task) => task.alive))
    deadlines.push(Math.max(state.idleSince, state.quietSince) + finishedTasksWaitMs);
  return deadlines.length ? Math.min(...deadlines) : null;
}

function waitKind(taskType: string): BackgroundWaitKind {
  switch (taskType) {
    case "local_agent":
      return "subagent";
    case "local_workflow":
      return "workflow";
    case "local_bash":
      return "command";
    case "monitor":
      return "monitor";
    default:
      return "other";
  }
}

export function backgroundWait(state: BackgroundTasks): BackgroundWait | null {
  const roots = rootTasks(state).toSorted((a, b) => a.startedAt - b.startedAt);
  if (!roots.length) return null;
  return {
    tasks: roots.map((task) => ({
      kind: waitKind(task.taskType),
      alive: task.alive,
      started_at: task.startedAt,
      last_activity_at: isSubagentType(task.taskType) ? task.lastActivityAt : null,
    })),
  };
}

export function backgroundWaitChanged(
  written: BackgroundWait | null,
  next: BackgroundWait | null,
): boolean {
  if (written === null || next === null) return written !== next;
  if (written.tasks.length !== next.tasks.length) return true;
  return next.tasks.some((task, index) => {
    const before = written.tasks[index]!;
    if (
      task.kind !== before.kind ||
      task.alive !== before.alive ||
      task.started_at !== before.started_at
    )
      return true;
    if (task.last_activity_at === null || before.last_activity_at === null)
      return task.last_activity_at !== before.last_activity_at;
    return task.last_activity_at - before.last_activity_at >= waitActivityStepMs;
  });
}

export function backgroundTasksRecord(state: BackgroundTasks): BackgroundTasksRecord {
  return {
    tasks: state.set.map((entry) => {
      const held = state.held.find((task) => task.taskId === entry.taskId);
      const counted: BackgroundTaskCounted = entry.ambient
        ? "ambient"
        : !held
          ? "stopped"
          : heldParent(state, held) !== null
            ? "child"
            : held.alive
              ? "alive"
              : "unresponsive";
      return {
        task_id: entry.taskId,
        task_type: entry.taskType,
        subagent_type: entry.subagentType,
        parent_task_id: entry.parentTaskId,
        description: entry.description,
        counted,
        started_at: held?.startedAt ?? null,
        last_activity_at: held?.lastActivityAt ?? null,
      };
    }),
  };
}

export function backgroundRecordChanged(
  previous: BackgroundTasksRecord,
  next: BackgroundTasksRecord,
): boolean {
  const judged = (record: BackgroundTasksRecord) =>
    JSON.stringify(record.tasks.map((task) => [task.task_id, task.counted]));
  return judged(previous) !== judged(next);
}

export function hasHeldTasks(state: BackgroundTasks): boolean {
  return state.held.length > 0;
}

export function withBackgroundTasksNote(text: string, events: readonly StoredEvent[]): string {
  const stopped = events.findLast((event) => event.type === "stopped");
  return stopped?.type === "stopped" && stopped.payload.background_tasks
    ? `${text}\n${backgroundTasksStoppedNote}`
    : text;
}
