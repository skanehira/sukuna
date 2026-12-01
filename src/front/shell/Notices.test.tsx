import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { createNotices, Notices } from "./notices";

afterEach(() => {
  cleanup();
});

function setup(open?: (url: string) => void) {
  const notices = createNotices({ schedule: () => () => {} });
  render(<Notices notices={notices} open={open} />);
  return notices;
}

const all = {
  error: "保存できません",
  info: "保存しました",
  result: "バックアップから戻しました。",
  update: "アプリが更新されました。",
};

it.each([
  { role: "alert", name: "エラーのお知らせ", left: { ...all, error: null } },
  {
    role: "alert",
    name: "アプリの更新",
    left: { error: all.error, info: all.info, result: all.result },
  },
  {
    role: "status",
    name: "操作の結果",
    left: { error: all.error, info: all.info, update: all.update },
  },
  { role: "status", name: "お知らせ", left: { ...all, info: null } },
])(
  "開き先の無い「$name」は、押し下げてもフォーカスを移さず、押すとそれだけが消える",
  ({ role, name, left }) => {
    const notices = setup(vi.fn());
    act(() => {
      notices.showUpdate(all.update);
      notices.replaceInfoWithResult("", all.result, "info");
      notices.notify(all.error, "error");
      notices.notify(all.info);
    });
    const notice = screen.getByRole(role, { name });

    expect(fireEvent.mouseDown(notice)).toBe(false);
    fireEvent.click(notice);

    expect(notices.snapshot()).toEqual(left);
  },
);

it("開き先のあるお知らせは、押し下げを止めず、押すとその開き先を開いてお知らせを残す", () => {
  const open = vi.fn<(url: string) => void>();
  const notices = setup(open);
  act(() => {
    notices.notify("設計書の変更がぶつかりました", "error", "/conversations/design");
    notices.notify("c: どちらですか", "info", "/conversations/c");
  });
  const error = screen.getByRole("button", { name: "設計書の変更がぶつかりました" });

  expect(fireEvent.mouseDown(error)).toBe(true);
  fireEvent.click(error);
  fireEvent.click(screen.getByRole("button", { name: "c: どちらですか" }));

  expect(open.mock.calls).toEqual([["/conversations/design"], ["/conversations/c"]]);
  expect(notices.snapshot()).toEqual({
    error: "設計書の変更がぶつかりました",
    errorUrl: "/conversations/design",
    info: "c: どちらですか",
    infoUrl: "/conversations/c",
  });
});
