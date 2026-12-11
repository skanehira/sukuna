import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { formatStatusLine } from "./format";

const text = fc
  .array(fc.constantFrom("a", "Z", "5", ".", "-", " ", "é"), { minLength: 1, maxLength: 8 })
  .map((characters) => characters.join(""))
  .filter((value) => value.trim() !== "");
const amount = fc.option(fc.double({ min: 0, max: 1e7, noNaN: true }), { nil: null });
const usageWindow = fc.option(
  fc.record({
    percent: fc.double({ min: 0, max: 200, noNaN: true }),
    resetsAt: fc.option(fc.integer({ min: 0, max: 4_102_444_800_000 }), { nil: null }),
  }),
  { nil: null },
);
const conversation = fc.option(
  fc.record({
    model: fc.option(text, { nil: null }),
    effort: fc.option(text, { nil: null }),
    thinking: fc.option(fc.boolean(), { nil: null }),
    fast: fc.option(fc.boolean(), { nil: null }),
    apiDurationMs: amount,
    costUsd: amount,
    contextPercent: amount,
    sessionId: fc.option(fc.uuid(), { nil: null }),
  }),
  { nil: null },
);
const windows = fc.option(
  fc.record({ fiveHour: usageWindow, sevenDay: usageWindow, observedAt: fc.constant(0) }),
  { nil: null },
);

test.prop([conversation, windows, fc.integer({ min: 0, max: 4_102_444_800_000 })])(
  "` | ` で分けた要素の数は、値のある要素の数と一致する",
  (values, usage, now) => {
    const usageCount = usage && (usage.fiveHour || usage.sevenDay) ? 1 : 0;
    const valued = values
      ? [
          values.apiDurationMs !== null,
          values.costUsd !== null,
          values.contextPercent !== null,
          usageCount === 1,
          values.model !== null ||
            values.effort !== null ||
            values.thinking === true ||
            values.fast === true,
          values.sessionId !== null,
        ].filter(Boolean).length
      : usageCount;
    const line = formatStatusLine({
      conversation: values,
      conversationProvider: "claude",
      windows: { claude: usage, codex: null },
      providers: ["claude"],
      now,
      timeZone: "UTC",
    });
    expect(line === "" ? 0 : line.split(" | ").length).toBe(valued);
  },
);
