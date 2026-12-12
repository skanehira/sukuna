import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import type { QueuedInstruction } from "../domain/conversation-store";
import { deferredInstruction } from "./accepted-delivery";

function combine(entries: Pick<QueuedInstruction, "text" | "images" | "deliveryContext">[]) {
  const identity = { id: "new", conversationId: "c", createdAt: 1, clientId: null };
  return deferredInstruction({
    ...identity,
    prefix: "差し戻し",
    queue: entries.map((entry, position) => ({
      ...identity,
      ...entry,
      id: String(position),
      position,
    })),
    input: { text: "", images: [], origin: "developer" },
  });
}

test.prop([
  fc.array(fc.constantFrom("画像", "案内付きの画像", "引用", "指示", "回答"), {
    minLength: 1,
    maxLength: 12,
  }),
])(
  "画像だけの指示と本文をまとめても、編集範囲から区切りの改行や引用を除いた原文と画像を復元できる",
  (kinds) => {
    const entries = kinds.map((kind, index) => ({
      text: kind === "画像" ? "" : kind + index,
      images: kind === "画像" || kind === "案内付きの画像" ? [String(index)] : [],
      deliveryContext:
        kind === "回答"
          ? { answerDerived: true }
          : kind === "引用"
            ? { stockIds: [String(index)] }
            : kind === "案内付きの画像"
              ? {
                  original: { text: "", images: [String(index)] },
                  originalRanges: [{ from: 0, to: 0 }],
                }
              : undefined,
    }));
    const combined = combine(entries);
    const text = entries
      .filter((_, index) => kinds[index] === "指示" || kinds[index] === "回答")
      .map(({ text }) => text)
      .join("\n\n");
    const images = entries.flatMap((entry) => entry.images);
    const restored = (combined.deliveryContext?.originalRanges ?? [])
      .map(({ from, to }) => combined.text.slice(from, to))
      .filter(Boolean)
      .join("\n\n");
    expect({ text: restored, images: combined.deliveryContext?.original?.images ?? [] }).toEqual({
      text,
      images,
    });
  },
);

test.prop([
  fc.boolean(),
  fc.boolean(),
  fc.boolean(),
  fc.constantFrom("同じ文", "回答を変更\n\n追記", "\n回答\n"),
])(
  "旧版の回答と指示を再びまとめると、回答の位置や引用の有無にかかわらず編集範囲に原文全体が残る",
  (first, quoted, image, answer) => {
    const normal = "同じ文";
    const quote = answer === normal ? "引用" : normal;
    const gap = quoted ? "\n\n" + quote + "\n\n" : "\n\n";
    const head = "前置き\n\n";
    const bodies = first ? [answer, normal] : [normal, answer];
    const from = head.length + (first ? answer.length + gap.length : 0);
    const images = image ? ["添付"] : [];
    const original = { text: bodies.join("\n\n"), images };
    const old = {
      text: head + bodies.join(gap),
      images,
      deliveryContext: {
        original,
        originalRanges: [{ from: image ? from - 2 : from, to: from + normal.length }],
      },
    };
    const combined = combine([combine([old]), { text: "追加指示", images: [] }]);
    const restored = combined.deliveryContext?.originalRanges
      ?.map(({ from, to }) => combined.text.slice(from, to))
      .join("\n\n");
    expect(restored).toBe(original.text + "\n\n追加指示");
  },
);

test.prop([fc.string({ minLength: 1, maxLength: 30 })])(
  "差し戻し時に書いた本文と同じ文が引用にあっても、末尾に付けた本文だけを編集できる",
  (part) => {
    const text = "本文" + part;
    const combined = deferredInstruction({
      id: "new",
      conversationId: "c",
      createdAt: 1,
      input: { text: text + "\n\n" + text, images: [], origin: "developer" },
      queue: [],
      original: { text, images: [] },
    });
    expect(combined.deliveryContext?.originalRanges).toEqual([
      { from: text.length + 2, to: text.length * 2 + 2 },
    ]);
  },
);
