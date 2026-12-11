import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { err, ok, type Result } from "neverthrow";
import {
  cliWorkspaceRequiredMessage,
  type CliMessage,
  type CliOpenConflict,
  type OpenCliSession,
} from "../../../../shared/conversation/cli-session";
import type { Provider } from "../../../../shared/provider";
import type {
  WorktreeActivity,
  WorktreeActivityLease,
} from "../../../../shared/workspace/worktree-activity";
import type { Conversation, ConversationWorkspace } from "../domain/conversation-store";
import {
  CliForkOutcomeUnknown,
  CliHistoryNotFound,
  type CliHistoryPort,
  type CliSessionMetadata,
} from "./cli-history-port";
import { CliWorktreePreparationFailed, prepareCliWorktree } from "./prepare-cli-worktree";
import type { RestoreWorktreeGit } from "./restore-worktree";

export type CliImportKey = { projectId: string; provider: Provider; sourceSessionId: string };
type AttemptState = "preparing" | "forked" | "unknown" | "imported" | "failed" | "detached";
export type CliImportAttempt = {
  id: string;
  state: AttemptState;
  forkSessionId: string | null;
  conversationId: string | null;
  workspace: ForkWorkspace | null;
};
type ForkWorkspace = ConversationWorkspace & {
  identity: string;
  source?: { cwd: string; repository: string };
};
export type CliImportWorktree = {
  id: string;
  path: string;
  origin: "user" | "flow";
  removedAt: number | null;
};
export type PreparedCliWorktree = Pick<CliImportWorktree, "id" | "path" | "removedAt"> & {
  branch: string;
  existingRegistration: boolean;
  creation: {
    directory: string;
    startCommit: string;
    lockReason?: string;
    checkout?: string;
  } | null;
};

export type ImportStore = {
  cliProject(id: string): { path: string; defaultBranch: string; usesGithub: boolean } | undefined;
  cliWorktrees(projectId: string): CliImportWorktree[];
  registerCliWorktree(
    projectId: string,
    path: string,
    branch: string,
    id: string,
  ): CliImportWorktree;
  preparedCliWorktree(key: CliImportKey): PreparedCliWorktree | undefined;
  reserveCliWorktree(
    key: CliImportKey,
    record: Omit<PreparedCliWorktree, "removedAt" | "creation">,
  ): boolean;
  recordCliWorktreeCreation(
    id: string,
    creation: NonNullable<PreparedCliWorktree["creation"]>,
  ): void;
  abandonCliWorktree(id: string, now: number): void;
  managedSession(provider: Provider, sessionId: string): boolean;
  cliImport(key: CliImportKey): CliImportAttempt | undefined;
  beginCliImport(key: CliImportKey, id: string, workspace: ForkWorkspace, replaced?: string): void;
  updateCliImport(id: string, state: AttemptState, forkSessionId?: string): void;
  finishCliImport(
    key: CliImportKey,
    attempt: string,
    conversation: Conversation,
    messages: CliMessage[],
    reservation: WorktreeActivityLease,
  ): void;
};
type GitPath = { path: string; branch: string | null; head?: string; locked?: string | null };
export type ImportGit = Omit<RestoreWorktreeGit, "list" | "add"> & {
  list(cwd: string): Promise<Result<GitPath[], { message: string }>>;
  add(
    cwd: string,
    path: string,
    branch: string,
    start: string,
    lockReason: string,
  ): ReturnType<RestoreWorktreeGit["add"]>;
  worktreeCreationComplete(path: string, identity: string, lockReason: string): boolean;
  releaseCreationLock(path: string, identity: string, lockReason: string): void;
  commonDir(cwd: string): Promise<Result<string, { message: string }>>;
  worktreeRoot(cwd: string): Promise<Result<string, { message: string }>>;
  resolveStart(cwd: string, ref: string): Promise<Result<string, { message: string }>>;
};
type Dependencies = {
  store: ImportStore;
  histories: Record<Provider, CliHistoryPort>;
  git: ImportGit;
  canonical: (path: string) => Promise<string | null>;
  directoryIdentity: (path: string) => string | null;
  directoryBirthtime: (path: string) => number | null;
  registrationBirthtime: (commonDir: string, path: string) => number | null;
  reserveDirectory: (path: string) => Promise<string | null>;
  withDirectory: <T>(path: string, identity: string, action: () => Promise<T>) => Promise<T | null>;
  removeEmptyDirectory: (path: string, identity: string) => Promise<void>;
  checkoutIdentity: (path: string, linked: boolean) => string | null;
  fetchDeadline: () => AbortSignal;
  activity: WorktreeActivity;
  id: () => string;
  now: () => number;
  changed: (projectId: string) => void;
};
type CliError = {
  code: "internal" | "not_found" | "conflict";
  message: string;
  details?: CliOpenConflict;
};
type Scope = {
  project: string;
  root: string;
  directory: string;
  identity: string | null;
  repository: string | null;
  worktrees: GitPath[];
  saved: CliImportWorktree[];
};
type Checkout = GitPath & { root: string; identity: string };
type LocatedSession = {
  session: CliSessionMetadata;
  original?: Checkout;
  path?: string;
  removedWorktree?: CliImportWorktree;
  flow: boolean;
  unproven?: "missing" | "replaced";
};
type Workspace = ConversationWorkspace & { checkout: Checkout };

