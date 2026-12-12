import type { TimelineEntry } from "../progress/schema";
import type { Provider } from "../provider";
import type { QueueDeliveryContext } from "../conversation/api";
import type { TimelineAnchor } from "../progress/draft";
import { sql } from "drizzle-orm";
import type { IssueState, IssueStopReason } from "../issue/state";
import type { ConversationStage } from "../activity/stage";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

type AutoStage = "triage" | "design" | "impl";
type ConversationKind = "chat" | "triage" | "design" | "impl" | "thread";
type ConversationRunState =
  | "idle"
  | "working"
  | "waiting_answer"
  | "waiting_permission"
  | "stopped"
  | "failed"
  | "usage_limited";
type ConversationStopReason =
  | "user"
  | "restarted"
  | "api_error"
  | "error"
  | "credits_required"
  | "usage_limit";
type StockKind = "question" | "instruction";
type StockState = "stocked" | "sent" | "cancelled";
type QuestionKind = "choice" | "text";
type IssueKind = "bug" | "enhancement" | "refactoring" | "question";
type IssuePriority = "high" | "medium" | "low";
type WorktreeOrigin = "user" | "flow";
type PermissionMode = "bypassPermissions" | "acceptEdits" | "default";

type DesignMergeMode = "direct" | "pr";

export const workspaces = sqliteTable(
  "workspaces",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [uniqueIndex("workspaces_name_unique").on(table.name)],
);

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    path: text("path").notNull(),
    usesGithub: integer("uses_github", { mode: "boolean" }).notNull().default(false),
    defaultBranch: text("default_branch").notNull(),
    permissionMode: text("permission_mode")
      .$type<PermissionMode>()
      .notNull()
      .default("bypassPermissions"),
    provider: text("provider").$type<Provider>().notNull().default("claude"),
    model: text("model"),
    designMergeMode: text("design_merge_mode").$type<DesignMergeMode>().notNull().default("direct"),
    autoStages: text("auto_stages", { mode: "json" })
      .$type<AutoStage[]>()
      .notNull()
      .default(sql`'["triage","design","impl"]'`),
    implConcurrency: integer("impl_concurrency").notNull().default(5),
    confirmBeforeMergeDefault: integer("confirm_before_merge_default", { mode: "boolean" })
      .notNull()
      .default(false),
    flowPaused: integer("flow_paused", { mode: "boolean" }).notNull().default(false),
    workspaceId: text("workspace_id").notNull().default("00000000000000000000000000"),
    settingsRevision: integer("settings_revision").notNull().default(0),
    removedAt: integer("removed_at"),
  },
  (table) => [uniqueIndex("projects_path_unique").on(table.path)],
);

export const conversations = sqliteTable(
  "conversations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    kind: text("kind").$type<ConversationKind>().notNull(),
    issueId: text("issue_id"),
    parentConversationId: text("parent_conversation_id"),
    title: text("title"),
    provider: text("provider").$type<Provider>().notNull().default("claude"),
    sessionId: text("session_id"),
    codexImportTools: integer("codex_import_tools", { mode: "boolean" }).notNull().default(false),
    previousImportCwd: text("previous_import_cwd"),
    cwd: text("cwd").notNull(),
    worktreeId: text("worktree_id"),
    removedWorktreeId: text("removed_worktree_id"),
    runState: text("run_state").$type<ConversationRunState>().notNull().default("idle"),
    stopReason: text("stop_reason").$type<ConversationStopReason>(),
    resetsAt: integer("resets_at"),
    lastSeq: integer("last_seq").notNull().default(0),
    lastReadSeq: integer("last_read_seq").notNull().default(0),
    lastPosition: integer("last_position"),
    noQuestionTurnAt: integer("no_question_turn_at"),
    lastActivityAt: integer("last_activity_at"),
    backgroundTasks: integer("background_tasks").notNull().default(0),
    backgroundWait: text("background_wait"),
    statusLine: text("status_line"),
    stage: text("stage").$type<ConversationStage>(),
    stageChangedAt: integer("stage_changed_at"),
    closedAt: integer("closed_at"),
    timelineSeed: text("timeline_seed", { mode: "json" }).$type<readonly TimelineEntry[]>(),
  },
  (table) => [
    index("conversations_project_id_closed_at_index").on(table.projectId, table.closedAt),
    index("conversations_issue_id_index").on(table.issueId),
    index("conversations_parent_conversation_id_index").on(table.parentConversationId),
  ],
);

