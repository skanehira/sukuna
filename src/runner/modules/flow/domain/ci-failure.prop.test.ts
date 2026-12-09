import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import type { FlowEvent } from "./evaluate";
import { ciFailureOutcome } from "./ci-failure";

type Entry =
  | "impl_started"
  | "reopened_for_fix"
  | "impl_instruction"
  | "agent_resumed"
  | "merge_allowed"
  | "fixed"
  | "stopped";

function history(entries: readonly Entry[]): FlowEvent[] {
  return entries.map((entry, index) => {
    const seq = index + 1;
    if (entry === "fixed" || entry === "stopped")
      return {
        seq,
        createdAt: seq,
        type: "ci_failed",
        payload: {
          checks: [{ name: "型検査", bucket: "fail" }],
          timedOut: false,
          needsHuman: entry === "stopped" ? "secrets が足りません" : null,
          fixRound: entry === "fixed" ? 1 : null,
          summary: "",
        },
      };
    const from =
      entry === "impl_started" ? "ready" : entry === "reopened_for_fix" ? "done" : "stopped";
    return {
      seq,
      createdAt: seq,
      type: "state_changed",
      payload: { from, to: "implementing", stopReason: null, detail: null, cause: entry },
    };
  });
}

const records = fc.array(
  fc.oneof(
    { arbitrary: fc.constant<Entry>("fixed"), weight: 3 },
    {
      arbitrary: fc.constantFrom<Entry>(
        "impl_started",
        "reopened_for_fix",
        "impl_instruction",
        "agent_resumed",
        "merge_allowed",
        "stopped",
      ),
      weight: 2,
    },
  ),
  { maxLength: 16 },
);

test.prop([records])(
  "区切りより後に直させた周回が 3 回未満なら次の周回を直させ、3 回に達していれば止める",
  (entries) => {
    const boundary = entries.findLastIndex((entry) =>
      ["impl_started", "reopened_for_fix", "impl_instruction"].includes(entry),
    );
    const rounds = entries.filter((entry, index) => index > boundary && entry === "fixed").length;
    expect(
      ciFailureOutcome(history(entries), {
        checks: [
          { name: "型検査", bucket: "fail" },
          { name: "配備", bucket: "cancel" },
          { name: "遅い検査", bucket: "pending" },
        ],
        timedOut: false,
        needsHuman: null,
      }),
    ).toEqual(
      rounds >= 3
        ? { kind: "stop", detail: "型検査、配備: 3 回直しても通りませんでした" }
        : { kind: "fix", round: rounds + 1 },
    );
  },
);
