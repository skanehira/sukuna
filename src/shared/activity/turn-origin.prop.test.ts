import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { originSchema } from "../events";
import { lastTurn } from "./turn-origin";

const step = fc.oneof(
  fc.record({
    type: fc.constant("user_message"),
    payload: fc.record({ origin: fc.constantFrom(...originSchema.options) }),
  }),
  fc.record({
    type: fc.constantFrom("assistant_text", "tool_use"),
    payload: fc.record({ parent_tool_use_id: fc.constantFrom(null, "agent") }),
  }),
  fc.record({
    type: fc.constantFrom("turn_end", "subagent_started", "subagent_ended"),
    payload: fc.constant({}),
  }),
);

test.prop([fc.array(step, { maxLength: 30 })])(
  "タスクの集合の記録が無い並びでは、最後の番の由来は最後の指示の由来で決まる",
  (steps) => {
    const events = steps.map((event, index) => ({ seq: index + 1, ...event }));
    const latest = events.findLast((event) => event.type === "user_message");
    const origin = latest === undefined ? null : (latest.payload as { origin: string }).origin;

    expect(lastTurn(events)?.origin ?? null).toBe(
      origin === null
        ? null
        : ["developer", "stock", "queued", "interrupt", "answer_text"].includes(origin)
          ? "developer"
          : "flow",
    );
  },
);