const missingProject = { code: "not_found", message: "プロジェクトが見つかりません。" } as const;
const missingHistory = { code: "not_found", message: "会話が見つかりません。" } as const;
const unverifiedHistory = {
  code: "not_found",
  message: "履歴を記録した作業場所を確認できませんでした。",
} as const;
const loadFailure = { code: "internal", message: "CLI の会話を取得できませんでした。" } as const;
const openFailure = {
  code: "internal",
  message: "CLI の会話を引き継げませんでした。もう一度操作してください。",
} as const;
const requireWorkspace = {
  code: "conflict",
  message: cliWorkspaceRequiredMessage,
  details: { reason: "workspace_required" },
} as const;

function inside(root: string, path: string) {
  const suffix = relative(root, path);
  return suffix !== ".." && !suffix.startsWith("../") && !isAbsolute(suffix);
}
function unknownAttempt(attemptId: string): CliError {
  return {
    code: "conflict",
    message: "分岐の結果を確認できませんでした",
    details: { reason: "fork_outcome_unknown", attemptId },
  };
}
function matchingWorktree<T extends { path: string }>(rows: T[], path: string) {
  return rows
    .filter((row) => inside(row.path, path))
    .sort((a, b) => b.path.length - a.path.length)[0];
}

export class CliSessionImports {
  private readonly inFlight = new Map<
    string,
    Promise<Result<{ conversationId: string }, CliError>>
  >();
  private readonly deps: Dependencies;
  constructor(deps: Dependencies) {
    this.deps = deps;
  }

  private async commonDirectory(cwd: string): Promise<string | null> {
    const { canonical, git } = this.deps;
    const common = await git.commonDir(cwd);
    return common.isOk() ? ((await canonical(common.value)) ?? resolve(common.value)) : null;
  }

  private async worktreeRoot(cwd: string): Promise<string | null> {
    const { canonical, git } = this.deps;
    const root = await git.worktreeRoot(cwd);
    return root.isOk() ? canonical(root.value) : null;
  }

  private async scope(
    projectId: string,
    project: string,
    expectedDirectory?: string,
  ): Promise<Scope | null> {
    const { canonical, git, store } = this.deps;
    const root = await canonical(project);
    if (!root) return null;
    const identity = this.deps.directoryIdentity(root);
    const [listed, directory] = await Promise.all([git.list(root), this.commonDirectory(root)]);
    if (expectedDirectory !== undefined && directory !== expectedDirectory) return null;
    if (listed.isErr() || directory === null) throw new Error("プロジェクトの Git を読めません。");
    return {
      project,
      root,
      directory,
      identity,
      repository: this.deps.directoryIdentity(directory),
      worktrees: listed.value,
      saved: store.cliWorktrees(projectId),
    };
  }

  private async refreshScope(projectId: string, previous: Scope): Promise<Scope | null> {
    const scope = await this.scope(projectId, previous.project, previous.directory);
    return scope?.root === previous.root &&
      scope.identity === previous.identity &&
      scope.repository === previous.repository
      ? scope
      : null;
  }

  private async checkoutPath(path: string) {
    return join((await this.deps.canonical(dirname(path))) ?? dirname(path), basename(path));
  }

