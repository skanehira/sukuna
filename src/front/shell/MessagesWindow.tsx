import { useSyncExternalStore } from "react";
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

export function attachScreenMessages(
  controller: BufferController,
  now: () => number,
  note?: string,
) {
  const messages = createMessages(now);
  controller.options.notify = messages.record;
  if (note) controller.notify(note);
  return { messages, stop: registerMessagesCommand(controller, messages) };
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
