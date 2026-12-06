import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { eventLines, toolGroups } from "./lines";
import type { Event } from "./types";

test.prop([
  fc.array(
    fc.string().filter((text) => text.length > 0 && !text.includes("\n")),
    { minLength: 1, maxLength: 80 },
  ),
  fc.boolean(),
])("新規ファイルは末尾改行の有無によらず全行を追加行として読める", (text, newline) => {
  const event: Event = {
    seq: 7,
    createdAt: 0,
    type: "diff",
    payload: {
      tool_use_id: "tool",
      path: "new.ts",
      change: "create",
      hunks: [],
      content: text.join("\n") + (newline ? "\n" : ""),
      truncated: false,
    },
  };
  expect(eventLines(event, "c1", "/project", null, true)).toEqual(
    text.map((line, index) => ({
      kind: "add",
      text: `${index + 1} +${line}`,
      seq: 7,
      seqLine: index,
    })),
  );
});

test.prop([
  fc.integer({ min: 1, max: 1000 }),
  fc.array(
    fc.string().filter((text) => !text.includes("\n")),
    { minLength: 1, maxLength: 80 },
  ),
])("差分の追加行は開始行から連続して並び、開くと省略された本文もすべて読める", (start, text) => {
  const event: Event = {
    seq: 7,
    createdAt: 0,
    type: "diff",
    payload: {
      tool_use_id: "tool",
      path: "a.ts",
      change: "edit",
      hunks: [
        {
          old_start: start,
          old_lines: 0,
          new_start: start,
          new_lines: text.length,
          lines: text.map((line) => `+${line}`),
        },
      ],
      truncated: false,
    },
  };
  const expected = text.map((line, index) => ({
    kind: "add",
    text: `${start + index} +${line}`,
    seq: 7,
    seqLine: index,
  }));
  expect(eventLines(event, "c1", "/project", null, true)).toEqual(expected);
  const collapsed = eventLines(event, "c1", "/project");
  expect(collapsed.filter((line) => line.kind === "add")).toEqual(
    text.length > 25 ? expected.slice(0, 10) : expected,
  );
});

const resultEvent = (content: string, extra: object = {}): Event => ({
  seq: 9,
  createdAt: 0,
  type: "tool_result",
  payload: {
    tool_use_id: "tool",
    is_error: false,
    content,
    truncated: false,
    bytes: 0,
    ...extra,
  },
});
const row = fc.oneof(
  fc.string().filter((text) => !text.includes("\n")),
  fc.constantFrom("", " ", "\t", "  \t "),
);

test.prop([fc.array(row, { minLength: 1, maxLength: 20 })])(
  "開いた結果は、保存した本文の空白でない行をすべて順に、その行番号の seqLine 付きで出し、空白だけの行は出さない",
  (rows) => {
    const shown = rows.flatMap((text, seqLine) => (text.trim() === "" ? [] : [{ text, seqLine }]));
    fc.pre(shown.length > 0);
    const lines = eventLines(resultEvent(rows.join("\n")), "c1", "/project", null, true);
    expect(lines.slice(1)).toEqual(
      shown.map(({ text, seqLine }, index) => ({
        kind: "tool",
        text: `${index === 0 ? "  ⎿  " : "     "}${text}`,
        seq: 9,
        seqLine,
      })),
    );
  },
);

test.prop([fc.array(row, { minLength: 1, maxLength: 20 }), fc.boolean(), fc.nat({ max: 3 })])(
  "畳んだ結果は要約の 1 行だけを出す",
  (rows, error, images) => {
    const content = rows.join("\n");
    fc.pre(images > 0 || rows.some((text) => text.trim() !== ""));
    const lines = eventLines(
      resultEvent(content, {
        is_error: error,
        ...(images
          ? {
              images: Array.from({ length: images }, (_, index) => ({
                id: `image-${index}`,
                media_type: "image/png",
              })),
            }
          : {}),
      }),
      "c1",
      "/project",
    );
    expect(lines).toEqual([
      {
        kind: "tool",
        text: expect.stringMatching(/^ {2}▸ 結果を表示 \(.+\)$/),
        seq: 9,
        id: "result:9",
      },
    ]);
  },
);

test.prop([
  fc.array(
    fc.string().filter((text) => text.trim() !== "" && !text.includes("\n")),
    { minLength: 1, maxLength: 5 },
  ),
  fc.uniqueArray(fc.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/), { maxLength: 20 }),
  fc.nat({ max: 30 }),
])(
  "開いた結果は、本文の行の後に、保存できた画像ごとに k / n の行を並べ、保存できなかった画像があれば最後にその数の行を出す",
  (text, images, omitted) => {
    const lines = eventLines(
      resultEvent(text.join("\n"), {
        ...(images.length ? { images: images.map((id) => ({ id, media_type: "image/png" })) } : {}),
        ...(omitted ? { omitted_images: omitted } : {}),
      }),
      "c1",
      "/project",
      null,
      true,
    );
    expect(lines.slice(1)).toEqual([
      ...eventLines(resultEvent(text.join("\n")), "c1", "/project", null, true).slice(1),
      ...images.map((id, index) => ({
        kind: "image",
        text: `     画像 ${index + 1} / ${images.length}`,
        seq: 9,
        image: {
          url: `/api/conversations/c1/images/${id}`,
          alt: `画像 ${index + 1} / ${images.length}`,
        },
      })),
      ...(omitted
        ? [
            {
              kind: "tool",
              text: `     画像 ${omitted} 件は保存できなかったため表示できません`,
              seq: 9,
            },
          ]
        : []),
    ]);
  },
);

