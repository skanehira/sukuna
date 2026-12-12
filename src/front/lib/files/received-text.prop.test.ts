import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { matchReceivedText } from "./received-text";

const fragment = fc.array(fc.constantFrom("a", "b", "😀", "\n")).map((parts) => parts.join(""));

test.prop([fragment, fragment, fragment, fragment, fragment])(
  "発言の選択範囲の前後に文字や行を補っても、同じ文字の連続した範囲を指す",
  (before, selected, after, left, right) => {
    const span = "[" + selected + "]";
    const map = matchReceivedText(
      { from: 3, text: before + span + after },
      { from: 7, text: before + left + span + right + after },
    );
    expect(map?.(3 + before.length, 3 + before.length + span.length)).toBe(
      7 + before.length + left.length,
    );
  },
);

const row = fc
  .array(fc.constantFrom("a", "b", "😀"), { minLength: 1 })
  .map((parts) => parts.join(""));

test.prop([row, row])(
  "同じ行が補われたときは切断の前に受け取った行を前に、復帰後の行を後ろに残す",
  (first, last) => {
    const left = first + "\n";
    const right = last + "\n";
    const received = left + right;
    const text = left + left + right + right;
    const map = matchReceivedText(
      { from: 3, text: received, breaks: [left.length] },
      { from: 7, text },
    );
    expect([map?.(3), map?.(3 + left.length), map?.(3, 3 + received.length)]).toEqual([
      7,
      7 + text.length - right.length,
      undefined,
    ]);
  },
);

test.prop([row, row, row])(
  "元の行を含む長い行を前後に補ったときも、行の先頭と末尾は元の行に対応する",
  (text, prefix, suffix) => {
    const before = `${prefix}${text}\n`;
    const map = matchReceivedText(
      { from: 0, text },
      { from: 7, text: before + text + "\n" + text + suffix },
    );
    expect([map?.(0), map?.(text.length - 1)]).toEqual([
      7 + before.length,
      7 + before.length + text.length - 1,
    ]);
  },
);

test.prop([row, row])(
  "切断が続いても各区間は後続の区間より前で最後に一致する位置に残り、確定時の続きには移らない",
  (first, last) => {
    const a = "[" + first + "]\n";
    const b = "(" + last + ")";
    const prefix = a + a + "\n";
    const middle = a + b + "\n";
    const map = matchReceivedText(
      { from: 0, text: a + a + b, breaks: [a.length, a.length * 2] },
      { from: 0, text: prefix + middle + b + " plus\n" + a },
    );
    expect([map?.(0), map?.(a.length), map?.(a.length * 2)]).toEqual([
      0,
      prefix.length,
      prefix.length + middle.length,
    ]);
  },
);

test.prop([row])(
  "復帰後に受け取った区間が分かれても、切断前の文字は後ろの同じ行に移らない",
  (text) => {
    const map = matchReceivedText(
      { from: 0, text: text + "\n左\n右", breaks: [text.length] },
      { from: 0, text: text + " plus\n" + text + "\n左\n中\n右" },
    );
    expect([map?.(0, text.length), map?.(text.length + 1, text.length + 4)]).toEqual([
      0,
      undefined,
    ]);
  },
);

test.prop([row, row])(
  "前後の区間に行が補われても、完全に一致する区間は受信順に合う最後の位置を保つ",
  (first, last) => {
    const a = "[" + first + "]\n";
    const b = "(" + last + ")\n";
    const prefix = "左\n右\n";
    const middle = "東\n西\n";
    const text = prefix + a + middle + b;
    const through = prefix.length + a.length;
    const before = "左\n中\n右\n" + a;
    const after = before + a + "東\n中\n西\n" + b;
    const map = matchReceivedText(
      { from: 0, text, breaks: [0, prefix.length, through, through + middle.length] },
      { from: 0, text: after + b + a },
    );
    expect([
      map?.(prefix.length, through),
      map?.(through, through + middle.length),
      map?.(through + middle.length, text.length),
    ]).toEqual([before.length, undefined, after.length]);
  },
);

test.prop([row])(
  "先に受け取った行より前にしか区間全体が無ければ、行の後ろで対応する文字を探す",
  (value) => {
    const run = "右" + value;
    const first = "左";
    const map = matchReceivedText(
      { from: 0, text: first + run, breaks: [0, first.length] },
      { from: 0, text: run + first + "右中" + value },
    );
    expect([map?.(0), map?.(1), map?.(2)]).toEqual([run.length, run.length + 1, run.length + 3]);
  },
);
