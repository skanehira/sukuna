import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { deliveryRanges } from "./delivery-ranges";

test.prop([fc.boolean(), fc.boolean(), fc.string({ maxLength: 30 })])(
  "旧版の回答と画像を復元すると、引用を挟む空欄を保ち、隣り合う空欄との区切りは本文に含めない",
  (first, adjacent, part) => {
    const answer = "回答" + part + "。";
    const quote = "ストックの引用";
    const text = first ? answer + "\n\n" + quote : quote + "\n\n" + answer;
    const from = first ? 0 : quote.length + 2;
    const at = first ? (adjacent ? answer.length + 2 : text.length) : adjacent ? quote.length : 0;
    const body = { from, to: from + answer.length };
    const blank = { from: at, to: at };
    const ranges = deliveryRanges(text, { text: answer, images: ["画像"] }, [blank]);
    expect(ranges).toEqual(adjacent ? [body] : first ? [body, blank] : [blank, body]);
  },
);
