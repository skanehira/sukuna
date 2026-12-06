import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { App } from "../App";
import { BufferController } from "../buffer/controller";
import { ItemWindow } from "../items/ItemWindow";
import type { NotificationItem } from "../../shared/inbox/notification";
import { createNotificationCenter } from "../lib/notifications";
import { NotificationCenter, createNotificationArea } from "./NotificationCenter";

afterEach(() => cleanup());

const item = (id: string, minute: number, url: string | null) =>
  ({
    id,
    kind: "decision",
    level: "info",
    title: `会話 ${id} (shop-api)`,
    body: "どちらにしますか",
    url,
    created_at: new Date(2026, 11, 6, 15, minute).toISOString(),
  }) satisfies NotificationItem;

function mount(items: NotificationItem[]) {
  const navigate = vi.fn();
  const reload = vi.fn();
  const dismiss = vi.fn(async (_ids: string[]) => {});
  const controller = new BufferController();
  const center = createNotificationCenter({
    api: { list: async () => items, dismiss },
    report: (message) => controller.notify(message, "error"),
    schedule: () => () => {},
    now: () => new Date(2026, 11, 6, 16, 0).getTime(),
    id: () => "local",
  });
  for (const payload of items)
    center.receive({ topic: "app", seq: 1, type: "notification", payload });
  act(() => center.collapse());
  const area = createNotificationArea(controller, center, { navigate, reload });
  const stop = area.register();
  render(
    <App
      controller={controller}
      main={<ItemWindow side="main" lines={[{ kind: "text", text: "本文" }]} onReady={() => {}} />}
      notifications={<NotificationCenter center={center} area={area} />}
    />,
  );
  act(() => controller.focus("main"));
  const press = (...keys: string[]) => {
    for (const key of keys)
      act(() => {
        fireEvent.keyDown(document.activeElement!, { key });
      });
  };
  const cards = () =>
    within(screen.getByRole("listbox", { name: "通知の一覧" }))
      .queryAllByRole("option")
      .map(
        (card) => `${card.getAttribute("aria-label")}${card.ariaSelected === "true" ? " *" : ""}`,
      );
  return { controller, center, navigate, dismiss, press, cards, stop };
}

it("（US-024）Space u で通知の領域に移り、j / k で選んで dd で消し、Enter で開き、Esc で元のウィンドウへ戻るまでをキーボードだけで行える", async () => {
  const f = mount([
    item("a", 1, "/conversations/a"),
    item("b", 2, "/issues/b"),
    item("c", 3, null),
  ]);
  const main = document.activeElement;

  f.press(" ", "u");
  const opened = {
    focused: document.activeElement === screen.getByRole("listbox", { name: "通知の一覧" }),
    cards: f.cards(),
    mode: f.controller.snapshot().mode,
  };
  f.press("j");
  const moved = f.cards();
  f.press("k", "k");
  const header = screen.getByRole("button", { name: "表示を減らす" }).getAttribute("aria-current");
  f.press("j", "d", "d");
  const dismissed = f.cards();
  f.press("Escape");
  const closed = {
    area: screen.queryByRole("region", { name: "通知" }),
    back: document.activeElement === main,
  };
  f.press(" ", "u", "j");
  await act(async () => {
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
  });

  expect({
    opened,
    moved,
    header,
    dismissed,
    closed,
    sent: f.dismiss.mock.calls,
    navigated: f.navigate.mock.calls,
    after: {
      area: screen.queryByRole("region", { name: "通知" }),
      active: f.controller.snapshot().active,
    },
  }).toEqual({
    opened: {
      focused: true,
      cards: ["会話 c (shop-api) *", "会話 b (shop-api)", "会話 a (shop-api)"],
      mode: "NORMAL",
    },
    moved: ["会話 c (shop-api)", "会話 b (shop-api) *", "会話 a (shop-api)"],
    header: "true",
    dismissed: ["会話 b (shop-api) *", "会話 a (shop-api)"],
    closed: { area: null, back: true },
    sent: [[["c"]], [["a"]]],
    navigated: [["/conversations/a"]],
    after: { area: null, active: "main" },
  });
});

it("0 件で Space u を押すと「通知はありません」の一覧を開き、「すべて消す」を出さない", () => {
  const f = mount([]);
  f.press(" ", "u");
  const list = screen.getByRole("listbox", { name: "通知の一覧" });
  expect({
    text: list.textContent,
    current: screen.getByRole("button", { name: "表示を減らす" }).getAttribute("aria-current"),
  }).toEqual({ text: "通知表示を減らす通知はありません", current: "true" });
});

it("バナーのカードを押すと、開き先の無い通知はフォーカスを変えずに消える", () => {
  const f = mount([]);
  act(() =>
    f.center.receive({
      topic: "app",
      seq: 1,
      type: "notification",
      payload: item("x", 1, null),
    }),
  );
  const banner = screen.getByRole("region", { name: "新しい通知" });
  const focused = document.activeElement;
  fireEvent.mouseDown(within(banner).getByRole("option"));
  fireEvent.click(within(banner).getByRole("option"));
  expect({
    banner: screen.queryByRole("region", { name: "新しい通知" }),
    focusKept: document.activeElement === focused,
    sent: f.dismiss.mock.calls,
    navigated: f.navigate.mock.calls,
  }).toEqual({ banner: null, focusKept: true, sent: [[["x"]]], navigated: [] });
});
