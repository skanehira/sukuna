import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { err, ok, type Result } from "neverthrow";
import {
  WORKTREE_CHANGED,
  WORKTREE_CONFLICT,
  type GitWorktree,
  type WorktreeError,
  type WorktreeGitPort,
} from "../server/modules/workspace/domain/worktree-ports";
import type {
  DesignComposition,
  DesignGit,
  DesignReflection,
} from "../runner/modules/flow/domain/design-ports";
import type { ImplementationGit } from "../runner/modules/flow/domain/impl-ports";
import type { RunnerGitPorts } from "../runner/modules/flow/adapter/runner-git";
import type { ProjectGit } from "../server/modules/workspace/domain/project-settings";
import type { LifecycleDependencies } from "../server/modules/conversation/domain/lifecycle";
import type { DesignDependencies } from "../server/modules/flow/domain/design-ports";
import type { PrGitPort } from "../server/modules/flow/domain/pr-ports";
import { limitClosingItems } from "../server/modules/conversation/domain/closing-summary";
import { createOwnedImplementationCleanup } from "../runner/modules/workspace/adapter/owned-cleanup";
import {
  physicalDirectory,
  worktreeGitDirectory,
  worktreeRegistration,
} from "../shared/workspace/git-registration";
import { acquireRecordedGitLock, type LockObserver } from "../shared/workspace/recorded-lock";
import { designStale, type DesignFile, type DesignReflectionPlan } from "../shared/api/design";
import { diffLines, mergeLines } from "./line-merge";

const GITLINK = "\0gitlink ";
export const gitlink = (sha: string) => `${GITLINK}${sha}`;

export type FakeCommit = {
  sha: string;
  parents: string[];
  message: string;
  time: number;
  files: Record<string, string>;
};
type Repository = {
  path: string;
  defaultBranch: string;
  branches: Map<string, string>;
  tags: Map<string, string>;
  remote: { url: string; branches: Map<string, string> } | null;
  remoteRefs: Map<string, string>;
  remoteHead: string | null;
  refs: Map<string, string>;
};
type Tree = {
  path: string;
  repository: Repository;
  name: string | null;
  branch: string | null;
  detachedHead: string | null;
  locked: string | null;
  uncommitted: string[];
  mergeHead: string | null;
};
export type FakeGitCall = { method: string; args: unknown[] };
type Hook = (...args: never[]) => void | Promise<void>;
type Failure = {
  method: string;
  error: { message: string; code?: WorktreeError["code"] };
  persistent?: boolean;
};

function failed(message: string, code: WorktreeError["code"] = "worktree_failed"): WorktreeError {
  return { code, message };
}

const sameIdentity = { message: "記録した worktree の同一性を確認できませんでした" };
const changedTarget = {
  message: "既定ブランチか origin が変わりました。反映先を確認してから、もう一度承認してください",
};
const changedCheckout = {
  message:
    "既定ブランチの先端か作業場所が変わりました。状態を確認してから、もう一度承認してください",
};

export class FakeGit {
  readonly calls: FakeGitCall[] = [];
  readonly commits = new Map<string, FakeCommit>();
  private snapshots = new Map<string, Record<string, string>>();
  private repositories = new Map<string, Repository>();
  private trees = new Map<string, Tree>();
  private admins = new Map<string, Tree>();
  private befores = new Map<string, Hook[]>();
  private afters = new Map<string, Hook[]>();
  private failures: Failure[] = [];
  private anyBefore: ((method: string, args: unknown[]) => void | Promise<void>) | undefined;
  private anyAfter: ((method: string, args: unknown[]) => void | Promise<void>) | undefined;
  private prHeads = new Map<string, { state: string; head: string }>();
  private ignored = new Map<string, string[]>();
  private heldRefs = new Set<string>();
  private sequence = 0;
  private clock = 1_700_000_000;

  init(
    path: string,
    options: {
      defaultBranch?: string;
      files?: Record<string, string>;
      message?: string;
      time?: number;
    } = {},
  ): string {
    const defaultBranch = options.defaultBranch ?? "main";
    mkdirSync(join(path, ".git", "info"), { recursive: true });
    const repository: Repository = {
      path,
      defaultBranch,
      branches: new Map(),
      tags: new Map(),
      remote: null,
      remoteRefs: new Map(),
      remoteHead: null,
      refs: new Map(),
    };
    const sha = this.createCommit(
      [],
      options.message ?? "initial",
      options.files ?? {},
      options.time,
    );
    repository.branches.set(defaultBranch, sha);
    this.repositories.set(path, repository);
    this.trees.set(path, {
      path,
      repository,
      name: null,
      branch: defaultBranch,
      detachedHead: null,
      locked: null,
      uncommitted: [],
      mergeHead: null,
    });
    this.writeFiles(path, this.commits.get(sha)!.files);
    return sha;
  }

  addRemote(repositoryPath: string, url = `${repositoryPath}.remote.git`): void {
    const repository = this.repository(repositoryPath);
    repository.remote = { url, branches: new Map() };
    this.push(repositoryPath, repository.defaultBranch);
  }

  setOrigin(repositoryPath: string, url: string): void {
    this.repository(repositoryPath).remote = { url, branches: new Map() };
  }

  removeOrigin(repositoryPath: string): void {
    this.repository(repositoryPath).remote = null;
  }

  setRemoteRef(repositoryPath: string, branch: string, sha: string | null): void {
    const refs = this.repository(repositoryPath).remoteRefs;
    if (sha === null) refs.delete(branch);
    else refs.set(branch, sha);
  }

  setRemoteHead(repositoryPath: string, branch: string): void {
    this.repository(repositoryPath).remoteHead = branch;
  }

  push(repositoryPath: string, branch: string): void {
    const repository = this.repository(repositoryPath);
    const head = repository.branches.get(branch);
    if (!repository.remote || !head) throw new Error(`push できません: ${branch}`);
    repository.remote.branches.set(branch, head);
    repository.remoteRefs.set(branch, head);
  }

  pushCommit(repositoryPath: string, branch: string, sha: string | null): void {
    const repository = this.repository(repositoryPath);
    if (!repository.remote) throw new Error(`push できません: ${branch}`);
    if (sha === null) {
      repository.remote.branches.delete(branch);
      repository.remoteRefs.delete(branch);
    } else {
      repository.remote.branches.set(branch, sha);
      repository.remoteRefs.set(branch, sha);
    }
  }

  remoteBranches(repositoryPath: string): string[] {
    return [...(this.repository(repositoryPath).remote?.branches.keys() ?? [])].sort();
  }

  remoteHeadOf(repositoryPath: string, branch: string): string | null {
    return this.repository(repositoryPath).remote?.branches.get(branch) ?? null;
  }

  commitOnRemote(
    repositoryPath: string,
    branch: string,
    message: string,
    files: Record<string, string | null> = {},
  ): string {
    const repository = this.repository(repositoryPath);
    const parent = repository.remote?.branches.get(branch);
    if (!parent) throw new Error(`リモートに ${branch} がありません`);
    const sha = this.createCommit([parent], message, this.apply(parent, files));
    repository.remote!.branches.set(branch, sha);
    return sha;
  }

