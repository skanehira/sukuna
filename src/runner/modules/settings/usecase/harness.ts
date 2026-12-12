import {
  harnessCommitSchema,
  harnessSource,
  harnessView,
  type HarnessView,
  harnessStateSchema,
  type HarnessCurrent,
  type HarnessState,
} from "../../../../shared/settings/harness";
import type { Clock } from "../../conversation/domain/clock";
import { err, ok, type Result } from "neverthrow";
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

type RefreshResult = Result<HarnessView, "conflict" | "internal" | "runner_unavailable">;
type RefreshRequest = { repository: string; resolve: (result: RefreshResult) => void };
type QueuedFetch = { automatic: boolean; requests: RefreshRequest[] };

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
  let queued: QueuedFetch | undefined;
  let stopped = false;
  let cancelTimer = () => {};

  const enqueue = (task: () => Promise<void> | void) => {
    tail = tail.then(task).catch(deps.failure);
  };
  const saved = () => harnessStateSchema.safeParse(settings.state()).data ?? null;
  const write = (state: HarnessState) => {
    const before = saved();
    const changed = before
      ? JSON.stringify(before) !== JSON.stringify(state)
      : state.status !== "none";
    if (changed) settings.write(state);
    if (state.status === "ready" && state.repository && state.current)
      replaceCurrent({ repository: state.repository, value: state.current });
    if (changed) deps.changed();
  };
  const replaceCurrent = (next: typeof current) => {
    const changed = current?.value.commit !== next?.value.commit;
    current = next;
    if (changed) {
      deps.currentChanged();
      cleanup();
    }
  };
  const removeUnused = (name: string) => {
    if (name === current?.value.commit || borrowed.has(name)) return;
    try {
      files.remove(`${versions}/${name}`);
    } catch (error) {
      deps.failure(error);
    }
  };
  const cleanup = () => {
    try {
      files.list(versions).forEach(removeUnused);
    } catch (error) {
      deps.failure(error);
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
      const commit = await checked(git.branchCommit(mirror, branch));
      if (!harnessCommitSchema.safeParse(commit).success)
        throw new FetchFailed(
          "このコミットの形式には対応していません。SHA-1 のリポジトリを指定してください。",
        );
      return commit;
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
  const fetchOnce = async (repository: string | null) => {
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
    let candidate: string | undefined;
    try {
      const commit = await fetchStep(() => prepareMirror(harnessSource(repository, deps.home)));
      candidate = commit;
      const prepared = await fetchStep(() => extract(commit));
      const value =
        current?.value.commit === commit
          ? { ...prepared, preparedAt: current.value.preparedAt }
          : { ...prepared, preparedAt: clock.now() };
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
    } finally {
      if (candidate) removeUnused(candidate);
    }
  };
  const schedule = () => {
    cancelTimer();
    if (!stopped) cancelTimer = clock.setTimeout(() => refresh(), harnessRefreshIntervalMs);
  };
  const runFetch = async (batch: QueuedFetch) => {
    const matching: RefreshRequest[] = [];
    try {
      const repository = settings.repository();
      for (const request of batch.requests) {
        if (request.repository === repository) matching.push(request);
        else request.resolve(err("conflict"));
      }
      batch.requests = matching;
      if (!batch.automatic && !matching.length) return;
      cancelTimer();
      await fetchOnce(repository);
      if (!matching.length) return;
      const result = fetchResult(repository);
      for (const request of matching) request.resolve(result);
    } finally {
      if (batch.automatic || matching.length > 0) schedule();
    }
  };
  const fetchResult = (repository: string | null): RefreshResult => {
    if (stopped) return err("runner_unavailable");
    if (settings.repository() !== repository) return err("conflict");
    const view = harnessView(repository, settings.state());
    return view.status === "ready" || view.status === "failed" ? ok(view) : err("internal");
  };
  const queueFetch = () => {
    if (queued) return queued;
    const batch: QueuedFetch = { automatic: false, requests: [] };
    queued = batch;
    enqueue(async () => {
      queued = undefined;
      if (stopped) {
        for (const request of batch.requests) request.resolve(err("runner_unavailable"));
        return;
      }
      try {
        await runFetch(batch);
      } catch (error) {
        for (const request of batch.requests) request.resolve(err("internal"));
        throw error;
      }
    });
    return batch;
  };
  const refresh = () => {
    if (!stopped) queueFetch().automatic = true;
  };
  const refreshAndWait = (repository: string): Promise<RefreshResult> =>
    new Promise((resolve) => {
      if (stopped) resolve(err("runner_unavailable"));
      else queueFetch().requests.push({ repository, resolve });
    });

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
    refreshAndWait,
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
