import { expect, it } from "vite-plus/test";
import { projectColor } from "./project-color";

it("プロジェクトの色は登録した順に 8 色を割り当て、9 つ目から最初の色に戻る", () => {
  const colors = Array.from({ length: 9 }, (_, order) => projectColor(order));
  expect([new Set(colors.slice(0, 8)).size, colors[8]]).toEqual([8, colors[0]]);
});
