import { z } from "zod";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import { ulid } from "ulid";
import type { OpenedDatabase } from "../../../../shared/db/open";
import { createGhRunner, type GhRunner } from "../../../../shared/gh/gh-runner";
import { projectStopResponseSchema, providerModelsPath } from "../../../../shared/ipc";
import { reserveProjectActivity } from "../../../../shared/project/sqlite-project-run-activity";
import { providerModelsSchema } from "../../../../shared/provider";
import { runnerUnavailable, type RunnerLink } from "../../../runner-link";
import { createProjectGithub } from "../../issue/adapter/gh-cli";
import type { DirectoryEntry, DirectoryListing } from "../domain/path-candidates";
import type { ProjectDependencies } from "../domain/project-settings";
import { createGitCli, createProjectGit } from "./git-cli";
import type { ProjectGit } from "../domain/project-settings";
import { createWorkspaceRepository } from "./workspace-repository";
import { createProjectRepository } from "./project-repository";
import {
  expandHome,
  isDirectoryAt,
  nodeDirectories,
  nodeWait,
  readDirectoryItems,
  withinReadLimit,
  type DirectoryReader,
  type ReadWait,
} from "./directory-reader";

const updateRunnerMessage = "ランナーを更新してから、プロバイダーを Codex に変更してください。";
const runnerError = z.object({
  error: z.object({ code: z.literal("runner_unavailable"), message: z.string() }),
});

async function listDirectories(reader: DirectoryReader, path: string): Promise<DirectoryListing> {
  const listing = await readDirectoryItems(reader, path);
  if (listing.kind !== "listed") return listing;
  const [repository, entries] = await Promise.all([
    isDirectoryAt(reader, join(path, ".git")),
    Promise.all(
      listing.entries
        .filter((entry) => entry.directory)
        .map(async ({ name }): Promise<DirectoryEntry> => ({
          name,
          repository: await isDirectoryAt(reader, join(path, name, ".git")),
        })),
    ),
  ]);
  return { kind: "listed", entries, repository };
}

type Options = {
  runner(): Pick<RunnerLink, "forward">;
  changed(projectId: string, membershipChanged?: boolean): void;
  workspaceCreated?(): void;
  terminals?: Parameters<typeof createWorkspaceRepository>[1];
  notifications?: ProjectDependencies["notifications"];
  git?: ProjectGit;
  gh?: GhRunner;
  home?: string;
  directories?: DirectoryReader;
  wait?: ReadWait;
  now?: () => number;
  id?: () => string;
};
export function createProjectDependencies(
  database: () => OpenedDatabase,
  options: Options,
): ProjectDependencies {
  const home = options.home ?? homedir();
  const directories = options.directories ?? nodeDirectories;
  const wait = options.wait ?? nodeWait;
  return {
    repository: createProjectRepository(database),
    workspaces: createWorkspaceRepository(database, options.terminals),
    workspaceCreated: () => options.workspaceCreated?.(),
    transaction: (operation) => database().sqlite.transaction(operation).immediate(),
    resolvePath: async (input) => {
      if (
        !(input.startsWith("/") || input === "~" || input.startsWith("~/")) ||
        input.includes("\0")
      )
        return err({
          code: "invalid_input",
          message: "パスは / または ~/ で始まる形で指定してください。",
        });
      const path = expandHome(home, input);
      try {
        return ok(await realpath(path));
      } catch {
        return err({ code: "invalid_input", message: `パスがありません: ${path}` });
      }
    },
    readDirectory: (directory) =>
      withinReadLimit(wait, () => listDirectories(directories, expandHome(home, directory)), {
        kind: "unreadable",
      }),
    git: options.git ?? createProjectGit(createGitCli()),
    github: createProjectGithub(options.gh ?? createGhRunner(process.env.SUKUNA_GH ?? null)),
    id: options.id ?? ulid,
    now: options.now ?? (() => Date.now()),
    reserve: (id) => reserveProjectActivity(database().directories.state, id, "remove"),
    async stop(id) {
      const response = await options
        .runner()
        .forward("POST", `/flow/projects/${encodeURIComponent(id)}/stop`);
      if (response.status === 503) return err(runnerUnavailable);
      const parsed = projectStopResponseSchema.safeParse(
        await response.json().catch(() => undefined),
      );
      return response.ok && parsed.success
        ? ok(parsed.data.stopped_conversation_ids)
        : err({
            code: "internal",
            message: "プロジェクトの会話を停止できませんでした。もう一度操作してください。",
          });
    },
    notifications: options.notifications,
    models: (provider) => options.runner().forward("GET", providerModelsPath(provider)),
    async verifyProviderSupport() {
      const response = await options
        .runner()
        .forward("GET", providerModelsPath("claude"), undefined, {
          missingRouteMessage: updateRunnerMessage,
        });
      const body: unknown = await response.json().catch(() => undefined);
      if (response.ok && providerModelsSchema.safeParse(body).success) return ok(undefined);
      if (response.status === 503)
        return err(runnerError.safeParse(body).data?.error ?? runnerUnavailable);
      return err({ code: "runner_unavailable", message: updateRunnerMessage });
    },
    async changed(id, membershipChanged) {
      options.changed(id, membershipChanged);
      await options
        .runner()
        .forward("POST", "/flow/notify", { project_id: id })
        .catch(() => {});
    },
  };
}
