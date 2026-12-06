import { expect, it } from "vite-plus/test";
import { applySummary, requestedRewrite, turnLines } from "./turn-summary";

const turn = turnLines(
  [
    {
      seq: 1,
      type: "user_message",
      payload: { text: "表の書式を決めたい", origin: "developer" },
    },
    { seq: 2, type: "assistant_text", payload: { text: "経過を確認した。" } },
    {
      seq: 3,
      type: "assistant_text",
      payload: { text: "Q1. 表の書式をどれにしますか?\n\n- A (推奨): Markdown の表\n- B: YAML" },
    },
  ],
  "/project",
);
const input = { questions: [], entries: turn.entries };

it.each([
  { name: "存在しない番号を指す", range: [{ start: 5, end: 7 }] },
  { name: "範囲の始めが終わりより後にある", range: [{ start: 5, end: 4 }] },
  { name: "範囲が AI の最後の発言の外に出る", range: [{ start: 2, end: 3 }] },
  {
    name: "範囲どうしが重なる",
    range: [
      { start: 3, end: 5 },
      { start: 5, end: 6 },
    ],
  },
  { name: "範囲の行がすべて空である", range: [{ start: 4, end: 4 }] },
])("返された範囲が「$name」とき、形が合わないとする", ({ range }) => {
  const output = {
    questions: range.map((value) => ({ ...value, sufficient: true })),
    answered: [],
  };
  expect(applySummary(output, input, turn)).toBeNull();
});

const message = (seq: number, origin: string, extra = {}) => ({
  seq,
  type: "user_message",
  payload: { text: "依頼", images: [], origin, ...extra },
});
it.each([
  {
    name: "書き直しを頼んだ文で始まった番は、頼んだ質問の id を返す",
    events: [
      { seq: 1, type: "background_tasks", payload: {} },
      message(2, "question_rewrite", { question_ids: ["q1", "q2"] }),
      message(4, "developer"),
    ],
    expected: ["q1", "q2"],
  },
  {
    name: "開発者の発言で始まり、あとに書き直しを頼んだ文がある番は、書き直しの番としない",
    events: [message(1, "developer"), message(3, "question_rewrite", { question_ids: ["q1"] })],
    expected: null,
  },
])("$name", ({ events, expected }) => {
  expect(requestedRewrite(events)).toEqual(expected);
});
