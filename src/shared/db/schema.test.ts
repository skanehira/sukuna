import { existsSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { applyMigrations, migrations } from "./migrate";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  columnNames,
  createTempHome,
  indexesOf,
  openMigratedDatabase,
  removeTempHome,
  tableNames,
  type OpenedDatabase,
} from "./test-helpers";

const expectedColumns: Record<string, string[]> = {
  workspaces: ["id", "name", "created_at"],
  projects: [
    "id",
    "name",
    "path",
    "uses_github",
    "default_branch",
    "permission_mode",
    "model",
    "design_merge_mode",
    "auto_stages",
    "impl_concurrency",
    "confirm_before_merge_default",
    "flow_paused",
    "removed_at",
    "provider",
    "settings_revision",
    "workspace_id",
  ],
  conversations: [
    "id",
    "project_id",
    "kind",
    "issue_id",
    "parent_conversation_id",
    "title",
    "session_id",
    "cwd",
    "worktree_id",
    "run_state",
    "stop_reason",
    "resets_at",
    "last_seq",
    "last_read_seq",
    "last_position",
    "last_activity_at",
    "closed_at",
    "background_tasks",
    "background_wait",
    "status_line",
    "no_question_turn_at",
    "stage",
    "stage_changed_at",
    "removed_worktree_id",
    "provider",
    "timeline_seed",
    "codex_import_tools",
    "previous_import_cwd",
  ],
  cli_session_imports: [
    "id",
    "project_id",
    "provider",
    "source_session_id",
    "fork_session_id",
    "conversation_id",
    "state",
    "fork_workspace",
  ],
  cli_session_workspaces: [
    "project_id",
    "provider",
    "source_session_id",
    "worktree_id",
    "branch",
    "existing_registration",
    "creation",
  ],
  conversation_events: ["conversation_id", "seq", "type", "payload", "sdk_uuid", "created_at"],
  timeline_imports: ["conversation_id", "journal", "reports", "comments"],
  timeline_reports: ["conversation_id", "through_seq", "created_at", "text"],
  drafts: ["conversation_id", "text", "images", "updated_at", "updated_by", "timeline_anchors"],
  queued_instructions: [
    "id",
    "conversation_id",
    "text",
    "images",
    "position",
    "stock_item_id",
    "client_id",
    "created_at",
    "timeline_comments",
    "timeline_anchors",
    "delivery_context",
  ],
  pending_answers: ["conversation_id", "question_seq", "answers", "updated_at", "revision"],
  stock_items: [
    "id",
    "conversation_id",
    "kind",
    "text",
    "quote",
    "state",
    "sent_at",
    "sent_seq",
    "thread_conversation_id",
    "github_comment_url",
  ],
  questions: ["id", "conversation_id", "seq", "kind", "text", "answered"],
  issues: [
    "id",
    "project_id",
    "number",
    "title",
    "body",
    "kind",
    "state",
    "stop_reason",
    "parent_id",
    "priority",
    "designed",
    "confirm_before_merge",
    "pr_url",
    "github_number",
    "created_conversation_id",
    "created_at",
    "updated_at",
    "closed_at",
  ],
  issue_dependencies: ["issue_id", "depends_on_id"],
  issue_events: ["issue_id", "seq", "type", "payload", "created_at"],
  worktrees: [
    "id",
    "project_id",
    "path",
    "branch",
    "branch_created",
    "origin",
    "issue_id",
    "port_slot",
    "removed_at",
    "keep_after_conversation",
  ],
  pr_snapshots: ["issue_id", "pr_url", "payload", "fetched_at"],
  notifications: [
    "id",
    "target_kind",
    "target_id",
    "reason",
    "title",
    "body",
    "created_at",
    "dismissed_at",
  ],
  push_subscriptions: ["id", "endpoint", "keys", "user_agent", "created_at"],
  settings: ["key", "value"],
};

