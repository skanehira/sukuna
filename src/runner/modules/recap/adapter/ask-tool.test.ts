import { expect, it } from "vite-plus/test";
import { AppToolRegistry } from "../../conversation/usecase/app-tool-registry";
import { registerAskTool } from "./ask-tool";

const context = { conversationId: "c", projectId: "p", issueId: null };
function askTool() {
  const registry = new AppToolRegistry();
  registerAskTool(registry);
  return { tool: registry.all("chat").find(({ name }) => name === "ask_developer")! };
}

it("ask_developer は許可の確認なしで呼べる", () => {
  expect(askTool().tool.autoAllow).toBe(true);
});

it("ask_developer に質問を渡すと、答えは会話への発言で届くと返す", async () => {
  const { tool } = askTool();

  expect(await tool.handler({ questions: [{ text: "コミットしてよいですか?" }] }, context)).toEqual(
    { text: "開発者に渡しました。答えは、この会話への発言で届きます", isError: false },
  );
});

it("ask_developer は入力のスキーマに合わない呼び出しを断る", async () => {
  const { tool } = askTool();

  expect(await tool.handler({ questions: [] }, context)).toEqual({
    text: "questions には 1〜20 件の質問を入れ、text は 1〜2,000 字にしてください。",
    isError: true,
  });
});
