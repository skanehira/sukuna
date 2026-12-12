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
