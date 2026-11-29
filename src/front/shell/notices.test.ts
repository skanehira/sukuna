import { expect, it } from "vite-plus/test";
import { createNotices } from "./notices";

it("処理の結果がエラーに替わると、前のエラーの開き先を持ち越さない", () => {
  const notices = createNotices({ schedule: () => () => {} });
  notices.notify("復元しています", "info");
  notices.notify("設計書の変更がぶつかりました", "error", "/conversations/design");

  notices.replaceInfoWithResult("復元しています", "復元できませんでした", "error");

  expect(notices.snapshot()).toEqual({ error: "復元できませんでした", info: null });
});