  private async checkout(scope: Scope, path: string): Promise<Checkout | null> {
    const root = await this.deps.canonical(path);
    if (!root || root !== (await this.checkoutPath(path))) return null;
    const entry = scope.worktrees.find(
      (candidate) => candidate.path === path || candidate.path === root,
    );
    if (!entry) return null;
    const [directory, gitRoot] = await Promise.all([
      this.commonDirectory(root),
      this.worktreeRoot(root),
    ]);
    if (directory !== scope.directory || gitRoot !== root) return null;
    const linked = entry !== scope.worktrees[0];
    const identity = this.deps.checkoutIdentity(root, linked);
    return identity ? { ...entry, root, identity } : null;
  }

  private async locate(
    scope: Scope,
    session: CliSessionMetadata,
    opening = false,
  ): Promise<LocatedSession | null> {
    if (!isAbsolute(session.cwd)) return null;
    const { canonical } = this.deps;
    const sourcePath = resolve(session.cwd);
    const cwd = await canonical(sourcePath);
    const paths = [...scope.saved, ...scope.worktrees];
    const raw = matchingWorktree(paths, sourcePath);
    const alias = cwd && matchingWorktree(paths, cwd);
    let rawRoot = raw?.path;
    let listedPath = rawRoot;
    if (alias && !raw) {
      const suffix = relative(alias.path, cwd);
      let prefix = sourcePath;
      if (suffix) for (const _part of suffix.split("/")) prefix = dirname(prefix);
      if ((await this.checkoutPath(prefix)) === alias.path) {
        rawRoot = prefix;
        listedPath = alias.path;
      }
    }
    if (!rawRoot || !listedPath) return null;
    const startedAt = session.startedAt;
    const earliestStart =
      startedAt &&
      ("unixMilliseconds" in startedAt ? startedAt.unixMilliseconds : startedAt.unixSeconds * 1000);
    const known = scope.saved.filter(({ path }) => path === listedPath);
    const saved =
      known.find(
        ({ removedAt }) =>
          earliestStart !== undefined && removedAt !== null && removedAt >= earliestStart,
      ) ??
      known.find(({ removedAt }) => removedAt === null) ??
      known.at(-1);
    const flow = saved?.origin === "flow";
    const root = await this.checkoutPath(rawRoot);
    const expected = resolve(root, relative(rawRoot, sourcePath));
    const directory = cwd && cwd === expected ? await this.commonDirectory(cwd) : null;
    if (directory !== null && directory !== scope.directory) return null;
    const original = saved?.removedAt != null ? null : await this.checkout(scope, rawRoot);
    const linked = scope.worktrees.slice(1).some(({ path }) => path === listedPath);
    if (linked) {
      const birthtime = this.deps.directoryBirthtime(root);
      const registeredAt = this.deps.registrationBirthtime(scope.directory, listedPath);
      if (
        earliestStart === undefined ||
        birthtime === null ||
        registeredAt === null ||
        Math.max(birthtime, registeredAt) >= earliestStart
      ) {
        if (saved) return { session, path: saved.path, removedWorktree: saved, flow };
        return opening
          ? { session, path: listedPath, flow: false, unproven: cwd ? "replaced" : "missing" }
          : null;
      }
    }
    if (original && (directory === scope.directory || (!cwd && saved))) {
      if (cwd && (await this.worktreeRoot(cwd)) !== original.root) return null;
      return { session, original, path: original.path, flow };
    }
    if (saved && !original) return { session, path: saved.path, removedWorktree: saved, flow };
    if (saved && original) return { session, path: saved.path, flow };
    if (listedPath === scope.root) return null;
    if (cwd && cwd === expected) return { session, path: listedPath, flow: false };
    return opening ? { session, path: listedPath, flow: false, unproven: "missing" } : null;
  }

  async list(projectId: string, provider: Provider, cursor?: string) {
    const { store, histories } = this.deps;
    const project = store.cliProject(projectId);
    if (!project) return err(missingProject);
    try {
      const { sessions, nextCursor } = await histories[provider].list(cursor);
      const scope = sessions.length ? await this.scope(projectId, project.path) : null;
      const included = scope
        ? await Promise.all(
            sessions.map(async (session) =>
              !store.managedSession(provider, session.id) && (await this.locate(scope, session))
                ? { id: session.id, title: session.title, lastActivityAt: session.lastActivityAt }
                : null,
            ),
          )
        : [];
      return store.cliProject(projectId)
        ? ok({ sessions: included.filter((entry) => entry !== null), nextCursor })
        : err(missingProject);
    } catch {
      return err(loadFailure);
    }
  }

