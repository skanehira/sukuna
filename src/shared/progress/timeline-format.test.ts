import { expect, it } from "vite-plus/test";
import { formatTimelinePlan } from "./timeline-format";
import { replayTimeline } from "./timeline-replay";

it("16 KiB にちょうど収まる計画を省略せず返す", () => {
  const title = "件".repeat(5452) + "a";
  const line = `- "${title}" (ID "x") pending 0.00%`;
  const timeline = replayTimeline({
    journal: [{ at: 1, toolUseId: "setup", ops: [{ op: "add", id: "x", title }] }],
  });
  expect(Buffer.byteLength(line)).toBe(16 * 1024);
  expect(formatTimelinePlan(timeline, 16 * 1024)).toBe(line);
});

it("上限を超える場合は選択中の木から行単位で残し、省略の案内を含めても上限に収まる", () => {
  const timeline = replayTimeline({
    journal: [
      {
        at: 1,
        toolUseId: "setup",
        ops: [
          { op: "add", id: "old", title: "古".repeat(5500) },
          { op: "add", id: "current", title: "選択中", status: "in_progress" },
        ],
      },
    ],
  });
  const result = formatTimelinePlan(timeline, 16 * 1024);
  expect(result.split("\n")).toEqual([
    '- "選択中" (ID "current") in_progress 0.00%',
    "（残りの行を省略しました）",
  ]);
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(16 * 1024);
});
