import { fc, test } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import { acceptCompletion, findCompletionWord, type CompletionTrigger } from "./completion-window";

const triggers: CompletionTrigger[] = [
  { char: "/", anywhere: false },
  { char: "@", anywhere: true },
];
const character = fc.constantFrom("a", "Z", "9", "/", "@", " ", "\n", "。", "漢", "🦊", "-", "　");
const text = fc.array(character, { maxLength: 12 }).map((characters) => characters.join(""));
const blank = /\s/;
const allowedAt = (value: string, index: number, trigger: CompletionTrigger) =>
  value[index] === trigger.char &&
  (index === 0 || (trigger.anywhere && !/[A-Za-z0-9]/.test(value[index - 1])));

test.prop([text, fc.nat()])(
  "語があれば、書き出しの文字で始まってカーソルの直前で終わり、空白と改行と、後ろに認める位置の書き出しの文字を含まない",
  (value, at) => {
    const cursor = at % (value.length + 1);
    const word = findCompletionWord(value, cursor, triggers);
    if (!word) return;
    const trigger = triggers[word.index];
    const body = value.slice(word.from + 1, cursor);
    expect({
      start: allowedAt(value, word.from, trigger),
      to: word.to,
      query: word.query,
      blank: blank.test(body),
      inner: Array.from({ length: body.length }, (_, offset) => word.from + 1 + offset).some((at) =>
        triggers.some((other) => allowedAt(value, at, other)),
      ),
    }).toEqual({ start: true, to: cursor, query: body, blank: false, inner: false });
  },
);

const plain = fc
  .array(fc.constantFrom("a", "Z", "9", "-", ".", "漢", "🦊"), { maxLength: 6 })
  .map((characters) => characters.join(""));
test.prop([
  fc.constantFrom("", "直して。", "見て ", "行\n"),
  fc.constantFrom(...triggers.keys()),
  plain,
  text,
])(
  "認める位置に書き出しの文字を置いて空白の無い文字を続けると、そこからカーソルまでが語になる",
  (before, index, body, after) => {
    const trigger = triggers[index];
    const prefix = trigger.anywhere ? before : "";
    const value = `${prefix}${trigger.char}${body}${after}`;
    const cursor = prefix.length + 1 + body.length;
    expect(findCompletionWord(value, cursor, triggers)).toEqual({
      index,
      from: prefix.length,
      to: cursor,
      query: body,
    });
  },
);

test.prop([text, text, plain, plain])(
  "候補を入れた本文は、語の前の文、入れる文、空白 1 つ (カーソルのすぐ後ろが空白なら無し)、カーソルの後ろの文をつなぎ、カーソルを空白の後ろに置く",
  (before, after, typed, insert) => {
    const value = `${before}${typed}${after}`;
    const word = { from: before.length, to: before.length + typed.length };
    const space = /^[^\S\n]/.test(after) ? "" : " ";
    expect(acceptCompletion(value, word, insert)).toEqual({
      text: `${before}${insert}${space}${after}`,
      cursor: before.length + insert.length + 1,
    });
  },
);

test.prop([text, text, plain, plain])(
  "語を続ける候補を入れた本文は、語の前の文、入れる文、カーソルの後ろの文を空白を置かずにつなぎ、カーソルを入れる文の直後に置く",
  (before, after, typed, insert) => {
    const value = `${before}${typed}${after}`;
    const word = { from: before.length, to: before.length + typed.length };
    expect(acceptCompletion(value, word, insert, true)).toEqual({
      text: `${before}${insert}${after}`,
      cursor: before.length + insert.length,
    });
  },
);

it.each([
  { value: "/dev 設計して", cursor: 4, word: { index: 0, from: 0, to: 4, query: "dev" } },
  { value: "直して。@src/or", cursor: 11, word: { index: 1, from: 4, to: 11, query: "src/or" } },
  { value: "@src/a.ts。@sr", cursor: 13, word: { index: 1, from: 10, to: 13, query: "sr" } },
  { value: "mail@example", cursor: 12, word: null },
  { value: "本文 /dev", cursor: 7, word: null },
  { value: "＠src", cursor: 4, word: null },
])("本文 $value のカーソル $cursor の語を取り出す", ({ value, cursor, word }) => {
  expect(findCompletionWord(value, cursor, triggers)).toEqual(word);
});