  branch(repositoryPath: string, name: string, start?: string): string {
    const repository = this.repository(repositoryPath);
    if (this.refLockedAt(repository, name))
      throw new Error(`fatal: cannot lock ref 'refs/heads/${name}': File exists.`);
    const sha = start
      ? (this.resolve(repository, start) ?? start)
      : this.headOf(this.tree(repositoryPath));
    repository.branches.set(name, sha);
    return sha;
  }

  deleteBranch(repositoryPath: string, name: string): void {
    this.repository(repositoryPath).branches.delete(name);
  }

  tag(repositoryPath: string, name: string, start?: string): void {
    const repository = this.repository(repositoryPath);
    repository.tags.set(name, start ?? this.headOf(this.tree(repositoryPath)));
  }

  addWorktree(
    repositoryPath: string,
    path: string,
    target: { branch: string; start?: string } | { detach: string },
  ): void {
    const result = this.createTree(
      this.repository(repositoryPath),
      path,
      "detach" in target ? null : target.branch,
      "detach" in target ? target.detach : (target.start ?? null),
      "detach" in target,
    );
    if (result.isErr()) throw new Error(result.error.message);
  }

  commit(
    treePath: string,
    message: string,
    files: Record<string, string | null> = {},
    options: { time?: number; amend?: boolean } = {},
  ): string {
    const tree = this.tree(treePath);
    if (this.refLocked(tree))
      throw new Error(`fatal: cannot lock ref '${tree.branch ?? "HEAD"}': File exists.`);
    const head = this.headOf(tree);
    const parents = options.amend
      ? this.commits.get(head)!.parents
      : tree.mergeHead
        ? [head, tree.mergeHead]
        : [head];
    const next = { ...this.commits.get(head)!.files };
    for (const name of tree.uncommitted) {
      const contents = this.readDisk(tree.path, name);
      if (contents === null) delete next[name];
      else next[name] = contents;
    }
    for (const [name, contents] of Object.entries(files)) {
      if (contents === null) delete next[name];
      else next[name] = contents;
    }
    const sha = this.createCommit(parents, message, next, options.time);
    this.moveHead(tree, sha);
    tree.uncommitted = [];
    tree.mergeHead = null;
    this.writeFiles(tree.path, files);
    return sha;
  }

  commitObject(parent: string, message: string, files: Record<string, string | null> = {}): string {
    return this.createCommit([parent], message, this.apply(parent, files));
  }

  fetch(repositoryPath: string, branch: string): void {
    const repository = this.repository(repositoryPath);
    const head = repository.remote?.branches.get(branch);
    if (!head) throw new Error(`fetch できません: ${branch}`);
    repository.remoteRefs.set(branch, head);
  }

  merge(treePath: string, revision: string): { conflicts: string[]; commit: string | null } {
    const tree = this.tree(treePath);
    if (tree.mergeHead) return { conflicts: [...tree.uncommitted], commit: null };
    const head = this.headOf(tree);
    const theirs = this.resolve(tree.repository, revision);
    if (!theirs) throw new Error(`merge できません: ${revision}`);
    if (this.ancestors(head).has(theirs)) return { conflicts: [], commit: head };
    const base = this.mergeBases(head, theirs)[0] ?? null;
    if (base === head) {
      this.moveHead(tree, theirs);
      this.checkoutFiles(tree, head, theirs);
      return { conflicts: [], commit: theirs };
    }
    const merged = this.mergeFiles(
      base ? this.commits.get(base)!.files : {},
      this.commits.get(head)!.files,
      this.commits.get(theirs)!.files,
      { ours: "HEAD", theirs: revision },
    );
    if (merged.conflicts.length === 0) {
      const sha = this.createCommit([head, theirs], `Merge ${revision}`, merged.files);
      this.moveHead(tree, sha);
      this.checkoutFiles(tree, head, sha);
      return { conflicts: [], commit: sha };
    }
    tree.mergeHead = theirs;
    const current = this.commits.get(head)!.files;
    for (const [name, contents] of Object.entries(merged.files))
      if (current[name] !== contents) {
        this.writeFiles(tree.path, { [name]: contents });
        if (!tree.uncommitted.includes(name)) tree.uncommitted.push(name);
      }
    return { conflicts: merged.conflicts, commit: null };
  }

  rebase(treePath: string, onto: string): string {
    const tree = this.tree(treePath);
    const head = this.headOf(tree);
    const target = this.resolve(tree.repository, onto);
    if (!target) throw new Error(`rebase できません: ${onto}`);
    const base = this.mergeBases(head, target)[0]!;
    const replay: string[] = [];
    for (let at = head; at !== base; at = this.commits.get(at)!.parents[0]!) replay.unshift(at);
    let current = target;
    for (const sha of replay) {
      const commit = this.commits.get(sha)!;
      const merged = this.mergeFiles(
        this.commits.get(commit.parents[0]!)!.files,
        this.commits.get(current)!.files,
        commit.files,
        { ours: onto, theirs: sha },
      );
      if (merged.conflicts.length)
        throw new Error(`rebase が衝突しました: ${merged.conflicts.join(", ")}`);
      current = this.createCommit([current], commit.message, merged.files);
    }
    this.moveHead(tree, current);
    this.checkoutFiles(tree, head, current);
    return current;
  }

  reset(treePath: string, revision: string): void {
    const tree = this.tree(treePath);
    const head = this.headOf(tree);
    const target = this.resolve(tree.repository, revision);
    if (!target) throw new Error(`reset できません: ${revision}`);
    this.moveHead(tree, target);
    this.checkoutFiles(tree, head, target);
    tree.uncommitted = [];
    tree.mergeHead = null;
  }

  forgetCommit(sha: string): void {
    this.commits.delete(sha);
  }

  holdRef(repositoryPath: string, branch: string): void {
    this.heldRefs.add(this.refKey(this.repository(repositoryPath), branch));
  }

  edit(treePath: string, name: string, contents = "changed\n"): void {
    const tree = this.tree(treePath);
    mkdirSync(dirname(join(tree.path, name)), { recursive: true });
    writeFileSync(join(tree.path, name), contents);
    if (!tree.uncommitted.includes(name)) tree.uncommitted.push(name);
  }

  restore(treePath: string, name: string): void {
    const tree = this.tree(treePath);
    this.writeFiles(tree.path, {
      [name]: this.commits.get(this.headOf(tree))!.files[name] ?? null,
    });
    tree.uncommitted = tree.uncommitted.filter((entry) => entry !== name);
  }

  parent(sha: string): string | null {
    return this.commits.get(sha)?.parents[0] ?? null;
  }

  markUncommitted(treePath: string, names: string[]): void {
    this.tree(treePath).uncommitted = [...names];
  }

  checkout(treePath: string, target: { branch: string } | { detach: string }): void {
    const tree = this.tree(treePath);
    const before = this.headOf(tree);
    if ("branch" in target) {
      if (!tree.repository.branches.has(target.branch))
        tree.repository.branches.set(target.branch, before);
      tree.branch = target.branch;
      tree.detachedHead = null;
    } else {
      tree.branch = null;
      tree.detachedHead = this.resolve(tree.repository, target.detach) ?? target.detach;
    }
    this.checkoutFiles(tree, before, this.headOf(tree));
  }

