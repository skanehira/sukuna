import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { judgeAutoClose, type AutoCloseInput, type AutoCloseThread } from "./auto-close";

const time = fc.integer({ min: 1_000, max: 1_000_000 });
const idleThread: AutoCloseThread = {
  runState: "idle",
  stopReason: null,
  reflected: true,
  pendingQuestions: 0,
  backgroundTasks: 0,
  backgroundWait: false,
};
const anyLeftovers = {
  reflected: fc.boolean(),
  pendingQuestions: fc.nat(3),
  backgroundTasks: fc.nat(3),
  backgroundWait: fc.boolean(),
};
const settledThread = fc.oneof(
  fc.constant(idleThread),
  fc.record<AutoCloseThread>({
    runState: fc.constant("stopped"),
    stopReason: fc.constant("user"),
    ...anyLeftovers,
  }),
);
const count = fc.integer({ min: 1, max: 3 });
const busyThread = fc.oneof(
  fc
    .constantFrom("working", "waiting_answer", "waiting_permission", "failed")
    .map((runState): AutoCloseThread => ({ ...idleThread, runState })),
  fc
    .constantFrom(
      { runState: "stopped", stopReason: "restarted" },
      { runState: "stopped", stopReason: "api_error" },
      { runState: "usage_limited", stopReason: "usage_limit" },
    )
    .map((state): AutoCloseThread => ({ ...idleThread, ...state })),
  fc.constant<AutoCloseThread>({ ...idleThread, reflected: false }),
  count.map((pendingQuestions): AutoCloseThread => ({ ...idleThread, pendingQuestions })),
  count.map((backgroundTasks): AutoCloseThread => ({ ...idleThread, backgroundTasks })),
  fc.constant<AutoCloseThread>({ ...idleThread, backgroundWait: true }),
);

const closable = fc
  .record({
    noQuestionTurnAt: fc.option(time),
    numbers: fc.uniqueArray(fc.integer({ min: 1, max: 500 }), { minLength: 1, maxLength: 6 }),
    old: fc.nat(5),
    threads: fc.array(settledThread, { maxLength: 3 }),
  })
  .chain(({ noQuestionTurnAt, numbers, old, threads }) => {
    const oldCount = noQuestionTurnAt === null ? 0 : Math.min(old, numbers.length - 1);
    const counted = numbers.slice(oldCount);
    const before = numbers.slice(0, oldCount);
    const after = noQuestionTurnAt ?? 0;
    return fc
      .tuple(
        fc.array(
          fc.oneof(fc.constant(after + 1), fc.integer({ min: after + 1, max: after + 10_000 })),
          {
            minLength: counted.length,
            maxLength: counted.length,
          },
        ),
        fc.array(fc.oneof(fc.constant(after), fc.integer({ min: 0, max: after })), {
          minLength: before.length,
          maxLength: before.length,
        }),
      )
      .chain(([countedAt, beforeAt]) =>
        fc
          .shuffledSubarray(
            [
              ...counted.map((number, index) => ({ number, createdAt: countedAt[index]! })),
              ...before.map((number, index) => ({ number, createdAt: beforeAt[index]! })),
            ],
            { minLength: numbers.length },
          )
          .map((issues) => ({
            input: {
              kind: "chat",
              closed: false,
              lastTurn: true,
              runState: "idle",
              pendingQuestions: 0,
              queuedInstructions: 0,
              backgroundTasks: 0,
              backgroundWait: false,
              noQuestionTurnAt,
              issues,
              threads,
            } satisfies AutoCloseInput,
            counted: [...counted].sort((a, b) => a - b),
          })),
      );
  });

const brokenTurn = fc.oneof(
  fc.constantFrom("triage", "design", "impl", "thread").map((kind) => ({ kind })),
  fc.constant({ closed: true }),
  fc.constant({ lastTurn: false }),
  fc
    .constantFrom(
      "working",
      "waiting_answer",
      "waiting_permission",
      "stopped",
      "failed",
      "usage_limited",
    )
    .map((runState) => ({ runState })),
  count.map((pendingQuestions) => ({ pendingQuestions })),
  count.map((queuedInstructions) => ({ queuedInstructions })),
  count.map((backgroundTasks) => ({ backgroundTasks })),
  fc.constant({ backgroundWait: true }),
);

const brokenOutcome = fc.oneof(
  fc.constant({ noNewIssue: true as const }),
  fc.tuple(busyThread, fc.nat(3)).map((busy) => ({ busy })),
);

function breakOutcome(
  input: AutoCloseInput,
  patch: { noNewIssue?: true; busy?: [AutoCloseThread, number] },
): AutoCloseInput {
  const threads = [...input.threads];
  if (patch.busy) threads.splice(patch.busy[1] % (threads.length + 1), 0, patch.busy[0]);
  const issues =
    patch.noNewIssue && input.noQuestionTurnAt !== null
      ? input.issues.filter(({ createdAt }) => createdAt <= input.noQuestionTurnAt!)
      : patch.noNewIssue
        ? []
        : input.issues;
  return { ...input, issues, threads };
}

test.prop([closable])(
  "閉じる条件の表をすべて満たすと、閉じて、前の質問なしの番より後に作った issue の番号を小さい順に返す",
  ({ input, counted }) => {
    expect(judgeAutoClose(input)).toEqual({ closes: true, recordsTurn: true, issues: counted });
  },
);

test.prop([closable, brokenTurn, fc.option(brokenOutcome)])(
  "表の上から 6 行のどれかを満たさないと、閉じず、質問なしの番の時刻も書かない",
  ({ input }, patch, outcome) => {
    const broken = { ...(outcome ? breakOutcome(input, outcome) : input), ...patch };
    expect(judgeAutoClose(broken)).toEqual({ closes: false, recordsTurn: false });
  },
);

test.prop([closable, brokenOutcome])(
  "上から 6 行を満たし、issue かスレッドの行を満たさないと、閉じずに質問なしの番の時刻だけを書く",
  ({ input }, outcome) => {
    expect(judgeAutoClose(breakOutcome(input, outcome))).toEqual({
      closes: false,
      recordsTurn: true,
    });
  },
);
