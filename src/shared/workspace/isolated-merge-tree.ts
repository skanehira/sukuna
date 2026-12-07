import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import type { CommandOptions, CommandResult } from "../command";

type GitRunner = { run(args: string[], opts: CommandOptions): Promise<CommandResult> };

export function gitMessage(result: CommandResult) {
  const lines = (result.stderr || result.stdout).trim().split(/\r?\n/).filter(Boolean);
  return (
    lines.find((line) => /^(?:fatal|error):/i.test(line)) ??
    lines[0] ??
    "git を実行できませんでした"
  );
}

export async function isolatedMergeTree(
  git: GitRunner,
  cwd: string,
  ours: string,
  base: string | null,
  theirs: string,
  store: "repository" | "temporary",
) {
  const checked = async (cwd: string, args: string[]) => {
    const result = await git.run(args, { cwd });
    return result.exitCode === 0 ? ok(result.stdout.trim()) : err({ message: gitMessage(result) });
  };
  const objectFormat = await checked(cwd, ["rev-parse", "--show-object-format"]);
  if (objectFormat.isErr()) return err(objectFormat.error);
  const objects = await checked(cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "objects",
  ]);
  if (objects.isErr()) return err(objects.error);
  const temporary = await mkdtemp(join(tmpdir(), "sukuna-design-merge-"));
  let merge: CommandResult;
  try {
    const env = {
      GIT_DIR: temporary,
      GIT_COMMON_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_PARAMETERS: undefined,
      GIT_ATTR_NOSYSTEM: "1",
      GIT_OBJECT_DIRECTORY: undefined,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
    };
    const initialized = await git.run(
      ["init", "--bare", "--quiet", "--template=", `--object-format=${objectFormat.value}`],
      { cwd: temporary, env },
    );
    if (initialized.exitCode !== 0) return err({ message: gitMessage(initialized) });
    await mkdir(join(temporary, "info"), { recursive: true });
    await writeFile(join(temporary, "info", "attributes"), "* merge=text\n");
    merge = await git.run(
      [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "-z",
        ...(base === null ? [] : [`--merge-base=${base}`]),
        ours,
        theirs,
      ],
      {
        cwd: temporary,
        env:
          store === "repository"
            ? { ...env, GIT_OBJECT_DIRECTORY: objects.value }
            : { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects.value) },
      },
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return ok(merge);
}
