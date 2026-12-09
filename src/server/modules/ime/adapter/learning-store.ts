import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const learningFileNames = [
  "last-record1_default.utf8",
  "last-record2_default.utf8",
  "private_words_default",
] as const;
export type LearningFileName = (typeof learningFileNames)[number];
export type LearningFile = { name: LearningFileName; content: Buffer };

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function createLearningStore(dir: string) {
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  };
  return {
    read: () =>
      exclusive(async (): Promise<LearningFile[]> => {
        const files: LearningFile[] = [];
        for (const name of learningFileNames) {
          try {
            files.push({ name, content: await readFile(join(dir, name)) });
          } catch (error) {
            if (!isMissing(error)) throw error;
          }
        }
        return files;
      }),
    write: (files: readonly LearningFile[]) =>
      exclusive(async (): Promise<void> => {
        await mkdir(dir, { recursive: true });
        for (const name of learningFileNames) {
          const file = files.find((candidate) => candidate.name === name);
          const path = join(dir, name);
          if (!file) {
            await rm(path, { force: true });
            continue;
          }
          const temporary = `${path}.tmp`;
          await writeFile(temporary, file.content);
          await rename(temporary, path);
        }
      }),
  };
}
