import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { StatusRow } from "./StatusRow";

afterEach(() => cleanup());

it("サーバーにつながらないときは、作業中の表示も出す値も無くても、状況の行に「つながりません」を出す", () => {
  render(<StatusRow connected={false} working={null} text="" />);

  expect(screen.getByRole("status", { name: "状況の行" }).textContent).toBe("つながりません");
});
