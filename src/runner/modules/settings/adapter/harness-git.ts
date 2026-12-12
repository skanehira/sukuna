import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { err, ok, type Result } from "neverthrow";
import { runCommand, type CommandResult } from "../../../../shared/command";
import type { HarnessGit, HarnessGitError } from "../domain/harness-git";

import { harnessTimeoutMs } from "../../../../shared/settings/harness";

const gitEnv = { GIT_TERMINAL_PROMPT: "0" };

function firstLine(result: Pick<CommandResult, "stdout" | "stderr">, fallback: string): string {
  const text = result.stderr.trim() || result.stdout.trim();
  return text.split(/\r?\n/)[0] || fallback;
}

function checked(result: CommandResult, fallback: string): Result<string, HarnessGitError> {
  return result.exitCode === 0 ? ok(result.stdout) : err({ message: firstLine(result, fallback) });
}

function extractArchive(
  repository: string,
  commit: string,
  destination: string,
  signal: AbortSignal,
): Promise<Result<void, HarnessGitError>> {
  return new Promise((resolve) => {
    const env = { ...process.env, ...gitEnv };
    const archive = spawn("git", ["archive", "--format=tar", commit], {
      cwd: repository,
      env,
      signal,
    });
    const tar = spawn("tar", ["-x", "-f", "-", "-C", destination], { signal });
    let archiveError = "";
    let tarError = "";
    let pending = 2;
    let archiveCode: number | null = null;
    let tarCode: number | null = null;
    const settle = () => {
      if (--pending > 0) return;
      if (archiveCode !== 0)
        resolve(
          err({
            message: firstLine({ stdout: "", stderr: archiveError }, "git archive に失敗しました"),
          }),
        );
      else if (tarCode !== 0)
        resolve(
          err({ message: firstLine({ stdout: "", stderr: tarError }, "tar に失敗しました") }),
        );
      else resolve(ok(undefined));
    };
    archive.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      archiveError += chunk;
    });
    tar.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      tarError += chunk;
    });
    archive.on("error", (error) => {
      archiveError ||= error.message;
    });
    tar.on("error", (error) => {
      tarError ||= error.message;
    });
    tar.stdin.on("error", () => {});
    archive.stdout.pipe(tar.stdin);
    archive.on("close", (code) => {
      archiveCode = code;
      settle();
    });
    tar.on("close", (code) => {
      tarCode = code;
      settle();
    });
  });
}

export function createHarnessGit(
  stop: AbortSignal = new AbortController().signal,
  timeoutMs = harnessTimeoutMs,
): HarnessGit {
  const signal = () => AbortSignal.any([stop, AbortSignal.timeout(timeoutMs)]);
  const run = (cwd: string, args: string[]) =>
    runCommand("git", args, { cwd, env: gitEnv, signal: signal() });
  return {
    async remoteUrl(repository) {
      const result = await run(repository, ["config", "--get", "remote.origin.url"]);
      return checked(result, "取得元を読めませんでした").map((url) => url.trim());
    },
    async cloneMirror(source, repository) {
      mkdirSync(dirname(repository), { recursive: true });
      const result = await run(dirname(repository), ["clone", "--mirror", source, repository]);
      return checked(result, "clone に失敗しました").map(() => undefined);
    },
    async fetch(repository) {
      const result = await run(repository, ["fetch", "--prune", "origin"]);
      return checked(result, "fetch に失敗しました").map(() => undefined);
    },
    async headBranch(repository) {
      const result = await run(repository, ["ls-remote", "--symref", "origin", "HEAD"]);
      return checked(result, "取得元の HEAD を読めませんでした").map((output) => {
        const match = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(output);
        return match ? match[1]! : null;
      });
    },
    async branchCommit(repository, branch) {
      const result = await run(repository, ["rev-parse", `refs/heads/${branch}^{commit}`]);
      return checked(result, "ブランチの先頭を読めませんでした").map((output) => output.trim());
    },
    async archive(repository, commit, destination) {
      mkdirSync(destination, { recursive: true });
      return extractArchive(repository, commit, destination, signal());
    },
  };
}
