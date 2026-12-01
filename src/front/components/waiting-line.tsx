import { waitingLineText, type WaitTaskView } from "../../shared/activity/background-wait";
import { useTicks, type Schedule } from "./working-line";

export function WaitingLine({
  tasks,
  now,
  schedule,
}: {
  tasks: readonly WaitTaskView[];
  now: () => number;
  schedule: Schedule;
}) {
  useTicks(schedule, 30_000, true);
  return <>{waitingLineText(tasks, now)}</>;
}
