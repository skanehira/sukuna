import { createWorktreeActivity } from "../../../../shared/workspace/sqlite-worktree-activity";
import { err, Result } from "neverthrow";
import { homedir } from "node:os";
import { ulid } from "ulid";
import type { OpenedDatabase } from "../../../../shared/db/open";
import { createGhRunner, type GhRunner } from "../../../../shared/gh/gh-runner";
import type {
  WorktreeDependencies,
  WorktreeError,
  WorktreeGitPort,
} from "../domain/worktree-ports";
import type { TerminalSessionsPort } from "../domain/terminal-ports";
import { createGitCli, createWorktreeGit } from "./git-cli";
import { createWorktreeRemovalStorage } from "./worktree-removal-storage";
import { createWorktreeRepository } from "./worktree-repository";
import { createTerminalLocation } from "./terminal-location";

export function createWorktreeDependencies(
  database: () => OpenedDatabase,
  options: {
    git?: WorktreeGitPort;
    gh?: GhRunner;
    now?: () => number;
    id?: () => string;
    terminals?: TerminalSessionsPort;
    home?: string;
    inboxChanged: (projectIds: string[]) => void;
  },
): WorktreeDependencies {
  const git =
    options.git ??
    createWorktreeGit(createGitCli(), options.gh ?? createGhRunner(process.env.SUKUNA_GH ?? null));
  const activity: WorktreeDependencies["activity"] = {
    acquire: (ids) => createWorktreeActivity(database().directories.state).acquire(ids),
  };
  return {
    activity,
    unitOfWork: {
      run(operation) {
        let failure: WorktreeError | undefined;
        const result = Result.fromThrowable(
          () =>
            database().db.transaction((tx) => {
              const result = operation(createWorktreeRepository(() => tx));
              if (result.isErr()) {
                failure = result.error;
                tx.rollback();
              }
              return result;
            }),
          (): WorktreeError =>
            failure ?? { code: "internal", message: "worktree の記録を読み書きできませんでした" },
        )();
        return result.isErr() ? err(result.error) : result.value;
      },
    },
    removals: createWorktreeRemovalStorage(git),
    repository: createWorktreeRepository(() => database().db),
    git,
    now: options.now ?? (() => Date.now()),
    id: options.id ?? ulid,
    inboxChanged: options.inboxChanged,
    ...(options.terminals && {
      terminals: {
        location: createTerminalLocation(() => database().db, options.home ?? homedir()),
        sessions: options.terminals,
        activity,
      },
    }),
  };
}
