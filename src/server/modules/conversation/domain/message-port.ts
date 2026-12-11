import type { ConversationMessage } from "../../../../shared/conversation/api";
import type { Result } from "neverthrow";

export type QueueItem = import("../../../../shared/conversation/api").ConversationQueueItem;
export type MessageRetractionReads = {
  messageRetractable(conversationId: string, clientId: string, seq: number, now: number): boolean;
  legacyMessageSeq(conversationId: string, clientId: string): number | undefined;
};

export type MessageDependencies = {
  now(): number;
  receiptMetadata?: boolean;
  prepareAcceptance?: (
    id: string,
    input: Pick<ConversationMessage, "text" | "images" | "preserveDraft">,
  ) => (duplicate: boolean) => void;
  runner: {
    call(
      method: string,
      path: string,
      input?: unknown,
      options?: { missingRouteMessage: string; timeoutMs?: number },
    ): Promise<Result<{ status: number; body: unknown }, { code: string; message: string }>>;
  };
  repository: MessageRetractionReads & {
    queueItem(conversationId: string, itemId: string): QueueItem | null;
  };
};
