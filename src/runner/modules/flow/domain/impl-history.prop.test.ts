import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import type { FlowEvent } from "./evaluate";
import { implementationMergeReady } from "./impl-history";

type Entry = "impl_started" | "reopened_for_fix" | "impl_instruction" | "ready_for_merge";

function history(entries: readonly Entry[]): FlowEvent[] {
  return entries.map((entry, index) => {
    const seq = index + 1;
    if (entry === "ready_for_merge")
      return { seq, createdAt: seq, type: entry, payload: { headSha: String(seq) } };
    const from =
      entry === "impl_instruction" ? "stopped" : entry === "impl_started" ? "ready" : "done";
    return {
      seq,
      createdAt: seq,
      type: "state_changed",
      payload: { from, to: "implementing", stopReason: null, detail: null, cause: entry },
    };
  });
}

const lastSeq = (entries: readonly Entry[], kinds: readonly Entry[]) =>
  entries.findLastIndex((entry) => kinds.includes(entry)) + 1;

const records = fc.array(
  fc.constantFrom<Entry>("impl_started", "reopened_for_fix", "impl_instruction", "ready_for_merge"),
  { maxLength: 12 },
);

test.prop([records])(
  "最後の区切りより後に報告があれば、その最後の報告を選び、先頭のコミットを比べる",
  (entries) => {
    const start = lastSeq(entries, ["impl_started", "reopened_for_fix"]);
    const boundary = Math.max(start, lastSeq(entries, ["impl_instruction"]));
    const ready = lastSeq(entries, ["ready_for_merge"]);
    fc.pre(ready > boundary);
    const events = history(entries);
    expect(implementationMergeReady(events)).toEqual({
      ready: events[ready - 1],
      comparesHead: true,
    });
  },
);

test.prop([records])(
  "区切りより後に報告が無ければ、実装を始めてから最後の報告を選び、先頭のコミットを比べない",
  (entries) => {
    const start = lastSeq(entries, ["impl_started", "reopened_for_fix"]);
    const boundary = Math.max(start, lastSeq(entries, ["impl_instruction"]));
    const ready = lastSeq(entries, ["ready_for_merge"]);
    fc.pre(ready > start && ready <= boundary);
    const events = history(entries);
    expect(implementationMergeReady(events)).toEqual({
      ready: events[ready - 1],
      comparesHead: false,
    });
  },
);

test.prop([records])("実装を始めてから報告が無ければ何も選ばない", (entries) => {
  const start = lastSeq(entries, ["impl_started", "reopened_for_fix"]);
  fc.pre(lastSeq(entries, ["ready_for_merge"]) <= start);
  expect(implementationMergeReady(history(entries))).toBeUndefined();
});
