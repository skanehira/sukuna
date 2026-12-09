import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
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
  const { container } = render(<Markdown text={text} />);

  expect(container.textContent).toBe(shown);
});
