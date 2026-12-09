import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { harnessInstructions } from "./harness-instructions";

const section = readFileSync(
  new URL("../../../../../docs/design/features/harness.md", import.meta.url),
  "utf8",
).split("### ハーネスの追加の指示\n")[1]!;
const block = (label: string) => section.split(`${label}:\n\n\`\`\`text\n`)[1]!.split("\n```")[0]!;

it("版があるときの追加の指示は、プラグインの名前の付いたスキルを使わせる設計書の文と一致する", () => {
  expect(harnessInstructions({ name: "my-harness" })).toBe(
    block("版があるとき").replaceAll("<name>", "my-harness"),
  );
});

it("版が無いときの追加の指示は、接頭辞の無い名前で見つからなければ名前の付いたスキルを使わせる設計書の文と一致する", () => {
  expect(harnessInstructions(null)).toBe(block("版が無いとき"));
});
