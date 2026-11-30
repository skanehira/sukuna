import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import {
  backgroundTaskCount,
  emptyBackgroundTasks,
  nextBackgroundTasks,
  type BackgroundTasks,
} from "./background-tasks";

const taskSet = fc.uniqueArray(
  fc.record({ taskId: fc.constantFrom("a", "b", "c", "d", "e"), ambient: fc.boolean() }),
  { selector: (task) => task.taskId },
);

type TaskSet = { taskId: string; ambient: boolean }[];

function receive(state: BackgroundTasks, sets: TaskSet[]) {
  return sets.reduce(
    (current, tasks) => nextBackgroundTasks(current, { kind: "tasks", tasks }, 0),
    state,
  );
}

test.prop([fc.array(taskSet)])(
  "番が動かないあいだに受けた集合の列では、活動のタスクとして一度でも入ったタスクをすべて数える",
  (sets) => {
    const seen = new Set(
      sets.flatMap((tasks) => tasks.filter((t) => !t.ambient).map((t) => t.taskId)),
    );

    expect(backgroundTaskCount(receive(emptyBackgroundTasks(0), sets))).toBe(seen.size);
  },
);

test.prop([fc.array(taskSet, { minLength: 1 })])(
  "番が始まって終わると、その前に集合から外れたタスクは数えず、最後の集合の活動のタスクだけが残る",
  (sets) => {
    const received = receive(emptyBackgroundTasks(0), sets);
    const started = nextBackgroundTasks(received, { kind: "turn_started" }, 0);
    const ended = nextBackgroundTasks(started, { kind: "turn_ended" }, 0);

    expect(backgroundTaskCount(ended)).toBe(sets.at(-1)!.filter((t) => !t.ambient).length);
  },
);
