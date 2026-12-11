import {
  acquireRecordedGitLock,
  releaseRecordedGitLock,
} from "../../../../shared/workspace/recorded-lock";
import {
  checkoutIdentity,
  filesystemKey,
  physicalFile,
  worktreeGitDirectory,
} from "../../../../shared/workspace/git-registration";
import { isolatedMergeTree } from "../../../../shared/workspace/isolated-merge-tree";
import { parseDesignDiff } from "./design-diff";
import type { ClosingGitSummary, LifecycleDependencies } from "../../conversation/domain/lifecycle";
import {
  limitClosingItems,
  parseClosingCount,
  parseUncommittedPaths,
} from "../../conversation/domain/closing-summary";

import { runCommand, type CommandOptions, type CommandResult } from "../../../../shared/command";
import { readFileSync } from "node:fs";
import { lstat, readFile, appendFile, open, mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { err, ok, Result, ResultAsync } from "neverthrow";
import { z } from "zod";
import type { GhRunner } from "../../../../shared/gh/gh-runner";
import {
  WORKTREE_CONFLICT,
  WORKTREE_CHANGED,
  type GitWorktree,
  type WorktreeError,
  type WorktreeGitPort,
  type WorktreeProject,
} from "../domain/worktree-ports";
import type { IgnorePort } from "../domain/ports";

export interface GitRunner {
  run(args: string[], opts: CommandOptions): Promise<CommandResult>;
}
export function createGitCli(
  runner: GitRunner = { run: (args, opts) => runCommand("git", args, opts) },
): GitRunner {
  return runner;
}

function gitError(output: string): WorktreeError {
  const lines = output.trim().split(/\r?\n/);
  return {
    code: "worktree_failed",
    message:
      lines.find((line) => /^(fatal|error):/i.test(line)) ??
      lines[0] ??
      "git を実行できませんでした",
  };
}

function parseWorktrees(output: string): GitWorktree[] {
  const entries: GitWorktree[] = [];
  let current: GitWorktree | undefined;
  for (const token of output.split("\0")) {
    if (token.startsWith("worktree ")) {
      current = { path: token.slice(9), head: "", branch: null, locked: null };
      entries.push(current);
    } else if (current && token.startsWith("HEAD ")) current.head = token.slice(5);
    else if (current && token.startsWith("branch "))
      current.branch = token.slice(7).replace(/^refs\/heads\//, "");
    else if (current && (token === "locked" || token.startsWith("locked ")))
      current.locked = token === "locked" ? "" : token.slice(7);
  }
  return entries;
}

const prHeadSchema = z.object({ state: z.string(), headRefOid: z.string() });
const worktreeRootArgs = ["rev-parse", "--show-toplevel"];

function creationLock(path: string, identity: string, reason: string) {
  const admin = worktreeGitDirectory(path);
  if (!admin || checkoutIdentity(path, true) !== identity) return null;
  const lockPath = resolve(admin, "locked");
  const key = physicalFile(lockPath);
  if (!key) return null;
  try {
    if (readFileSync(lockPath, "utf8") !== `${reason}\n`) return null;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  return physicalFile(lockPath) === key && checkoutIdentity(path, true) === identity
    ? { path: lockPath, key, admin }
    : null;
}

export function createWorktreeGit(
  git: GitRunner,
  gh: GhRunner,
): WorktreeGitPort & {
  worktreeRoot(cwd: string): Promise<Result<string, WorktreeError>>;
  resolveStart(cwd: string, ref: string): Promise<Result<string, WorktreeError>>;
  worktreeCreationComplete(path: string, identity: string, lockReason: string): boolean;
  releaseCreationLock(path: string, identity: string, lockReason: string): void;
} {
  const run = (cwd: string, args: string[]) =>
    ResultAsync.fromPromise(git.run(args, { cwd }), (error) => gitError(String(error))).andThen(
      (result): Result<string, WorktreeError> =>
        result.exitCode === 0 ? ok(result.stdout) : err(gitError(result.stderr || result.stdout)),
    );
  const exists = (path: string) =>
    ResultAsync.fromPromise(lstat(path), (error): WorktreeError => ({
      code: "internal",
      message: String(error),
    }))
      .map(() => true)
      .orElse((error) => (error.message.includes("ENOENT") ? ok(false) : err(error)));
  const defaultTips = async (project: WorktreeProject) => {
    const refs = [`refs/heads/${project.defaultBranch}`];
    if (project.usesGithub) refs.push(`refs/remotes/origin/${project.defaultBranch}`);
    const tips: string[] = [];
    for (const ref of refs) {
      const resolved = await git.run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
        cwd: project.path,
      });
      if (resolved.exitCode === 0) tips.push(resolved.stdout.trim());
      else if (resolved.exitCode !== 1) return err(gitError(resolved.stderr));
    }
    return ok(tips);
  };
  const mergedInto = async (project: WorktreeProject, tip: string, head: string) => {
    const merged = await isolatedMergeTree(git, project.path, tip, null, head, "temporary");
    if (merged.isErr()) return err(gitError(merged.error.message));
    if (merged.value.exitCode !== 0) return ok(false);
    const tree = await run(project.path, ["rev-parse", "--verify", `${tip}^{tree}`]);
    return tree.map((value) => value.trim() === merged.value.stdout.split("\0")[0]);
  };
  const unpushed = async (
    project: WorktreeProject,
    head: string,
  ): Promise<Result<number, WorktreeError>> => {
    const listed = await run(project.path, [
      "rev-list",
      head,
      "--not",
      "--remotes",
      `refs/heads/${project.defaultBranch}`,
    ]);
    if (listed.isErr()) return err(listed.error);
    let remaining = listed.value.split("\n").filter(Boolean);
    if (!remaining.length) return ok(0);
    const tips = await defaultTips(project);
    if (tips.isErr()) return err(tips.error);
    for (const tip of tips.value) {
      const cherry = await run(project.path, ["cherry", tip, head]);
      if (cherry.isErr()) return err(cherry.error);
      const applied = new Set(
        cherry.value
          .split("\n")
          .filter((line) => line.startsWith("- "))
          .map((line) => line.slice(2)),
      );
      remaining = remaining.filter((commit) => !applied.has(commit));
    }
    for (const tip of tips.value) {
      const merged = await mergedInto(project, tip, head);
      if (merged.isErr()) return err(merged.error);
      if (merged.value) return ok(0);
    }
    return ok(remaining.length);
  };
  return {
    resolveStart: async (cwd, ref) =>
      (await run(cwd, ["rev-parse", "--verify", `${ref}^{commit}`])).map((sha) => sha.trim()),
    list: async (cwd) =>
      (await run(cwd, ["worktree", "list", "--porcelain", "-z"])).map(parseWorktrees),
    exists: async (path) => exists(path),
    branchExists: async (cwd, branch) => {
      const result = await git.run(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
        cwd,
      });
      return result.exitCode === 0
        ? ok(true)
        : result.exitCode === 1
          ? ok(false)
          : err(gitError(result.stderr));
    },
    async status(project, worktree) {
      const present = await exists(worktree.path);
      if (present.isErr()) return err(present.error);
      const paths: string[] = [];
      if (present.value) {
        const status = await run(worktree.path, ["status", "--porcelain=v1", "-z"]);
        if (status.isErr()) return err(status.error);
        const tokens = status.value.split("\0");
        for (let i = 0; i < tokens.length; i += 1) {
          const token = tokens[i]!;
          if (!token) continue;
          paths.push(token.slice(3));
          if (token[0] === "R" || token[0] === "C" || token[1] === "R" || token[1] === "C") i += 1;
        }
      }
      let head = worktree.head;
      let branch = worktree.branch;
      if (present.value) {
        const current = await run(worktree.path, ["rev-parse", "--verify", "HEAD"]);
        if (current.isErr()) return err(current.error);
        head = current.value.trim();
        const symbolic = await git.run(["symbolic-ref", "--quiet", "HEAD"], {
          cwd: worktree.path,
        });
        if (symbolic.exitCode !== 0 && symbolic.exitCode !== 1)
          return err(gitError(symbolic.stderr));
        branch =
          symbolic.exitCode === 0 ? symbolic.stdout.trim().replace(/^refs\/heads\//, "") : null;
      }
      const count = await unpushed(project, head);
      if (count.isErr()) return err(count.error);
      return ok({
        uncommittedCount: paths.length,
        uncommittedSample: paths.slice(0, 5),
        unpushedCount: count.value,
        missing: !present.value,
        head,
        branch,
      });
    },
    async exclude(cwd) {
      const pathResult = await run(cwd, ["rev-parse", "--git-path", "info/exclude"]);
      if (pathResult.isErr()) return err(pathResult.error);
      const path = resolve(cwd, pathResult.value.trim());
      const contents = await ResultAsync.fromPromise(readFile(path, "utf8"), (error) =>
        gitError(String(error)),
      ).orElse((error) => (error.message.includes("ENOENT") ? ok("") : err(error)));
      if (contents.isErr()) return err(contents.error);
      if (contents.value.split(/\r?\n/).includes(".claude/worktrees/")) return ok(undefined);
      return ResultAsync.fromPromise(
        appendFile(
          path,
          `${contents.value && !contents.value.endsWith("\n") ? "\n" : ""}.claude/worktrees/\n`,
        ),
        (error) => gitError(String(error)),
      );
    },
    async fetch(cwd, branch, signal) {
      if (!signal) return (await run(cwd, ["fetch", "origin", branch])).map(() => undefined);
      const fetched = await ResultAsync.fromPromise(
        git.run(["fetch", "origin", branch], { cwd, signal }),
        (error) => gitError(String(error)),
      );
      if (fetched.isErr()) return err(fetched.error);
      return fetched.value.exitCode === 0
        ? ok(undefined)
        : err(gitError(fetched.value.stderr || fetched.value.stdout));
    },
    async remoteBranchExists(cwd, branch) {
      const listed = await run(cwd, [
        "for-each-ref",
        "--count=1",
        "--format=%(refname)",
        `refs/remotes/*/${branch}`,
      ]);
      return listed.map((output) => output.trim().length > 0);
    },
    async add(cwd, path, branch, start, lockReason) {
      const result = await run(cwd, [
        "worktree",
        "add",
        ...(lockReason ? ["--lock", "--reason", lockReason] : []),
        ...(start === null ? [path, branch] : ["-b", branch, path, start]),
      ]);
      if (
        result.isErr() &&
        /already exists|already checked out|already used|already registered/.test(
          result.error.message,
        )
      )
        return err(WORKTREE_CONFLICT);
      return result.map(() => undefined);
    },
    worktreeCreationComplete(path, identity, lockReason) {
      const lock = creationLock(path, identity, lockReason);
      return lock !== null && physicalFile(resolve(lock.admin, "index")) !== null;
    },
    releaseCreationLock(path, identity, lockReason) {
      const lock = creationLock(path, identity, lockReason);
      if (lock) releaseRecordedGitLock(lock);
    },
    remove: async (cwd, path) =>
      (await run(cwd, ["worktree", "remove", path])).map(() => undefined),
    async branchTip(cwd, branch) {
      const result = await git.run(
        ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`],
        { cwd },
      );
      if (result.exitCode === 0) return ok(result.stdout.trim());
      return result.exitCode === 1 ? ok(null) : err(gitError(result.stderr));
    },
    unpushedAt: (project, tip) => unpushed(project, tip),
    async deleteBranch(cwd, branch, tip) {
      const deleted = await git.run(["update-ref", "-d", `refs/heads/${branch}`, tip], { cwd });
      if (deleted.exitCode !== 0)
        return err({
          changed: /is at [0-9a-f]+ but expected/.test(deleted.stderr),
          message: gitError(deleted.stderr || deleted.stdout).message,
        });
      await git.run(["config", "--remove-section", `branch.${branch}`], { cwd });
      return ok(undefined);
    },
    prune: async (cwd) =>
      (await run(cwd, ["worktree", "prune", "--expire", "now"])).map(() => undefined),
    keepDesignHead: async (cwd, issueId, head) =>
      (await run(cwd, ["update-ref", `refs/sukuna/design/${issueId}`, head])).map(() => undefined),
    async protect(project, current, observer) {
      if (observer) {
        const format = await run(project.path, ["rev-parse", "--show-ref-format"]);
        if (format.isErr() || format.value.trim() !== "files") return err(WORKTREE_CHANGED);
      }
      const requested: { cwd: string; ref: string }[] = [];
      if (current) {
        requested.push({ cwd: current.path, ref: "HEAD" });
        if (current.branch)
          requested.push({ cwd: project.path, ref: `refs/heads/${current.branch}` });
      }
      const handles: { path: string; key: string; release(): Promise<void> }[] = [];
      const release = async () => {
        for (const held of handles.reverse()) {
          await ResultAsync.fromPromise(held.release(), () => undefined);
        }
      };
      for (const request of requested) {
        const resolved = await run(request.cwd, ["rev-parse", "--git-path", request.ref]);
        if (resolved.isErr()) {
          await release();
          return err(resolved.error);
        }
        const path = `${resolve(request.cwd, resolved.value.trim())}.lock`;
        if (handles.some((held) => held.path === path)) continue;
        if (observer) {
          try {
            const held = acquireRecordedGitLock(path, observer);
            handles.push({
              path,
              key: held.file.key,
              release: async () => {
                held.release();
              },
            });
          } catch {
            await release();
            return err(WORKTREE_CHANGED);
          }
          continue;
        }
        const opened = await ResultAsync.fromPromise(
          (async () => {
            await mkdir(resolve(path, ".."), { recursive: true });
            return open(path, "wx");
          })(),
          () => WORKTREE_CHANGED,
        );
        if (opened.isErr()) {
          await release();
          return err(opened.error);
        }
        const handle = opened.value;
        const key = filesystemKey(await handle.stat({ bigint: true }));
        handles.push({
          path,
          key,
          release: async () => {
            try {
              const actual = await lstat(path, { bigint: true }).catch(() => null);
              if (actual && filesystemKey(actual) === key) await rm(path);
            } finally {
              await handle.close();
            }
          },
        });
      }
      if (current) {
        const head = await run(current.path, ["rev-parse", "--verify", "HEAD"]);
        const symbolic = await git.run(["symbolic-ref", "--quiet", "HEAD"], {
          cwd: current.path,
        });
        if (
          head.isErr() ||
          (symbolic.exitCode !== 0 && symbolic.exitCode !== 1) ||
          head.value.trim() !== current.head ||
          (symbolic.exitCode === 0
            ? symbolic.stdout.trim().replace(/^refs\/heads\//, "")
            : null) !== current.branch
        ) {
          await release();
          return err(WORKTREE_CHANGED);
        }
      }
      return ok({ release, files: handles.map(({ path, key }) => ({ path, key })) });
    },
    commonDir: async (cwd) =>
      (await run(cwd, ["rev-parse", "--git-common-dir"])).map((output) =>
        resolve(cwd, output.trim()),
      ),
    worktreeRoot: async (cwd) =>
      (await run(cwd, worktreeRootArgs)).map((output) => output.replace(/\n$/, "")),
    async mergedPrHeads(cwd, urls) {
      const heads: string[] = [];
      for (const url of urls) {
        const result = await gh.run(["pr", "view", url, "--json", "state,headRefOid"], { cwd });
        if (result.exitCode !== 0) continue;
        const json = Result.fromThrowable((): unknown => JSON.parse(result.stdout))();
        if (json.isErr()) continue;
        const parsed = prHeadSchema.safeParse(json.value);
        if (parsed.success && parsed.data.state === "MERGED") heads.push(parsed.data.headRefOid);
      }
      return heads;
    },
  };
}

import type { PrGitPort } from "../../flow/domain/pr-ports";
import { parsePrDiff } from "../../flow/domain/pr-view";
export function createPrGitCli(runner: GitRunner = createGitCli()): PrGitPort {
  return {
    async read(cwd, branch, baseBranch) {
      const head = await runner.run(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], {
        cwd,
      });
      if (head.exitCode !== 0)
        return err({
          code: "conflict",
          message: "実装のブランチが見つかりません。読み直してください。",
        });
      const diff = await runner.run(
        [
          "diff",
          "--no-ext-diff",
          "--no-color",
          `refs/heads/${baseBranch}...${head.stdout.trim()}`,
          "--",
        ],
        { cwd },
      );
      if (diff.exitCode !== 0)
        return err({
          code: "internal",
          message: "実装のブランチの差分を取得できませんでした。git の状態を確かめてください。",
        });
      return ok({
        branch,
        baseBranch,
        headSha: head.stdout.trim(),
        files: parsePrDiff(diff.stdout),
      });
    },
  };
}

export function createProjectGit(git: GitRunner): import("../domain/project-settings").ProjectGit {
  const read = async (cwd: string, ...args: string[]) => {
    const result = await git.run(args, { cwd });
    return result.exitCode === 0 ? result.stdout.replace(/\n$/, "") : null;
  };
  const symbolic = (cwd: string, ref: string) => read(cwd, "symbolic-ref", "--quiet", ref);
  const refResolves = async (cwd: string, ref: string) =>
    (await read(cwd, "show-ref", "--verify", "--quiet", ref)) !== null &&
    (await read(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`)) !== null;
  return {
    async locate(cwd) {
      const path = await read(cwd, ...worktreeRootArgs);
      if (!path)
        return err({
          code: "not_a_repository",
          message: `Git のリポジトリではありません: ${cwd}。リポジトリのパスを指定してください`,
        });
      const [gitDir, commonDir] = await Promise.all([
        read(path, "rev-parse", "--path-format=absolute", "--git-dir"),
        read(path, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      ]);
      if (!gitDir || !commonDir)
        return err({ code: "invalid_input", message: "Git の作業場所を確認できませんでした。" });
      if (gitDir === commonDir) return ok({ path, repositoryPath: path });
      const listing = await read(path, "worktree", "list", "--porcelain", "-z");
      const first = listing?.split("\0", 1)[0];
      if (!first?.startsWith("worktree "))
        return err({
          code: "invalid_input",
          message: "Git のリポジトリ本体を確認できませんでした。",
        });
      return ok({ path, repositoryPath: first.slice("worktree ".length) });
    },
    async defaultBranch(cwd, usesGithub) {
      const remoteRoot = "refs/remotes/origin/";
      if (usesGithub) {
        const remote = await symbolic(cwd, `${remoteRoot}HEAD`);
        if (remote?.startsWith(remoteRoot) && (await refResolves(cwd, remote)))
          return ok(remote.slice(remoteRoot.length));
      }
      const head = await symbolic(cwd, "HEAD");
      return head?.startsWith("refs/heads/")
        ? ok(head.slice("refs/heads/".length))
        : err({
            code: "invalid_input",
            message: "既定ブランチが見つかりません。リポジトリ本体でブランチを開いてください。",
          });
    },
    async hasBranch(cwd, branch, usesGithub) {
      if (branch === "HEAD") return false;
      return (
        (await refResolves(cwd, `refs/heads/${branch}`)) ||
        (usesGithub && (await refResolves(cwd, `refs/remotes/origin/${branch}`)))
      );
    },
    origin: (cwd) => read(cwd, "remote", "get-url", "origin"),
  };
}

export function createIgnoreCheck(git: GitRunner = createGitCli()): IgnorePort {
  return {
    async ignored(cwd, paths, signal) {
      const result = await git.run(["check-ignore", "-z", "--stdin"], {
        cwd,
        stdin: `${paths.join("\0")}\0`,
        signal,
      });
      if (result.exitCode > 1) return new Set();
      return new Set(result.stdout.split("\0").filter(Boolean));
    },
  };
}

export function createDesignGit(git: GitRunner) {
  return {
    async diff(cwd: string, base: string, head: string) {
      const result = await git.run(
        [
          "-c",
          "diff.suppressBlankEmpty=false",
          "diff",
          "--patch-with-raw",
          "-z",
          "--find-renames",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--no-relative",
          "--submodule=short",
          "--no-indent-heuristic",
          "--output-indicator-new=+",
          "--output-indicator-old=-",
          "--output-indicator-context= ",
          base,
          head,
          "--",
        ],
        { cwd },
      );
      return result.exitCode === 0 ? parseDesignDiff(result.stdout) : null;
    },
    async head(cwd: string, branch: string) {
      const result = await git.run(
        ["rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}^{commit}`],
        { cwd },
      );
      return result.exitCode === 0 ? result.stdout.trim() : null;
    },
  };
}

export function createClosingGitCli(
  git: GitRunner,
  deadline = () => AbortSignal.timeout(10_000),
): LifecycleDependencies["git"] {
  const timed = async <T extends object>(operation: (signal: AbortSignal) => Promise<T>) => {
    const signal = deadline();
    const timeoutError = "10 秒で取得を打ち切りました";
    let abort = () => {};
    const timeout = new Promise<never>((_, reject) => {
      abort = () => reject(new Error(timeoutError));
    });
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (signal.aborted) throw new Error(timeoutError);
      return { ok: true as const, ...(await Promise.race([operation(signal), timeout])) };
    } catch (error) {
      return {
        ok: false as const,
        error: error instanceof Error ? error.message : "取得できませんでした",
      };
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
  const output = (result: CommandResult) => {
    if (result.exitCode !== 0)
      throw new Error(result.stderr.trim().split(/\r?\n/)[0] || "コマンドを実行できませんでした");
    return result.stdout;
  };
  return async (cwd): Promise<ClosingGitSummary> => {
    const repo = await timed(async (signal) => {
      const result = await git.run(["rev-parse", "--is-inside-work-tree"], { cwd, signal });
      if (result.exitCode !== 0 && /not a git repository/i.test(result.stderr))
        return { git: false };
      return { git: output(result).trim() === "true" };
    });
    if (repo.ok && !repo.git) return { git: false, remaining: {} };
    if (!repo.ok) return { git: true, remaining: { uncommitted: repo, unpushed: repo } };
    const run = (signal: AbortSignal, args: string[]) => git.run(args, { cwd, signal });
    const [uncommitted, unpushed] = await Promise.all([
      timed(async (signal) => {
        const result = await run(signal, [
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
        ]);
        return limitClosingItems(parseUncommittedPaths(output(result)), 20);
      }),
      timed(async (signal): Promise<{ count: number; upstream: boolean } | { remote: false }> => {
        const remotes = await run(signal, ["remote"]);
        if (output(remotes).trim() === "") return { remote: false };
        const head = await run(signal, ["rev-parse", "--verify", "--quiet", "HEAD"]);
        if (head.exitCode === 1) return { count: 0, upstream: false };
        output(head);
        const upstream = await run(signal, ["rev-parse", "--verify", "--quiet", "@{u}"]);
        if (upstream.exitCode === 0) {
          const result = await run(signal, ["rev-list", "--count", "@{u}..HEAD"]);
          return { count: parseClosingCount(output(result)), upstream: true };
        }
        if (
          !/no upstream configured|HEAD does not point to a branch|upstream branch .* not stored/.test(
            upstream.stderr,
          ) &&
          upstream.exitCode !== 1
        )
          output(upstream);
        const result = await run(signal, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
        return { count: parseClosingCount(output(result)), upstream: false };
      }),
    ]);
    return {
      git: true,
      remaining: { uncommitted, ...("remote" in unpushed ? {} : { unpushed }) },
    };
  };
}
