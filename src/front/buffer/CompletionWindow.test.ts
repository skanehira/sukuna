import { expect, it } from "vite-plus/test";
import { drawCandidateWindow } from "./CompletionWindow";

it("出ているウィンドウを下、上、下の順に置き直すと、そのたびに前の側の縦の位置を消して、新しい側の位置だけで描く", () => {
  const element = document.createElement("div");
  const frameBorder = { top: 1, left: 1 };
  const drawn = () => {
    const { top, bottom, left, width, visibility } = element.style;
    return { top, bottom, left, width, visibility };
  };
  drawCandidateWindow(element, { side: "below", top: 101, left: 30, width: 640 }, frameBorder);
  const below = drawn();
  drawCandidateWindow(element, { side: "above", bottom: 139, left: 30, width: 640 }, frameBorder);
  const above = drawn();
  drawCandidateWindow(element, { side: "below", top: 101, left: 30, width: 640 }, frameBorder);
  expect({ below, above, belowAgain: drawn() }).toEqual({
    below: { top: "100px", bottom: "", left: "29px", width: "640px", visibility: "visible" },
    above: { top: "", bottom: "138px", left: "29px", width: "640px", visibility: "visible" },
    belowAgain: { top: "100px", bottom: "", left: "29px", width: "640px", visibility: "visible" },
  });
});
