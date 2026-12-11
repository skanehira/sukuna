import { fc, test } from "@fast-check/vitest";
import { afterAll, expect } from "vite-plus/test";
import {
  emptyUndoBar,
  transitionUndoBar,
  type UndoBarEffect,
  type UndoBarEvent,
  type UndoBarState,
} from "./transition";

type Kind = UndoBarState["kind"];
type Expected = { state: UndoBarState; effects: UndoBarEffect[] };
const failureText = {
  stop: "AI を止められませんでした",
  reply: "送れませんでした",
  resume: "再開できませんでした",
  retract: "取り消せませんでした",
} as const;
const same = (state: UndoBarState): Expected => ({ state, effects: [] });
const cleared: Expected = { state: emptyUndoBar, effects: [{ type: "stop_timer" }] };

const table: Record<Kind, Record<UndoBarEvent["type"], (s: UndoBarState, e: never) => Expected>> = {
  empty: {
    request: (_s, e: Extract<UndoBarEvent, { type: "request" }>) =>
      e.operation === "stop" || e.undoable
        ? {
            state: { kind: "accepting", operation: e.operation, acknowledged: false },
            effects:
              e.operation === "reply" && e.awaitReceipt
                ? [{ type: "send", operation: e.operation }]
                : [{ type: "send", operation: e.operation }, { type: "start_timer" }],
          }
        : { state: emptyUndoBar, effects: [{ type: "send", operation: "reply" }] },
    close: same,
    timeout: same,
    response: same,
    failure: (s, e: Extract<UndoBarEvent, { type: "failure" }>) => ({
      state: s,
      effects: [{ type: "message", text: `${failureText[e.operation]}: ${e.message}` }],
    }),
    open: same,
    reopen: same,
    navigate: same,
    back: same,
    update: same,
    resize: same,
    hidden: same,
    deleted: same,
  },
  accepting: {
    close: (s) =>
      s.kind === "accepting" && s.acknowledged
        ? {
            state: emptyUndoBar,
            effects: [
              { type: "stop_timer" },
              { type: "undo", operation: s.operation === "stop" ? "resume" : "retract" },
            ],
          }
        : same(s),
    timeout: () => ({ state: emptyUndoBar, effects: [] }),
    update: (s, e: Extract<UndoBarEvent, { type: "update" }>) =>
      s.kind === "accepting" && s.operation === "reply" && e.firstRecord ? cleared : same(s),
    hidden: () => cleared,
    request: (_s, e: Extract<UndoBarEvent, { type: "request" }>) =>
      e.operation === "stop" || e.undoable
        ? {
            state: { kind: "accepting", operation: e.operation, acknowledged: false },
            effects: [
              { type: "send", operation: e.operation },
              { type: "stop_timer" },
              ...(e.operation === "reply" && e.awaitReceipt
                ? []
                : [{ type: "start_timer" } as const]),
            ],
          }
        : {
            state: emptyUndoBar,
            effects: [{ type: "send", operation: "reply" }, { type: "stop_timer" }],
          },
    response: (s, e: Extract<UndoBarEvent, { type: "response" }>) =>
      s.kind === "accepting" && s.operation === "reply" && e.operation === "reply" && e.queued
        ? cleared
        : s.kind === "accepting" && s.operation === e.operation
          ? {
              state:
                e.operation === "reply" && e.pendingRecord
                  ? { ...s, acknowledged: false }
                  : { ...s, acknowledged: true },
              effects:
                e.operation === "reply" && e.remainingMs !== undefined
                  ? [{ type: "stop_timer" }, { type: "start_timer", remainingMs: e.remainingMs }]
                  : [],
            }
          : same(s),
    failure: (s, e: Extract<UndoBarEvent, { type: "failure" }>) =>
      e.superseded
        ? {
            state: s,
            effects: [{ type: "message", text: `${failureText[e.operation]}: ${e.message}` }],
          }
        : {
            state: emptyUndoBar,
            effects: [
              { type: "stop_timer" },
              { type: "message", text: `${failureText[e.operation]}: ${e.message}` },
            ],
          },
    deleted: () => cleared,
    navigate: () => cleared,
    back: () => cleared,
    open: same,
    reopen: same,
    resize: same,
  },
};