  renameBranch(repositoryPath: string, from: string, to: string): void {
    const repository = this.repository(repositoryPath);
    const sha = repository.branches.get(from);
    if (!sha) throw new Error(`ブランチ ${from} がありません`);
    repository.branches.delete(from);
    repository.branches.set(to, sha);
    for (const tree of this.trees.values())
      if (tree.repository === repository && tree.branch === from) tree.branch = to;
  }

  lock(treePath: string, reason: string): void {
    this.tree(treePath).locked = reason;
  }

  removeWorktree(treePath: string): void {
    const tree = this.tree(treePath);
    this.trees.delete(tree.path);
    rmSync(tree.path, { recursive: true, force: true });
    if (tree.name)
      rmSync(this.registration(tree.repository, tree.name), { recursive: true, force: true });
  }

  moveWorktree(from: string, to: string): void {
    const tree = this.tree(from);
    renameSync(from, to);
    this.relocate(tree, to);
  }

  head(treePath: string): string {
    return this.headOf(this.tree(treePath));
  }

  uncommitted(treePath: string): string[] {
    return [...this.tree(treePath).uncommitted];
  }

  currentBranch(treePath: string): string | null {
    return this.tree(treePath).branch;
  }

  branchHead(repositoryPath: string, branch: string): string | null {
    return this.repository(repositoryPath).branches.get(branch) ?? null;
  }

  ref(repositoryPath: string, name: string): string | null {
    return this.repository(repositoryPath).refs.get(name) ?? null;
  }

  branches(repositoryPath: string): string[] {
    return [...this.repository(repositoryPath).branches.keys()].sort();
  }

  worktreePaths(repositoryPath: string): string[] {
    const repository = this.repository(repositoryPath);
    return this.liveTrees()
      .filter((t) => t.repository === repository)
      .map((t) => t.path);
  }

  fileAt(repositoryPath: string, revision: string, path: string): string | null {
    return this.filesAt(this.repository(repositoryPath), revision)?.[path] ?? null;
  }

  scriptPrHead(url: string, state: string, head: string): void {
    this.prHeads.set(url, { state, head });
  }

  scriptIgnored(repositoryPath: string, paths: string[]): void {
    this.ignored.set(repositoryPath, paths);
  }

  failNext(method: string, message: string, code?: WorktreeError["code"]): void {
    this.failures.push({ method, error: { message, ...(code ? { code } : {}) } });
  }

  failUntilCleared(method: string, message: string): void {
    this.failures.push({ method, error: { message }, persistent: true });
  }

  clearFailures(): void {
    this.failures.length = 0;
  }

  before(method: string, hook: Hook): void {
    this.befores.set(method, [...(this.befores.get(method) ?? []), hook]);
  }

  after(method: string, hook: Hook): void {
    this.afters.set(method, [...(this.afters.get(method) ?? []), hook]);
  }

  beforeAny(hook: ((method: string, args: unknown[]) => void | Promise<void>) | undefined): void {
    this.anyBefore = hook;
  }

  afterAny(hook: ((method: string, args: unknown[]) => void | Promise<void>) | undefined): void {
    this.anyAfter = hook;
  }

  methods(): string[] {
    return this.calls.map((call) => call.method);
  }

  worktreePort(): WorktreeGitPort {
    const port: WorktreeGitPort = {
      list: async (cwd) => {
        const repository = this.repositoryAt(cwd);
        if (!repository) return err(failed("fatal: not a git repository"));
        return ok(this.listTrees(repository));
      },
      status: async (project, worktree) => {
        const tree = this.liveTree(worktree.path);
        const present = existsSync(worktree.path);
        const head = present && tree ? this.headOf(tree) : worktree.head;
        const repository = this.repositoryAt(project.path);
        if (!repository) return err(failed("fatal: not a git repository"));
        return ok({
          uncommittedCount: present && tree ? tree.uncommitted.length : 0,
          uncommittedSample: present && tree ? tree.uncommitted.slice(0, 5) : [],
          unpushedCount: this.unpushed(repository, project.defaultBranch, head),
          missing: !present,
          head,
          branch: present && tree ? tree.branch : worktree.branch,
        });
      },
      exists: async (path) => ok(this.onDisk(path)),
      branchExists: async (cwd, branch) => {
        const repository = this.repositoryAt(cwd);
        if (!repository) return err(failed("fatal: not a git repository"));
        return ok(repository.branches.has(branch));
      },
      exclude: async () => ok(undefined),
      fetch: async (cwd, branch) => {
        const repository = this.repositoryAt(cwd);
        const remote = repository?.remote?.branches.get(branch);
        if (!repository || !remote)
          return err(failed("fatal: 'origin' does not appear to be a git repository"));
        repository.remoteRefs.set(branch, remote);
        return ok(undefined);
      },
      remoteBranchExists: async (cwd, branch) => {
        const repository = this.repositoryAt(cwd);
        if (!repository) return err(failed("fatal: not a git repository"));
        return ok(repository.remoteRefs.has(branch));
      },
      add: async (cwd, path, branch, start) => {
        const repository = this.repositoryAt(cwd);
        if (!repository) return err(failed("fatal: not a git repository"));
        return this.createTree(repository, path, branch, start, false);
      },
      remove: async (_cwd, path) => {
        const tree = this.liveTree(path);
        if (!tree) return err(failed(`fatal: '${path}' is not a working tree`));
        const reason = this.lockReason(tree);
        if (reason !== null)
          return err(failed("fatal: cannot remove a locked working tree, lock reason: " + reason));
        if (tree.uncommitted.length)
          return err(
            failed(
              `fatal: '${path}' contains modified or untracked files, use --force to delete it`,
            ),
          );
        this.removeWorktree(path);
        return ok(undefined);
      },
      branchTip: async (cwd, branch) => {
        const repository = this.repositoryAt(cwd);
        if (!repository) return err(failed("fatal: not a git repository"));
        return ok(repository.branches.get(branch) ?? null);
      },
      unpushedAt: async (project, tip) => {
        const repository = this.repositoryAt(project.path);
        if (!repository) return err(failed("fatal: not a git repository"));
        return ok(this.unpushed(repository, project.defaultBranch, tip));
      },
      deleteBranch: async (cwd, branch, tip) => {
        const repository = this.repositoryAt(cwd);
        if (!repository) return err({ changed: false, message: "fatal: not a git repository" });
        if (this.refLockedAt(repository, branch))
          return err({
            changed: false,
            message: `error: cannot lock ref 'refs/heads/${branch}': File exists.`,
          });
        const current = repository.branches.get(branch);
        if (current !== tip)
          return err({
            changed: current !== undefined,
            message: `error: cannot lock ref 'refs/heads/${branch}': is at ${current} but expected ${tip}`,
          });
        repository.branches.delete(branch);
        return ok(undefined);
      },
      prune: async (cwd) => {
        const repository = this.repositoryAt(cwd);
        if (!repository) return err(failed("fatal: not a git repository"));
        for (const tree of this.liveTrees())
          if (tree.repository === repository && tree.name && !this.onDisk(tree.path)) {
            this.trees.delete(tree.path);
            rmSync(this.registration(repository, tree.name), { recursive: true, force: true });
          }
        return ok(undefined);
      },
      protect: async (project, current, observer) => {
        const repository = this.repositoryAt(project.path);
        if (!repository) return err(failed("fatal: not a git repository"));
        const locks: string[] = [];
        if (current) {
          const tree = this.liveTree(current.path);
          if (!tree || this.headOf(tree) !== current.head || tree.branch !== current.branch)
            return err(WORKTREE_CHANGED);
          if (
            this.heldRefs.has(`${tree.path}:HEAD`) ||
            (current.branch && this.heldRefs.has(this.refKey(repository, current.branch)))
          )
            return err(WORKTREE_CHANGED);
          locks.push(join(this.gitDir(tree), "HEAD.lock"));
          if (current.branch) locks.push(this.branchLock(repository, current.branch));
        }
        const held = this.holdLocks(locks, observer);
        if (!held) return err(WORKTREE_CHANGED);
        return ok({ release: async () => held.release(), files: held.files });
      },
      mergedPrHeads: async (_cwd, urls) =>
        urls.flatMap((url) => {
          const scripted = this.prHeads.get(url);
          if (!scripted) throw new Error(`台本に無い PR の照合です: ${url}`);
          return scripted.state === "MERGED" ? [scripted.head] : [];
        }),
      keepDesignHead: async (cwd, issueId, head) => this.keepDesignHead(cwd, issueId, head),
      commonDir: async (cwd) => {
        const repository = this.repositoryAt(cwd);
        return repository
          ? ok(join(repository.path, ".git"))
          : err(failed("fatal: not a git repository"));
      },
    };
    return this.instrument(port);
  }

