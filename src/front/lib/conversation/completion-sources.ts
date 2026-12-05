import type { CompletionItem } from "../../buffer/completion-window";

type Command = { name: string; description: string };

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byName = (a: Command, b: Command) =>
  byText(a.name.toLowerCase(), b.name.toLowerCase()) || byText(a.name, b.name);

const internalCommand = (name: string) => name.startsWith("__") || name === "workflow-launch-exec";

export function matchSkills(commands: readonly Command[], term: string): Command[] {
  const lower = term.toLowerCase();
  const matched = commands.filter(
    (command) => !internalCommand(command.name) && command.name.toLowerCase().includes(lower),
  );
  const starts = (command: Command) => command.name.toLowerCase().startsWith(lower);
  return [
    ...matched.filter(starts).toSorted(byName),
    ...matched.filter((command) => !starts(command)).toSorted(byName),
  ];
}

function containsInOrder(path: string, term: string): boolean {
  const wanted = Array.from(term);
  let at = 0;
  for (const character of path) if (character === wanted[at]) at += 1;
  return at >= wanted.length;
}

export function matchFiles(paths: readonly string[], term: string): string[] {
  if (term === "") return paths.toSorted(byText);
  const lower = term.toLowerCase();
  const group = (path: string) => {
    const lowered = path.toLowerCase();
    if (lowered.slice(lowered.lastIndexOf("/") + 1).startsWith(lower)) return 0;
    return lowered.includes(lower) ? 1 : 2;
  };
  return paths
    .filter((path) => containsInOrder(path.toLowerCase(), lower))
    .map((path) => ({ path, group: group(path) }))
    .toSorted(
      (a, b) => a.group - b.group || a.path.length - b.path.length || byText(a.path, b.path),
    )
    .map(({ path }) => path);
}

const pathStarts = ["/", "~/", "./", "../"];

export function splitPathTerm(term: string): { directory: string; prefix: string } | null {
  if (!pathStarts.some((start) => term.startsWith(start))) return null;
  const split = term.lastIndexOf("/") + 1;
  return { directory: term.slice(0, split), prefix: term.slice(split) };
}

export type DirectoryEntry = { name: string; directory: boolean };

export function matchDirectoryEntries(
  entries: readonly DirectoryEntry[],
  prefix: string,
): DirectoryEntry[] {
  const lower = prefix.toLowerCase();
  const shown = (name: string) => !name.startsWith(".") || prefix.startsWith(".");
  return entries
    .filter((entry) => entry.name.toLowerCase().startsWith(lower) && shown(entry.name))
    .toSorted(
      (a, b) => byText(a.name.toLowerCase(), b.name.toLowerCase()) || byText(a.name, b.name),
    );
}

export function directoryItem(directory: string, entry: DirectoryEntry): CompletionItem {
  const path = `${directory}${entry.name}${entry.directory ? "/" : ""}`;
  if (/\s/.test(path)) return { insert: `@"${path}"`, label: path, description: "" };
  return {
    insert: `@${path}`,
    label: path,
    description: "",
    ...(entry.directory ? { continues: true } : {}),
  };
}

export function skillItem(command: Command): CompletionItem {
  return {
    insert: `/${command.name}`,
    label: `/${command.name}`,
    description: command.description,
  };
}

export function fileItem(path: string): CompletionItem {
  return { insert: /\s/.test(path) ? `@"${path}"` : `@${path}`, label: path, description: "" };
}
