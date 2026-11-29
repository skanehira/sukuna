import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { eventLines } from "./lines";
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
        kind: "tool",
        text: `     画像 ${index + 1} / ${images.length} (Enter で元の大きさで開く)`,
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