export const cliSessionImports = sqliteTable(
  "cli_session_imports",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    provider: text("provider").$type<Provider>().notNull(),
    sourceSessionId: text("source_session_id").notNull(),
    forkSessionId: text("fork_session_id"),
    conversationId: text("conversation_id"),
    state: text("state")
      .$type<"preparing" | "forked" | "unknown" | "imported" | "failed" | "detached">()
      .notNull(),
    forkWorkspace: text("fork_workspace", { mode: "json" }).$type<{
      cwd: string;
      worktreeId: string | null;
      identity: string;
      source?: { cwd: string; repository: string };
    }>(),
  },
  (table) => [
    uniqueIndex("cli_session_imports_active")
      .on(table.projectId, table.provider, table.sourceSessionId)
      .where(sql`${table.state} in ('preparing', 'forked', 'unknown', 'imported')`),
    index("cli_session_imports_provider_fork").on(table.provider, table.forkSessionId),
    index("cli_session_imports_conversation").on(table.conversationId),
  ],
);

export const cliSessionWorkspaces = sqliteTable(
  "cli_session_workspaces",
  {
    projectId: text("project_id").notNull(),
    provider: text("provider").$type<Provider>().notNull(),
    sourceSessionId: text("source_session_id").notNull(),
    worktreeId: text("worktree_id").notNull(),
    branch: text("branch").notNull(),
    existingRegistration: integer("existing_registration", { mode: "boolean" }).notNull(),
    creation: text("creation", { mode: "json" }).$type<{
      directory: string;
      startCommit: string;
      lockReason?: string;
      checkout?: string;
    }>(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.provider, table.sourceSessionId] }),
    uniqueIndex("cli_session_workspaces_worktree").on(table.worktreeId),
  ],
);

export const conversationEvents = sqliteTable(
  "conversation_events",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    payload: text("payload", { mode: "json" }).notNull(),
    sdkUuid: text("sdk_uuid"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.seq] }),
    index("conversation_events_conversation_id_type_seq_index").on(
      table.conversationId,
      table.type,
      table.seq,
    ),
    index("conversation_events_conversation_id_type_tool_use_id_seq_index")
      .on(table.conversationId, table.type, sql`json_extract(payload, '$.tool_use_id')`, table.seq)
      .where(
        sql`(${table.type} = 'tool_use' OR ${table.type} = 'tool_result') AND json_valid(${table.payload})`,
      ),
    uniqueIndex("conversation_events_conversation_id_sdk_uuid_unique")
      .on(table.conversationId, table.sdkUuid)
      .where(sql`${table.sdkUuid} is not null`),
  ],
);

export const timelineReports = sqliteTable(
  "timeline_reports",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    throughSeq: integer("through_seq").notNull(),
    createdAt: integer("created_at").notNull(),
    text: text("text").notNull(),
  },
  (table) => [primaryKey({ columns: [table.conversationId, table.throughSeq] })],
);

export const timelineImports = sqliteTable("timeline_imports", {
  conversationId: text("conversation_id")
    .primaryKey()
    .references(() => conversations.id, { onDelete: "cascade" }),
  journal: text("journal", { mode: "json" }).notNull(),
  reports: text("reports", { mode: "json" }).notNull(),
  comments: text("comments", { mode: "json" }).notNull(),
});

export const drafts = sqliteTable("drafts", {
  conversationId: text("conversation_id")
    .primaryKey()
    .references(() => conversations.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  images: text("images", { mode: "json" })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  timelineAnchors: text("timeline_anchors", { mode: "json" }).$type<TimelineAnchor[]>(),
  updatedAt: integer("updated_at").notNull(),
  updatedBy: text("updated_by").notNull(),
});

export const queuedInstructions = sqliteTable(
  "queued_instructions",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    images: text("images", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    position: integer("position").notNull(),
    stockItemId: text("stock_item_id"),
    deliveryContext: text("delivery_context", { mode: "json" }).$type<QueueDeliveryContext>(),
    clientId: text("client_id"),
    createdAt: integer("created_at").notNull(),
    timelineAnchors: text("timeline_anchors", { mode: "json" }).$type<TimelineAnchor[]>(),
    timelineComments: text("timeline_comments", { mode: "json" }).$type<
      { task_id: string; text: string }[]
    >(),
  },
  (table) => [
    index("queued_instructions_conversation_id_position_index").on(
      table.conversationId,
      table.position,
    ),
  ],
);

export const pendingAnswers = sqliteTable(
  "pending_answers",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    questionSeq: integer("question_seq").notNull(),
    answers: text("answers", { mode: "json" }).notNull(),
    updatedAt: integer("updated_at").notNull(),
    revision: integer("revision").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.conversationId, table.questionSeq] })],
);

