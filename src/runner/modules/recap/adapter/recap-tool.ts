import type { DecisionFileStore } from "../../../../shared/recap/ports";
import type { RunOptions } from "../../conversation/usecase/run-options";
import type { AppTool } from "../../conversation/domain/agent-port";
import type { RecapRepository } from "../domain/repository";

export function registerRecapInstructions(options: RunOptions) {
  options.registerInstructions(
    () =>
      "この会話の目次と決まったことの一覧は、ツール recap_read で読める。前に決めたことを尋ねられたら、recap_read で読んで答える。",
  );
}

export function recapRead(
  repository: Pick<RecapRepository, "get" | "chapters">,
  files: DecisionFileStore,
): AppTool {
  return {
    name: "recap_read",
    description: "この会話の目次と決まったことの一覧を読む。",
    input: {},
    alwaysLoad: true,
    autoAllow: true,
    async handler(_input, { conversationId }) {
      const conversation = repository.get(conversationId);
      if (!conversation) return { text: "会話が見つかりません。", isError: true };
      const file = files.read({ conversationId, projectPath: conversation.path }, { copy: true });
      if (file.isErr()) return { text: file.error.message, isError: true };
      const chapters = repository.chapters(conversationId);
      const rows = chapters.map(({ position, title, startSeq }, index) => {
        const next = chapters[index + 1];
        return `${position}. ${title} (seq ${startSeq}〜${next ? next.startSeq - 1 : ""})`;
      });
      return {
        text: ["# 目次", ...rows, "", "# 決まったことの一覧", file.value.content].join("\n"),
        isError: false,
      };
    },
  };
}
