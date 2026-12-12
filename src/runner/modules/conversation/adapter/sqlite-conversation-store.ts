import { hasTimelineConsultation } from "../../../../shared/progress/consultation-input";
import { withReadSnapshot } from "../../../../shared/db/open";
import { isTimelineWrite, parseTimelineOps } from "../../../../shared/progress/timeline-replay";
import {
  readLatestTimelineReport,
  readTimelinePlans,
} from "../../../../shared/progress/sqlite-timeline";
import {
  backgroundWaitSchema,
  type BackgroundWait,
} from "../../../../shared/activity/background-wait";
import type { ConversationStage } from "../../../../shared/activity/stage";
import { queuedStockIds, queueDeliveryContextSchema } from "../../../../shared/conversation/api";
import type { ConversationDraft } from "../../../../shared/conversation/api";
import {
  readCancelledInstruction,
  clearCancelledInstruction,
  readDraft,
  writeDraft,
} from "../../../../shared/conversation/sqlite-draft";
import { statSync } from "node:fs";
import {
  ConversationWorkspaceChanged,
  ConversationWriteBusy,
  ProjectRunBlocked,
  ProjectRunBusy,
  releaseCleanupFailure,
} from "../domain/conversation-store";
import { createWorktreeActivity } from "../../../../shared/workspace/sqlite-worktree-activity";
import type { WorktreeActivityReservation } from "../../../../shared/workspace/worktree-activity";
import { reserveProjectActivity } from "../../../../shared/project/sqlite-project-run-activity";
import {
  releaseReservationKey,
  retiredUsageTimerKey,
  RELEASE_RESERVATION_PREFIX,
  type WorkspaceSwitchAttempt,
} from "../../../../shared/ipc";
import { readPublicConversation } from "../../../../shared/conversation/sqlite-public-conversation";
import { wasQuestionSuperseded } from "../../../../shared/conversation/sqlite-question";
import { provisionalTitle } from "../domain/title";
import { receivedQuestions, type QuestionToolUse } from "../../../../shared/recap/tool-questions";
import {
  readWorkspaceSwitchReceipt,
  writeWorkspaceSwitchReceipt,
} from "../../../../shared/conversation/sqlite-workspace-switch-receipts";
import { err, ok, Result } from "neverthrow";
import type { CliMessage } from "../../../../shared/conversation/cli-session";
import type {
  CliImportAttempt,
  CliImportKey,
  CliImportWorktree,
  PreparedCliWorktree,
} from "../usecase/import-cli-session";
import type Database from "better-sqlite3";
import {
  answersSchema,
  eventSchema,
  retractBeforeSchema,
  type ConversationEvent,
  type StoredEvent,
} from "../../../../shared/events";
import { nextRunState } from "../domain/run-state";
import { timelineAnchorSchema } from "../../../../shared/progress/draft";
import { timelineInputCommentSchema } from "../../../../shared/progress/schema";
import {
  conversationStatusLineSchema,
  usageWindowsSchema,
  usageWindowsKeys,
  type ConversationStatusLine,
  type UsageWindows,
} from "../../../../shared/status-line";
import {
  readProviderRevision,
  readHistoryMessages,
  queuedAnswerContext,
  hasProviderTurn,
} from "../../../../shared/conversation/sqlite-provider-switch";
import type { Provider } from "../../../../shared/provider";
import type { OpenParams } from "../domain/agent-port";
import type {
  AcceptedInstruction,
  Conversation,
  ConversationStore,
  ConversationTimelineReader,
  ConversationWorkspace,
  QueuedInstruction,
  ProjectRunReservation,
  ReleaseCleanupFailure,
  SendResult,
  WorktreeRestoreTarget,
} from "../domain/conversation-store";
const acceptedInputPrefix = "runner-accepted-input:";
const firstUserMessage =
  "NOT EXISTS (SELECT 1 FROM conversation_events u WHERE u.conversation_id=? AND u.type='user_message' AND u.seq<? AND NOT EXISTS (SELECT 1 FROM conversation_events r WHERE r.conversation_id=u.conversation_id AND r.type='retracted' AND json_extract(r.payload, '$.seq')=u.seq))";
const selectConversation = `SELECT id, project_id AS projectId, kind, issue_id AS issueId, parent_conversation_id AS parentConversationId, COALESCE(title, '') AS title, provider, session_id AS sessionId, codex_import_tools AS codexImportTools, previous_import_cwd AS previousImportCwd, cwd, worktree_id AS worktreeId, removed_worktree_id AS removedWorktreeId, run_state AS runState, stop_reason AS stopReason, resets_at AS resetsAt, last_seq AS lastSeq, last_activity_at AS lastActivityAt, background_tasks AS backgroundTasks, closed_at AS closedAt FROM conversations`;
type ConversationRow = Omit<Conversation, "codexImportTools" | "previousImportCwd"> & {
  codexImportTools: number;
  previousImportCwd: string | null;
};
function readConversation({
  codexImportTools,
  previousImportCwd,
  ...conversation
}: ConversationRow): Conversation {
  return {
    ...conversation,
    ...(codexImportTools && { codexImportTools: true }),
    ...(previousImportCwd && { previousImportCwd }),
  };
}

