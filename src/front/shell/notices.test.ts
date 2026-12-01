import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createNotices } from "./notices";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  return createNotices({
    schedule: (fn, ms) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
  });
}

it("処理の結果がエラーに替わると、前のエラーの開き先を持ち越さない", () => {
  const notices = createNotices({ schedule: () => () => {} });
  notices.notify("復元しています", "info");
  notices.notify("設計書の変更がぶつかりました", "error", "/conversations/design");

  notices.replaceInfoWithResult("復元しています", "復元できませんでした", "error");

  expect(notices.snapshot()).toEqual({ error: "復元できませんでした", info: null });
});

it("エラーは出てから9秒では残り、10秒たつと消える", () => {
  const notices = setup();
  notices.notify("保存できません", "error", "/conversations/c");

  vi.advanceTimersByTime(9999);
  expect(notices.snapshot()).toEqual({
    error: "保存できません",
    errorUrl: "/conversations/c",
    info: null,
  });
  vi.advanceTimersByTime(1);
  expect(notices.snapshot()).toEqual({ error: null, info: null });
});

it("2件目のエラーが出ると、そこから10秒数え直して消す", () => {
  const notices = setup();
  notices.notify("古いエラー", "error");
  vi.advanceTimersByTime(5000);
  notices.notify("新しいエラー", "error");

  vi.advanceTimersByTime(9999);
  expect(notices.snapshot()).toEqual({ error: "新しいエラー", info: null });
  vi.advanceTimersByTime(1);
  expect(notices.snapshot()).toEqual({ error: null, info: null });
});

it("タブが隠れているあいだはエラーを消さず、見えるようになってから10秒で消す", () => {
  const notices = setup();
  notices.notify("保存できません", "error");
  notices.visibility(false);

  vi.advanceTimersByTime(60_000);
  expect(notices.snapshot()).toEqual({ error: "保存できません", info: null });
  notices.visibility(true);
  vi.advanceTimersByTime(9999);
  expect(notices.snapshot()).toEqual({ error: "保存できません", info: null });
  vi.advanceTimersByTime(1);
  expect(notices.snapshot()).toEqual({ error: null, info: null });
});

it("見えたまま8秒たってから隠して見せ直すと、続きからではなく最初から10秒数える", () => {
  const notices = setup();
  notices.notify("保存できません", "error");
  vi.advanceTimersByTime(8000);
  notices.visibility(false);
  notices.visibility(true);

  vi.advanceTimersByTime(9999);
  expect(notices.snapshot()).toEqual({ error: "保存できません", info: null });
  vi.advanceTimersByTime(1);
  expect(notices.snapshot()).toEqual({ error: null, info: null });
});

it("タブが隠れてから出たエラーは、見えるようになってから10秒で消す", () => {
  const notices = setup();
  notices.visibility(false);
  notices.notify("保存できません", "error");
  notices.replaceInfoWithResult("", "復元できませんでした", "error");

  vi.advanceTimersByTime(10_000);
  expect(notices.snapshot()).toEqual({ error: "復元できませんでした", info: null });
  notices.visibility(true);
  vi.advanceTimersByTime(9999);
  expect(notices.snapshot()).toEqual({ error: "復元できませんでした", info: null });
  vi.advanceTimersByTime(1);
  expect(notices.snapshot()).toEqual({ error: null, info: null });
});

it("復元の失敗としてお知らせに替えて出したエラーも、10秒で消える", () => {
  const notices = setup();
  notices.notify("復元しています");
  notices.replaceInfoWithResult("復元しています", "復元できませんでした", "error");

  vi.advanceTimersByTime(9999);
  expect(notices.snapshot()).toEqual({ error: "復元できませんでした", info: null });
  vi.advanceTimersByTime(1);
  expect(notices.snapshot()).toEqual({ error: null, info: null });
});

it("更新の案内と復元が済んだ結果の文は、エラーが時間で消えても残る", () => {
  const notices = setup();
  notices.showUpdate("アプリが更新されました。");
  notices.replaceInfoWithResult("", "バックアップから戻しました。", "info");
  notices.notify("保存できません", "error");

  vi.advanceTimersByTime(60_000);
  expect(notices.snapshot()).toEqual({
    error: null,
    info: null,
    result: "バックアップから戻しました。",
    update: "アプリが更新されました。",
  });
});

it("ほかのお知らせは4秒で消え、その間に出たエラーは10秒まで残る", () => {
  const notices = setup();
  notices.notify("保存できません", "error");
  vi.advanceTimersByTime(1000);
  notices.notify("保存しました");

  vi.advanceTimersByTime(3999);
  expect(notices.snapshot()).toEqual({ error: "保存できません", info: "保存しました" });
  vi.advanceTimersByTime(1);
  expect(notices.snapshot()).toEqual({ error: "保存できません", info: null });
  vi.advanceTimersByTime(4999);
  expect(notices.snapshot()).toEqual({ error: "保存できません", info: null });
  vi.advanceTimersByTime(1);
  expect(notices.snapshot()).toEqual({ error: null, info: null });
});
