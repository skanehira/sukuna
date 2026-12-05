import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import { BufferController } from "./controller";
import { Layout } from "./Layout";

describe("ステータス行の並び", () => {
  it("モードの札、作業中の表示、つながらないことの表示、ステータスラインの文字列の順に並べる", () => {
    const controller = new BufferController();
    controller.update({ mode: "TERMINAL" });
    render(
      <Layout
        controller={controller}
        main={<div>ターミナル</div>}
        disconnected
        statusText="7d:78% →12/6 16:00"
        working={<span>✻ 考え中…</span>}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe(
      "TERMINAL✻ 考え中…つながりません7d:78% →12/6 16:00",
    );
  });
});
