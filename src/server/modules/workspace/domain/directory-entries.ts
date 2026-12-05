import { join, resolve, sep } from "node:path";
import { err, ok, type Result } from "neverthrow";
import type { DirectoryItem, WorkspaceError } from "./ports";

export type DirectoryQuery = { path: string; base: "root" | "home" | "cwd" };

const directoryEntryLimit = 5000;
const formError: WorkspaceError = {
  code: "invalid_input",
  message: "パスは /、~/、./、../ のどれかで始まり、/ で終わる形で指定してください。",
};
const lineError: WorkspaceError = {
  code: "invalid_input",
  message: "パスに改行と NUL は書けません。",
};
const starts = [
  ["/", "root"],
  ["~/", "home"],
  ["./", "cwd"],
  ["../", "cwd"],
] as const;

export function parseDirectoryPath(path: string): Result<DirectoryQuery, WorkspaceError> {
  if (/[\0\n\r]/.test(path)) return err(lineError);
  const start = starts.find(([prefix]) => path.startsWith(prefix));
  if (!start || !path.endsWith("/")) return err(formError);
  return ok({ path, base: start[1] });
}

export function resolveDirectoryQuery(
  query: DirectoryQuery,
  places: { home: string; cwd: string },
): string {
  if (query.base === "home") return join(places.home, query.path.slice(2));
  if (query.base === "cwd") return resolve(places.cwd, query.path);
  return query.path;
}

export function containsPath(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

const byName = (a: DirectoryItem, b: DirectoryItem) => {
  const [left, right] = [a.name.toLowerCase(), b.name.toLowerCase()];
  if (left !== right) return left < right ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

export function orderDirectoryEntries(entries: readonly DirectoryItem[]): {
  entries: DirectoryItem[];
  truncated: boolean;
} {
  return {
    entries: entries.toSorted(byName).slice(0, directoryEntryLimit),
    truncated: entries.length > directoryEntryLimit,
  };
}