  projectPort(): ProjectGit {
    return this.instrument<ProjectGit>({
      locate: async (cwd) => {
        let real: string;
        try {
          real = realpathSync(cwd);
        } catch {
          real = cwd;
        }
        const tree = this.liveTrees()
          .filter((t) => real === t.path || real.startsWith(`${t.path}/`))
          .sort((a, b) => b.path.length - a.path.length)[0];
        if (!tree)
          return err({
            code: "not_a_repository",
            message: `Git のリポジトリではありません: ${cwd}。リポジトリのパスを指定してください`,
          });
        return ok({ path: tree.path, repositoryPath: tree.repository.path });
      },
      defaultBranch: async (cwd, usesGithub) => {
        const repository = this.repository(cwd);
        if (usesGithub && repository.remoteHead && repository.remoteRefs.has(repository.remoteHead))
          return ok(repository.remoteHead);
        const branch = this.trees.get(repository.path)?.branch;
        return branch
          ? ok(branch)
          : err({
              code: "invalid_input",
              message: "既定ブランチが見つかりません。リポジトリ本体でブランチを開いてください。",
            });
      },
      hasBranch: async (cwd, branch, usesGithub) => {
        const repository = this.repository(cwd);
        return (
          branch !== "HEAD" &&
          (repository.branches.has(branch) || (usesGithub && repository.remoteRefs.has(branch)))
        );
      },
      origin: async (cwd) => this.repository(cwd).remote?.url ?? null,
    });
  }

  closingPort(): LifecycleDependencies["git"] {
    return async (cwd) => {
      this.calls.push({ method: "closing", args: [cwd] });
      const tree = this.liveTrees()
        .filter((t) => cwd === t.path || cwd.startsWith(`${t.path}/`))
        .sort((a, b) => b.path.length - a.path.length)[0];
      if (!tree) return { git: false, remaining: {} };
      const head = this.headOf(tree);
      const known = new Set(
        [...tree.repository.remoteRefs.values()].flatMap((sha) => [...this.ancestors(sha)]),
      );
      return {
        git: true,
        remaining: {
          uncommitted: { ok: true, ...limitClosingItems(tree.uncommitted, 20) },
          ...(tree.repository.remote && {
            unpushed: {
              ok: true,
              count: [...this.ancestors(head)].filter((sha) => !known.has(sha)).length,
              upstream: false,
            },
          }),
        },
      };
    };
  }

  serverDesignPort(): DesignDependencies["git"] {
    return this.instrument<DesignDependencies["git"]>(
      {
        diff: async (cwd, base, head) => {
          const repository = this.repositoryAt(cwd);
          const before = repository && this.filesAt(repository, base);
          const after = repository && this.filesAt(repository, head);
          if (!before || !after) return null;
          return this.designFiles(before, after);
        },
        head: async (cwd, branch) => this.repositoryAt(cwd)?.branches.get(branch) ?? null,
      },
      "server.",
    );
  }

  prPort(): PrGitPort {
    return this.instrument<PrGitPort>(
      {
        read: async (cwd, branch, baseBranch) => {
          const repository = this.repositoryAt(cwd);
          const head = repository?.branches.get(branch);
          if (!repository || !head)
            return err({
              code: "conflict",
              message: "実装のブランチが見つかりません。読み直してください。",
            });
          const base = repository.branches.get(baseBranch);
          const fork = base ? this.mergeBases(base, head)[0] : undefined;
          if (!fork)
            return err({
              code: "internal",
              message: "実装のブランチの差分を取得できませんでした。git の状態を確かめてください。",
            });
          const files = this.designFiles(
            this.commits.get(fork)!.files,
            this.commits.get(head)!.files,
          ).map((file) => {
            const lines = file.hunks.flatMap((hunk) => hunk.lines);
            return {
              path: file.path,
              status: file.status,
              binary: file.binary,
              additions: lines.filter((line) => line.kind === "add").length,
              deletions: lines.filter((line) => line.kind === "del").length,
              hunks: file.hunks.map(({ lines: rows, ...range }) => ({
                ...range,
                lines: rows.map(
                  (row) =>
                    `${row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}${row.text}`,
                ),
              })),
            };
          });
          return ok({ branch, baseBranch, headSha: head, files });
        },
      },
      "pr.",
    );
  }

  runnerPorts(): RunnerGitPorts {
    const workspace = this.worktreePort();
    return {
      workspace,
      design: this.designPort(),
      implementation: this.implementationPort(),
    };
  }

  runnerDesignGit(): Pick<DesignGit, "head"> {
    const port = this.designPort();
    return { head: (cwd, ref) => port.head(cwd, ref) };
  }

