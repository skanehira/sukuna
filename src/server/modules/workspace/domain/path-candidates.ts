import { err, ok, type Result } from "neverthrow";
import type { PathCandidates } from "../../../../shared/api/project";
import { orderDirectoryEntries } from "./directory-entries";
import type { ProjectError } from "./project-settings";

export type DirectoryEntry = { name: string; repository: boolean };
export type DirectoryListing =
  | { kind: "listed"; entries: DirectoryEntry[]; repository: boolean }
  | { kind: "missing" }
  | { kind: "unreadable" };

const pathFormError: ProjectError = {
  code: "invalid_input",
  message: "パスは / または ~/ で始まり、/ で終わる形で指定してください。",
};
const pathLineError: ProjectError = {
  code: "invalid_input",
  message: "パスに改行と NUL は書けません。",
};

export function parsePathDirectory(directory: string): Result<string, ProjectError> {
  if (/[\0\n\r]/.test(directory)) return err(pathLineError);
  const rooted = directory.startsWith("/") || directory.startsWith("~/");
  if (!rooted || !directory.endsWith("/")) return err(pathFormError);
  return ok(directory);
}

export function pathCandidates(listing: DirectoryListing): PathCandidates {
  if (listing.kind !== "listed")
    return { entries: [], truncated: false, status: listing.kind, repository: false };
  return {
    ...orderDirectoryEntries(listing.entries),
    status: "listed",
    repository: listing.repository,
  };
}
