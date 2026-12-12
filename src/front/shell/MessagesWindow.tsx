import { useSyncExternalStore } from "react";
import type { WorkspaceDisplay } from "../lib/workspaces/store";
import type { BufferController } from "../buffer/controller";
import { Frame } from "../buffer/Frame";
import type { LineInfo } from "../buffer/line";
import type { RightView } from "../buffer/right-window";
import { ItemWindow } from "../items/ItemWindow";
import {
  createMessages,
  formatMessageTime,
  type MessageEntry,
  type MessagesPort,
} from "./messages";

export const messagesView = "messages";

export type MessageHistory = {
  workspaceId: string;
  revision?: number;
  entries: MessageEntry[];
  visible?: MessageEntry;
};

export function attachScreenMessages(
  controller: BufferController,
  now: () => number,
  display?: WorkspaceDisplay,
  previous?: MessageHistory,
) {
  const retained =
    display && previous?.workspaceId === display.space.id
      ? previous.entries.filter(({ owner }) => {
          if (owner === "registration") return display.sameScreen;
          if (owner) return display.space.projectIds.includes(owner.projectId);
          return previous.revision === display.revision;
        })
      : [];
  const messages = createMessages(now, retained);
  controller.options.notify = messages.record;
  controller.options.notifyScoped = messages.record;
  if (display?.note) {
    controller.notify(display.note.text, "info", { projectId: display.note.projectId });
  } else if (previous?.visible && retained.includes(previous.visible)) {
    controller.update({ notice: { message: previous.visible.text, kind: previous.visible.kind } });
  }
  function history(): MessageHistory | undefined {
    if (!display) return;
    const entries = messages.snapshot();
    const last = entries.at(-1);
    const notice = controller.snapshot().notice;
    const visible =
      notice && last?.text === notice.message && last.kind === notice.kind ? last : undefined;
    return { workspaceId: display.space.id, revision: display.revision, entries, visible };
  }
  return { messages, history, stop: registerMessagesCommand(controller, messages) };
}

export function registerMessagesCommand(controller: BufferController, messages: MessagesPort) {
  return controller.commands.register({
    name: "messages",
    label: "メッセージの一覧",
    run: (args) => {
      if (args[0] === "clear") messages.clear();
      else if (args.length > 0) throw new Error("使い方: :messages か :messages clear");
      else controller.openRight({ view: messagesView, target: "" });
    },
  });
}

export function messageLines(entries: readonly MessageEntry[]): LineInfo[] {
  if (entries.length === 0) return [{ kind: "note", text: "メッセージはありません" }];
  return entries.map((entry, index) => ({
    kind: "text",
    id: String(index),
    text: `${formatMessageTime(entry.at)}  ${entry.kind === "error" ? "! " : ""}${entry.text}`,
    ...(entry.kind === "error" ? { tone: "wait" as const } : {}),
  }));
}

function MessagesWindow({ messages }: { messages: MessagesPort }) {
  const entries = useSyncExternalStore(messages.subscribe, messages.snapshot);
  const lines = messageLines(entries);
  return (
    <Frame title="メッセージ" side="right">
      <ItemWindow
        side="right"
        viewName={messagesView}
        lines={lines}
        restorePosition={false}
        initialPosition={{ line: lines.length - 1 }}
        onReady={() => {}}
      />
    </Frame>
  );
}

export function renderMessagesRight(view: RightView, messages: MessagesPort) {
  return view.view === messagesView ? <MessagesWindow messages={messages} /> : null;
}
