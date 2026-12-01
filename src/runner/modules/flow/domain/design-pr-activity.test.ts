import { expect, it } from "vite-plus/test";
import type { StoredEvent } from "../../../../shared/events";
import { designPrAnswer } from "./design-pr-activity";

const text = (seq: number, value: string, parent: string | null): StoredEvent => ({
  conversationId: "c",
  seq,
  createdAt: seq,
  type: "assistant_text",
  payload: { text: value, parent_tool_use_id: parent },
});

it("merge を頼んだ番の会話の AI の最後の発言を返し、後に届いたサブエージェントの発言は使わない", () => {
  expect(
    designPrAnswer(
      [
        text(1, "前の番", null),
        text(3, "merge できませんでした", null),
        text(4, "サブエージェントの報告", "agent"),
      ],
      2,
      5,
    ),
  ).toBe("merge できませんでした");
});
