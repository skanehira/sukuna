import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { Markdown } from "./Markdown";

afterEach(() => cleanup());

it.each([
  {
    label: "地の文の URL",
    text: "PR: https://example.com/pull/1",
    shown: "PR: https://example.com/pull/1",
  },
  { label: "リンクの記法", text: "[PR](https://example.com/pull/1) を見る", shown: "PR を見る" },
])("$label は、記号を隠して読める文字だけを出す", ({ text, shown }) => {
  const { container } = render(
    <Markdown text={text} imageConversation={null} onOpenImages={() => {}} />,
  );

  expect(container.textContent).toBe(shown);
});

const strips = (container: HTMLElement) =>
  [...container.querySelectorAll('[aria-label="画像の並び"]')].map((strip) => ({
    after: strip.previousElementSibling?.textContent,
    images: [...strip.querySelectorAll("img")].map((image) => image.getAttribute("src")),
  }));

it("Markdown の画像を押すと、同じかたまりの別の行の画像も書いた順にビューアに並べ、押した画像から出す", () => {
  const open = vi.fn();
  render(
    <Markdown
      text={"前\n![前の画面](https://a.test/1.png)\n後\n![後の画面](https://a.test/2.png)"}
      imageConversation={null}
      onOpenImages={open}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "後の画面" }));

  expect(open.mock.calls).toEqual([
    [
      [
        { url: "https://a.test/1.png", alt: "前の画面" },
        { url: "https://a.test/2.png", alt: "後の画面" },
      ],
      1,
    ],
  ]);
});

it("並びで読み込めなかった Markdown の画像はビューアに入れず、その画像を押してもビューアを開かない", () => {
  const open = vi.fn();
  render(
    <Markdown
      text={"![無い](https://a.test/gone.png) ![有る](https://a.test/ok.png)"}
      imageConversation={null}
      onOpenImages={open}
    />,
  );
  fireEvent.error(screen.getByRole("img", { name: "無い" }));

  fireEvent.click(screen.getByRole("button", { name: "無い" }));
  fireEvent.click(screen.getByRole("button", { name: "有る" }));

  expect({
    missing: screen.getByRole("button", { name: "無い" }).textContent,
    calls: open.mock.calls,
  }).toEqual({
    missing: "画像が見つかりません",
    calls: [[[{ url: "https://a.test/ok.png", alt: "有る" }], 0]],
  });
});

it("表の行に画像の記法があれば、セルに出さずにその行のすぐ下に並べる", () => {
  const { container } = render(
    <Markdown
      text={"| 画面 | 説明 |\n| --- | --- |\n| ![予約](https://a.test/1.png) | 予約 |"}
      imageConversation={null}
      onOpenImages={() => {}}
    />,
  );

  expect(strips(container)).toEqual([
    { after: "│  [画像: 予約]  │  予約 │ ", images: ["https://a.test/1.png"] },
  ]);
});
