import useSWR from "swr";
import { ItemWindow } from "../items/ItemWindow";
import type { ConversationApi } from "../lib/conversation/types";
import { Frame } from "./Frame";
import type { LineInfo } from "./line";

export const linksView = "file-tree";
export const linksTitle = "会話のリンクの見本";
export const linksKey = (api: ConversationApi) => ["conversation-links", api];

export function ConversationLinks({ api }: { api: ConversationApi }) {
  const { data, error } = useSWR(linksKey(api), () => api.projects(), {
    shouldRetryOnError: false,
  });
  const lines: LineInfo[] = data
    ? data.flatMap((project) => [
        { kind: "heading" as const, text: project.name },
        ...project.conversations.map((conversation): LineInfo => ({
          kind: "row",
          text: `会話: ${conversation.title}`,
          id: `conversation:${conversation.id}`,
          target: { url: `/conversations/${encodeURIComponent(conversation.id)}` },
        })),
      ])
    : [{ kind: "note", text: error ? "会話の一覧を取得できませんでした" : "読み込み中" }];
  return (
    <Frame title={linksTitle} side="right">
      <ItemWindow
        ready={data !== undefined}
        side="right"
        viewName={linksView}
        lines={lines}
        onReady={() => {}}
      />
    </Frame>
  );
}