const covered = new Set<string>();
const allPairs = (Object.keys(table) as Kind[]).flatMap((kind) =>
  Object.keys(table[kind]).map((event) => `${kind}:${event}`),
);
type Model = { state: UndoBarState };
type Real = { state: UndoBarState };
class Apply implements fc.Command<Model, Real> {
  readonly event: UndoBarEvent;
  constructor(event: UndoBarEvent) {
    this.event = event;
  }
  check = () => true;
  run(model: Model, real: Real): void {
    covered.add(`${model.state.kind}:${this.event.type}`);
    const expected = (
      table[model.state.kind][this.event.type] as (s: UndoBarState, e: UndoBarEvent) => Expected
    )(model.state, this.event);
    const actual = transitionUndoBar(real.state, this.event);
    expect(actual).toEqual(expected);
    model.state = expected.state;
    real.state = actual.state;
  }
  toString = () => JSON.stringify(this.event);
}
const operation = fc.constantFrom("stop", "reply", "resume", "retract" as const);
const response: fc.Arbitrary<UndoBarEvent> = fc.oneof(
  fc
    .constantFrom("stop", "resume", "retract" as const)
    .map((op) => ({ type: "response", operation: op }) as const),
  fc
    .record({
      queued: fc.boolean(),
      pendingRecord: fc.boolean(),
      remainingMs: fc.option(fc.integer({ min: 1, max: 5000 }), { nil: undefined }),
    })
    .map((receipt) => ({ type: "response", operation: "reply", ...receipt }) as const),
);
const events: fc.Arbitrary<UndoBarEvent> = fc.oneof(
  fc.constant({ type: "request", operation: "stop" } as const),
  fc
    .tuple(fc.boolean(), fc.boolean())
    .map(
      ([undoable, awaitReceipt]) =>
        ({ type: "request", operation: "reply", undoable, awaitReceipt }) as const,
    ),
  fc.constantFrom(
    { type: "close" } as const,
    { type: "timeout" } as const,
    { type: "open" } as const,
    { type: "reopen" } as const,
    { type: "navigate" } as const,
    { type: "back" } as const,
    { type: "resize" } as const,
    { type: "hidden" } as const,
    { type: "deleted" } as const,
  ),
  response,
  fc
    .tuple(operation, fc.boolean())
    .map(
      ([op, superseded]) =>
        ({ type: "failure", operation: op, message: "理由", superseded }) as const,
    ),
  fc.boolean().map((firstRecord) => ({ type: "update", firstRecord }) as const),
);
const startStates: fc.Arbitrary<UndoBarState> = fc.oneof(
  fc.constant(emptyUndoBar),
  fc.record({
    kind: fc.constant("accepting" as const),
    operation: fc.constantFrom("stop", "reply" as const),
    acknowledged: fc.boolean(),
  }),
);

test.prop([startStates, fc.commands([events.map((event) => new Apply(event))], { size: "+1" })], {
  numRuns: 300,
})(
  "取り消しの帯は、どの状態から出来事が届いても、表のとおりに状態を移し、外で起こすことを返す",
  (start, commands) => {
    fc.modelRun(() => ({ model: { state: start }, real: { state: start } }), commands);
  },
);

const everyState: UndoBarState[] = [
  emptyUndoBar,
  ...(["stop", "reply"] as const).flatMap((operation) =>
    [false, true].map((acknowledged) => ({
      kind: "accepting" as const,
      operation,
      acknowledged,
    })),
  ),
];
const everyEvent: UndoBarEvent[] = [
  { type: "request", operation: "stop" },
  ...[false, true].flatMap((undoable) =>
    [false, true].map((awaitReceipt) => ({
      type: "request" as const,
      operation: "reply" as const,
      undoable,
      awaitReceipt,
    })),
  ),
  ...(
    [
      "close",
      "timeout",
      "open",
      "reopen",
      "navigate",
      "back",
      "resize",
      "hidden",
      "deleted",
    ] as const
  ).map((type) => ({ type })),
  ...(["stop", "resume", "retract"] as const).map((op) => ({
    type: "response" as const,
    operation: op,
  })),
  ...[false, true].map((queued) => ({
    type: "response" as const,
    operation: "reply" as const,
    queued,
  })),
  { type: "response", operation: "reply", queued: false, remainingMs: 700 },
  { type: "response", operation: "reply", queued: false, remainingMs: 5000, pendingRecord: true },
  ...(["stop", "reply", "resume", "retract"] as const).flatMap((op) =>
    [false, true].map((superseded) => ({
      type: "failure" as const,
      operation: op,
      message: "理由",
      superseded,
    })),
  ),
  ...[false, true].map((firstRecord) => ({ type: "update" as const, firstRecord })),
];

test("取り消しの帯は、各状態に各出来事を 1 回ずつ与えても、表のとおりに状態を移す", () => {
  for (const start of everyState)
    for (const event of everyEvent) new Apply(event).run({ state: start }, { state: start });
});

afterAll(() => {
  expect(allPairs.filter((pair) => !covered.has(pair))).toEqual([]);
});
