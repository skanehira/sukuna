import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DirectoryItem, DirectoryRead } from "../domain/ports";

export type DirectoryReader = {
  readdir(path: string): Promise<Dirent[]>;
  stat(path: string): Promise<{ isDirectory(): boolean }>;
};
export type ReadWait = (ms: number, signal: AbortSignal) => Promise<void>;

export const nodeDirectories: DirectoryReader = {
  readdir: (path) => readdir(path, { withFileTypes: true }),
  stat,
};
export const nodeWait: ReadWait = (ms, signal) => delay(ms, undefined, { signal });
const directoryReadLimitMs = 3000;

export function expandHome(home: string, input: string): string {
  return input === "~" ? home : input.startsWith("~/") ? join(home, input.slice(2)) : input;
}

export function isDirectoryAt(reader: DirectoryReader, path: string): Promise<boolean> {
  return reader.stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );
}

export async function readDirectoryItems(
  reader: DirectoryReader,
  path: string,
  accept: (name: string) => boolean = () => true,
): Promise<DirectoryRead> {
  let dirents: Dirent[];
  try {
    dirents = await reader.readdir(path);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "unreadable" };
  }
  const entries = await Promise.all(
    dirents
      .filter((dirent) => accept(dirent.name))
      .map(async (dirent): Promise<DirectoryItem> => ({
        name: dirent.name,
        directory:
          dirent.isDirectory() ||
          (dirent.isSymbolicLink() && (await isDirectoryAt(reader, join(path, dirent.name)))),
      })),
  );
  return { kind: "listed", entries };
}

export async function withinReadLimit<T>(
  wait: ReadWait,
  work: (signal: AbortSignal) => Promise<T>,
  timedOut: T,
): Promise<T> {
  const abort = new AbortController();
  const expired = wait(directoryReadLimitMs, abort.signal).then(
    () => timedOut,
    () => timedOut,
  );
  try {
    return await Promise.race([work(abort.signal), expired]);
  } finally {
    abort.abort();
  }
}
