import { fc, test } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import {
  acceptCompletion,
  findCompletionWord,
  placeCandidateWindow,
  type CompletionTrigger,
} from "./completion-window";

type StartTrigger = Extract<CompletionTrigger, { char: string }>;
const triggers: StartTrigger[] = [
  { char: "/", anywhere: false },
  { char: "@", anywhere: true },
];
const character = fc.constantFrom("a", "Z", "9", "/", "@", " ", "\n", "。", "漢", "🦊", "-", "　");
const text = fc.array(character, { maxLength: 12 }).map((characters) => characters.join(""));
const blank = /\s/;
const allowedAt = (value: string, index: number, trigger: StartTrigger) =>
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

test.prop([text, fc.nat()])(
  "本文の全体の語は、改行の無い本文では本文の先頭からカーソルの直前までに等しく、改行を含む本文では無い",
  (value, at) => {
    const cursor = at % (value.length + 1);
    expect(findCompletionWord(value, cursor, [{ whole: true }])).toEqual(
      value.includes("\n")
        ? null
        : { index: 0, from: 0, to: cursor, query: value.slice(0, cursor), whole: true },
    );
  },
);

test.prop([text, fc.nat(), plain, fc.boolean()])(
  "本文の全体の語に候補を入れた本文は、語を続けるかによらず入れる文だけになり、カーソルを末尾に置く",
  (value, at, insert, continues) => {
    const cursor = at % (value.length + 1);
    expect(
      acceptCompletion(value, { from: 0, to: cursor, whole: true }, insert, continues),
    ).toEqual({ text: insert, cursor: insert.length });
  },
);

it.each([
  { value: "直して。@src/or", cursor: 11, word: { index: 1, from: 4, to: 11, query: "src/or" } },
  { value: "@src/a.ts。@sr", cursor: 13, word: { index: 1, from: 10, to: 13, query: "sr" } },
  { value: "mail@example", cursor: 12, word: null },
  { value: "本文 /dev", cursor: 7, word: null },
  { value: "＠src", cursor: 4, word: null },
])("本文 $value のカーソル $cursor の語を取り出す", ({ value, cursor, word }) => {
  expect(findCompletionWord(value, cursor, triggers)).toEqual(word);
});

const coordinate = fc.integer({ min: -2000, max: 4000 });
const span = (min: number) =>
  fc.tuple(coordinate, fc.integer({ min, max: 2000 })).map(([top, size]) => ({
    top,
    bottom: top + size,
  }));
const placementInput = fc.record({
  line: span(0),
  visible: span(1),
  anchor: coordinate,
  frame: fc
    .record({ left: coordinate, width: fc.integer({ min: 1, max: 2000 }), box: span(1) })
    .map(({ left, width, box }) => ({ left, width, top: box.top, bottom: box.bottom })),
  maxHeight: fc.integer({ min: 1, max: 600 }),
  viewportBottom: coordinate,
});
type Span = { top: number; bottom: number };
const clampLine = ({ line, visible }: { line: Span; visible: Span }) => ({
  top: Math.min(Math.max(line.top, visible.top), visible.bottom),
  bottom: Math.min(Math.max(line.bottom, visible.top), visible.bottom),
});

test.prop([placementInput])(
  "下に出すときは、ウィンドウの上端が見える範囲に寄せた語の行の下端にあり、最大の高さを足しても画面の下端を越えない",
  (input) => {
    const placed = placeCandidateWindow(input);
    if (placed.side !== "below") return;
    const line = clampLine(input);
    const top = input.frame.top + placed.top;
    expect({ top, fits: top + input.maxHeight <= input.viewportBottom }).toEqual({
      top: line.bottom,
      fits: true,
    });
  },
);

test.prop([placementInput])(
  "上に出すのは下に出すと画面の下端を越えるときだけで、ウィンドウの下端が見える範囲に寄せた語の行の上端にある",
  (input) => {
    const placed = placeCandidateWindow(input);
    const line = clampLine(input);
    const overflows = line.bottom + input.maxHeight > input.viewportBottom;
    expect({
      side: placed.side,
      bottom: placed.side === "above" ? input.frame.bottom - placed.bottom : null,
    }).toEqual({ side: overflows ? "above" : "below", bottom: overflows ? line.top : null });
  },
);

test.prop([placementInput])(
  "ウィンドウの左端と右端は入力欄の枠の中に収まり、収まるなら左端は語の書き出しの文字の位置にある",
  (input) => {
    const { left, width } = placeCandidateWindow(input);
    const wanted = input.anchor - input.frame.left;
    const fits = wanted >= 0 && wanted + width <= input.frame.width;
    expect({
      inside: left >= 0 && left + width <= input.frame.width,
      aligned: !fits || left === wanted,
    }).toEqual({ inside: true, aligned: true });
  },
);

const frame = { left: 100, width: 800, top: 600, bottom: 800 };
it.each([
  {
    name: "最大の高さがちょうど行の下に収まるので、行のすぐ下",
    line: { top: 700, bottom: 724 },
    visible: { top: 640, bottom: 780 },
    viewportBottom: 990,
    placed: { side: "below", top: 124, left: 20, width: 640 },
  },
  {
    name: "最大の高さが行の下に 1px 収まらないので、行のすぐ上",
    line: { top: 700, bottom: 724 },
    visible: { top: 640, bottom: 780 },
    viewportBottom: 989,
    placed: { side: "above", bottom: 100, left: 20, width: 640 },
  },
  {
    name: "行が見える範囲より上にあるので、見える範囲の上端を行とみなす",
    line: { top: 580, bottom: 604 },
    visible: { top: 640, bottom: 780 },
    viewportBottom: 900,
    placed: { side: "above", bottom: 160, left: 20, width: 640 },
  },
  {
    name: "行が見える範囲より下にあるので、見える範囲の下端を行とみなす",
    line: { top: 800, bottom: 824 },
    visible: { top: 640, bottom: 780 },
    viewportBottom: 900,
    placed: { side: "above", bottom: 20, left: 20, width: 640 },
  },
])("置き場所の計算: $name", ({ line, visible, viewportBottom, placed }) => {
  expect(
    placeCandidateWindow({ line, visible, anchor: 120, frame, maxHeight: 266, viewportBottom }),
  ).toEqual(placed);
});
