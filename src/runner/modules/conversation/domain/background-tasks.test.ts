import { expect, it } from "vite-plus/test";
import type { BackgroundTaskEntry } from "./agent-port";
import {
  backgroundTaskCount,
  backgroundTasksRecord,
  backgroundWait,
  emptyBackgroundTasks,
  nextBackgroundTasks,
  type BackgroundTaskInput,
} from "./background-tasks";

const task = (
  taskId: string,
  taskType: string,
  parentTaskId: string | null,
): BackgroundTaskEntry => ({
  taskId,
  taskType,
  subagentType: null,
  parentTaskId,
  description: "",
  ambient: false,
});

it("集合に無い前景のサブエージェントを親に持つコマンドは、task_started の親をたどった裏のサブエージェントの子になり、外れても終わったタスクに数えない", () => {
  const review = task("review", "local_agent", null);
  const inputs: BackgroundTaskInput[] = [
    { kind: "task_started", taskId: "nested", toolUseId: null, parentTaskId: "review" },
    { kind: "tasks", tasks: [review, task("bash", "local_bash", "nested")] },
  ];
  const joined = inputs.reduce(
    (state, input) => nextBackgroundTasks(state, input, 0),
    emptyBackgroundTasks(0),
  );

  const left = nextBackgroundTasks(joined, { kind: "tasks", tasks: [review] }, 0);

  expect(backgroundTasksRecord(joined).tasks.map((t) => [t.task_id, t.counted])).toEqual([
    ["review", "alive"],
    ["bash", "child"],
  ]);
  expect(backgroundTaskCount(left)).toBe(1);
});

it("待っている内訳の種類は、task_type の local_agent・local_workflow・local_bash・monitor・そのほかを subagent・workflow・command・monitor・other にし、活動の時刻はサブエージェントとワークフローだけが持つ", () => {
  const tasks = ["local_agent", "local_workflow", "local_bash", "monitor", "mcp_task"].map(
    (taskType) => task(taskType, taskType, null),
  );

  const state = nextBackgroundTasks(emptyBackgroundTasks(0), { kind: "tasks", tasks }, 5);

  expect(
    backgroundWait(state)?.tasks.map(({ kind, last_activity_at }) => [kind, last_activity_at]),
  ).toEqual([
    ["subagent", 5],
    ["workflow", 5],
    ["command", null],
    ["monitor", null],
    ["other", null],
  ]);
});

it("番の途中で起動した裏のコマンドは、起動からではなく番の終わりから 30 分たつと数から外れる", () => {
  const minute = 60_000;
  const inputs: [BackgroundTaskInput, number][] = [
    [{ kind: "turn_started", instructed: true }, 0],
    [{ kind: "tasks", tasks: [task("bash", "local_bash", null)] }, 0],
    [{ kind: "turn_ended" }, 20 * minute],
  ];
  const ended = inputs.reduce(
    (state, [input, now]) => nextBackgroundTasks(state, input, now),
    emptyBackgroundTasks(0),
  );

  const countAt = (now: number) =>
    backgroundTaskCount(nextBackgroundTasks(ended, { kind: "elapsed" }, now));

  expect([countAt(50 * minute - 1), countAt(50 * minute)]).toEqual([1, 0]);
});
