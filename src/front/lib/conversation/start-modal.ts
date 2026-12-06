export function projectCandidates(names: readonly string[], text: string): string[] {
  const query = text.toLowerCase();
  const rank = (name: string) => {
    const lower = name.toLowerCase();
    return lower === query ? 0 : lower.startsWith(query) ? 1 : 2;
  };
  return names
    .filter((name) => name.toLowerCase().includes(query))
    .sort((a, b) => rank(a) - rank(b));
}

export type StartProject = { id: string; name: string };

export function decidedProject({
  initial,
  edited,
  text,
  projects,
}: {
  initial: StartProject | null;
  edited: boolean;
  text: string;
  projects: readonly StartProject[];
}): StartProject | null {
  if (!edited) return initial;
  return projects.find((project) => project.name === text) ?? null;
}

export function stepCandidate(index: number, count: number, step: 1 | -1): number {
  return (index + step + count) % count;
}
