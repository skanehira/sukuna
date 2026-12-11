import type { Provider } from "../../../shared/provider";
import type { PublicStatusLine } from "../../../shared/status-line";
import type { Answers, ConversationEvent, RunState, StopReason } from "../../../shared/events";
import type {
  ConversationContent,
  ConversationProviderChange,
  ConversationDirectory,
  ConversationDraft,
  ConversationDraftRequest,
  ConversationMessage,
  BackgroundWaitView,
  ConversationQueueItem,
  SendConversationAnswers,
} from "../../../shared/conversation/api";
import type { StockSendInput } from "../../../shared/stock";

export type Event = ConversationEvent & { seq: number; createdAt: number };
export type DraftContent = ConversationContent;
export type Draft = ConversationDraft;
export type DraftRequest = ConversationDraftRequest;
export type QueueItem = ConversationQueueItem;
export type Conversation = {
  id: string;
  projectId: string;
  projectName: string;
  kind: string;
  issueId: string | null;
  parentConversationId: string | null;
  title: string;
  provider: Provider;
  providerRevision?: number;
  providerSwitchBlocked?: string | null;
  cwd: string;
  worktree: { id: string; name: string; branch: string } | null;
  runState: RunState;
  stopReason: StopReason | null;
  resetsAt: number | null;
  lastSeq: number;
  lastReadSeq: number;
  lastPosition: number | null;
  closedAt: number | null;
};
export type Snapshot = {
  conversation: Conversation;
  draft: Draft | null;
  queue: QueueItem[];
  pendingAnswers: { questionSeq: number; answers: Answers } | null;
  pendingPermission: { requestId: string; seq: number; toolName: string; summary: string } | null;
  backgroundWait: BackgroundWaitView | null;
  statusLine?: PublicStatusLine;
  providerSwitchPreview?: { handoff: boolean; discardsAnswers: boolean };
};
export type Commands = { commands: { name: string; description: string }[]; loading: boolean };
export type FileList = { files: string[]; truncated: boolean };
export type DirectoryListing = ConversationDirectory;
export type Project = {
  id: string;
  name: string;
  conversations: { id: string; title: string }[];
  issues: { id: string; number: number; title: string; state: string }[];
};
export type EventsPage = { events: Event[]; lastSeq: number; hasMore: boolean };
export type MessageResult =
  | {
      result: "delivered";
      queueItem: null;
      deliveredSeq?: number;
      retractable?: boolean;
      responseDate?: number;
    }
  | { result: "queued"; queueItem: QueueItem | null };
export type ConversationApi = {
  get(this: void, id: string): Promise<Snapshot>;
  events(this: void, id: string, after: number): Promise<EventsPage>;
  projects(this: void): Promise<Project[]>;
  start(
    this: void,
    projectId: string,
    worktree: boolean,
  ): Promise<{ conversation: Conversation; notice?: string | null }>;
  switchProvider(
    this: void,
    id: string,
    provider: Provider,
    expectedRevision: number,
  ): Promise<ConversationProviderChange>;
  send(this: void, id: string, body: ConversationMessage): Promise<MessageResult>;
  retract(
    this: void,
    id: string,
    clientMessageId: string,
    seq?: number,
  ): Promise<{ draft: Draft | null }>;
  saveDraft(
    this: void,
    id: string,
    body: DraftRequest,
  ): Promise<{ draft: Draft | null; applied: boolean }>;
  saveAnswers(
    this: void,
    id: string,
    questionSeq: number,
    answers: Answers,
  ): Promise<{ pendingAnswers: Snapshot["pendingAnswers"] }>;
  sendAnswers(this: void, id: string, body: SendConversationAnswers): Promise<unknown>;
  permission(
    this: void,
    id: string,
    requestId: string,
    decision: "allow" | "deny",
  ): Promise<unknown>;
  stop(this: void, id: string): Promise<unknown>;
  resume(this: void, id: string): Promise<unknown>;
  editQueue(this: void, id: string, itemId: string, content: DraftContent): Promise<unknown>;
  deleteQueue(this: void, id: string, itemId: string): Promise<void>;
  sendStock(this: void, id: string, input: StockSendInput): Promise<unknown>;
  upload(this: void, id: string, file: File): Promise<{ image: { id: string } }>;
  commands(this: void, id: string): Promise<Commands>;
  files(this: void, id: string): Promise<FileList>;
  directory(this: void, id: string, path: string): Promise<DirectoryListing>;
};