  private async sourceSession(key: CliImportKey): Promise<CliSessionMetadata | null> {
    const { store, histories } = this.deps;
    const { provider, sourceSessionId } = key;
    if (store.managedSession(provider, sourceSessionId)) return null;
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = await histories[provider].list(cursor ?? undefined);
      const session = page.sessions.find(({ id }) => id === sourceSessionId);
      if (session) return session;
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("CLI の候補のページが進みませんでした。");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return null;
  }

  async messages(projectId: string, provider: Provider, sourceSessionId: string) {
    const { store, histories } = this.deps;
    const project = store.cliProject(projectId);
    if (!project) return err(missingProject);
    try {
      const scope = await this.scope(projectId, project.path);
      const session = scope && (await this.sourceSession({ projectId, provider, sourceSessionId }));
      const found = session && (await this.locate(scope, session));
      if (!found) return err(missingHistory);
      const messages = await histories[provider].messages(found.session);
      return store.cliProject(projectId) ? ok({ messages }) : err(missingProject);
    } catch (error) {
      return err(error instanceof CliHistoryNotFound ? missingHistory : loadFailure);
    }
  }

  open(projectId: string, provider: Provider, sourceSessionId: string, input: OpenCliSession) {
    const key = JSON.stringify([projectId, provider, sourceSessionId]);
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const running = this.import({ projectId, provider, sourceSessionId }, input).finally(() =>
      this.inFlight.delete(key),
    );
    this.inFlight.set(key, running);
    return running;
  }

  private async workspace(
    projectId: string,
    scope: Scope,
    source: LocatedSession,
    choice: OpenCliSession["workspace"],
  ): Promise<Workspace | null> {
    const { store, id } = this.deps;
    if (choice?.kind === "project" || (!choice && source.original?.root === scope.root)) {
      const checkout = await this.checkout(scope, scope.root);
      return checkout ? { cwd: scope.project, worktreeId: null, checkout } : null;
    }
    if (choice?.kind === "worktree") {
      const row = scope.saved.find(
        ({ id, origin, removedAt }) =>
          id === choice.worktreeId && origin === "user" && removedAt === null,
      );
      const checkout = row && (await this.checkout(scope, row.path));
      return row && checkout && checkout.root !== scope.root
        ? { cwd: row.path, worktreeId: row.id, checkout }
        : null;
    }
    if (!source.original || source.flow) return null;
    const checkout = source.original;
    const row =
      scope.saved.find(
        ({ path, removedAt }) =>
          (path === checkout.path || path === checkout.root) && removedAt === null,
      ) ?? store.registerCliWorktree(projectId, checkout.path, checkout.branch ?? "", id());
    return row.origin === "user" ? { cwd: row.path, worktreeId: row.id, checkout } : null;
  }

  private async projectIsCurrent(scope: Scope) {
    return (
      (await this.deps.canonical(scope.project)) === scope.root &&
      this.deps.directoryIdentity(scope.root) === scope.identity &&
      this.deps.directoryIdentity(scope.directory) === scope.repository &&
      (await this.commonDirectory(scope.root)) === scope.directory &&
      (await this.worktreeRoot(scope.root)) === scope.root
    );
  }

  private preparedCheckout(record: PreparedCliWorktree, checkout: Checkout | null) {
    const { creation } = record;
    if (
      !checkout ||
      !creation?.lockReason ||
      this.deps.directoryIdentity(checkout.root) !== creation.directory
    )
      return null;
    if (creation.checkout)
      return checkout.identity === creation.checkout ? checkout.identity : null;
    return checkout.locked === creation.lockReason &&
      checkout.branch === record.branch &&
      checkout.head === creation.startCommit &&
      this.deps.git.worktreeCreationComplete(checkout.root, checkout.identity, creation.lockReason)
      ? checkout.identity
      : null;
  }

  private withoutReplacement(
    source: LocatedSession,
    pending: PreparedCliWorktree | undefined,
  ): LocatedSession {
    if (
      !pending ||
      source.original?.path !== pending.path ||
      this.preparedCheckout(pending, source.original)
    )
      return source;
    return { ...source, original: undefined };
  }

