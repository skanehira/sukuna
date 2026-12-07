import type { Result } from "neverthrow";
import type { z } from "zod";
import type { diffSchema } from "../../../../shared/events";
import type { ContentMatch } from "../../../../shared/files";

export type WorkspaceError = {
  code: "invalid_input" | "not_found" | "conflict" | "internal";
  message: string;
};
export type FileInfo = { size: number; directory: boolean; file: boolean; modified: number };
export interface FileSystemPort {
  readonly home: string;
  realpath(path: string): Promise<Result<string, WorkspaceError>>;
  lstat(path: string): Promise<Result<{ symbolicLink: boolean }, WorkspaceError>>;
  readlink(path: string): Promise<Result<string, WorkspaceError>>;
  stat(path: string): Promise<Result<FileInfo, WorkspaceError>>;
  read(path: string): Promise<Result<Uint8Array, WorkspaceError>>;
}
export interface SearchPort {
  files(cwd: string): Promise<Result<string[], WorkspaceError>>;
  content(
    cwd: string,
    query: string,
  ): Promise<
    Result<{ matches: ContentMatch[]; truncated: boolean; timedOut: boolean }, WorkspaceError>
  >;
}
export interface WorkspaceRepositoryPort {
  conversation(id: string): Result<{ cwd: string } | undefined, WorkspaceError>;
  project(id: string): Result<{ path: string } | undefined, WorkspaceError>;
  diffs(id: string): Result<DiffRecord[], WorkspaceError>;
}
export type DiffRecord = { seq: number; createdAt: number; payload: z.infer<typeof diffSchema> };
export interface SearchClockPort {
  schedule(callback: () => void, milliseconds: number): () => void;
}
export type DirectoryItem = { name: string; directory: boolean };
export type DirectoryRead =
  | { kind: "listed"; entries: DirectoryItem[] }
  | { kind: "missing" }
  | { kind: "unreadable" };
export interface DirectoryPort {
  readonly home: string;
  read(path: string): Promise<DirectoryRead>;
  withinLimit<T>(work: (signal: AbortSignal) => Promise<T>, timedOut: T): Promise<T>;
}
export interface IgnorePort {
  ignored(cwd: string, paths: string[], signal: AbortSignal): Promise<Set<string>>;
}
export type WorkspaceDependencies = {
  fs: FileSystemPort;
  search: SearchPort;
  repository: WorkspaceRepositoryPort;
  directories: DirectoryPort;
  ignore: IgnorePort;
};
