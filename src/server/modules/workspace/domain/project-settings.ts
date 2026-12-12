import type { Workspace, WorkspaceTarget } from "../../../../shared/api/workspaces";
import type { Provider } from "../../../../shared/provider";
import type { Result } from "neverthrow";
import type { ProjectPatch, ProjectSettings } from "../../../../shared/api/project";
import type { DirectoryListing } from "./path-candidates";

export type ProjectError = {
  code:
    | "invalid_input"
    | "not_a_repository"
    | "conflict"
    | "not_found"
    | "internal"
    | "runner_unavailable";
  message: string;
};
export const projectNotFound: ProjectError = {
  code: "not_found",
  message: "プロジェクトが見つかりません。",
};
export const projectPathTaken: ProjectError = {
  code: "conflict",
  message: "このパスはすでに登録されています。",
};
export const projectNameTaken: ProjectError = {
  code: "conflict",
  message: "この名前のプロジェクトがすでにあります。",
};
export const invalidProjectName: ProjectError = {
  code: "invalid_input",
  message: "名前は空白と / を含まない 1〜40 字で指定してください。",
};

export function validProjectName(name: string): boolean {
  const length = Array.from(name).length;
  return length >= 1 && length <= 40 && !/[\s/\p{Cc}]/u.test(name);
}

export type ProjectRecord = Omit<ProjectSettings, "stopTargetCount" | "globalFlowPaused"> & {
  workspaceId: string;
  removedAt: number | null;
};
export type ProjectIdentity = Pick<
  ProjectRecord,
  "id" | "name" | "path" | "usesGithub" | "defaultBranch"
>;
export type ProjectGit = {
  locate(cwd: string): Promise<Result<{ path: string; repositoryPath: string }, ProjectError>>;
  defaultBranch(cwd: string, usesGithub: boolean): Promise<Result<string, ProjectError>>;
  hasBranch(cwd: string, branch: string, usesGithub: boolean): Promise<boolean>;
  origin(cwd: string): Promise<string | null>;
};
export type ProjectRepository = {
  find(id: string): ProjectRecord | undefined;
  findPath(path: string): ProjectRecord | undefined;
  nameTaken(name: string, exceptId?: string): boolean;
  create(project: ProjectIdentity & { workspaceId: string }): void;
  update(
    id: string,
    patch: ProjectPatch & { workspaceId?: string; removedAt?: number | null },
  ): ProjectRecord;
  settings(project: ProjectRecord): ProjectSettings;
};
export type WorkspaceRepository = {
  list(): Workspace[];
  exists(id: string): boolean;
  create(id: string, name: string, createdAt: number): boolean;
  contains(workspaceId: string, target: WorkspaceTarget): boolean;
};
export type ProjectDependencies = {
  workspaces: WorkspaceRepository;
  workspaceCreated(): void;
  repository: ProjectRepository;
  transaction<T>(operation: () => T): T;
  resolvePath(input: string): Promise<Result<string, ProjectError>>;
  readDirectory(directory: string): Promise<DirectoryListing>;
  git: ProjectGit;
  github: {
    inspect(origin: string | null, cwd: string): Promise<{ available: boolean; reason?: string }>;
  };
  now(): number;
  id(): string;
  stop(projectId: string): Promise<Result<string[], ProjectError>>;
  reserve(projectId: string): Result<{ release(): void }, ProjectError>;
  changed(projectId: string, membershipChanged?: boolean): Promise<void>;
  verifyProviderSupport(): Promise<Result<void, ProjectError>>;
  models(provider: Provider): Promise<Response>;
  notifications?: {
    dismissProject(id: string, at: number): void;
    restoreProject(id: string): void;
  };
};
