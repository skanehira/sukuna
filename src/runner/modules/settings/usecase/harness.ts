import {
  harnessSource,
  harnessStateSchema,
  type HarnessCurrent,
  type HarnessState,
} from "../../../../shared/settings/harness";
import type { Clock } from "../../conversation/domain/clock";
import type { Result } from "neverthrow";
import type { HarnessGit, HarnessGitError } from "../domain/harness-git";

export type HarnessFiles = {
  root: string;
  exists(path: string): boolean;
  remove(path: string): void;
  rename(from: string, to: string): void;
  list(directory: string): string[];
  read(path: string): string | null;
};
export type HarnessSettings = {
  repository(): string | null;
  state(): unknown;
  write(state: HarnessState): void;
};
export type HarnessLease = { current: HarnessCurrent; release(): void };

export const harnessRefreshIntervalMs = 10 * 60_000;
const detachedHead = "取得元の HEAD がブランチを指していません";
const unreadablePlugin = ".claude-plugin/plugin.json を読めません";

class FetchFailed extends Error {}
class FetchStopped extends Error {}

export function readHarnessPlugin(
  text: string | null,
): { name: string; version: string | null } | null {
  if (text === null) return null;
  let plugin: unknown;
  try {
    plugin = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof plugin !== "object" || plugin === null) return null;
  const { name, version } = plugin as { name?: unknown; version?: unknown };
  if (typeof name !== "string" || name === "") return null;
  return { name, version: typeof version === "string" ? version : null };
}

export function createHarness(deps: {
  git: HarnessGit;
  stopGit?: () => void;
  files: HarnessFiles;
  settings: HarnessSettings;
  clock: Clock;
  uuid: () => string;
  home: string;
  changed: () => void;
  currentChanged: () => void;
  failure: (error: unknown) => void;
}) {
  const { git, files, settings, clock } = deps;
  const mirror = `${files.root}/repo.git`;
  const versions = `${files.root}/versions`;
  const borrowed = new Map<string, number>();
  let current: { repository: string; value: HarnessCurrent } | null = null;
  let tail: Promise<void> = Promise.resolve();
  let fetchQueued = false;
  let stopped = false;
  let cancelTimer = () => {};

  const enqueue = (task: () => Promise<void> | void) => {
    tail = tail.then(task).catch(deps.failure);
  };
  const saved = () => harnessStateSchema.safeParse(settings.state()).data ?? null;
  const write = (state: HarnessState) => {
    const before = saved();
    if (JSON.stringify(before) === JSON.stringify(state)) return;
    if (!before && state.status === "none") return;
    settings.write(state);
    deps.changed();
  };
  const replaceCurrent = (next: typeof current) => {
    const changed = current?.value.commit !== next?.value.commit;
    current = next;
    if (changed) {
      deps.currentChanged();
      cleanup();
    }
  };
  const cleanup = () => {
    for (const name of files.list(versions)) {
      const kept = name === current?.value.commit || (borrowed.get(name) ?? 0) > 0;
      if (!kept) files.remove(`${versions}/${name}`);
    }
  };
  const fetchStep = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (error) {
      if (error instanceof FetchStopped || error instanceof FetchFailed) throw error;
      deps.failure(error);
      throw new FetchFailed(error instanceof Error ? error.message : String(error));
    }
  };
  const checked = async <T>(pending: Promise<Result<T, HarnessGitError>>): Promise<T> => {
    const result = await pending;
    if (stopped) throw new FetchStopped();
    if (result.isErr()) throw new FetchFailed(result.error.message);
    return result.value;
  };
  const prepareMirror = async (source: string) => {
    try {
      if (files.exists(mirror) && (await checked(git.remoteUrl(mirror))) !== source)
        files.remove(mirror);
      if (files.exists(mirror)) await checked(git.fetch(mirror));
      else await checked(git.cloneMirror(source, mirror));
      const branch = await checked(git.headBranch(mirror));
      if (branch === null) throw new FetchFailed(detachedHead);
      return await checked(git.branchCommit(mirror, branch));
    } catch (error) {
      files.remove(mirror);
      throw error;
    }
  };
  const extract = async (commit: string) => {
    const directory = `${versions}/${commit}`;
    if (!files.exists(directory)) {
      const temporary = `${directory}.tmp-${deps.uuid()}`;
      try {
        await checked(git.archive(mirror, commit, temporary));
        files.rename(temporary, directory);
      } finally {
        files.remove(temporary);
      }
    }
    let text: string | null;
    try {
      text = files.read(`${directory}/.claude-plugin/plugin.json`);
    } catch (error) {
      deps.failure(error);
      throw new FetchFailed(unreadablePlugin);
    }
    const plugin = readHarnessPlugin(text);
    if (!plugin) throw new FetchFailed(unreadablePlugin);
    return { ...plugin, commit, path: directory };
  };
  const fetchOnce = async () => {
    const repository = settings.repository();
    if (repository === null) {
      replaceCurrent(null);
      write({ repository: null, status: "none", current: null, error: null });
      return;
    }
    if (current && current.repository !== repository) replaceCurrent(null);
    const before = saved();
    const failedBefore = before?.repository === repository && before.status === "failed";
    if (!current && !failedBefore)
      write({ repository, status: "preparing", current: null, error: null });
    try {
      const commit = await fetchStep(() => prepareMirror(harnessSource(repository, deps.home)));
      const prepared = await fetchStep(() => extract(commit));
      const value =
        current?.value.commit === commit
          ? { ...prepared, preparedAt: current.value.preparedAt }
          : { ...prepared, preparedAt: clock.now() };
      replaceCurrent({ repository, value });
      write({ repository, status: "ready", current: value, error: null });
    } catch (error) {
      if (error instanceof FetchStopped) return;
      if (!(error instanceof FetchFailed)) throw error;
      const message = error.message.split(/\r?\n/)[0] ?? "";
      const at = failedBefore && before.error?.message === message ? before.error.at : clock.now();
      write({
        repository,
        status: "failed",
        current: current?.value ?? null,
        error: { message, at },
      });
    }
  };
  const schedule = () => {
    cancelTimer();
    if (!stopped) cancelTimer = clock.setTimeout(() => refresh(), harnessRefreshIntervalMs);
  };
  const refresh = () => {
    if (stopped || fetchQueued) return;
    fetchQueued = true;
    enqueue(async () => {
      fetchQueued = false;
      try {
        await fetchOnce();
      } finally {
        schedule();
      }
    });
  };

  return {
    start() {
      const state = saved();
      const repository = settings.repository();
      if (
        repository !== null &&
        state?.repository === repository &&
        state.current &&
        files.exists(state.current.path)
      )
        current = { repository, value: state.current };
      enqueue(cleanup);
      refresh();
    },
    refresh,
    borrow(): HarnessLease | null {
      if (!current || current.repository !== settings.repository()) return null;
      const { value } = current;
      borrowed.set(value.commit, (borrowed.get(value.commit) ?? 0) + 1);
      let returned = false;
      return {
        current: value,
        release: () => {
          if (returned) return;
          returned = true;
          const left = (borrowed.get(value.commit) ?? 1) - 1;
          if (left > 0) borrowed.set(value.commit, left);
          else {
            borrowed.delete(value.commit);
            if (!stopped && value.commit !== current?.value.commit) enqueue(cleanup);
          }
        },
      };
    },
    idle: () => tail,
    async stop() {
      stopped = true;
      cancelTimer();
      deps.stopGit?.();
      await tail;
    },
  };
}

export type Harness = ReturnType<typeof createHarness>;
