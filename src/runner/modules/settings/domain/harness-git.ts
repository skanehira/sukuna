import type { Result } from "neverthrow";

export type HarnessGitError = { message: string };

export interface HarnessGit {
  remoteUrl(repository: string): Promise<Result<string, HarnessGitError>>;
  cloneMirror(source: string, repository: string): Promise<Result<void, HarnessGitError>>;
  fetch(repository: string): Promise<Result<void, HarnessGitError>>;
  headBranch(repository: string): Promise<Result<string | null, HarnessGitError>>;
  branchCommit(repository: string, branch: string): Promise<Result<string, HarnessGitError>>;
  archive(
    repository: string,
    commit: string,
    destination: string,
  ): Promise<Result<void, HarnessGitError>>;
}