  designPort(): DesignGit {
    const resolveAt = (cwd: string, ref: string) => {
      const name = ref.replace(/\^\{commit\}$/, "");
      const repository = this.repositoryAt(cwd);
      const sha = repository && this.resolve(repository, name);
      return sha ? ok(sha) : err({ message: `fatal: Needed a single revision: ${name}` });
    };
    const pushRemote = (cwd: string): Result<string, { message: string }> => {
      const url = this.repositoryAt(cwd)?.remote?.url;
      return url ? ok(url) : err({ message: "error: No such remote 'origin'" });
    };
    const stillApproved = (tree: { path: string; branch: string }, approved: string) => {
      const current = this.liveTree(tree.path);
      return (
        !!current &&
        current.branch === tree.branch &&
        current.repository.branches.get(tree.branch) === approved
      );
    };
    const applied = (
      tip: string,
      approved: string,
      scope: Pick<DesignReflectionPlan, "targetRef" | "remoteKey">,
      plan?: DesignReflectionPlan,
    ): Result<boolean, { message: string }> => {
      if (plan && (scope.targetRef !== plan.targetRef || scope.remoteKey !== plan.remoteKey))
        return err(changedTarget);
      if (plan && this.commits.has(plan.commit) && this.ancestors(tip).has(plan.commit))
        return ok(true);
      return ok(this.ancestors(tip).has(approved));
    };
    const prepare = (
      oldHead: string,
      base: string,
      approved: string,
      rewrite: boolean,
    ): Result<{ commit: string } | { conflicts: string[] }, { message: string }> => {
      if (oldHead === base && !rewrite) return ok({ commit: approved });
      const composed = this.compose(base, oldHead, approved);
      if (composed.conflicts.length) return ok({ conflicts: composed.conflicts });
      if (this.snapshotId(this.commits.get(oldHead)!.files) === composed.tree)
        return err({
          message:
            "既定ブランチに同じ内容があります。承認した版の反映を確認できないため、状態を確認してください",
        });
      return ok({
        commit: this.createCommit(
          [oldHead],
          "Reflect approved design",
          this.snapshots.get(composed.tree)!,
        ),
      });
    };
    const reflect: DesignGit["reflect"] = async (project, tree, approved, recovery) => {
      const repository = this.repository(project.path);
      const rewrite = approved.rewrite === true;
      const target = `refs/heads/${project.defaultBranch}`;
      if (project.usesGithub) {
        const remote = pushRemote(tree.path);
        if (remote.isErr()) return err(remote.error);
        const scope = {
          targetRef: target,
          remoteKey: createHash("sha256").update(remote.value).digest("hex"),
        };
        const current = repository.remote!.branches.get(project.defaultBranch);
        if (!current)
          return err({
            message: `GitHub から既定ブランチを取得できませんでした: fatal: couldn't find remote ref ${target}。時間をおいて、もう一度承認してください`,
          });
        const present = applied(current, approved.headCommit, scope, recovery.plan);
        if (present.isErr()) return err(present.error);
        if (present.value) return ok({ kind: "reflected", commit: current });
        if (!stillApproved(tree, approved.headCommit)) return err({ message: designStale.message });
        const prepared = prepare(current, approved.baseCommit, approved.headCommit, rewrite);
        if (prepared.isErr()) return err(prepared.error);
        if ("conflicts" in prepared.value)
          return ok({
            kind: "conflict",
            paths: prepared.value.conflicts,
            targetCommit: current,
          } satisfies DesignReflection);
        const commit = prepared.value.commit;
        if (!stillApproved(tree, approved.headCommit)) return err({ message: designStale.message });
        if (!recovery.savePlan({ ...scope, commit })) return err({ message: designStale.message });
        repository.remote!.branches.set(project.defaultBranch, commit);
        return ok({ kind: "reflected", commit });
      }
      const current = repository.branches.get(project.defaultBranch);
      if (!current) return err({ message: `fatal: Needed a single revision: ${target}` });
      const scope = { targetRef: target, remoteKey: null };
      const present = applied(current, approved.headCommit, scope, recovery.plan);
      if (present.isErr()) return err(present.error);
      if (present.value)
        return this.refLockedAt(repository, project.defaultBranch)
          ? err(changedTarget)
          : ok({ kind: "reflected", commit: current });
      if (!stillApproved(tree, approved.headCommit)) return err({ message: designStale.message });
      const prepared = prepare(current, approved.baseCommit, approved.headCommit, rewrite);
      if (prepared.isErr()) return err(prepared.error);
      if ("conflicts" in prepared.value)
        return ok({ kind: "conflict", paths: prepared.value.conflicts, targetCommit: current });
      const commit = prepared.value.commit;
      const checkout = this.listTrees(repository).find(
        (entry) => entry.branch === project.defaultBranch,
      );
      if (!checkout)
        return err({
          message:
            "既定ブランチを開いている作業場所がありません。既定ブランチを開き直して、もう一度承認してください",
        });
      if (!stillApproved(tree, approved.headCommit)) return err({ message: designStale.message });
      if (!recovery.savePlan({ ...scope, commit })) return err({ message: designStale.message });
      const checkoutTree = this.tree(checkout.path);
      if (this.refLocked(checkoutTree)) return err(changedCheckout);
      const touched = this.changed(current, commit);
      if (checkoutTree.uncommitted.some((name) => touched.includes(name)))
        return err({
          message:
            "プロジェクトのディレクトリに、設計書と同じファイルの未コミットの変更があります。片付けてから、もう一度承認してください",
        });
      repository.branches.set(project.defaultBranch, commit);
      this.checkoutFiles(checkoutTree, current, commit);
      return ok({ kind: "reflected", commit });
    };
    return this.instrument<DesignGit>(
      {
        head: async (cwd, ref) => resolveAt(cwd, ref),
        canonical: async (path) => realpath(path).catch(() => path),
        pushRemote: async (cwd) => pushRemote(cwd),
        range: async (project, branch) => {
          const repository = this.repositoryAt(project.path);
          const tip = repository?.branches.get(branch);
          if (!repository || !tip)
            return err({ message: `fatal: Needed a single revision: refs/heads/${branch}` });
          const remote = project.usesGithub
            ? repository.remoteRefs.get(project.defaultBranch)
            : undefined;
          const baseRef = remote ?? repository.branches.get(project.defaultBranch);
          const base = baseRef && this.mergeBases(baseRef, tip)[0];
          return base
            ? ok({ baseCommit: base, headCommit: tip })
            : err({ message: "fatal: no merge base" });
        },
        hasChanges: async (cwd, base, head) => {
          const repository = this.repositoryAt(cwd);
          const before = repository && this.filesAt(repository, base);
          const after = repository && this.filesAt(repository, head);
          if (!before || !after) return err({ message: `fatal: bad object ${base}` });
          return ok(this.snapshotId(before) !== this.snapshotId(after));
        },
        protectHead: async (cwd, branch, head) => {
          const repository = this.repositoryAt(cwd);
          if (!repository || repository.branches.get(branch) !== head) return err(designStale);
          const held = this.holdLocks([this.branchLock(repository, branch)]);
          return held ? ok({ release: async () => held.release() }) : err(designStale);
        },
        reflect,
        contains: async (cwd, commit, tip) => {
          const repository = this.repositoryAt(cwd);
          const resolvedTip = repository && this.resolve(repository, tip);
          if (!resolvedTip || !this.commits.has(commit))
            return err({ message: `fatal: Not a valid commit name ${commit}` });
          return ok(this.ancestors(resolvedTip).has(commit));
        },
        compose: async (_cwd, base, ours, theirs) => ok(this.compose(base, ours, theirs)),
        changedPaths: async (cwd, tree, commit) => {
          const repository = this.repositoryAt(cwd);
          const before = repository && this.filesAt(repository, tree);
          const after = repository && this.filesAt(repository, commit);
          if (!before || !after) return err({ message: `fatal: bad object ${tree}` });
          return ok(this.changedFiles(before, after));
        },
        readFile: async (cwd, revision, path) => {
          const repository = this.repositoryAt(cwd);
          const files = repository && this.filesAt(repository, revision);
          if (!files) return err({ message: `fatal: Not a valid object name ${revision}` });
          const contents = files[path];
          return ok(contents === undefined || contents.startsWith(GITLINK) ? null : contents);
        },
        pushBranch: async (tree, commit, remote) => {
          const repository = this.repositoryAt(tree.path);
          if (!repository || repository.branches.get(tree.branch) !== commit)
            return err({ message: designStale.message });
          if (!repository.remote || repository.remote.url !== remote)
            return err({ message: `fatal: '${remote}' does not appear to be a git repository` });
          repository.remote.branches.set(tree.branch, commit);
          return ok(undefined);
        },
      },
      "design.",
    );
  }

