import type { Answers } from "../../shared/events";

export type UnsentAnswers = { questionSeq: number; answers: Answers; editedAt: number };
export type UnsentEntry = {
  text: string;
  reason: string | null;
  editedAt: number;
  images: boolean;
  answers: UnsentAnswers | null;
};
export type UnsentStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
export type UnsentStore = ReturnType<typeof createUnsentStore>;

const prefix = "sukuna:unsent:";
const keepMs = 7 * 24 * 60 * 60 * 1000;

function parseAnswers(value: unknown): UnsentAnswers | null {
  const answers = value as Partial<UnsentAnswers> | null | undefined;
  return answers &&
    typeof answers.questionSeq === "number" &&
    typeof answers.editedAt === "number" &&
    answers.answers !== null &&
    typeof answers.answers === "object"
    ? { questionSeq: answers.questionSeq, answers: answers.answers, editedAt: answers.editedAt }
    : null;
}

function parse(value: string | null): UnsentEntry | null {
  if (value === null) return null;
  try {
    const entry = JSON.parse(value) as Partial<UnsentEntry>;
    return typeof entry.text === "string" && typeof entry.editedAt === "number"
      ? {
          text: entry.text,
          reason: typeof entry.reason === "string" ? entry.reason : null,
          editedAt: entry.editedAt,
          images: entry.images === true,
          answers: parseAnswers(entry.answers),
        }
      : null;
  } catch {
    return null;
  }
}

const empty = (entry: UnsentEntry) =>
  entry.text === "" && entry.reason === null && entry.answers === null;

export function createUnsentStore(storage: UnsentStorage, clock: { now(): number }) {
  const read = (key: string) => {
    try {
      return parse(storage.getItem(key));
    } catch {
      return null;
    }
  };
  const remove = (key: string) => {
    try {
      storage.removeItem(key);
    } catch {
      return;
    }
  };
  const save = (id: string, entry: UnsentEntry) => {
    if (empty(entry)) {
      remove(prefix + id);
      return;
    }
    try {
      storage.setItem(prefix + id, JSON.stringify(entry));
    } catch {
      return;
    }
  };
  return {
    get: (id: string): UnsentEntry | null => read(prefix + id),
    save,
    keepText(
      id: string,
      text: { text: string; reason: string | null; images: boolean },
      editedAt = clock.now(),
    ): void {
      const current = read(prefix + id);
      save(id, { answers: current?.answers ?? null, ...text, editedAt });
    },
    keepAnswers(id: string, answers: Omit<UnsentAnswers, "editedAt"> | null): void {
      const current = read(prefix + id) ?? {
        text: "",
        reason: null,
        editedAt: clock.now(),
        images: false,
        answers: null,
      };
      save(id, { ...current, answers: answers && { ...answers, editedAt: clock.now() } });
    },
    prune(): void {
      const now = clock.now();
      for (let index = storage.length - 1; index >= 0; index--) {
        const key = storage.key(index);
        if (!key?.startsWith(prefix)) continue;
        const entry = read(key);
        const editedAt = Math.max(entry?.editedAt ?? 0, entry?.answers?.editedAt ?? 0);
        if (!entry || now - editedAt > keepMs) remove(key);
      }
    },
  };
}