const expectedIndexes: {
  table: string;
  columns: (string | null)[];
  unique: boolean;
  partial: boolean;
}[] = [
  { table: "conversations", columns: ["project_id", "closed_at"], unique: false, partial: false },
  { table: "conversations", columns: ["issue_id"], unique: false, partial: false },
  { table: "conversations", columns: ["parent_conversation_id"], unique: false, partial: false },
  {
    table: "conversation_events",
    columns: ["conversation_id", "type", null, "seq"],
    unique: false,
    partial: true,
  },
  { table: "issues", columns: ["project_id", "state"], unique: false, partial: false },
  { table: "issues", columns: ["parent_id"], unique: false, partial: true },
  { table: "issues", columns: ["created_conversation_id"], unique: false, partial: true },
  {
    table: "issue_dependencies",
    columns: ["depends_on_id", "issue_id"],
    unique: false,
    partial: false,
  },
  { table: "stock_items", columns: ["conversation_id", "state"], unique: false, partial: false },
  { table: "worktrees", columns: ["project_id", "path"], unique: false, partial: false },
  { table: "questions", columns: ["conversation_id", "seq"], unique: false, partial: false },
  {
    table: "queued_instructions",
    columns: ["conversation_id", "position"],
    unique: false,
    partial: false,
  },
  {
    table: "notifications",
    columns: ["target_kind", "target_id", "created_at"],
    unique: false,
    partial: false,
  },
  { table: "notifications", columns: ["created_at", "id"], unique: false, partial: true },
];

describe("データベースのスキーマ", () => {
  let home: string;
  let opened: OpenedDatabase;

  beforeEach(() => {
    home = createTempHome();
    opened = openMigratedDatabase(home);
  });

  afterEach(() => {
    opened.close();
    removeTempHome(home);
  });

  it("空のデータベースに当てると、DESIGN.md の 20 テーブルと主な列ができる", () => {
    expect(tableNames(opened.sqlite)).toEqual(Object.keys(expectedColumns).sort());
    for (const [table, columns] of Object.entries(expectedColumns)) {
      expect(columnNames(opened.sqlite, table)).toEqual(columns);
    }
    expect(existsSync(join(home, "sukuna.db"))).toBe(true);
  });

  it("DESIGN.md に挙げたインデックスがすべてある", () => {
    for (const expected of expectedIndexes) {
      const matches = indexesOf(opened.sqlite, expected.table).filter(
        (index) =>
          index.unique === expected.unique &&
          index.partial === expected.partial &&
          index.columns.join(",") === expected.columns.join(","),
      );
      expect(matches, `${expected.table} (${expected.columns.join(", ")})`).toHaveLength(1);
    }
    const primary = indexesOf(opened.sqlite, "conversation_events").find(
      (index) => index.origin === "pk",
    );
    expect(primary?.columns).toEqual(["conversation_id", "seq"]);
  });
});

it("CLI の引き継ぎを足す移行後も、既存の会話と worktree は元の値と新しい偽の既定値を持つ", () => {
  const sqlite = new Database(":memory:");
  try {
    applyMigrations(sqlite, migrations.slice(0, 17))._unsafeUnwrap();
    sqlite
      .prepare(
        "INSERT INTO worktrees (id, project_id, path, branch, origin) VALUES ('w','p','/work','work','user')",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO conversations (id, project_id, kind, cwd, worktree_id, provider, session_id) VALUES ('c','p','chat','/work','w','codex','old-session')",
      )
      .run();
    applyMigrations(sqlite, migrations)._unsafeUnwrap();

    expect(
      sqlite
        .prepare(
          "SELECT provider, session_id, worktree_id, codex_import_tools, previous_import_cwd FROM conversations WHERE id='c'",
        )
        .get(),
    ).toEqual({
      provider: "codex",
      session_id: "old-session",
      worktree_id: "w",
      codex_import_tools: 0,
      previous_import_cwd: null,
    });
    expect(
      sqlite
        .prepare("SELECT path, branch, keep_after_conversation FROM worktrees WHERE id='w'")
        .get(),
    ).toEqual({
      path: "/work",
      branch: "work",
      keep_after_conversation: 0,
    });
  } finally {
    sqlite.close();
  }
});