  implementationPort(): ImplementationGit {
    const workspace = this.worktreePort();
    const owns: ImplementationGit["owns"] = (path, identity) => {
      if (!identity || physicalDirectory(path) !== identity.directory) return false;
      const gitDir = worktreeGitDirectory(path);
      return gitDir !== null && worktreeRegistration(gitDir, path)?.id === identity.registration;
    };
    const owned = this.instrument<Pick<ImplementationGit, "gitlinks" | "ownedState" | "moveOwned">>(
      {
        gitlinks: async (_cwd, admin, path) => {
          if (!existsSync(admin)) return null;
          const tree = this.treeAtAdmin(admin) ?? this.liveTree(path);
          if (!tree) return [];
          const files = this.commits.get(this.headOf(tree))!.files;
          return Object.keys(files).filter((name) => files[name]!.startsWith(GITLINK));
        },
        ownedState: async (_cwd, admin) => {
          const tree = this.treeAtAdmin(admin);
          if (!tree) return { head: null, branch: null, clean: false };
          return {
            head: this.headOf(tree),
            branch: tree.branch ? `refs/heads/${tree.branch}` : null,
            clean: tree.uncommitted.length === 0,
          };
        },
        moveOwned: async (_cwd, from, to) => {
          const gitDir = worktreeGitDirectory(from);
          const tree = gitDir ? this.treeByAdmin(gitDir) : undefined;
          if (!tree || existsSync(to)) return false;
          renameSync(from, to);
          this.relocate(tree, to);
          return true;
        },
      },
      "impl.",
    );
    const port: Pick<
      ImplementationGit,
      | "createOwned"
      | "directoryKey"
      | "canonical"
      | "keepDesignHead"
      | "include"
      | "headAt"
      | "comparisonBase"
      | "sameChange"
      | "protectTip"
      | "origin"
      | "originHasBranch"
      | "contains"
    > = {
      createOwned: async (cwd, path, branch, start) => {
        const repository = this.repositoryAt(cwd);
        if (!repository) return err(failed("fatal: not a git repository"));
        mkdirSync(dirname(path), { recursive: true });
        if (this.onDisk(path)) return err(sameIdentity);
        const added = this.createTree(repository, path, branch, start, false);
        if (added.isErr()) return err(added.error);
        const gitDir = worktreeGitDirectory(path);
        const registration = gitDir ? worktreeRegistration(gitDir, path)?.id : undefined;
        const directory = physicalDirectory(path);
        if (!registration || !directory) return err(sameIdentity);
        return ok({ registration, directory });
      },
      directoryKey: async (path) => {
        const entry = await lstat(path, { bigint: true }).catch(() => null);
        return entry?.isDirectory() ? `${entry.dev}:${entry.ino}` : null;
      },
      canonical: async (path) => realpath(path).catch(() => path),
      keepDesignHead: async (cwd, issueId, head) => this.keepDesignHead(cwd, issueId, head),
      include: async (cwd, target, identity) => {
        if (!owns(target, identity)) return err(sameIdentity);
        if (!existsSync(join(cwd, ".worktreeinclude"))) return ok(undefined);
        const ignored = this.ignored.get(cwd);
        if (!ignored) throw new Error(`台本に無い .worktreeinclude の照合です: ${cwd}`);
        for (const path of ignored) {
          const destination = join(target, path);
          if (existsSync(destination)) continue;
          mkdirSync(dirname(destination), { recursive: true });
          writeFileSync(destination, readFileSync(join(cwd, path)));
        }
        return ok(undefined);
      },
      headAt: async (cwd, ref) => {
        const tree = this.liveTree(cwd);
        const repository = this.repositoryAt(cwd);
        const sha =
          ref === "HEAD" && tree
            ? this.headOf(tree)
            : repository && this.resolve(repository, ref.replace(/\^\{commit\}$/, ""));
        return sha ? ok(sha) : err(failed(`fatal: Needed a single revision: ${ref}`));
      },
      comparisonBase: async (_cwd, head, baseTip) => {
        if (!baseTip || !/^[0-9a-f]{40}$/.test(baseTip) || !this.commits.has(baseTip)) return null;
        const bases = this.mergeBases(head, baseTip);
        return bases.length === 1 ? bases[0]! : null;
      },
      sameChange: async (_cwd, previous, current) => {
        if (!this.commits.has(current.base) || !this.ancestors(current.base).has(previous.base))
          return false;
        if (!this.commits.has(current.head)) return false;
        const composed = this.compose(previous.base, current.base, previous.head);
        return (
          composed.conflicts.length === 0 &&
          composed.tree === this.snapshotId(this.commits.get(current.head)!.files)
        );
      },
      protectTip: async (cwd, branch, expected, observer) => {
        const repository = this.repositoryAt(cwd);
        if (!repository) return err(sameIdentity);
        const held = this.holdLocks([this.branchLock(repository, branch)], observer);
        if (!held) return err(sameIdentity);
        if (repository.branches.get(branch) !== expected) {
          held.release();
          return err(sameIdentity);
        }
        return ok({ release: async () => held.release() });
      },
      origin: async (cwd) => {
        const url = this.repositoryAt(cwd)?.remote?.url;
        return url ? ok(url) : err(failed("error: No such remote 'origin'"));
      },
      originHasBranch: async (cwd, branch) => {
        const remote = this.repositoryAt(cwd)?.remote;
        return remote
          ? ok(remote.branches.has(branch))
          : err(failed("fatal: 'origin' does not appear to be a git repository"));
      },
      contains: async (cwd, tip, commits) => {
        const repository = this.repositoryAt(cwd);
        const resolved = repository && this.resolve(repository, tip);
        if (!resolved) return err(failed(`fatal: Not a valid commit name ${tip}`));
        const reachable = this.ancestors(resolved);
        for (const commit of commits) {
          if (!this.commits.has(commit))
            return err(failed(`fatal: Not a valid commit name ${commit}`));
          if (!reachable.has(commit)) return ok(false);
        }
        return ok(true);
      },
    };
    const cleanup = createOwnedImplementationCleanup(owned, owns);
    const tracked = this.instrument(
      { removeOwned: cleanup.removeOwned, recoverOwned: cleanup.recoverOwned },
      "impl.",
    );
    return {
      ...workspace,
      ...owned,
      ...this.instrument(port, "impl."),
      ...tracked,
      owns,
      registrationExists: (identity) => {
        const [gitDir, ...stat] = identity.registration.split("\0");
        return !!gitDir && physicalDirectory(gitDir) === stat.join("\0");
      },
      recoverLocks: cleanup.recoverLocks,
    };
  }

