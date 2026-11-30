import type Database from "better-sqlite3";
import type { RunState, StopReason } from "../events";

const liveStopStates = [
  "working",
  "waiting_answer",
  "waiting_permission",
  "usage_limited",
] satisfies RunState[];

export function isProjectStopTarget({
  runState,
  stopReason,
  backgroundTasks,
}: {
  runState: RunState;
  stopReason: StopReason | null;
  backgroundTasks: number;
}): boolean {
  return (
    liveStopStates.some((state) => state === runState) ||
    (runState === "stopped" && stopReason === "restarted") ||
    (runState === "idle" && backgroundTasks > 0)
  );
}

export function projectStopTargets(sqlite: Database.Database, projectId: string): string[] {
  return (
    sqlite
      .prepare(
        `SELECT id
      FROM conversations WHERE project_id = ?
      AND (run_state IN (${liveStopStates.map(() => "?").join(", ")}) OR
        (run_state = 'stopped' AND stop_reason = 'restarted') OR
        (run_state = 'idle' AND background_tasks > 0))
      ORDER BY id`,
      )
      .all(projectId, ...liveStopStates) as { id: string }[]
  ).map(({ id }) => id);
}