export const stockItems = sqliteTable(
  "stock_items",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    kind: text("kind").$type<StockKind>().notNull(),
    text: text("text").notNull(),
    quote: text("quote"),
    state: text("state").$type<StockState>().notNull(),
    sentAt: integer("sent_at"),
    sentSeq: integer("sent_seq"),
    threadConversationId: text("thread_conversation_id"),
    githubCommentUrl: text("github_comment_url"),
  },
  (table) => [
    index("stock_items_conversation_id_state_index").on(table.conversationId, table.state),
  ],
);

export const questions = sqliteTable(
  "questions",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    kind: text("kind").$type<QuestionKind>().notNull(),
    text: text("text").notNull(),
    answered: integer("answered", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [index("questions_conversation_id_seq_index").on(table.conversationId, table.seq)],
);

export const issues = sqliteTable(
  "issues",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    kind: text("kind").$type<IssueKind>(),
    state: text("state").$type<IssueState>().notNull(),
    stopReason: text("stop_reason").$type<IssueStopReason>(),
    parentId: text("parent_id"),
    priority: text("priority").$type<IssuePriority>(),
    designed: integer("designed", { mode: "boolean" }).notNull().default(false),
    confirmBeforeMerge: integer("confirm_before_merge", { mode: "boolean" })
      .notNull()
      .default(false),
    prUrl: text("pr_url"),
    githubNumber: integer("github_number"),
    createdConversationId: text("created_conversation_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    closedAt: integer("closed_at"),
  },
  (table) => [
    index("issues_project_id_state_index").on(table.projectId, table.state),
    index("issues_parent_id_index")
      .on(table.parentId)
      .where(sql`${table.parentId} is not null`),
    index("issues_created_conversation_id_index")
      .on(table.createdConversationId)
      .where(sql`${table.createdConversationId} is not null`),
    uniqueIndex("issues_project_id_number_unique").on(table.projectId, table.number),
    uniqueIndex("issues_project_id_github_number_unique")
      .on(table.projectId, table.githubNumber)
      .where(sql`${table.githubNumber} is not null`),
  ],
);

export const issueDependencies = sqliteTable(
  "issue_dependencies",
  {
    issueId: text("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    dependsOnId: text("depends_on_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.issueId, table.dependsOnId] }),
    index("issue_dependencies_depends_on_id_issue_id_index").on(table.dependsOnId, table.issueId),
  ],
);

export const issueEvents = sqliteTable(
  "issue_events",
  {
    issueId: text("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    payload: text("payload", { mode: "json" }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.issueId, table.seq] })],
);

export const worktrees = sqliteTable(
  "worktrees",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    path: text("path").notNull(),
    branch: text("branch").notNull(),
    branchCreated: integer("branch_created", { mode: "boolean" }).notNull().default(false),
    origin: text("origin").$type<WorktreeOrigin>().notNull(),
    issueId: text("issue_id"),
    portSlot: integer("port_slot"),
    keepAfterConversation: integer("keep_after_conversation", { mode: "boolean" })
      .notNull()
      .default(false),
    removedAt: integer("removed_at"),
  },
  (table) => [
    index("worktrees_project_id_path_index").on(table.projectId, table.path),
    uniqueIndex("worktrees_project_id_path_unique")
      .on(table.projectId, table.path)
      .where(sql`${table.removedAt} is null`),
  ],
);

export const prSnapshots = sqliteTable("pr_snapshots", {
  issueId: text("issue_id").primaryKey(),
  prUrl: text("pr_url").notNull(),
  payload: text("payload", { mode: "json" }).notNull(),
  fetchedAt: integer("fetched_at").notNull(),
});

export const notifications = sqliteTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    targetKind: text("target_kind").notNull(),
    targetId: text("target_id").notNull(),
    reason: text("reason").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    createdAt: integer("created_at").notNull(),
    dismissedAt: integer("dismissed_at"),
  },
  (table) => [
    index("notifications_target_kind_target_id_created_at_index").on(
      table.targetKind,
      table.targetId,
      table.createdAt,
    ),
    index("notifications_undismissed_created_at_id_index")
      .on(table.createdAt, table.id)
      .where(sql`${table.dismissedAt} is null`),
  ],
);

export const pushSubscriptions = sqliteTable("push_subscriptions", {
  id: text("id").primaryKey(),
  endpoint: text("endpoint").notNull(),
  keys: text("keys", { mode: "json" }).notNull(),
  userAgent: text("user_agent").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).notNull(),
});
