import { expect, it } from "vite-plus/test";
import { endsPartialReply, type ConversationEvent } from "./events";

it("書きかけを消すのは会話の AI の発言と番の終わりで、サブエージェントの発言では消さない", () => {
  const text = (parent: string | null): ConversationEvent => ({
    type: "assistant_text",
    payload: { text: "発言", parent_tool_use_id: parent },
  });
  const end: ConversationEvent = {
    type: "turn_end",
    payload: {
      subtype: "success",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      cost_usd: 0,
      duration_ms: 0,
      permission_denials: 0,
    },
  };
  expect([text(null), end, text("agent")].map(endsPartialReply)).toEqual([true, true, false]);
});