export class SqliteConversationStore implements ConversationStore {
  private sqlite: Database.Database;
  private stateDirectory: string;
  private reservation: WorktreeActivityReservation | null = null;
  constructor(sqlite: Database.Database, stateDirectory: string) {
    this.sqlite = sqlite;
    this.stateDirectory = stateDirectory;
  }
  transaction<T>(operation: () => T): T {
    try {
      return this.withReservations([], () => this.sqlite.transaction(operation).immediate());
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        typeof error.code === "string" &&
        (error.code === "SQLITE_BUSY" || error.code.startsWith("SQLITE_BUSY_"))
      )
        throw new ConversationWriteBusy(error);
      throw error;
    }
  }
  withWorktreeReservation<T>(operation: (reservation: WorktreeActivityReservation) => T): T {
    return this.withReservations([], () => operation(this.reservation!));
  }
  private withReservations<T>(ids: string[], operation: () => T): T {
    if (this.reservation) {
      this.reservation.acquire(ids);
      return operation();
    }
    return createWorktreeActivity(this.stateDirectory).run((reservation) => {
      this.reservation = reservation;
      try {
        reservation.acquire(ids);
        return operation();
      } finally {
        this.reservation = null;
      }
    });
  }
  private workspace(conversation: Conversation) {
    const { projectId, cwd, worktreeId } = conversation;
    const rows = this.sqlite
      .prepare(
        "SELECT id, project_id AS projectId, path, removed_at AS removedAt FROM worktrees WHERE (project_id = ? AND path = ?) OR id = ?",
      )
      .all(projectId, cwd, worktreeId) as {
      id: string;
      projectId: string;
      path: string;
      removedAt: number | null;
    }[];
    const project = this.sqlite.prepare("SELECT path FROM projects WHERE id = ?").get(projectId) as
      | { path: string }
      | undefined;
    const identified = rows.find((row) => row.id === worktreeId);
    const atPath = rows.filter((row) => row.projectId === projectId && row.path === cwd);
    const live = atPath.filter((row) => row.removedAt === null);
    const targets = [
      ...(identified ? [identified] : []),
      ...(cwd === project?.path ? [] : live.length ? live : atPath),
    ];
    return {
      ids: targets.map((row) => row.id),
      worktreeId: targets[0]?.id ?? null,
      valid:
        (!worktreeId || !!identified) &&
        targets.every(
          (row) => row.removedAt === null && row.path === cwd && row.projectId === projectId,
        ),
      tracked: targets.length > 0,
    };
  }
  private withValidWorkspace<T>(
    current: () => Conversation | null,
    operation: (worktreeId: string | null) => T,
  ): T {
    return this.withReservations([], () => {
      const held = new Set<string>();
      for (;;) {
        const conversation = current();
        if (!conversation) return operation(null);
        const workspace = this.workspace(conversation);
        const missing = workspace.ids.filter((id) => !held.has(id));
        if (missing.length) {
          this.reservation!.acquire(missing);
          for (const id of missing) held.add(id);
          continue;
        }
        if (
          !workspace.valid ||
          (workspace.tracked &&
            !statSync(conversation.cwd, { throwIfNoEntry: false })?.isDirectory())
        )
          throw new ConversationWorkspaceChanged();
        return operation(workspace.worktreeId);
      }
    });
  }
  reserveProjectRun(projectId: string): ProjectRunReservation {
    const lease = reserveProjectActivity(this.stateDirectory, projectId, "run");
    if (lease.isErr()) {
      if (lease.error.code === "conflict") throw new ProjectRunBusy();
      throw new Error(lease.error.message);
    }
    try {
      const project = this.sqlite
        .prepare("SELECT removed_at AS removedAt FROM projects WHERE id = ?")
        .get(projectId) as { removedAt: number | null } | undefined;
      if (project && project.removedAt !== null) throw new ProjectRunBlocked();
      return { projectId, release: () => lease.value.release() };
    } catch (error) {
      lease.value.release();
      throw error;
    }
  }
  withWorkspace<T>(id: string, operation: (worktreeId: string | null) => T): T {
    return this.withValidWorkspace(() => this.get(id), operation);
  }
  withWorkspaceSwitch<T>(
    id: string,
    targetWorktreeId: string | null,
    operation: (fromWorktreeIds: string[]) => T,
  ): T {
    const current = this.get(id);
    const fromWorktreeIds = current ? this.workspace(current).ids : [];
    const ids =
      targetWorktreeId === null ? fromWorktreeIds : [...fromWorktreeIds, targetWorktreeId];
    return this.withReservations(ids, () => operation(fromWorktreeIds));
  }
  switchWorkspace(
    expected: Conversation,
    target: ConversationWorkspace,
    fromWorktreeIds: string[],
    canUpdate: () => boolean,
  ): boolean {
    const current = this.get(expected.id);
    if (
      !current ||
      current.projectId !== expected.projectId ||
      current.kind !== expected.kind ||
      current.cwd !== expected.cwd ||
      current.worktreeId !== expected.worktreeId ||
      current.runState !== expected.runState ||
      this.workspace(current).ids.some((id) => !fromWorktreeIds.includes(id))
    )
      return false;
    const project = this.sqlite
      .prepare("SELECT path FROM projects WHERE id=? AND removed_at IS NULL")
      .get(current.projectId) as { path: string } | undefined;
    if (!project) return false;
    if (target.worktreeId === null) {
      if (target.cwd !== project.path) return false;
    } else {
      const destination = this.workspace({ ...current, ...target });
      if (
        !destination.valid ||
        !destination.tracked ||
        !statSync(target.cwd, { throwIfNoEntry: false })?.isDirectory()
      )
        return false;
    }
    if (!canUpdate()) return false;
    return (
      this.sqlite
        .prepare(
          "UPDATE conversations SET cwd=?,worktree_id=?,removed_worktree_id=NULL WHERE id=? AND cwd=? AND worktree_id IS ?",
        )
        .run(target.cwd, target.worktreeId, current.id, expected.cwd, expected.worktreeId)
        .changes === 1 && this.clearThreadMarks(current)
    );
  }
  private clearThreadMarks(conversation: Conversation) {
    if (conversation.removedWorktreeId)
      this.sqlite
        .prepare(
          "UPDATE conversations SET removed_worktree_id=NULL WHERE parent_conversation_id=? AND removed_worktree_id=?",
        )
        .run(conversation.id, conversation.removedWorktreeId);
    return true;
  }
  restoreTarget(id: string): WorktreeRestoreTarget | null {
    const row = this.sqlite
      .prepare(
        `SELECT c.id, c.project_id AS projectId, c.cwd, c.worktree_id AS worktreeId, c.removed_worktree_id AS removedWorktreeId,
          p.path AS projectPath, p.default_branch AS defaultBranch, p.uses_github AS usesGithub,
          w.path AS removedPath
        FROM conversations c JOIN projects p ON p.id = c.project_id
        LEFT JOIN worktrees w ON w.id = c.removed_worktree_id
        WHERE c.id = ? AND c.removed_worktree_id IS NOT NULL AND p.removed_at IS NULL`,
      )
      .get(id) as
      | {
          id: string;
          projectId: string;
          cwd: string;
          worktreeId: string | null;
          removedWorktreeId: string;
          projectPath: string;
          defaultBranch: string;
          usesGithub: number;
          removedPath: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      conversation: {
        id: row.id,
        projectId: row.projectId,
        cwd: row.cwd,
        worktreeId: row.worktreeId,
        removedWorktreeId: row.removedWorktreeId,
      },
      project: {
        id: row.projectId,
        path: row.projectPath,
        defaultBranch: row.defaultBranch,
        usesGithub: row.usesGithub === 1,
      },
      removedPath: row.removedPath,
    };
  }
  clearRemovedWorktree(id: string): void {
    this.sqlite.prepare("UPDATE conversations SET removed_worktree_id=NULL WHERE id=?").run(id);
  }
  clearPreviousImportCwd(id: string): void {
    this.sqlite.prepare("UPDATE conversations SET previous_import_cwd=NULL WHERE id=?").run(id);
  }
  liveWorktreeAt(projectId: string, path: string): { id: string } | null {
    return (
      (this.sqlite
        .prepare("SELECT id FROM worktrees WHERE project_id=? AND path=? AND removed_at IS NULL")
        .get(projectId, path) as { id: string } | undefined) ?? null
    );
  }
  markWorktreeRemoved(id: string, now: number): void {
    this.sqlite
      .prepare("UPDATE worktrees SET removed_at=? WHERE id=? AND removed_at IS NULL")
      .run(now, id);
  }
  addRestoredWorktree(record: { id: string; projectId: string; path: string; branch: string }) {
    try {
      this.sqlite
        .prepare(
          "INSERT INTO worktrees (id, project_id, path, branch, branch_created, origin) VALUES (?, ?, ?, ?, 1, 'user')",
        )
        .run(record.id, record.projectId, record.path, record.branch);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "SQLITE_CONSTRAINT_UNIQUE")
        return false;
      throw error;
    }
  }
  returnRestoredConversations(input: {
    worktreeId: string;
    path: string;
    projectPath: string;
    removedWorktreeId: string;
    conversationId: string;
  }): string[] | null {
    return this.transaction(() => {
      const live = this.sqlite
        .prepare("SELECT 1 FROM worktrees WHERE id=? AND removed_at IS NULL")
        .get(input.worktreeId);
      if (!live) return null;
      return (
        this.sqlite
          .prepare(
            `UPDATE conversations SET cwd=?, worktree_id=?, removed_worktree_id=NULL
            WHERE removed_worktree_id=? AND worktree_id IS NULL AND cwd=?
              AND (id=? OR run_state NOT IN ('working','waiting_answer','waiting_permission'))
            RETURNING id`,
          )
          .all(
            input.path,
            input.worktreeId,
            input.removedWorktreeId,
            input.projectPath,
            input.conversationId,
          ) as { id: string }[]
      )
        .map((row) => row.id)
        .sort();
    });
  }
  workspaceSwitchSettled(attempt: WorkspaceSwitchAttempt, now: number): boolean {
    return readWorkspaceSwitchReceipt(this.sqlite, attempt, now) !== null;
  }
  recordWorkspaceSwitch(attempt: WorkspaceSwitchAttempt, id: string, now: number): void {
    const conversation = readPublicConversation(this.sqlite, id);
    if (!conversation) throw new Error("会話の作業場所を読み取れませんでした。");
    writeWorkspaceSwitchReceipt(this.sqlite, attempt, { conversationId: id, conversation }, now);
  }
  reserveRelease(id: string, token: string, milliseconds: number): void {
    this.sqlite
      .prepare(
        "INSERT INTO settings (key,value) VALUES (?, json_object('token', ?, 'expiresAt', unixepoch('subsec') * 1000 + ?)) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(releaseReservationKey(id), token, milliseconds);
  }
  clearReleaseInTransaction(id: string, token: string): Result<void, ReleaseCleanupFailure> {
    if (!this.sqlite.inTransaction) return err(releaseCleanupFailure);
    const key = releaseReservationKey(id);
    try {
      this.sqlite
        .prepare("DELETE FROM settings WHERE key=? AND json_extract(value, '$.token')=?")
        .run(key, token);
      return ok(undefined);
    } catch {
      if (!this.sqlite.inTransaction) return err(releaseCleanupFailure);
      const active = this.sqlite
        .prepare(`SELECT 1 FROM settings
          WHERE key=? AND json_extract(value, '$.token')=?
            AND json_extract(value, '$.expiresAt') > unixepoch('subsec') * 1000`)
        .get(key, token);
      return err({ ...releaseCleanupFailure, unusable: !active });
    }
  }
  isUsageTimerRetired(id: string, lastSeq: number): boolean {
    return Boolean(
      this.sqlite
        .prepare("SELECT 1 FROM settings WHERE key=? AND json_extract(value, '$')=?")
        .get(retiredUsageTimerKey(id), lastSeq),
    );
  }
  clearReleaseReservations(): void {
    this.sqlite
      .prepare("DELETE FROM settings WHERE key GLOB ?")
      .run(`${RELEASE_RESERVATION_PREFIX}*`);
  }
  get(id: string): Conversation | null {
    const row = this.sqlite.prepare(`${selectConversation} WHERE id = ?`).get(id) as
      | ConversationRow
      | undefined;
    return row ? readConversation(row) : null;
  }
  projectOptions(id: string): ReturnType<ConversationStore["projectOptions"]> {
    return (
      (this.sqlite
        .prepare("SELECT provider,model,permission_mode AS permissionMode FROM projects WHERE id=?")
        .get(id) as ReturnType<ConversationStore["projectOptions"]> | undefined) ?? {
        provider: "claude",
        model: null,
        permissionMode: "bypassPermissions",
      }
    );
  }
  cliProject(id: string) {
    const project = this.sqlite
      .prepare(
        "SELECT path, default_branch AS defaultBranch, uses_github AS usesGithub FROM projects WHERE id=? AND removed_at IS NULL",
      )
      .get(id) as { path: string; defaultBranch: string; usesGithub: number } | undefined;
    return project && { ...project, usesGithub: project.usesGithub === 1 };
  }
  cliWorktrees(projectId: string) {
    return this.sqlite
      .prepare(
        "SELECT id, path, origin, removed_at AS removedAt FROM worktrees WHERE project_id=? ORDER BY removed_at",
      )
      .all(projectId) as CliImportWorktree[];
  }
  registerCliWorktree(projectId: string, path: string, branch: string, id: string) {
    this.sqlite
      .prepare(
        "INSERT INTO worktrees (id, project_id, path, branch, origin) VALUES (?, ?, ?, ?, 'user') ON CONFLICT DO NOTHING",
      )
      .run(id, projectId, path, branch);
    return this.sqlite
      .prepare(
        "SELECT id, path, origin, removed_at AS removedAt FROM worktrees WHERE project_id=? AND path=? AND removed_at IS NULL",
      )
      .get(projectId, path) as CliImportWorktree;
  }
  preparedCliWorktree({ projectId, provider, sourceSessionId }: CliImportKey) {
    const row = this.sqlite
      .prepare(`SELECT w.id, w.path, c.branch, w.removed_at AS removedAt,
          c.existing_registration AS existingRegistration, c.creation
        FROM cli_session_workspaces c JOIN worktrees w ON w.id=c.worktree_id
        WHERE c.project_id=? AND c.provider=? AND c.source_session_id=?`)
      .get(projectId, provider, sourceSessionId) as
      | (Omit<PreparedCliWorktree, "existingRegistration" | "creation"> & {
          existingRegistration: number;
          creation: string | null;
        })
      | undefined;
    return (
      row && {
        ...row,
        existingRegistration: row.existingRegistration === 1,
        creation: row.creation
          ? (JSON.parse(row.creation) as PreparedCliWorktree["creation"])
          : null,
      }
    );
  }
  reserveCliWorktree(
    key: CliImportKey,
    record: Omit<PreparedCliWorktree, "removedAt" | "creation">,
  ): boolean {
    return this.sqlite
      .transaction(() => {
        const { projectId, provider, sourceSessionId } = key;
        if (!this.cliProject(projectId) || this.preparedCliWorktree(key)) return false;
        if (record.existingRegistration) {
          if (this.liveWorktreeAt(projectId, record.path)?.id !== record.id) return false;
        } else if (!this.addRestoredWorktree({ ...record, projectId })) return false;
        this.sqlite
          .prepare(
            "INSERT INTO cli_session_workspaces (project_id,provider,source_session_id,worktree_id,branch,existing_registration) VALUES (?,?,?,?,?,?)",
          )
          .run(
            projectId,
            provider,
            sourceSessionId,
            record.id,
            record.branch,
            Number(record.existingRegistration),
          );
        return true;
      })
      .immediate();
  }
  recordCliWorktreeCreation(id: string, creation: NonNullable<PreparedCliWorktree["creation"]>) {
    const recorded = this.sqlite
      .prepare("UPDATE cli_session_workspaces SET creation=? WHERE worktree_id=?")
      .run(JSON.stringify(creation), id);
    if (recorded.changes !== 1) throw new ConversationWorkspaceChanged();
  }
  abandonCliWorktree(id: string, now: number): void {
    this.sqlite
      .transaction(() => {
        const row = this.sqlite
          .prepare(
            "DELETE FROM cli_session_workspaces WHERE worktree_id=? RETURNING existing_registration AS existing",
          )
          .get(id) as { existing: number } | undefined;
        if (row?.existing === 0) this.markWorktreeRemoved(id, now);
      })
      .immediate();
  }
  managedSession(provider: Provider, sessionId: string) {
    return !!this.sqlite
      .prepare(
        "SELECT 1 FROM conversations WHERE provider=? AND session_id=? UNION ALL SELECT 1 FROM cli_session_imports WHERE provider=? AND fork_session_id=? LIMIT 1",
      )
      .get(provider, sessionId, provider, sessionId);
  }
  cliImport({ projectId, provider, sourceSessionId }: CliImportKey) {
    const row = this.sqlite
      .prepare(
        "SELECT id, state, fork_session_id AS forkSessionId, conversation_id AS conversationId, fork_workspace AS forkWorkspace FROM cli_session_imports WHERE project_id=? AND provider=? AND source_session_id=? AND state IN ('preparing', 'forked', 'unknown', 'imported')",
      )
      .get(projectId, provider, sourceSessionId) as
      | (Omit<CliImportAttempt, "workspace"> & { forkWorkspace: string | null })
      | undefined;
    if (!row) return undefined;
    const { forkWorkspace, ...attempt } = row;
    return {
      ...attempt,
      workspace: forkWorkspace
        ? (JSON.parse(forkWorkspace) as CliImportAttempt["workspace"])
        : null,
    };
  }
  beginCliImport(
    { projectId, provider, sourceSessionId }: CliImportKey,
    id: string,
    workspace: NonNullable<CliImportAttempt["workspace"]>,
    replaced?: string,
  ) {
    this.sqlite
      .transaction(() => {
        if (
          replaced &&
          this.sqlite
            .prepare("UPDATE cli_session_imports SET state='failed' WHERE id=? AND state='unknown'")
            .run(replaced).changes !== 1
        )
          throw new Error("分岐の試行が変わりました。");
        this.sqlite
          .prepare(
            "INSERT INTO cli_session_imports (id, project_id, provider, source_session_id, state, fork_workspace) VALUES (?, ?, ?, ?, 'preparing', ?)",
          )
          .run(id, projectId, provider, sourceSessionId, JSON.stringify(workspace));
      })
      .immediate();
  }
  updateCliImport(id: string, state: CliImportAttempt["state"], forkSessionId?: string) {
    this.sqlite
      .prepare("UPDATE cli_session_imports SET state=?, fork_session_id=? WHERE id=?")
      .run(state, forkSessionId ?? null, id);
  }
  finishCliImport(
    { projectId, provider, sourceSessionId }: CliImportKey,
    attempt: string,
    conversation: Conversation,
    messages: CliMessage[],
    reservation: WorktreeActivityReservation,
  ) {
    this.reservation = reservation;
    try {
      this.transaction(() => {
        if (!this.cliProject(conversation.projectId)) throw new ConversationWorkspaceChanged();
        this.create(conversation);
        for (const { role, text } of messages) {
          this.appendUnreserved(
            conversation.id,
            role === "user"
              ? { type: "user_message", payload: { text, images: [], origin: "developer" } }
              : { type: "assistant_text", payload: { text, parent_tool_use_id: null } },
            conversation.lastActivityAt!,
          );
        }
        this.sqlite
          .prepare(
            "UPDATE conversations SET title=?, run_state='idle', last_activity_at=? WHERE id=?",
          )
          .run(conversation.title, conversation.lastActivityAt, conversation.id);
        const prepared = this.preparedCliWorktree({ projectId, provider, sourceSessionId });
        if (prepared?.existingRegistration && conversation.worktreeId === prepared.id)
          this.sqlite
            .prepare("UPDATE worktrees SET branch=?, branch_created=1 WHERE id=?")
            .run(prepared.branch, prepared.id);
        if (conversation.worktreeId && conversation.worktreeId !== prepared?.id)
          this.sqlite
            .prepare("UPDATE worktrees SET keep_after_conversation=1 WHERE id=?")
            .run(conversation.worktreeId);
        this.sqlite
          .prepare(
            "DELETE FROM cli_session_workspaces WHERE project_id=? AND provider=? AND source_session_id=?",
          )
          .run(projectId, provider, sourceSessionId);
        if (
          this.sqlite
            .prepare(
              "UPDATE cli_session_imports SET state='imported', conversation_id=? WHERE id=? AND state='forked'",
            )
            .run(conversation.id, attempt).changes !== 1
        )
          throw new Error("分岐の記録がありません。");
      });
    } finally {
      this.reservation = null;
    }
  }
  list(): Conversation[] {
    return (this.sqlite.prepare(selectConversation).all() as ConversationRow[]).map(
      readConversation,
    );
  }
  create(c: Conversation): void {
    this.withValidWorkspace(
      () => c,
      () => {
        this.sqlite
          .prepare(
            `INSERT INTO conversations (id, project_id, kind, issue_id, parent_conversation_id, title, provider, session_id, codex_import_tools, previous_import_cwd, cwd, worktree_id, removed_worktree_id, run_state, timeline_seed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            c.id,
            c.projectId,
            c.kind,
            c.issueId,
            c.parentConversationId,
            c.title,
            c.provider,
            c.sessionId,
            Number(c.codexImportTools === true),
            c.previousImportCwd ?? null,
            c.cwd,
            c.worktreeId,
            c.removedWorktreeId ?? null,
            c.runState,
            c.timelineSeed?.length ? JSON.stringify(c.timelineSeed) : null,
          );
      },
    );
  }

  session(id: string, sessionId: string): void {
    this.sqlite.prepare("UPDATE conversations SET session_id = ? WHERE id = ?").run(sessionId, id);
  }
  retractedClient(id: string, clientId: string): boolean {
    return (
      this.sqlite
        .prepare(
          "SELECT 1 FROM conversation_events WHERE conversation_id = ? AND type = 'retracted' AND json_extract(payload, '$.client_id') = ? LIMIT 1",
        )
        .get(id, clientId) !== undefined
    );
  }
  retractedMessage(id: string, seq: number): boolean {
    return (
      this.sqlite
        .prepare(
          "SELECT 1 FROM conversation_events WHERE conversation_id = ? AND type = 'retracted' AND json_extract(payload, '$.seq') = ? LIMIT 1",
        )
        .get(id, seq) !== undefined
    );
  }
  recordTurnId(id: string, uuid: string, turnId: string): void {
    this.withWorkspace(id, () => {
      this.sqlite
        .prepare(
          "UPDATE conversation_events SET payload = json_set(payload, '$.retract.turn_id', ?) WHERE conversation_id = ? AND type = 'user_message' AND json_extract(payload, '$.retract.sdk_uuid') = ?",
        )
        .run(turnId, id, uuid);
    });
  }
  pendingRebuild(id: string): NonNullable<OpenParams["resumeAt"]> | null {
    const row = this.sqlite
      .prepare(
        `SELECT json_extract(m.payload, '$.retract.resume_at') AS sessionAt, json_extract(m.payload, '$.retract.sdk_uuid') AS dropsTurn, json_extract(m.payload, '$.retract.turn_id') AS turnId
         FROM conversation_events r JOIN conversation_events m ON m.conversation_id = r.conversation_id AND m.seq = json_extract(r.payload, '$.seq')
         WHERE r.conversation_id = ? AND r.type = 'retracted' AND r.seq > ?
           AND NOT EXISTS (SELECT 1 FROM conversation_events u WHERE u.conversation_id = r.conversation_id AND u.type = 'user_message' AND u.seq > r.seq)
         ORDER BY r.seq DESC LIMIT 1`,
      )
      .get(id, this.providerRevision(id)) as
      | { sessionAt: string | null; dropsTurn: string | null; turnId: string | null }
      | undefined;
    return row?.sessionAt && row.dropsTurn
      ? {
          sessionAt: row.sessionAt,
          dropsTurn: row.dropsTurn,
          ...(row.turnId === null ? {} : { turnId: row.turnId }),
        }
      : null;
  }
  resumePoint(id: string): string | null {
    const row = this.sqlite
      .prepare(
        `SELECT sdk_uuid AS sdkUuid FROM conversation_events WHERE conversation_id = ? AND sdk_uuid IS NOT NULL AND seq > ?
           AND ((type IN ('assistant_text', 'tool_use') AND json_extract(payload, '$.parent_tool_use_id') IS NULL)
             OR (type = 'tool_result' AND json_type(payload, '$.parent_tool_use_id') IS NULL))
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(id, this.providerRevision(id)) as { sdkUuid: string } | undefined;
    return row ? row.sdkUuid.replace(/:(?:text|tool|result):\d+$/, "") : null;
  }
  providerRevision(id: string): number {
    return readProviderRevision(this.sqlite, id);
  }
  providerSwitchBlocked(id: string, liveWork: boolean): string | null {
    return readPublicConversation(this.sqlite, id, liveWork)?.providerSwitchBlocked ?? null;
  }
  hasProviderTurn(id: string, revision: number): boolean {
    return hasProviderTurn(this.sqlite, id, revision);
  }
  queuedAnswerContext(id: string, item: QueuedInstruction) {
    return queuedAnswerContext(this.sqlite, id, item);
  }
  cancelledInstruction(id: string, queuedId: string | undefined, text: string, images: string[]) {
    return readCancelledInstruction(this.sqlite, id, queuedId, text, images);
  }
  clearCancelledInstruction(id: string) {
    clearCancelledInstruction(this.sqlite, id);
  }
  historyMessages(id: string, boundary?: number, direction?: "before" | "from") {
    return readHistoryMessages(this.sqlite, id, boundary, direction);
  }
  resetForProvider(id: string, provider: Provider): void {
    this.sqlite
      .prepare(
        "UPDATE conversations SET provider=?, session_id=NULL, codex_import_tools=0, stop_reason=NULL, resets_at=NULL, status_line=NULL WHERE id=?",
      )
      .run(provider, id);
    this.sqlite.prepare("DELETE FROM pending_answers WHERE conversation_id=?").run(id);
    this.sqlite
      .prepare(
        "UPDATE questions SET answered=1 WHERE conversation_id=? AND kind='choice' AND answered=0",
      )
      .run(id);
  }
  forgetSession(id: string, preserveTitle = false): void {
    this.sqlite
      .prepare(
        "UPDATE conversations SET session_id = NULL, codex_import_tools = 0, title = CASE WHEN ? THEN title ELSE NULL END WHERE id = ?",
      )
      .run(Number(preserveTitle), id);
  }
  backgroundWait(id: string): BackgroundWait | null {
    const row = this.sqlite
      .prepare("SELECT background_wait AS wait FROM conversations WHERE id = ?")
      .get(id) as { wait: string | null } | undefined;
    return row?.wait ? backgroundWaitSchema.parse(JSON.parse(row.wait)) : null;
  }
  setBackgroundWait(id: string, wait: BackgroundWait | null): void {
    this.sqlite
      .prepare("UPDATE conversations SET background_wait = ? WHERE id = ?")
      .run(wait === null ? null : JSON.stringify(wait), id);
  }
  setBackgroundTasks(id: string, count: number): void {
    this.sqlite
      .prepare("UPDATE conversations SET background_tasks = ? WHERE id = ?")
      .run(count, id);
  }
  readTimelineSnapshot<T>(read: (reader: ConversationTimelineReader) => T): T {
    return withReadSnapshot(this.sqlite, (connection) =>
      read({
        get: (id) => this.get(id),
        events: (id) => this.events(id),
        timelinePlan: (id) => readTimelinePlans(connection, [id]).get(id) ?? [],
        latestTimelineReport: (id) => readLatestTimelineReport(connection, id),
      }),
    );
  }
  saveTimelineReport(id: string, throughSeq: number, at: number, text: string): boolean {
    return (
      this.sqlite
        .prepare(
          `INSERT INTO timeline_reports (conversation_id, through_seq, created_at, text)
       SELECT id, ?, ?, ? FROM conversations WHERE id=? AND closed_at IS NULL
         AND run_state NOT IN ('stopped', 'failed', 'usage_limited')
       ON CONFLICT DO NOTHING`,
        )
        .run(throughSeq, at, text, id).changes > 0
    );
  }
  timelineChanges(id: string, events: readonly StoredEvent[]) {
    let changed = false;
    const childWrites = new Set<number>();
    for (const event of events) {
      if (event.type === "user_message" && hasTimelineConsultation(event.payload)) changed = true;
      if (event.type === "subagent_started") {
        const calls = this.sqlite
          .prepare(
            `SELECT json_extract(payload, '$.name') AS name FROM conversation_events
             WHERE conversation_id=? AND type='tool_use' AND json_extract(payload, '$.parent_tool_use_id') IN (?, ?)`,
          )
          .all(id, event.payload.agent_tool_use_id, event.payload.tool_use_id) as {
          name: string;
        }[];
        if (calls.some(({ name }) => isTimelineWrite(name))) changed = true;
      }
      if (
        !(event.type === "tool_use" && isTimelineWrite(event.payload.name)) &&
        !(event.type === "tool_result" && !event.payload.is_error)
      )
        continue;
      const callId = event.payload.tool_use_id;
      const call = this.sqlite
        .prepare(
          `SELECT seq, payload FROM conversation_events
           WHERE conversation_id=? AND type='tool_use' AND json_valid(payload)
             AND json_extract(payload, '$.tool_use_id')=?
           ORDER BY seq LIMIT 1`,
        )
        .get(id, callId) as { seq: number; payload: string } | undefined;
      if (!call) continue;
      const payload = JSON.parse(call.payload) as {
        name?: unknown;
        input?: { ops?: unknown };
        parent_tool_use_id?: string | null;
      };
      if (!isTimelineWrite(payload.name) || !parseTimelineOps(payload.input?.ops).length) continue;
      const result = this.sqlite
        .prepare(
          `SELECT seq FROM conversation_events
           WHERE conversation_id=? AND type='tool_result' AND json_valid(payload)
             AND json_extract(payload, '$.tool_use_id')=? AND json_extract(payload, '$.is_error')=0
           ORDER BY seq LIMIT 1`,
        )
        .get(id, callId) as { seq: number } | undefined;
      if (!result || Math.max(call.seq, result.seq) !== event.seq) continue;
      changed = true;
      if (typeof payload.parent_tool_use_id === "string") childWrites.add(event.seq);
    }
    return { changed, childWrites };
  }
  events(id: string): StoredEvent[] {
    const rows = this.sqlite
      .prepare(
        "SELECT seq, type, payload, sdk_uuid AS sdkUuid, created_at AS createdAt FROM conversation_events WHERE conversation_id = ? ORDER BY seq",
      )
      .all(id) as {
      seq: number;
      type: string;
      payload: string;
      sdkUuid: string | null;
      createdAt: number;
    }[];
    return rows.map((r) => ({
      ...eventSchema.parse({ type: r.type, payload: JSON.parse(r.payload), sdkUuid: r.sdkUuid }),
      conversationId: id,
      seq: r.seq,
      createdAt: r.createdAt,
    }));
  }
  firstInstruction(id: string, seq: number): string | null {
    const row = this.sqlite
      .prepare(
        `SELECT json_extract(e.payload, '$.text') AS text FROM conversation_events e JOIN conversations c ON c.id = e.conversation_id WHERE e.conversation_id = ? AND e.seq = ? AND e.type = 'user_message' AND c.kind = 'chat' AND ${firstUserMessage}`,
      )
      .get(id, seq, id, seq) as { text: string } | undefined;
    return row?.text ?? null;
  }
  replaceTitle(id: string, from: string, to: string): boolean {
    return (
      this.sqlite
        .prepare("UPDATE conversations SET title=? WHERE id=? AND title=?")
        .run(to, id, from).changes === 1
    );
  }
  conversationStage(id: string): ReturnType<ConversationStore["conversationStage"]> {
    return (
      (this.sqlite
        .prepare("SELECT stage, closed_at AS closedAt FROM conversations WHERE id = ?")
        .get(id) as ReturnType<ConversationStore["conversationStage"]> | undefined) ?? null
    );
  }
  saveConversationStage(id: string, stage: ConversationStage, at: number): void {
    this.sqlite
      .prepare("UPDATE conversations SET stage = ?, stage_changed_at = ? WHERE id = ?")
      .run(stage, at, id);
  }
  latestStopSeq(id: string): number | null {
    const stop = this.sqlite
      .prepare(
        "SELECT seq FROM conversation_events WHERE conversation_id = ? AND type = 'stopped' ORDER BY seq DESC LIMIT 1",
      )
      .get(id) as { seq: number } | undefined;
    return stop?.seq ?? null;
  }
  recorded(id: string, sdkUuid: string): boolean {
    return Boolean(
      this.sqlite
        .prepare("SELECT 1 FROM conversation_events WHERE conversation_id = ? AND sdk_uuid = ?")
        .get(id, sdkUuid),
    );
  }
  hasLaunchTool(id: string, toolUseId: string): boolean {
    return Boolean(
      this.sqlite
        .prepare(
          `SELECT 1 FROM conversation_events
           WHERE conversation_id = ? AND type = 'tool_use' AND json_valid(payload)
             AND json_extract(payload, '$.tool_use_id') = ? AND json_extract(payload, '$.name') IN ('Agent', 'Task')`,
        )
        .get(id, toolUseId),
    );
  }
  addToolQuestions(id: string, result: StoredEvent): boolean {
    if (result.type !== "tool_result") return false;
    const use = this.sqlite
      .prepare(
        `SELECT seq, payload FROM conversation_events
         WHERE conversation_id = ? AND type = 'tool_use' AND json_valid(payload)
           AND json_extract(payload, '$.tool_use_id') = ? ORDER BY seq DESC LIMIT 1`,
      )
      .get(id, result.payload.tool_use_id) as { seq: number; payload: string } | undefined;
    if (!use) return false;
    const texts = receivedQuestions(JSON.parse(use.payload) as QuestionToolUse, result.payload);
    const insert = this.sqlite.prepare(
      "INSERT INTO questions (id, conversation_id, seq, kind, text, answered) VALUES (?, ?, ?, 'text', ?, 0)",
    );
    for (const [index, text] of texts.entries())
      insert.run(`${id}:${use.seq}:${index}`, id, use.seq, text);
    return texts.length > 0;
  }
  subagentStarts(id: string, taskId: string): { agentToolUseId: string | null }[] {
    return this.sqlite
      .prepare(
        "SELECT json_extract(payload, '$.agent_tool_use_id') AS agentToolUseId FROM conversation_events WHERE conversation_id = ? AND type = 'subagent_started' AND json_extract(payload, '$.task_id') = ? ORDER BY seq",
      )
      .all(id, taskId) as { agentToolUseId: string | null }[];
  }
  private retractedBefore(id: string, seq: number) {
    const row = this.sqlite
      .prepare(
        "SELECT json_extract(payload, '$.retract.before') AS before FROM conversation_events WHERE conversation_id = ? AND seq = ? AND type = 'user_message'",
      )
      .get(id, seq) as { before: string | null } | undefined;
    if (!row?.before) throw new Error("取り消す発言がありません。");
    return retractBeforeSchema.parse(JSON.parse(row.before));
  }
  append(id: string, input: ConversationEvent, now: number): StoredEvent | null {
    return this.withWorkspace(id, () => this.appendUnreserved(id, input, now));
  }
  appendUnreserved(id: string, input: ConversationEvent, now: number): StoredEvent | null {
    const event = eventSchema.parse(input);
    const c = this.get(id);
    if (!c) throw new Error("会話がありません。");
    if (event.sdkUuid && this.recorded(id, event.sdkUuid)) return null;
    const seq = c.lastSeq + 1;
    const restored =
      event.type === "retracted" ? this.retractedBefore(id, event.payload.seq) : null;
    this.sqlite
      .prepare(
        "INSERT INTO conversation_events (conversation_id, seq, type, payload, sdk_uuid, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, seq, event.type, JSON.stringify(event.payload), event.sdkUuid ?? null, now);
    const stopReason = restored
      ? restored.stop_reason
      : event.type === "stopped"
        ? event.payload.reason
        : event.type === "user_message" || event.type === "resumed"
          ? null
          : c.stopReason;
    const resetsAt = restored
      ? restored.resets_at
      : event.type === "stopped"
        ? (event.payload.resets_at ?? null)
        : event.type === "user_message" || event.type === "resumed"
          ? null
          : c.resetsAt;
    this.sqlite
      .prepare(
        "UPDATE conversations SET last_seq = ?, run_state = ?, stop_reason = ?, resets_at = ?, last_activity_at = ? WHERE id = ?",
      )
      .run(
        seq,
        restored ? restored.run_state : nextRunState(c.runState, event),
        stopReason,
        resetsAt,
        event.type === "background_tasks" ? c.lastActivityAt : now,
        id,
      );
    if (event.type === "user_message" && event.payload.origin !== "flow")
      this.sqlite
        .prepare(
          `UPDATE conversations SET title=? WHERE id=? AND kind='chat' AND (title IS NULL OR title='新しい会話') AND ${firstUserMessage}`,
        )
        .run(provisionalTitle(event.payload.text), id, id, seq);
    if (event.type === "question")
      for (const [index, q] of event.payload.questions.entries())
        this.sqlite
          .prepare(
            "INSERT INTO questions (id, conversation_id, seq, kind, text, answered) VALUES (?, ?, ?, 'choice', ?, 0)",
          )
          .run(`${id}:${seq}:${index}`, id, seq, q.question);
    return { ...event, conversationId: id, seq, createdAt: now };
  }
  stageAccepted(instruction: AcceptedInstruction): void {
    this.sqlite
      .prepare("INSERT INTO settings (key,value) VALUES (?,?)")
      .run(acceptedInputPrefix + instruction.id, JSON.stringify(instruction));
  }
  removeAccepted(id: string, deliveredSeq?: number): boolean {
    if (deliveredSeq !== undefined) {
      const row = this.sqlite
        .prepare("SELECT value FROM settings WHERE key=?")
        .get(acceptedInputPrefix + id) as { value: string } | undefined;
      if (row) {
        const instruction = JSON.parse(row.value) as AcceptedInstruction;
        this.recordStockDelivery(
          instruction.conversationId,
          queuedStockIds(instruction),
          deliveredSeq,
        );
      }
    }
    return (
      this.sqlite.prepare("DELETE FROM settings WHERE key=?").run(acceptedInputPrefix + id)
        .changes === 1
    );
  }
  recoverAccepted(id?: string): boolean {
    return this.transaction(() => {
      const rows = (
        id === undefined
          ? this.sqlite
              .prepare("SELECT value FROM settings WHERE key GLOB ?")
              .all(acceptedInputPrefix + "*")
          : this.sqlite
              .prepare("SELECT value FROM settings WHERE key=?")
              .all(acceptedInputPrefix + id)
      ) as { value: string }[];
      let restored = false;
      for (const { value } of rows) {
        const instruction = JSON.parse(value) as AcceptedInstruction;
        if (this.get(instruction.conversationId)) {
          const last = this.queue(instruction.conversationId).at(-1)?.position ?? 0;
          this.enqueue({ ...instruction, position: last + 1 });
          restored = true;
        }
        this.removeAccepted(instruction.id);
      }
      return restored;
    });
  }
  draft(id: string): ConversationDraft | null {
    return readDraft(this.sqlite, id);
  }
  writeDraft(id: string, draft: ConversationDraft): void {
    writeDraft(this.sqlite, id, draft);
  }
  queue(id: string): QueuedInstruction[] {
    const rows = this.sqlite
      .prepare(
        "SELECT id, conversation_id AS conversationId, text, images, position, client_id AS clientId, created_at AS createdAt, timeline_comments AS timelineComments, timeline_anchors AS timelineAnchors, stock_item_id AS stockItemId, delivery_context AS deliveryContext FROM queued_instructions WHERE conversation_id = ? ORDER BY position, rowid",
      )
      .all(id) as (Omit<
      QueuedInstruction,
      "images" | "timelineComments" | "timelineAnchors" | "stockItemId" | "deliveryContext"
    > & {
      images: string;
      timelineComments: string | null;
      timelineAnchors: string | null;
      stockItemId: string | null;
      deliveryContext: string | null;
    })[];
    return rows.map(
      ({ timelineComments, timelineAnchors, stockItemId, deliveryContext, ...r }) => ({
        ...r,
        ...(timelineAnchors === null
          ? {}
          : { timelineAnchors: timelineAnchorSchema.array().parse(JSON.parse(timelineAnchors)) }),
        ...(stockItemId === null ? {} : { stockItemId }),
        ...(deliveryContext === null
          ? {}
          : {
              deliveryContext: queueDeliveryContextSchema.parse(JSON.parse(deliveryContext)),
            }),
        images: JSON.parse(r.images) as string[],
        ...(timelineComments === null
          ? {}
          : {
              timelineComments: timelineInputCommentSchema
                .array()
                .parse(JSON.parse(timelineComments)),
            }),
      }),
    );
  }
  enqueue(q: QueuedInstruction): void {
    this.sqlite
      .prepare(
        "INSERT INTO queued_instructions (id, conversation_id, text, images, position, client_id, created_at, timeline_comments, stock_item_id, timeline_anchors, delivery_context) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        q.id,
        q.conversationId,
        q.text,
        JSON.stringify(q.images),
        q.position,
        q.clientId,
        q.createdAt,
        q.timelineComments === undefined
          ? null
          : JSON.stringify(timelineInputCommentSchema.array().parse(q.timelineComments)),
        q.stockItemId ?? null,
        q.timelineAnchors ? JSON.stringify(q.timelineAnchors) : null,
        q.deliveryContext ? JSON.stringify(q.deliveryContext) : null,
      );
  }
  recordStockDelivery(id: string, stocks: readonly string[], seq: number): void {
    if (!stocks.length) return;
    const sent = this.sqlite.prepare(
      "UPDATE stock_items SET sent_seq=? WHERE id=? AND conversation_id=? AND state='sent' AND sent_seq IS NULL",
    );
    for (const stock of stocks) sent.run(seq, stock, id);
  }
  dequeue(id: string, deliveredSeq?: number): void {
    if (deliveredSeq !== undefined)
      this.recordStockDelivery(
        id,
        this.queue(id).flatMap((item) => [...queuedStockIds(item)]),
        deliveredSeq,
      );
    this.sqlite.prepare("DELETE FROM queued_instructions WHERE conversation_id = ?").run(id);
  }
  duplicate(id: string, clientId: string, since: number): SendResult | null {
    for (const queued of this.queue(id)) {
      if (queued.clientId === clientId && queued.createdAt >= since)
        return { result: "queued", queuedId: queued.id };
      const previous = queued.deliveryContext?.receipts?.find(
        (receipt) => receipt.clientId === clientId && receipt.createdAt >= since,
      );
      if (previous) return { result: "queued", queuedId: previous.queuedId };
    }
    const messages = this.sqlite
      .prepare(
        "SELECT seq,payload FROM conversation_events WHERE conversation_id=? AND type='user_message' AND created_at>=? ORDER BY seq",
      )
      .all(id, since) as { seq: number; payload: string }[];
    for (const message of messages) {
      const event = eventSchema.parse({
        type: "user_message",
        payload: JSON.parse(message.payload),
      });
      if (event.type !== "user_message") continue;
      const receipt = event.payload.client_receipts?.find(
        (r) => r.client_id === clientId && r.received_at >= since,
      );
      if (receipt)
        return receipt.result === "queued"
          ? { result: "queued", queuedId: receipt.queued_id }
          : { result: "delivered", seq: message.seq };
    }
    return null;
  }
  isUnanswered(id: string, questionSeq: number): boolean {
    return (
      this.sqlite
        .prepare(
          "SELECT 1 FROM questions WHERE conversation_id=? AND seq=? AND kind='choice' AND answered=0 LIMIT 1",
        )
        .get(id, questionSeq) !== undefined && !wasQuestionSuperseded(this.sqlite, id, questionSeq)
    );
  }
  pendingAnswers(id: string, questionSeq: number) {
    const row = this.sqlite
      .prepare(
        "SELECT answers,revision FROM pending_answers WHERE conversation_id=? AND question_seq=?",
      )
      .get(id, questionSeq) as { answers: string; revision: number } | undefined;
    return row
      ? { answers: answersSchema.parse(JSON.parse(row.answers)), revision: row.revision }
      : null;
  }
  finishAnswers(id: string, questionSeq: number): void {
    this.sqlite
      .prepare("DELETE FROM pending_answers WHERE conversation_id = ? AND question_seq = ?")
      .run(id, questionSeq);
    this.sqlite
      .prepare("UPDATE questions SET answered = 1 WHERE conversation_id = ? AND seq = ?")
      .run(id, questionSeq);
  }
  clearQuestionsBefore(id: string, startSeq: number): boolean {
    const deleted = this.sqlite
      .prepare("DELETE FROM pending_answers WHERE conversation_id = ? AND question_seq < ?")
      .run(id, startSeq).changes;
    const answered = this.sqlite
      .prepare(
        "UPDATE questions SET answered = 1 WHERE conversation_id = ? AND seq < ? AND kind = 'choice' AND answered = 0",
      )
      .run(id, startSeq).changes;
    return deleted > 0 || answered > 0;
  }
  saveRateLimit(value: unknown): void {
    this.sqlite
      .prepare(
        "INSERT INTO settings (key, value) VALUES ('usage.rate_limit', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(JSON.stringify(value));
  }
  statusLine(id: string): ConversationStatusLine | null {
    const row = this.sqlite
      .prepare("SELECT status_line AS value FROM conversations WHERE id = ?")
      .get(id) as { value: string | null } | undefined;
    if (!row?.value) return null;
    const parsed = conversationStatusLineSchema.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : null;
  }
  saveStatusLine(id: string, value: ConversationStatusLine): void {
    this.sqlite
      .prepare("UPDATE conversations SET status_line = ? WHERE id = ?")
      .run(JSON.stringify(value), id);
  }
  usageWindows(provider: Provider): UsageWindows | null {
    const row = this.sqlite
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(usageWindowsKeys[provider]) as { value: string } | undefined;
    if (!row) return null;
    const parsed = usageWindowsSchema.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : null;
  }
  saveUsageWindows(value: UsageWindows, provider: Provider): void {
    this.sqlite
      .prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(usageWindowsKeys[provider], JSON.stringify(value));
  }
  rateLimit(): unknown {
    const row = this.sqlite
      .prepare("SELECT value FROM settings WHERE key = 'usage.rate_limit'")
      .get() as { value: string } | undefined;
    return row ? JSON.parse(row.value) : null;
  }
}
