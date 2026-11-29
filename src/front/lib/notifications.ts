import type { InboxResponse } from "../../shared/inbox/schema";
import type { ServerMessage } from "../../shared/ws";

export function createBrowserNotifications(deps: {
  notify(message: string, level: "info" | "error", url?: string): void;
  title(value: string): void;
}) {
  return {
    updateTitle: (snapshot: InboxResponse) => {
      const count = snapshot.sections
        .filter(({ name }) => name === "decision" || name === "instruction")
        .reduce((total, { rows }) => total + rows.filter(({ unread }) => unread).length, 0);
      deps.title(count === 0 ? "sukuna" : "(" + count + ") sukuna");
    },
    receive(message: ServerMessage) {
      if (message.topic !== "app" || message.type !== "notice") return;
      const { notification, issue_id, conversation_id, level, message: text } = message.payload;
      if (!notification && !(issue_id && level === "error")) return;
      const url =
        notification?.url ??
        (conversation_id ? `/conversations/${encodeURIComponent(conversation_id)}` : undefined);
      if (url === undefined) deps.notify(text, level);
      else deps.notify(text, level, url);
    },
  };
}
