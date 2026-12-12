export type MessageKind = "info" | "error";
export type MessageOwner = { projectId: string } | "registration";
export type MessageEntry = { at: number; text: string; kind: MessageKind; owner?: MessageOwner };

export const MESSAGE_HISTORY_LIMIT = 100;
const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);

export function clearsMessage(event: Pick<KeyboardEvent, "key" | "isComposing">): boolean {
  return !MODIFIERS.has(event.key) && !event.isComposing && event.key !== "Process";
}

export function createMessages(now: () => number, initial: MessageEntry[] = []) {
  let entries = initial;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((listener) => listener());
  return {
    record: (text: string, kind: MessageKind, owner?: MessageOwner) => {
      entries = [...entries, { at: now(), text, kind, ...(owner ? { owner } : {}) }].slice(
        -MESSAGE_HISTORY_LIMIT,
      );
      emit();
    },
    clear: () => {
      entries = [];
      emit();
    },
    snapshot: () => entries,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type MessagesPort = ReturnType<typeof createMessages>;

export function formatMessageTime(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
