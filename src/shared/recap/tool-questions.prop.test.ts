import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { receivedQuestions, type QuestionToolResult, type QuestionToolUse } from "./tool-questions";

const text = fc.string({ minLength: 1, maxLength: 40 });
const option = fc.string({ minLength: 0, maxLength: 20 });
const toolUseId = fc.string({ minLength: 1, maxLength: 8 });

const askDeveloper = fc.array(text, { minLength: 1, maxLength: 20 }).map((texts) => ({
  name: "mcp__sukuna__ask_developer",
  input: { questions: texts.map((value) => ({ text: value })) },
  expected: texts,
}));
const needsHuman = fc
  .array(fc.record({ text, options: fc.option(fc.array(option, { maxLength: 10 })) }), {
    minLength: 1,
    maxLength: 20,
  })
  .map((questions) => ({
    name: "mcp__sukuna__report_needs_human",
    input: {
      number: 42,
      summary: "",
      questions: questions.map(({ text, options }) =>
        options === null ? { text } : { text, options },
      ),
    },
    expected: questions.map(({ text, options }) =>
      options?.length ? [text, "", ...options.map((value) => `- ${value}`)].join("\n") : text,
    ),
  }));

const accepted = fc
  .tuple(fc.oneof(askDeveloper, needsHuman), toolUseId)
  .map(([{ name, input, expected }, id]) => ({
    use: { tool_use_id: id, name, input, parent_tool_use_id: null } satisfies QuestionToolUse,
    result: { tool_use_id: id, is_error: false } satisfies QuestionToolResult,
    expected,
  }));

type Case = { use: QuestionToolUse; result: QuestionToolResult };
const broken = fc.oneof(
  toolUseId.map((other) => ({ use }: Case) => ({
    use,
    result: { tool_use_id: `${use.tool_use_id}${other}`, is_error: false },
  })),
  fc
    .constantFrom("mcp__sukuna__issue_create", "ask_developer", "mcp__other__ask_developer", "Bash")
    .map((name) => ({ use, result }: Case) => ({ use: { ...use, name }, result })),
  toolUseId.map((parent) => ({ use, result }: Case) => ({
    use: { ...use, parent_tool_use_id: parent },
    result,
  })),
  fc.constant(({ use, result }: Case) => ({ use, result: { ...result, is_error: true } })),
  fc
    .constantFrom<unknown>(
      null,
      {},
      { questions: [] },
      { questions: [{ text: "" }] },
      { questions: [{ text: "あ".repeat(2001) }] },
      { questions: Array.from({ length: 21 }, () => ({ text: "問い" })) },
      { questions: [{ text: "問い", extra: true }] },
    )
    .map((input) => ({ use, result }: Case) => ({ use: { ...use, input }, result })),
);

test.prop([accepted])(
  "受け取りの 5 つの条件をすべて満たすと、渡された質問を 1 件ずつ、選択肢を箇条の行にして返す",
  ({ use, result, expected }) => {
    expect(receivedQuestions(use, result)).toEqual(expected);
  },
);

test.prop([accepted, broken])(
  "受け取りの 5 つの条件のどれかを満たさないと、質問を 1 件も返さない",
  (valid, breakCase) => {
    const { use, result } = breakCase(valid);
    expect(receivedQuestions(use, result)).toEqual([]);
  },
);
