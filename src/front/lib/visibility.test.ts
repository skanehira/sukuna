import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createNotices } from "../shell/notices";
import { watchVisibility } from "./visibility";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("隠れたタブで開いたページのエラーは10秒たっても残り、タブが見えるようになってから10秒で消える", () => {
  const notices = createNotices({
    schedule: (fn, ms) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
  });
  const tab: EventTarget & { visibilityState: DocumentVisibilityState } = Object.assign(
    new EventTarget(),
    { visibilityState: "hidden" as const },
  );
  watchVisibility(tab, { conversations: { visibility: () => {} }, notices });

  notices.notify("保存できません", "error");
  vi.advanceTimersByTime(10_000);
  expect(notices.snapshot()).toEqual({ error: "保存できません", info: null });

  tab.visibilityState = "visible";
  tab.dispatchEvent(new Event("visibilitychange"));
  vi.advanceTimersByTime(10_000);
  expect(notices.snapshot()).toEqual({ error: null, info: null });
});
