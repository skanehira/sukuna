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
