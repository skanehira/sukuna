import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import {
  change,
  done,
  issue,
  merged,
  message,
  rows,
  starts,
  stop,
  turn,
  v1,
  type Kind,
  type Step,
} from "./flow-metrics-test-support";
import type { FlowMetricsGroup, FlowMetricsRow } from "../../../../shared/api/flow-metrics";

const harnesses = [
  v1,
  { ...v1, version: "0.2.0", commit: "b".repeat(40) },
  { ...v1, version: null, commit: "c".repeat(40) },
  { ...v1, loaded: false },
  undefined,
];
const extras: Step[] = [
  stop("impl", "question"),
  stop("impl", "merge_confirm"),
  { type: "implementation_revision_requested" },
  {
    type: "review_reported",
    payload: { round: 1, high: 2, medium: 0, decision: 0, preexisting: 0 },
  },
  message("developer"),
  ...done(),
  change("implementing", "withdrawn", "withdraw"),
];
const attemptArbitrary = fc.record({
  stage: fc.constantFrom<Kind>("triage", "design", "impl"),
  harnesses: fc.array(fc.constantFrom(...harnesses), { minLength: 1, maxLength: 3 }),
  extras: fc.subarray(extras),
});
const issuesArbitrary = fc.array(fc.array(attemptArbitrary, { minLength: 1, maxLength: 4 }), {
  maxLength: 6,
});
type GeneratedAttempt = { stage: Kind; harnesses: (object | undefined)[]; extras: Step[] };
const build = (attempts: GeneratedAttempt[][]) =>
  attempts.map((list, index) =>
    issue(
      list.flatMap(({ stage, harnesses: turns, extras: middle }) => [
        starts[stage],
        ...turns.map((harness) => turn(stage, harness)),
        ...(stage === "impl" ? middle : []),
      ]),
      `i${index}`,
      index + 1,
    ),
  );
const total = (result: FlowMetricsRow[], read: (row: FlowMetricsRow) => number) =>
  result.reduce((sum, row) => sum + read(row), 0);
const attempts = (row: FlowMetricsRow) =>
  row.stages.triage.attempts + row.stages.design.attempts + row.stages.impl.attempts;

test.prop([issuesArbitrary, fc.constantFrom<FlowMetricsGroup>("version", "commit")])(
  "数える取り組みはどれも、ちょうど 1 つの行に数えられる",
  (generated, group) => {
    const result = rows(build(generated), { group });
    expect(total(result, attempts)).toBe(generated.flat().length);
  },
);

test.prop([issuesArbitrary])(
  "merge した実装の取り組みを 1 件足すと、終わった取り組みの数と merge の数が 1 ずつ増える",
  (generated) => {
    const issues = build(generated);
    const added = issue(merged(), "added", generated.length + 1);
    const count = (result: FlowMetricsRow[]) => ({
      finished: total(result, (row) => row.stages.impl.finished),
      merged: total(result, (row) => row.stages.impl.merged),
    });
    const before = count(rows(issues));
    expect(count(rows([...issues, added]))).toEqual({
      finished: before.finished + 1,
      merged: before.merged + 1,
    });
  },
);
