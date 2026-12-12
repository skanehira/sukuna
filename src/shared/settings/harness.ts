import { z } from "zod";

const ownerRepository = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const gitUrl = /^(?:https:\/\/.+|ssh:\/\/.+|git@[^:\s]+:.+)$/;
const absolutePath = /^(?:\/|~\/)/;
const maxLength = 500;

export type HarnessRepositoryRead = { ok: true; value: string | null } | { ok: false };

export function readHarnessRepository(input: string | null): HarnessRepositoryRead {
  const value = input?.trim() ?? "";
  if (value === "") return { ok: true, value: null };
  if (Array.from(value).length > maxLength) return { ok: false };
  return ownerRepository.test(value) || gitUrl.test(value) || absolutePath.test(value)
    ? { ok: true, value }
    : { ok: false };
}

export function harnessSource(repository: string, home: string): string {
  if (ownerRepository.test(repository)) return `https://github.com/${repository}.git`;
  if (repository.startsWith("~/")) return `${home}/${repository.slice(2)}`;
  return repository;
}

export const harnessCommitSchema = z.string().regex(/^[0-9a-f]{40}$/);
const currentSchema = z.object({
  name: z.string(),
  version: z.string().nullable(),
  commit: harnessCommitSchema,
  path: z.string(),
  preparedAt: z.number(),
});
const statusSchema = z.enum(["none", "preparing", "ready", "failed"]);
const errorSchema = z.object({ message: z.string(), at: z.number() });

export const harnessStateSchema = z.object({
  repository: z.string().nullable(),
  status: statusSchema,
  current: currentSchema.nullable(),
  error: errorSchema.nullable(),
});
export type HarnessState = z.infer<typeof harnessStateSchema>;
export type HarnessCurrent = z.infer<typeof currentSchema>;

export const harnessViewSchema = z.object({
  repository: z.string().nullable(),
  status: statusSchema,
  current: currentSchema.omit({ path: true }).nullable(),
  error: errorSchema.nullable(),
});
export type HarnessView = z.infer<typeof harnessViewSchema>;

export const harnessTimeoutMs = 120_000;
export const harnessRefreshFailure =
  "ハーネスの更新結果を確認できませんでした。設定を開き直してください。";
export const harnessRefreshResponse = z.object({
  harness: harnessViewSchema.refine(
    ({ repository, status, current, error }) =>
      repository !== null &&
      ((status === "ready" && current !== null && error === null) ||
        (status === "failed" && error !== null)),
  ),
});

export function harnessStateFor(repository: string | null, saved: unknown): HarnessState | null {
  const state = harnessStateSchema.safeParse(saved).data;
  return state && state.repository === repository ? state : null;
}

export function harnessView(repository: string | null, saved: unknown): HarnessView {
  if (repository === null) return { repository, status: "none", current: null, error: null };
  const state = harnessStateFor(repository, saved);
  if (!state) return { repository, status: "preparing", current: null, error: null };
  const current = state.current && {
    name: state.current.name,
    version: state.current.version,
    commit: state.current.commit,
    preparedAt: state.current.preparedAt,
  };
  return { repository, status: state.status, current, error: state.error };
}

export function harnessVersionParts(view: HarnessView, formatTime: (at: number) => string) {
  if (view.status === "none")
    return { value: "未設定 (端末の Claude Code と同じスキルを使う)", failure: null };
  const failure =
    view.status === "failed" && view.error
      ? `取得に失敗: ${view.error.message} (${formatTime(view.error.at)})`
      : null;
  const { current } = view;
  if (!current) return { value: failure ? "" : "取得中", failure };
  const version = `${current.version ?? "版なし"} (${current.commit.slice(0, 7)}`;
  return {
    value: failure ? `${version})` : `${version}、${formatTime(current.preparedAt)} から使用)`,
    failure,
  };
}

export function harnessVersionText(view: HarnessView, formatTime: (at: number) => string): string {
  const { value, failure } = harnessVersionParts(view, formatTime);
  return [value, failure].filter(Boolean).join("  ");
}
