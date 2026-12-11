import type { Result } from "neverthrow";

export function defaultWorktreeName(
  date: Date,
  worktreeNames: string[],
  branches: string[],
): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const base = `chat-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
  const occupied = new Set([...worktreeNames, ...branches]);
  let name = base;
  for (let k = 2; occupied.has(name); k += 1) name = `${base}-${k}`;
  return name;
}

export async function defaultWorktreeStart(
  project: { path: string; defaultBranch: string; usesGithub: boolean },
  fetch: (path: string, branch: string) => Promise<Result<void, unknown>>,
) {
  if (project.usesGithub && (await fetch(project.path, project.defaultBranch)).isOk())
    return { start: `refs/remotes/origin/${project.defaultBranch}`, notice: null };
  return {
    start: `refs/heads/${project.defaultBranch}`,
    notice: project.usesGithub
      ? "GitHub から取得できなかったので、手元の既定ブランチから作りました"
      : null,
  };
}
