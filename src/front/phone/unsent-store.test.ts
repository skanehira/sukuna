import { expect, it } from "vite-plus/test";
import { createUnsentStore } from "./unsent-store";

const week = 7 * 24 * 60 * 60 * 1000;

it.each([
  { label: "ちょうど 7 日前", age: week, kept: true },
  { label: "7 日より 1 ミリ秒古い", age: week + 1, kept: false },
])("アプリを開いたとき、$label に残した未送信を残すかを決める", ({ age, kept }) => {
  const now = 10 * week;
  const unsent = createUnsentStore(window.localStorage, { now: () => now });
  unsent.save("c1", {
    text: "続き",
    reason: null,
    editedAt: now - age,
    images: false,
    answers: null,
  });

  unsent.prune();

  expect(unsent.get("c1") !== null).toBe(kept);
});
