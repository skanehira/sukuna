import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { err, ok, ResultAsync } from "neverthrow";
import { z } from "zod";
import type {
  WorktreeError,
  WorktreeGitPort,
  WorktreeRemovalStoragePort,
} from "../domain/worktree-ports";
import { worktreeRegistration } from "../../../../shared/workspace/git-registration";

const planSchema = z.object({
  worktreeRemoved: z.boolean(),
  identity: z.string().nullable(),
});
const failure = (): WorktreeError => ({
  code: "internal",
  message: "worktree の削除の記録を読み書きできませんでした",
});
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

export function createWorktreeRemovalStorage(
  git: Pick<WorktreeGitPort, "commonDir">,
): WorktreeRemovalStoragePort {
  const location = async (cwd: string, id: string) => {
    const result = await git.commonDir(cwd);
    return result.isOk()
      ? ok(join(result.value, "sukuna-worktree-removals", `${encodeURIComponent(id)}.json`))
      : err(failure());
  };
  return {
    async load(project, id) {
      const file = await location(project.path, id);
      if (file.isErr()) return err(file.error);
      const contents = await ResultAsync.fromPromise(readFile(file.value, "utf8"), (error) =>
        missing(error) ? null : failure(),
      );
      if (contents.isErr()) return contents.error === null ? ok(null) : err(contents.error);
      const parsed = await ResultAsync.fromPromise(
        Promise.resolve().then((): unknown => JSON.parse(contents.value)),
        failure,
      );
      if (parsed.isErr()) return err(parsed.error);
      const plan = planSchema.safeParse(parsed.value);
      return plan.success ? ok(plan.data) : err(failure());
    },
    async save(project, id, plan) {
      const file = await location(project.path, id);
      if (file.isErr()) return err(file.error);
      return ResultAsync.fromPromise(
        (async () => {
          await mkdir(dirname(file.value), { recursive: true });
          await writeFile(`${file.value}.tmp`, JSON.stringify(plan));
          await rename(`${file.value}.tmp`, file.value);
        })(),
        failure,
      );
    },
    async clear(project, id) {
      const file = await location(project.path, id);
      return file.isErr()
        ? err(file.error)
        : ResultAsync.fromPromise(rm(file.value, { force: true }), failure);
    },
    async identity(project, path) {
      const result = await git.commonDir(project.path);
      if (result.isErr()) return err(failure());
      const registrations = join(result.value, "worktrees");
      return ResultAsync.fromPromise(
        (async () => {
          const names = await readdir(registrations).catch((error: unknown) => {
            if (missing(error)) return [];
            throw error;
          });
          for (const name of names) {
            const registration = worktreeRegistration(join(registrations, name), path);
            if (registration) return `${registration.id}\0${registration.pointer}`;
          }
          return null;
        })(),
        failure,
      );
    },
  };
}
