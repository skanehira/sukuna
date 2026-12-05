import { homedir } from "node:os";
import type { OpenedDatabase } from "../../../../shared/db/open";
import type { SearchClockPort, WorkspaceDependencies } from "../domain/ports";
import {
  nodeDirectories,
  nodeWait,
  readDirectoryItems,
  withinReadLimit,
  type ReadWait,
} from "./directory-reader";
import { createFileSystem } from "./fs";
import { createGitCli, createIgnoreCheck, type GitRunner } from "./git-cli";
import { createWorkspaceRepository } from "./repository";
import { createRg } from "./rg";

export function createWorkspaceDependencies(
  database: () => OpenedDatabase["db"],
  clock?: SearchClockPort,
  options: { home?: string; wait?: ReadWait; git?: GitRunner } = {},
): WorkspaceDependencies {
  const wait = options.wait ?? nodeWait;
  return {
    fs: createFileSystem(),
    repository: createWorkspaceRepository(database),
    search: createRg(clock),
    directories: {
      home: options.home ?? homedir(),
      read: (path) => readDirectoryItems(nodeDirectories, path),
      withinLimit: (work, timedOut) => withinReadLimit(wait, work, timedOut),
    },
    ignore: createIgnoreCheck(options.git ?? createGitCli()),
  };
}