const GROUPED = new Set(["tool_use", "tool_result", "diff", "permission_decision"]);
const groupRecord = fc
  .record({
    type: fc.constantFrom(
      "tool_use",
      "tool_result",
      "diff",
      "permission_decision",
      "assistant_text",
      "user_message",
      "stopped",
      "turn_end",
    ),
    tool: fc.constantFrom("a", "b", "c"),
    error: fc.boolean(),
    rows: fc.nat({ max: 2 }),
  })
  .map(({ type, tool, error, rows }) => ({
    type,
    tool,
    error,
    rows: type === "turn_end" ? 0 : type === "diff" ? rows : Math.max(1, rows),
  }));
type GroupRecord = typeof groupRecord extends fc.Arbitrary<infer T> ? T : never;
function groupInput(records: GroupRecord[]) {
  return records.map((record, index) => {
    const seq = index + 1;
    const event = {
      seq,
      createdAt: seq,
      type: record.type,
      payload: { tool_use_id: record.tool, is_error: record.error },
    } as unknown as Event;
    return { event, lines: Array.from({ length: record.rows }, () => ({})) };
  });
}
const groupCase = fc
  .array(groupRecord, { maxLength: 30 })
  .chain((records) =>
    fc.tuple(
      fc.constant(records),
      fc.option(fc.integer({ min: 1, max: Math.max(1, records.length) }), { nil: null }),
    ),
  );

test.prop([groupCase])(
  "ツールの実行・結果・差分・許可の答えの行は、どれもちょうど 1 つのまとまりに入り、まとまりはそれらの行だけを含む",
  ([records, unread]) => {
    const groups = toolGroups(groupInput(records), unread);
    records.forEach((record, index) => {
      const containing = groups.filter((group) => group.from <= index && index < group.to);
      if (record.rows > 0 && GROUPED.has(record.type)) expect(containing).toHaveLength(1);
      if (record.rows > 0 && !GROUPED.has(record.type)) expect(containing).toHaveLength(0);
    });
    for (const group of groups) {
      expect(GROUPED.has(records[group.from].type) && records[group.from].rows > 0).toBe(true);
      expect(GROUPED.has(records[group.to - 1].type) && records[group.to - 1].rows > 0).toBe(true);
    }
  },
);

test.prop([groupCase])(
  "隣り合うまとまりの間には、ほかの行か未読の区切りが 1 行以上ある",
  ([records, unread]) => {
    const groups = toolGroups(groupInput(records), unread);
    groups.slice(1).forEach((group, index) => {
      const between = records.slice(groups[index].to, group.from);
      const other = between.some((record) => record.rows > 0 && !GROUPED.has(record.type));
      expect(other || group.from + 1 === unread).toBe(true);
    });
  },
);

test.prop([groupCase])(
  "件数の和はツールの実行と実行の無い結果の数の和に等しく、失敗の件数の和は失敗した結果の数に等しい",
  ([records, unread]) => {
    const groups = toolGroups(groupInput(records), unread);
    const groupOf = (index: number) =>
      groups.find((group) => group.from <= index && index < group.to);
    const runs = records.filter((record) => record.rows > 0 && record.type === "tool_use").length;
    const orphans = records.filter(
      (record, index) =>
        record.rows > 0 &&
        record.type === "tool_result" &&
        !records.some(
          (use, at) =>
            at < index &&
            use.rows > 0 &&
            use.type === "tool_use" &&
            use.tool === record.tool &&
            groupOf(at) === groupOf(index),
        ),
    ).length;
    const failures = records.filter(
      (record) => record.rows > 0 && record.type === "tool_result" && record.error,
    ).length;
    expect(groups.reduce((sum, group) => sum + group.count, 0)).toBe(runs + orphans);
    expect(groups.reduce((sum, group) => sum + group.failed, 0)).toBe(failures);
  },
);

test.prop([
  fc.array(
    fc.record({
      choices: fc.array(
        fc.string().filter((text) => text !== "" && !text.includes("\n")),
        {
          maxLength: 2,
        },
      ),
      text: fc.option(
        fc.array(fc.string(), { minLength: 1, maxLength: 3 }).map((rows) => rows.join("\n")),
        { nil: null },
      ),
    }),
    { minLength: 1, maxLength: 4 },
  ),
])("質問への回答は改行ごとに別の行になり、行をつなぐと回答の文に戻る", (answers) => {
  const event: Event = {
    seq: 5,
    createdAt: 0,
    type: "answer",
    payload: {
      request_id: "r",
      answers: Object.fromEntries(answers.map((answer, index) => [String(index), answer])),
      as_message: false,
    },
  };
  const [speaker, ...body] = eventLines(event, "c1", "/project");
  expect(speaker).toEqual({ kind: "speaker", text: "あなた", seq: 5 });
  expect(body.every((line) => line.kind === "text" && !line.text.includes("\n"))).toBe(true);
  expect(body.map((line) => line.seqLine)).toEqual(body.map((_, index) => index));
  expect(body.map((line) => line.text).join("\n")).toBe(
    answers
      .map(
        (answer, index) =>
          `Q${index + 1}: ${[answer.choices.join("、"), answer.text].filter(Boolean).join(": ")}`,
      )
      .join("\n"),
  );
});
