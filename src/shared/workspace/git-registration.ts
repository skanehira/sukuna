import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function filesystemKey(value: { dev: bigint; ino: bigint; birthtimeNs: bigint }) {
  return [value.dev, value.ino, value.birthtimeNs].join("\0");
}

export function physicalFile(path: string): string | null {
  try {
    const row = lstatSync(path, { bigint: true });
    return row.isFile() ? filesystemKey(row) : null;
  } catch {
    return null;
  }
}

export function physicalDirectory(path: string): string | null {
  return directoryStat(path)?.key ?? null;
}

export function directoryBirthtime(path: string): number | null {
  return directoryStat(path)?.birthtime ?? null;
}

function birthtime(value: bigint) {
  return value > 0n ? Number(value / 1_000_000n) : null;
}

function directoryStat(path: string) {
  try {
    const row = lstatSync(path, { bigint: true });
    return row.isDirectory()
      ? {
          key: filesystemKey(row),
          birthtime: birthtime(row.birthtimeNs),
        }
      : null;
  } catch {
    return null;
  }
}

export function worktreeRegistration(gitDir: string, path: string) {
  try {
    const marker = join(gitDir, "gitdir");
    const target = readFileSync(marker, "utf8").trim();
    if (resolve(gitDir, target) !== join(path, ".git")) return null;
    const directory = directoryStat(gitDir);
    if (!directory) return null;
    const markerState = lstatSync(marker, { bigint: true });
    if (!markerState.isFile()) return null;
    const pointerBirthtime = birthtime(markerState.birthtimeNs);
    return {
      id: `${gitDir}${"\0"}${directory.key}`,
      pointer: `${markerState.ino}${"\0"}${markerState.birthtimeNs}`,
      birthtime:
        directory.birthtime === null || pointerBirthtime === null
          ? null
          : Math.max(directory.birthtime, pointerBirthtime),
    };
  } catch {
    return null;
  }
}

export function worktreeRegistrationBirthtime(commonDir: string, path: string): number | null {
  const worktrees = join(commonDir, "worktrees");
  const gitDir = worktreeGitDirectory(path);
  if (gitDir && dirname(gitDir) === worktrees)
    return worktreeRegistration(gitDir, path)?.birthtime ?? null;
  try {
    const matches = readdirSync(worktrees)
      .map((name) => worktreeRegistration(join(worktrees, name), path))
      .filter((registration) => registration !== null);
    return matches.length === 1 ? matches[0]!.birthtime : null;
  } catch {
    return null;
  }
}

export function worktreeGitDirectory(path: string): string | null {
  try {
    const marker = join(path, ".git");
    if (!lstatSync(marker).isFile()) return null;
    const value = readFileSync(marker, "utf8").trim();
    return value.startsWith("gitdir: ") ? resolve(dirname(marker), value.slice(8)) : null;
  } catch {
    return null;
  }
}

export function checkoutIdentity(path: string, linked: boolean): string | null {
  const directory = physicalDirectory(path);
  if (!directory || !linked) return directory;
  const gitDir = worktreeGitDirectory(path);
  const registration = gitDir && worktreeRegistration(gitDir, path);
  return registration ? JSON.stringify([directory, registration.id, registration.pointer]) : null;
}