  private instrument<T extends object>(port: T, prefix = ""): T {
    const wrapped = {} as Record<string, unknown>;
    for (const [name, implementation] of Object.entries(port)) {
      const method = `${prefix}${name}`;
      wrapped[name] = async (...args: unknown[]) => {
        this.calls.push({ method, args });
        await this.anyBefore?.(method, args);
        for (const hook of this.befores.get(method) ?? [])
          await (hook as Hook)(...(args as never[]));
        const failure = this.failures.findIndex((f) => f.method === method);
        if (failure >= 0) {
          const { error, persistent } = this.failures[failure]!;
          if (!persistent) this.failures.splice(failure, 1);
          return err({ code: error.code ?? "worktree_failed", message: error.message });
        }
        const result = await (implementation as (...a: unknown[]) => Promise<unknown>)(...args);
        for (const hook of this.afters.get(method) ?? [])
          await (hook as Hook)(...(args as never[]));
        await this.anyAfter?.(method, args);
        return result;
      };
    }
    return wrapped as T;
  }

  private createTree(
    repository: Repository,
    path: string,
    branch: string | null,
    start: string | null,
    detach: boolean,
  ): Result<void, WorktreeError> {
    if (
      this.liveTree(path) ||
      (this.onDisk(path) && (!lstatSync(path).isDirectory() || readdirSync(path).length > 0))
    )
      return err(WORKTREE_CONFLICT);
    let head: string;
    if (detach) {
      const resolved = start === null ? null : this.resolve(repository, start);
      if (!resolved) return err(failed(`fatal: invalid reference: ${start}`));
      head = resolved;
    } else if (start === null) {
      const existing = repository.branches.get(branch!);
      if (!existing) return err(failed(`fatal: invalid reference: ${branch}`));
      if (this.liveTrees().some((t) => t.repository === repository && t.branch === branch))
        return err(WORKTREE_CONFLICT);
      head = existing;
    } else {
      if (repository.branches.has(branch!)) return err(WORKTREE_CONFLICT);
      const resolved = this.resolve(repository, start);
      if (!resolved) return err(failed(`fatal: invalid reference: ${start}`));
      head = resolved;
      repository.branches.set(branch!, head);
    }
    const name = this.registrationName(repository, basename(path));
    const registration = this.registration(repository, name);
    mkdirSync(registration, { recursive: true });
    writeFileSync(join(registration, "gitdir"), `${join(path, ".git")}\n`);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, ".git"), `gitdir: ${registration}\n`);
    const tree: Tree = {
      path,
      repository,
      name,
      branch: detach ? null : branch,
      detachedHead: detach ? head : null,
      locked: null,
      uncommitted: [],
      mergeHead: null,
    };
    this.trees.set(path, tree);
    this.admins.set(physicalDirectory(registration)!, tree);
    this.writeFiles(path, this.commits.get(head)!.files);
    return ok(undefined);
  }

  private relocate(tree: Tree, to: string): void {
    this.trees.delete(tree.path);
    tree.path = to;
    this.trees.set(to, tree);
    if (tree.name)
      writeFileSync(
        join(this.registration(tree.repository, tree.name), "gitdir"),
        `${join(to, ".git")}\n`,
      );
  }

  private liveTrees(): Tree[] {
    for (const tree of this.trees.values())
      if (tree.name && !existsSync(this.registration(tree.repository, tree.name)))
        this.trees.delete(tree.path);
    return [...this.trees.values()];
  }

  private liveTree(path: string): Tree | undefined {
    const tree = this.trees.get(path);
    if (tree?.name && !existsSync(this.registration(tree.repository, tree.name))) {
      this.trees.delete(path);
      return undefined;
    }
    return tree;
  }

  private treeByAdmin(admin: string): Tree | undefined {
    return this.liveTrees().find(
      (tree) => tree.name && this.registration(tree.repository, tree.name) === admin,
    );
  }

  private treeAtAdmin(admin: string): Tree | undefined {
    const key = physicalDirectory(admin);
    return this.treeByAdmin(admin) ?? (key === null ? undefined : this.admins.get(key));
  }

  private listTrees(repository: Repository): GitWorktree[] {
    const trees = this.liveTrees().filter((t) => t.repository === repository);
    const main = trees.filter((t) => t.name === null);
    const linked = trees
      .filter((t) => t.name !== null)
      .sort((a, b) => (a.name! < b.name! ? -1 : a.name! > b.name! ? 1 : 0));
    return [...main, ...linked].map((tree) => ({
      path: tree.path,
      branch: tree.branch,
      head: this.headOf(tree),
      locked: this.lockReason(tree),
    }));
  }

  private lockReason(tree: Tree): string | null {
    if (tree.locked !== null) return tree.locked;
    if (!tree.name) return null;
    try {
      return readFileSync(join(this.registration(tree.repository, tree.name), "locked"), "utf8");
    } catch {
      return null;
    }
  }

  private keepDesignHead(cwd: string, issueId: string, head: string) {
    const repository = this.repositoryAt(cwd);
    if (!repository) return err(failed("fatal: not a git repository"));
    repository.refs.set(`refs/sukuna/design/${issueId}`, head);
    return ok(undefined);
  }

  private unpushed(repository: Repository, defaultBranch: string, head: string): number {
    const known = new Set<string>();
    const bases = [
      ...repository.remoteRefs.values(),
      repository.branches.get(defaultBranch),
    ].filter((sha): sha is string => !!sha);
    for (const base of bases) for (const sha of this.ancestors(base)) known.add(sha);
    return [...this.ancestors(head)].filter((sha) => !known.has(sha)).length;
  }

  ancestors(sha: string): Set<string> {
    const seen = new Set<string>();
    const stack = [sha];
    while (stack.length) {
      const next = stack.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(...(this.commits.get(next)?.parents ?? []));
    }
    return seen;
  }

  mergeBases(a: string, b: string): string[] {
    const left = this.ancestors(a);
    const common = [...this.ancestors(b)].filter((sha) => left.has(sha) && this.commits.has(sha));
    return common.filter(
      (sha) => !common.some((other) => other !== sha && this.ancestors(other).has(sha)),
    );
  }

  private compose(base: string, ours: string, theirs: string): DesignComposition {
    const merged = this.mergeFiles(
      this.commits.get(base)?.files ?? {},
      this.commits.get(ours)?.files ?? {},
      this.commits.get(theirs)?.files ?? {},
      { ours, theirs },
    );
    return {
      tree: this.snapshotId(merged.files),
      conflicts: merged.conflicts,
      textConflicts: merged.textConflicts,
      fileConflicts: merged.conflicts.filter((path) => !merged.textConflicts.includes(path)),
    };
  }

  private mergeFiles(
    base: Record<string, string>,
    ours: Record<string, string>,
    theirs: Record<string, string>,
    labels: { ours: string; theirs: string },
  ) {
    const files: Record<string, string> = {};
    const conflicts: string[] = [];
    const textConflicts: string[] = [];
    const names = [
      ...new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]),
    ];
    for (const name of names.sort()) {
      const [b, o, t] = [base[name], ours[name], theirs[name]];
      if (o === t || t === b) {
        if (o !== undefined) files[name] = o;
      } else if (o === b) {
        if (t !== undefined) files[name] = t;
      } else if (
        o !== undefined &&
        t !== undefined &&
        !o.startsWith(GITLINK) &&
        !t.startsWith(GITLINK)
      ) {
        const merged = mergeLines(b ?? "", o, t, labels);
        files[name] = merged.text;
        if (merged.conflicted) {
          conflicts.push(name);
          if (b !== undefined) textConflicts.push(name);
        }
      } else {
        if (o !== undefined) files[name] = o;
        conflicts.push(name);
      }
    }
    return { files, conflicts, textConflicts };
  }

  private changedFiles(before: Record<string, string>, after: Record<string, string>): string[] {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((name) => before[name] !== after[name])
      .sort();
  }

  private changed(from: string, to: string): string[] {
    return this.changedFiles(this.commits.get(from)!.files, this.commits.get(to)!.files);
  }

  private designFiles(before: Record<string, string>, after: Record<string, string>): DesignFile[] {
    return this.changedFiles(before, after).map((path) => {
      const [old, next] = [before[path], after[path]];
      const status = old === undefined ? "added" : next === undefined ? "deleted" : "modified";
      const binary = (old ?? "").includes("\0") || (next ?? "").includes("\0");
      if (binary) return { path, status, binary, hunks: [] };
      const lines = diffLines(old ?? "", next ?? "");
      const oldLines = lines.filter((line) => line.kind !== "add").length;
      const newLines = lines.filter((line) => line.kind !== "del").length;
      return {
        path,
        status,
        binary,
        hunks: [
          { oldStart: oldLines ? 1 : 0, oldLines, newStart: newLines ? 1 : 0, newLines, lines },
        ],
      };
    });
  }

  private filesAt(repository: Repository, revision: string): Record<string, string> | null {
    const snapshot = this.snapshots.get(revision);
    if (snapshot) return snapshot;
    const sha = this.resolve(repository, revision.replace(/\^\{(commit|tree)\}$/, ""));
    return sha ? (this.commits.get(sha)?.files ?? null) : null;
  }

  private snapshotId(files: Record<string, string>): string {
    const sorted = Object.keys(files)
      .sort()
      .map((name) => [name, files[name]]);
    const id = createHash("sha1")
      .update(`tree\0${JSON.stringify(sorted)}`)
      .digest("hex");
    if (!this.snapshots.has(id)) this.snapshots.set(id, { ...files });
    return id;
  }

  private resolve(repository: Repository, ref: string): string | null {
    if (ref.startsWith("refs/heads/")) return repository.branches.get(ref.slice(11)) ?? null;
    if (ref.startsWith("refs/remotes/origin/"))
      return repository.remoteRefs.get(ref.slice(20)) ?? null;
    if (ref.startsWith("refs/tags/")) return repository.tags.get(ref.slice(10)) ?? null;
    return (
      repository.tags.get(ref) ??
      repository.branches.get(ref) ??
      (ref.startsWith("origin/") ? repository.remoteRefs.get(ref.slice(7)) : undefined) ??
      (this.commits.has(ref) ? ref : null)
    );
  }

  private moveHead(tree: Tree, sha: string): void {
    if (tree.branch) tree.repository.branches.set(tree.branch, sha);
    else tree.detachedHead = sha;
  }

  private headOf(tree: Tree): string {
    const sha = tree.branch ? tree.repository.branches.get(tree.branch) : tree.detachedHead;
    if (!sha) throw new Error(`HEAD がありません: ${tree.path}`);
    return sha;
  }

  private gitDir(tree: Tree): string {
    return tree.name
      ? this.registration(tree.repository, tree.name)
      : join(tree.repository.path, ".git");
  }

  private branchLock(repository: Repository, branch: string): string {
    return join(repository.path, ".git", "refs", "heads", `${branch}.lock`);
  }

  private refLockedAt(repository: Repository, branch: string): boolean {
    return (
      this.heldRefs.has(this.refKey(repository, branch)) ||
      existsSync(this.branchLock(repository, branch))
    );
  }

  private refLocked(tree: Tree): boolean {
    return (
      (tree.branch !== null && this.refLockedAt(tree.repository, tree.branch)) ||
      this.heldRefs.has(`${tree.path}:HEAD`) ||
      existsSync(join(this.gitDir(tree), "HEAD.lock"))
    );
  }

  private holdLocks(
    paths: string[],
    observer?: LockObserver,
  ): { release(): void; files: { path: string; key: string }[] } | null {
    const held: { path: string; key: string; release(): void }[] = [];
    const release = () => {
      for (const lock of held.reverse()) lock.release();
      held.length = 0;
    };
    for (const path of new Set(paths)) {
      try {
        if (observer) {
          const lock = acquireRecordedGitLock(path, observer);
          held.push({ path, key: lock.file.key, release: lock.release });
        } else {
          mkdirSync(dirname(path), { recursive: true });
          closeSync(openSync(path, "wx"));
          held.push({ path, key: path, release: () => rmSync(path, { force: true }) });
        }
      } catch {
        release();
        return null;
      }
    }
    return { release, files: held.map(({ path, key }) => ({ path, key })) };
  }

  private createCommit(
    parents: string[],
    message: string,
    files: Record<string, string>,
    time?: number,
  ): string {
    const sha = createHash("sha1")
      .update(`${++this.sequence}\0${message}`)
      .digest("hex");
    this.commits.set(sha, { sha, parents, message, time: time ?? ++this.clock, files });
    return sha;
  }

  private apply(parent: string, files: Record<string, string | null>): Record<string, string> {
    const next = { ...this.commits.get(parent)!.files };
    for (const [name, contents] of Object.entries(files)) {
      if (contents === null) delete next[name];
      else next[name] = contents;
    }
    return next;
  }

  private checkoutFiles(tree: Tree, from: string, to: string): void {
    const before = this.commits.get(from)!.files;
    const after = this.commits.get(to)!.files;
    this.writeFiles(
      tree.path,
      Object.fromEntries(
        this.changedFiles(before, after).map((name) => [name, after[name] ?? null]),
      ),
    );
  }

  private writeFiles(path: string, files: Record<string, string | null>): void {
    for (const [name, contents] of Object.entries(files)) {
      const file = join(path, name);
      if (contents === null) rmSync(file, { force: true, recursive: true });
      else if (contents.startsWith(GITLINK)) mkdirSync(file, { recursive: true });
      else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, contents);
      }
    }
  }

  private readDisk(path: string, name: string): string | null {
    try {
      return readFileSync(join(path, name), "utf8");
    } catch {
      return null;
    }
  }

  private onDisk(path: string): boolean {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  }

  private registrationName(repository: Repository, base: string): string {
    let name = base;
    for (let n = 1; existsSync(this.registration(repository, name)); n++) name = `${base}${n}`;
    return name;
  }

  private registration(repository: Repository, name: string): string {
    return join(repository.path, ".git", "worktrees", name);
  }

  private refKey(repository: Repository, branch: string): string {
    return `${repository.path}:refs/heads/${branch}`;
  }

  private repository(path: string): Repository {
    const repository = this.repositoryAt(path);
    if (!repository) throw new Error(`偽物の git にリポジトリがありません: ${path}`);
    return repository;
  }

  private repositoryAt(path: string): Repository | null {
    const direct = this.liveTree(path)?.repository ?? this.repositories.get(path);
    if (direct) return direct;
    const containing = this.liveTrees()
      .filter((t) => path.startsWith(`${t.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0];
    return containing?.repository ?? null;
  }

  private tree(path: string): Tree {
    const tree = this.liveTree(path);
    if (!tree) throw new Error(`偽物の git に worktree がありません: ${path}`);
    return tree;
  }
}
