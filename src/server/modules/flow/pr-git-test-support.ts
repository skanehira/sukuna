import gitDiffs from "./pr-git-diffs.json";
export const gitNames = [
  "regular.txt",
  "a\tb.txt",
  "a\nb.txt",
  "a\rb.txt",
  "a\u0007b.txt",
  "a\u0008b.txt",
  "a\u000bb.txt",
  "a\u000cb.txt",
  "引用.txt",
  'a"b.txt',
  "a\\b.txt",
];
export const gitPathCases = (["modified", "added", "renamed", "deleted"] as const).flatMap(
  (operation) => gitNames.map((name, index) => ({ operation, name, index })),
);
export function createGitPathFixtures() {
  const repos = new Map<
    string,
    { diff: string; files: { path: string; additions: number; deletions: number }[] }
  >();
  for (const operation of ["modified", "added", "renamed", "deleted"] as const)
    repos.set(operation, {
      diff: gitDiffs[operation],
      files: gitNames.map((name) => ({
        path: operation === "renamed" ? "renamed-" + name : name,
        additions: operation === "deleted" ? 0 : 1,
        deletions: operation === "deleted" ? 3 : operation === "modified" ? 1 : 0,
      })),
    });
  return { repos };
}
export function expectedGitFile(operation: string, name: string, i: number) {
  return {
    path: operation === "renamed" ? "renamed-" + name : name,
    status: operation,
    binary: false,
    additions: operation === "deleted" ? 0 : 1,
    deletions: operation === "deleted" ? 3 : operation === "modified" ? 1 : 0,
    hunks: [
      operation === "added"
        ? { oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [`+added-${i}`] }
        : operation === "deleted"
          ? {
              oldStart: 1,
              oldLines: 3,
              newStart: 0,
              newLines: 0,
              lines: [`-first-${i}`, `-second-${i}`, `-third-${i}`],
            }
          : operation === "renamed"
            ? {
                oldStart: 1,
                oldLines: 3,
                newStart: 1,
                newLines: 4,
                lines: [` first-${i}`, ` second-${i}`, ` third-${i}`, `+added-${i}`],
              }
            : {
                oldStart: 1,
                oldLines: 3,
                newStart: 1,
                newLines: 3,
                lines: [` first-${i}`, `-second-${i}`, `+changed-${i}`, ` third-${i}`],
              },
    ],
  };
}
