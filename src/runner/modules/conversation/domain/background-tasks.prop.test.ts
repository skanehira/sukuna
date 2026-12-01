import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import type { BackgroundTaskEntry } from "./agent-port";
import {
  backgroundTaskCount,
  countedTaskIds,
  emptyBackgroundTasks,
  nextBackgroundTasks,
  type BackgroundTaskInput,
  type BackgroundTasks,
} from "./background-tasks";

const subagentLimitMs = 15 * 60_000;
const ids = ["a", "b", "c", "d", "e"] as const;
const types = ["local_agent", "local_workflow", "local_bash", "monitor", "mcp_task"] as const;

const plainSet = fc.uniqueArray(
  fc.record({ taskId: fc.constantFrom(...ids), ambient: fc.boolean() }),
  { selector: (task) => task.taskId },
);

function bashTask(taskId: string, ambient: boolean): BackgroundTaskEntry {
  return {
    taskId,
    taskType: "local_bash",
    subagentType: null,
    parentTaskId: null,
    description: "",
    ambient,
  };
}

function receive(state: BackgroundTasks, sets: { taskId: string; ambient: boolean }[][]) {
  return sets.reduce(
    (current, tasks) =>
      nextBackgroundTasks(
        current,
        { kind: "tasks", tasks: tasks.map((task) => bashTask(task.taskId, task.ambient)) },
        0,
      ),
    state,
  );
}

test.prop([fc.array(plainSet)])(
  "番が動かないあいだに受けた集合の列では、活動のタスクとして一度でも入ったタスクをすべて数える",
  (sets) => {
    const seen = new Set(
      sets.flatMap((tasks) => tasks.filter((t) => !t.ambient).map((t) => t.taskId)),
    );

    expect(backgroundTaskCount(receive(emptyBackgroundTasks(0), sets))).toBe(seen.size);
  },
);

test.prop([fc.array(plainSet, { minLength: 1 })])(
  "番が始まって終わると、その前に集合から外れたタスクは数えず、最後の集合の活動のタスクだけが残る",
  (sets) => {
    const received = receive(emptyBackgroundTasks(0), sets);
    const started = nextBackgroundTasks(received, { kind: "turn_started", instructed: false }, 0);
    const ended = nextBackgroundTasks(started, { kind: "turn_ended" }, 0);

    expect(backgroundTaskCount(ended)).toBe(sets.at(-1)!.filter((t) => !t.ambient).length);
  },
);

const entry = fc.record({
  taskId: fc.constantFrom(...ids),
  taskType: fc.constantFrom(...types),
  subagentType: fc.constant(null),
  parentTaskId: fc.option(fc.constantFrom(...ids), { nil: null }),
  description: fc.constant(""),
  ambient: fc.boolean(),
});
const anySet = fc.uniqueArray(entry, { selector: (task) => task.taskId });
type Step = { input: BackgroundTaskInput } | { advance: number };
const advance = fc.integer({ min: 0, max: 40 * 60_000 }).map((ms): Step => ({ advance: ms }));
const activity = fc
  .record({
    taskId: fc.option(fc.constantFrom(...ids), { nil: null }),
    parentToolUseId: fc.option(fc.constantFrom("l1", "l2"), { nil: null }),
  })
  .map((value): Step => ({ input: { kind: "activity", ...value } }));
const anyStep: fc.Arbitrary<Step> = fc.oneof(
  anySet.map((tasks): Step => ({ input: { kind: "tasks", tasks } })),
  activity,
  fc
    .record({
      taskId: fc.constantFrom(...ids),
      toolUseId: fc.option(fc.constantFrom("l1", "l2"), { nil: null }),
      parentTaskId: fc.option(fc.constantFrom(...ids), { nil: null }),
    })
    .map((value): Step => ({ input: { kind: "task_started", ...value } })),
  fc.boolean().map((instructed): Step => ({ input: { kind: "turn_started", instructed } })),
  fc.constant<Step>({ input: { kind: "turn_ended" } }),
  fc.constant<Step>({ input: { kind: "stopped" } }),
  advance,
);

function play(steps: readonly Step[], start: { state: BackgroundTasks; now: number }) {
  return steps.reduce(({ state, now }, step) => {
    if ("advance" in step) {
      const later = now + step.advance;
      return { state: nextBackgroundTasks(state, { kind: "elapsed" }, later), now: later };
    }
    return { state: nextBackgroundTasks(state, step.input, now), now };
  }, start);
}

function subagent(taskId: string): BackgroundTaskEntry {
  return {
    taskId,
    taskType: "local_agent",
    subagentType: "general-purpose",
    parentTaskId: null,
    description: "",
    ambient: false,
  };
}

test.prop([
  fc.array(anyStep, { maxLength: 30 }),
  fc.array(
    fc.oneof(
      anySet.map((tasks): Step => ({ input: { kind: "tasks", tasks } })),
      activity,
      fc.boolean().map((instructed): Step => ({ input: { kind: "turn_started", instructed } })),
      fc.constant<Step>({ input: { kind: "turn_ended" } }),
      advance,
    ),
    { maxLength: 20 },
  ),
  fc.oneof(fc.constant(subagentLimitMs), fc.integer({ min: 0, max: subagentLimitMs })),
])(
  "いまの集合にあり、ambient が偽で、親が無く、停止で止めていないサブエージェントは、最後の活動から 15 分以内なら数に入る",
  (before, between, quiet) => {
    const x = subagent("x");
    const start = play(before, { state: emptyBackgroundTasks(0), now: 0 });
    const joined = play(
      between.map((step) =>
        "input" in step && step.input.kind === "tasks"
          ? { input: { ...step.input, tasks: [...step.input.tasks, x] } }
          : step,
      ),
      play([{ input: { kind: "tasks", tasks: [x] } }], start),
    );
    const active = play(
      [{ input: { kind: "activity", taskId: "x", parentToolUseId: null } }],
      joined,
    );

    const { state } = play([{ advance: quiet }], active);

    expect(countedTaskIds(state)).toContain("x");
  },
);

const restStep = fc.oneof(
  anySet.map((tasks): Step => ({ input: { kind: "tasks", tasks } })),
  activity,
  fc.constant<Step>({ input: { kind: "turn_ended" } }),
);

test.prop([
  fc.array(anyStep, { maxLength: 30 }),
  fc.constantFrom(...types),
  fc.array(restStep, { maxLength: 10 }),
  fc.boolean(),
  fc.array(
    restStep.filter((step) => !("input" in step && step.input.kind === "turn_ended")),
    {
      maxLength: 10,
    },
  ),
  fc.array(fc.integer({ min: 0, max: 5_000 }), { maxLength: 11 }),
])(
  "集合から外れたタスクは、同じ ID で入り直さず、停止も実行を閉じることも無く、番が動かない状態が 60 秒続かない限り、外れたより後に始まった番が終わるまで数に入る",
  (before, taskType, beforeTurn, turnStarts, inTurn, waits) => {
    const y: BackgroundTaskEntry = { ...subagent("y"), taskType };
    const start = play(before, { state: emptyBackgroundTasks(0), now: 0 });
    const left = play(
      [{ input: { kind: "tasks", tasks: [y] } }, { input: { kind: "tasks", tasks: [] } }],
      start,
    );
    const steps: Step[] = [
      ...beforeTurn,
      ...(turnStarts ? [{ input: { kind: "turn_started", instructed: false } } as Step] : []),
      ...inTurn,
      ...waits.map((ms): Step => ({ advance: ms })),
    ];

    const { state } = play(steps, left);

    expect(countedTaskIds(state)).toContain("y");
  },
);
