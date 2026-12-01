import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export type SourceScan = string;

export type WatchState = { previous: SourceScan; applied: SourceScan };

export function nextWatchState(
  state: WatchState | undefined,
  scan: SourceScan | undefined,
): { restart: boolean; state: WatchState | undefined } {
  if (scan === undefined) return { restart: false, state };
  if (state === undefined) return { restart: false, state: { previous: scan, applied: scan } };
  if (scan === state.previous && scan !== state.applied) {
    return { restart: true, state: { previous: scan, applied: scan } };
  }
  return { restart: false, state: { previous: scan, applied: state.applied } };
}

const sourceFile = /\.(?:[cm]?[jt]sx?|json|sql)$/;

export function scanSources(directories: readonly string[]): SourceScan | undefined {
  const files: string[] = [];
  try {
    for (const directory of directories) {
      for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !sourceFile.test(entry.name)) continue;
        const path = join(entry.parentPath, entry.name);
        const { ino, mtimeMs, size } = statSync(path);
        files.push(`${path}\0${ino}\0${mtimeMs}\0${size}`);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return files.join("\n");
}
