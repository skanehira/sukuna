import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { issueInstructions } from "./issue-instructions";

const read = (name: string) =>
  readFileSync(new URL(`../../../../../docs/design/features/${name}`, import.meta.url), "utf8");

it("issue の追加の指示は設計書の文と完全に一致する", () => {
  const template = read("issue.md")
    .split("### issue の扱いの追加の指示\n")[1]!
    .split("```text\n")[1]!
    .split("\n```")[0]!;
  expect(issueInstructions("<issue の型のファイル>")).toBe(template);
});

it("ハーネスの版が無いときは、issue の型のファイルを設計書の文で指す", () => {
  const row = read("harness.md")
    .split("\n")
    .find((line) => line.startsWith("| 無い | 会話の実行 |"))!;
  const cell = row.split("|").at(-2)!.trim();
  const withoutHarness = cell.slice("文「".length, -"」".length);
  expect(issueInstructions()).toContain(
    `2 件以上に分ける前に、${withoutHarness} の「issue の分け方」`,
  );
});
