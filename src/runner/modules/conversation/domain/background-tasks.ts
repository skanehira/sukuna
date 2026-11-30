import type { StoredEvent } from "../../../../shared/events";

export const finishedTasksWaitMs = 60_000;
export const runningTasksWaitMs = 30 * 60_000;
export const backgroundTasksStoppedNote =
  "裏で動かしていた作業 (サブエージェント、Monitor、バックグラウンドのコマンド) も止まり、その結果は届きません。必要なら起動し直してください。";

export type BackgroundTasks = {
  running: readonly string[];
  finished: readonly { taskId: string; untilTurn: number }[];
  excluded: readonly string[];
  turn: number;
  turnActive: boolean;
  idleSince: number;
  runningEmptySince: number;
};

export type BackgroundTaskInput =
  | { kind: "tasks"; tasks: readonly { taskId: string; ambient: boolean }[] }
  | { kind: "turn_started" }
  | { kind: "turn_ended" }
  | { kind: "elapsed" }
  | { kind: "stopped" };

export function emptyBackgroundTasks(now: number): BackgroundTasks {
  return {
    running: [],
    finished: [],
    excluded: [],
    turn: 0,
    turnActive: false,
    idleSince: now,
    runningEmptySince: now,
  };
}

export function backgroundTaskCount(state: BackgroundTasks): number {
  return state.running.length + state.finished.length;
}

function withoutRunning(state: BackgroundTasks, now: number): BackgroundTasks {
  return {
    ...state,
    running: [],
    finished: [],
    excluded: [...state.excluded, ...state.running],
    runningEmptySince: state.running.length ? now : state.runningEmptySince,
  };
}

export function nextBackgroundTasks(
  state: BackgroundTasks,
  input: BackgroundTaskInput,
  now: number,
): BackgroundTasks {
  switch (input.kind) {
    case "tasks": {
      const running = input.tasks
        .filter((task) => !task.ambient && !state.excluded.includes(task.taskId))
        .map((task) => task.taskId);
      const finished = [
        ...state.finished.filter((task) => !running.includes(task.taskId)),
        ...state.running
          .filter((taskId) => !running.includes(taskId))
          .map((taskId) => ({ taskId, untilTurn: state.turn + 1 })),
      ];
      return {
        ...state,
        running,
        finished,
        runningEmptySince:
          state.running.length > 0 && running.length === 0 ? now : state.runningEmptySince,
      };
    }
    case "turn_started":
      return { ...state, turn: state.turn + 1, turnActive: true };
    case "turn_ended":
      return {
        ...state,
        finished: state.finished.filter((task) => task.untilTurn > state.turn),
        turnActive: false,
        idleSince: now,
      };
    case "elapsed": {
      const deadline = backgroundTasksDeadline(state);
      if (deadline === null || now < deadline) return state;
      if (state.running.length) return withoutRunning(state, now);
      return { ...state, finished: [] };
    }
    case "stopped":
      return withoutRunning(state, now);
  }
}

export function backgroundTasksDeadline(state: BackgroundTasks): number | null {
  if (state.turnActive) return null;
  if (state.running.length) return state.idleSince + runningTasksWaitMs;
  if (state.finished.length)
    return Math.max(state.idleSince, state.runningEmptySince) + finishedTasksWaitMs;
  return null;
}

export function withBackgroundTasksNote(text: string, events: readonly StoredEvent[]): string {
  const stopped = events.findLast((event) => event.type === "stopped");
  return stopped?.type === "stopped" && stopped.payload.background_tasks
    ? `${text}\n${backgroundTasksStoppedNote}`
    : text;
}
