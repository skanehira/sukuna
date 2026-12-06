import { expect, it } from "vite-plus/test";
import { watchVisibility } from "./visibility";

it("タブの見え方が変わるたびに、会話と通知の領域へ伝える", () => {
  const reported: [string, boolean][] = [];
  const tab: EventTarget & { visibilityState: DocumentVisibilityState } = Object.assign(
    new EventTarget(),
    { visibilityState: "hidden" as const },
  );
  const stop = watchVisibility(tab, {
    conversations: { visibility: (visible) => reported.push(["conversations", visible]) },
    notifications: { visibility: (visible) => reported.push(["notifications", visible]) },
  });
  tab.visibilityState = "visible";
  tab.dispatchEvent(new Event("visibilitychange"));
  stop();
  tab.dispatchEvent(new Event("visibilitychange"));
  expect(reported).toEqual([
    ["conversations", false],
    ["notifications", false],
    ["conversations", true],
    ["notifications", true],
  ]);
});