  private async import(
    key: CliImportKey,
    input: OpenCliSession,
  ): Promise<Result<{ conversationId: string }, CliError>> {
    const { store, histories, activity, id, changed } = this.deps;
    const { projectId, provider } = key;
    const project = store.cliProject(projectId);
    if (!project) return err(missingProject);
    try {
      let attempt = store.cliImport(key);
      if (attempt?.conversationId) return ok({ conversationId: attempt.conversationId });
      if (attempt?.state === "preparing") {
        store.updateCliImport(attempt.id, "unknown");
        attempt = { ...attempt, state: "unknown" };
      }
      if (attempt?.state === "unknown" && input.retryUnknownAttemptId !== attempt.id)
        return err(unknownAttempt(attempt.id));
      if (input.retryUnknownAttemptId && attempt?.state !== "unknown")
        return err({
          code: "conflict",
          message: "分岐の試行が変わりました。会話を選び直してください。",
        });

      const scope = await this.scope(projectId, project.path);
      if (!scope) return err(requireWorkspace);
      const session = await this.sourceSession(key);
      if (!session) return err(missingHistory);
      const forkWorkspace =
        attempt?.state === "forked" && attempt.forkSessionId ? attempt.workspace : null;
      const sourceRecord = input.workspace && forkWorkspace?.source;
      const reselected = !!sourceRecord;
      if (sourceRecord) {
        if (sourceRecord.repository !== scope.repository || sourceRecord.cwd !== session.cwd)
          return err(missingHistory);
        try {
          await histories[provider].messages(session);
        } catch (error) {
          if (error instanceof CliHistoryNotFound) return err(missingHistory);
          throw error;
        }
      }
      const found = reselected ? { session, flow: false } : await this.locate(scope, session, true);
      if (!found) return err(forkWorkspace ? requireWorkspace : missingHistory);
      const pending = store.preparedCliWorktree(key);
      const source = this.withoutReplacement(found, pending);
      if (source.unproven && !forkWorkspace)
        return err(
          source.unproven === "replaced"
            ? unverifiedHistory
            : input.workspace
              ? missingHistory
              : requireWorkspace,
        );
      const choice =
        input.workspace ??
        (forkWorkspace
          ? forkWorkspace.worktreeId
            ? { kind: "worktree" as const, worktreeId: forkWorkspace.worktreeId }
            : { kind: "project" as const }
          : undefined);
      const automatic = !choice && !source.flow && (source.removedWorktree || pending);
      const workspace = automatic ? null : await this.workspace(projectId, scope, source, choice);
      if (!automatic && !workspace) return err(requireWorkspace);
      const reserved = activity.acquire(workspace?.worktreeId ? [workspace.worktreeId] : []);
      if (reserved.isErr()) return err(reserved.error);
      try {
        const prepared = automatic
          ? await prepareCliWorktree(
              {
                key,
                project,
                root: scope.root,
                removedWorktree: source.removedWorktree,
                lease: reserved.value,
                alreadyForked: attempt?.state === "forked",
                canChangeReservation: !attempt,
                preparedCheckout: async (record) => {
                  const latest = await this.refreshScope(projectId, scope);
                  return (
                    latest &&
                    this.preparedCheckout(record, await this.checkout(latest, record.path))
                  );
                },
                projectIsCurrent: async () =>
                  store.cliProject(projectId)?.path === project.path &&
                  this.projectIsCurrent(scope),
              },
              this.deps,
            )
          : null;
        const live = await this.refreshScope(projectId, scope);
        if (!store.cliProject(projectId)) return err(missingProject);
        if (!live) return err(requireWorkspace);
        const worktreeId = prepared?.id ?? workspace?.worktreeId;
        const current = await this.workspace(
          projectId,
          live,
          source,
          worktreeId ? { kind: "worktree", worktreeId } : { kind: "project" },
        );
        if (!current) return err(requireWorkspace);
        if (
          workspace &&
          (current.cwd !== workspace.cwd ||
            current.checkout.identity !== workspace.checkout.identity)
        )
          return err(requireWorkspace);
        if (
          prepared &&
          (prepared.path !== current.cwd || !this.preparedCheckout(prepared, current.checkout))
        )
          return err(requireWorkspace);
        const located = reselected ? source : await this.locate(live, source.session, true);
        const sourceReservation = prepared && prepared.path === source.path ? prepared : pending;
        const currentSource = located && this.withoutReplacement(located, sourceReservation);
        if (!(await this.projectIsCurrent(live))) return err(requireWorkspace);
        const finalCheckout = await this.checkout(live, current.checkout.path);
        if (!finalCheckout || finalCheckout.identity !== current.checkout.identity)
          return err(requireWorkspace);
        const selectedNewWorkspace =
          !!input.workspace &&
          !!forkWorkspace &&
          resolve(forkWorkspace.cwd) !== resolve(current.cwd);
        if (
          forkWorkspace &&
          !selectedNewWorkspace &&
          (forkWorkspace.cwd !== current.cwd ||
            forkWorkspace.worktreeId !== current.worktreeId ||
            forkWorkspace.identity !== finalCheckout.identity)
        )
          return err(requireWorkspace);
        if (!store.cliProject(projectId)) return err(missingProject);
        if (
          !currentSource ||
          (currentSource.unproven && !forkWorkspace) ||
          currentSource.path !== source.path
        )
          return err(requireWorkspace);
        const restored = prepared !== null && prepared.path === source.removedWorktree?.path;
        if (
          !restored &&
          (currentSource.original?.root !== source.original?.root ||
            currentSource.original?.identity !== source.original?.identity)
        )
          return err(requireWorkspace);

        const attemptId = attempt?.state === "forked" ? attempt.id : id();
        let fork = attempt?.forkSessionId;
        if (!fork) {
          store.beginCliImport(
            key,
            attemptId,
            {
              cwd: current.cwd,
              worktreeId: current.worktreeId,
              identity: finalCheckout.identity,
              source: live.repository
                ? { cwd: currentSource.session.cwd, repository: live.repository }
                : undefined,
            },
            attempt?.state === "unknown" ? attempt.id : undefined,
          );
          let forkReceived = false;
          try {
            fork = await histories[provider].fork(
              currentSource.session,
              current.cwd,
              (sessionId) => {
                forkReceived = true;
                store.updateCliImport(attemptId, "forked", sessionId);
              },
            );
          } catch (error) {
            if (forkReceived) return err(openFailure);
            if (error instanceof CliForkOutcomeUnknown) {
              store.updateCliImport(attemptId, "unknown");
              return err(unknownAttempt(attemptId));
            }
            store.updateCliImport(attemptId, "failed");
            return err(error instanceof CliHistoryNotFound ? missingHistory : openFailure);
          }
        }
        const messages = await histories[provider].messages({ ...currentSource.session, id: fork });
        const sameCwd =
          resolve(currentSource.session.cwd) === resolve(current.cwd) ||
          (currentSource.original?.root === current.checkout.root &&
            (await this.deps.canonical(currentSource.session.cwd)) === current.checkout.root);
        const beforeSave = await this.refreshScope(projectId, live);
        if (!store.cliProject(projectId)) return err(missingProject);
        if (!beforeSave) return err(requireWorkspace);
        const verified = await this.workspace(
          projectId,
          beforeSave,
          currentSource,
          worktreeId ? { kind: "worktree", worktreeId } : { kind: "project" },
        );
        if (
          !verified ||
          verified.cwd !== current.cwd ||
          verified.checkout.identity !== finalCheckout.identity
        )
          return err(requireWorkspace);
        const stillRegistered = store.cliProject(projectId);
        if (!stillRegistered) return err(missingProject);
        if (stillRegistered.path !== project.path) return err(requireWorkspace);
        const conversationId = id();
        store.finishCliImport(
          key,
          attemptId,
          {
            id: conversationId,
            projectId,
            provider,
            sessionId: fork,
            cwd: current.cwd,
            worktreeId: current.worktreeId,
            previousImportCwd: sameCwd ? undefined : currentSource.session.cwd,
            kind: "chat",
            title: currentSource.session.title,
            issueId: null,
            parentConversationId: null,
            runState: "idle",
            stopReason: null,
            resetsAt: null,
            lastSeq: 0,
            closedAt: null,
            backgroundTasks: 0,
            lastActivityAt: this.deps.now(),
            codexImportTools: provider === "codex",
          },
          messages,
          reserved.value,
        );
        changed(projectId);
        return ok({ conversationId });
      } finally {
        reserved.value.release();
      }
    } catch (error) {
      if (error instanceof CliWorktreePreparationFailed)
        return err({
          code: "internal",
          message: `worktree を用意できませんでした。 ${error.message}`,
        });
      return err(openFailure);
    }
  }
}
