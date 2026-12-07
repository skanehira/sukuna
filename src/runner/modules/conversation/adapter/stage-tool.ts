import { z } from "zod";
import { conversationStages } from "../../../../shared/activity/stage";
import type { ConversationStore } from "../domain/conversation-store";
import type { AppToolRegistry } from "../usecase/app-tool-registry";

const input = { stage: z.enum(conversationStages) };
const recorded = { text: "記録しました", isError: false };

export function registerStageTool(
  registry: AppToolRegistry,
  deps: {
    store: Pick<ConversationStore, "transaction" | "conversationStage" | "saveConversationStage">;
    now(): number;
    changed(id: string): void;
  },
): void {
  registry.register(
    {
      name: "report_conversation_stage",
      description:
        "この会話の工程 (reply / design / implement / review / pr / ci / merge) を sukuna に知らせます。sukuna は工程で一覧のカラムを決めます。",
      input,
      alwaysLoad: true,
      autoAllow: true,
      handler: async (value, context) => {
        const parsed = z.object(input).safeParse(value);
        if (!parsed.success)
          return {
            text: `stage には ${conversationStages.join("・")} のどれかを渡してください。`,
            isError: true,
          };
        const { stage } = parsed.data;
        const written = deps.store.transaction(() => {
          const current = deps.store.conversationStage(context.conversationId);
          if (current?.closedAt === null && (current.stage ?? "reply") === stage) return false;
          deps.store.saveConversationStage(context.conversationId, stage, deps.now());
          return true;
        });
        if (written) deps.changed(context.conversationId);
        return recorded;
      },
    },
    ["chat"],
  );
}
