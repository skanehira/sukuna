import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { stageInstructions } from "./stage-instructions";

it("開発者が始めた会話には、設計書の工程の追加の指示の文をそのまま渡し、スレッドには渡さない", () => {
  const document = readFileSync(
    new URL("../../../../../docs/design/features/work-monitor.md", import.meta.url),
    "utf8",
  );
  const expected = document
    .split("AI への追加の指示: ")[1]!
    .split("```text\n")[1]!
    .split("\n```")[0]!;
  expect([stageInstructions({ kind: "chat" }), stageInstructions({ kind: "thread" })]).toEqual([
    expected,
    "",
  ]);
});
