import { expect, it } from "vite-plus/test";
import { AppToolRegistry } from "../usecase/app-tool-registry";
import { registerHistoryTools } from "./history-tools";

const context = { conversationId: "chat", projectId: "p", issueId: null };

it("11 件目の一致があれば新しい 10 件と次の境界を返し、ちょうど 10 件なら重複なく最後まで読める", async () => {
  const messages = Array.from({ length: 11 }, (_, index) => ({
    seq: 30 - index * 2,
    speaker: "AI" as const,
    text: index === 0 ? "候補 candidate" : "候補 Candidate",
  }));
  const registry = new AppToolRegistry();
  registerHistoryTools(registry, {
    historyMessages: (_id, before) =>
      messages.filter(({ seq }) => before === undefined || seq < before),
  });
  const search = registry.all("chat").find(({ name }) => name === "history_search")!;
  const first = await search.handler({ query: " 候補 " }, context);
  expect(first).toEqual({
    isError: false,
    text: JSON.stringify({ matches: messages.slice(0, 10), nextBefore: 12 }),
  });
  const { nextBefore } = JSON.parse(first.text) as { nextBefore: number };
  expect(await search.handler({ query: "候補", before: nextBefore }, context)).toEqual({
    isError: false,
    text: JSON.stringify({ matches: messages.slice(10) }),
  });
  expect(await search.handler({ query: "Candidate" }, context)).toEqual({
    isError: false,
    text: JSON.stringify({ matches: messages.slice(1) }),
  });
});

it.each(["history_search", "history_read"])(
  "%s は読み取りの途中で失敗すると一部の本文も返さず再試行を案内する",
  async (name) => {
    const registry = new AppToolRegistry();
    registerHistoryTools(registry, {
      *historyMessages() {
        yield { seq: 3, speaker: "AI", text: "案" };
        throw new Error("読み込みエラー");
      },
    });
    const tool = registry.all("chat").find((entry) => entry.name === name)!;
    expect(await tool.handler(name === "history_search" ? { query: "案" } : {}, context)).toEqual({
      isError: true,
      text: "会話の履歴を読み込めませんでした。しばらく待ってからもう一度試してください。",
    });
  },
);
