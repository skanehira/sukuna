import type { MessageRetractionReads } from "./message-port";
import type { BackgroundWait } from "../../../../shared/activity/background-wait";
import type { PublicStatusLine } from "../../../../shared/status-line";
import type { Result } from "neverthrow";
import type { WorkspaceSwitchAttempt, WorkspaceSwitchReceipt } from "../../../../shared/ipc";
import type {
  ConversationContent,
  QueueDeliveryContext,
  ConversationDraft,
  PublicConversation,
  PendingAnswers,
} from "../../../../shared/conversation/api";
import type { StoredEvent } from "../../../../shared/events";
import type { QueueItem, MessageDependencies } from "./message-port";
export type ConversationError = {
  code:
    | "not_found"
    | "invalid_input"
    | "conflict"
    | "unanswered_questions"
    | "answers_changed"
    | "internal"
    | "runner_unavailable"
    | "worktree_failed";
  message: string;
};
type ConversationWorktree = { id: string; path: string };
export interface ConversationWorktrees {
  find(projectId: string, id: string): Promise<Result<ConversationWorktree, ConversationError>>;
  create(
    projectId: string,
    name?: string,
  ): Promise<Result<ConversationWorktree & { notice: string | null }, ConversationError>>;
}
export type PendingAnswerDraft = PendingAnswers & { revision: number };
export interface ConversationRepository extends MessageRetractionReads {
  transaction<T>(operation: () => T): T;
  project(id: string): { id: string; path: string } | null;
  readSnapshot<T>(operation: () => T): T;
  conversation(id: string): PublicConversation | null;
  providerSwitchPreview(
    id: string,
    lastSeq: number,
  ): { handoff: boolean; discardsAnswers: boolean };
  workspaceSwitchReceipt(
    attempt: WorkspaceSwitchAttempt,
    now: number,
  ): WorkspaceSwitchReceipt | null;
  cancelWorkspaceSwitch(id: string, attempt: WorkspaceSwitchAttempt, now: number): void;
  draft(id: string): ConversationDraft | null;
  writeDraft(id: string, draft: ConversationDraft): void;
  recordCancelledInstruction(id: string, item: QueueItem, addition: ConversationContent): void;
  queue(id: string): QueueItem[];
  editQueue(
    id: string,
    itemId: string,
    input: ConversationContent,
    context?: QueueDeliveryContext,
  ): QueueItem | null;
  removeQueue(id: string, itemId: string): QueueItem | null;
  returnStock(id: string): void;
  events(id: string, after?: number, limit?: number): StoredEvent[];
  latestPermissionRequest(
    id: string,
  ): Pick<Extract<StoredEvent, { type: "permission_request" }>, "seq" | "payload"> | null;
  unansweredQuestion(id: string): Extract<StoredEvent, { type: "question" }> | null;
  hasQuestionBefore(id: string, beforeSeq: number): boolean;
  pendingAnswers(id: string): PendingAnswerDraft | null;
  backgroundWait(id: string): BackgroundWait | null;
  statusLine(id: string): PublicStatusLine;
  saveAnswers(id: string, pending: PendingAnswers, now: number, secret?: number[]): void;
  discardSecretAnswers(id: string, questionSeq: number): void;
  discardSecretAnswersBefore(id: string, providerRevision: number): void;
  reconcileSecretAnswers(id?: string): void;
  reopen(id: string): { reopened: string[]; stageCleared: string[] };
}
export type ImageStorage = {
  save(
    conversationId: string,
    imageId: string,
    mediaType: string,
    data: Uint8Array,
  ): Result<void, ConversationError>;
  read(
    conversationId: string,
    imageId: string,
  ): Result<{ mediaType: string; data: Uint8Array<ArrayBuffer> }, ConversationError>;
};
export type ConversationDependencies = {
  repository: ConversationRepository;
  runner: MessageDependencies["runner"];
  images: ImageStorage;
  id(): string;
  workspaceSwitchAttempt(): WorkspaceSwitchAttempt;
  now(): number;
  changed(id: string, parts: ("draft" | "queue" | "answers" | "stock" | "stage")[]): void;
  reopened(ids: string[]): void;
};
export const emptyDraft = (draft: ConversationDraft | null): ConversationDraft | null =>
  draft && (draft.text || draft.images.length) ? draft : null;
export const missingConversation: ConversationError = {
  code: "not_found",
  message: "会話が見つかりません。",
};
export const missingImage: ConversationError = {
  code: "not_found",
  message: "画像が見つかりません。",
};
