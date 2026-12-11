import { mkdir, open, rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import { filesystemKey, physicalDirectory } from "./git-registration";

export async function reserveWorktreeDirectory(path: string): Promise<string | null> {
  await mkdir(dirname(path), { recursive: true });
  if (
    !(await mkdir(path).then(
      () => true,
      () => false,
    ))
  )
    return null;
  return physicalDirectory(path);
}

export async function withWorktreeDirectory<T>(
  path: string,
  expected: string,
  action: () => Promise<T>,
): Promise<T | null> {
  const pinned = await open(path, "r").catch(() => null);
  if (!pinned) return null;
  try {
    const stat = await pinned.stat({ bigint: true });
    if (
      !stat.isDirectory() ||
      filesystemKey(stat) !== expected ||
      physicalDirectory(path) !== expected
    )
      return null;
    return await action();
  } finally {
    await pinned.close();
  }
}

export async function removeEmptyOwnedWorktreeDirectory(path: string, expected: string) {
  if (physicalDirectory(path) === expected) await rmdir(path).catch(() => {});
}
