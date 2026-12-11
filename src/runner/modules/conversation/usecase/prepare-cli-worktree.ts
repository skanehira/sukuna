import { basename, join } from "node:path";
import {
  defaultWorktreeName,
  defaultWorktreeStart,
} from "../../../../shared/workspace/worktree-creation";
import type { WorktreeActivityLease } from "../../../../shared/workspace/worktree-activity";
import type {
  CliImportKey,
  CliImportWorktree,
  ImportGit,
  ImportStore,
  PreparedCliWorktree,
} from "./import-cli-session";
import { freeRestoredBranch } from "./restore-worktree";

export class CliWorktreePreparationFailed extends Error {}

type Dependencies = {
  store: ImportStore;
  canonical: (path: string) => Promise<string | null>;
  git: ImportGit;
  id: () => string;
  now: () => number;
  fetchDeadline: () => AbortSignal;
  directoryIdentity: (path: string) => string | null;
  reserveDirectory: (path: string) => Promise<string | null>;
  withDirectory: <T>(path: string, identity: string, action: () => Promise<T>) => Promise<T | null>;
  removeEmptyDirectory: (path: string, identity: string) => Promise<void>;
};

type Preparation = {
  key: CliImportKey;
  root: string;
  project: NonNullable<ReturnType<ImportStore["cliProject"]>>;
  removedWorktree: CliImportWorktree | undefined;
  lease: WorktreeActivityLease;
  alreadyForked: boolean;
  canChangeReservation: boolean;
  preparedCheckout: (record: PreparedCliWorktree) => Promise<string | null>;
  projectIsCurrent: () => Promise<boolean>;
};

export async function prepareCliWorktree(
  input: Preparation,
  deps: Dependencies,
): Promise<PreparedCliWorktree> {
  const { key, root, project, lease, alreadyForked } = input;
  const { store, git, canonical } = deps;
  const config = join(root, ".claude");
  const directory = join(config, "worktrees");
  const available = async (path: string) => {
    const present = await git.exists(path);
    if (present.isErr()) throw new CliWorktreePreparationFailed(present.error.message);
    return !present.value;
  };
  const assertDirectory = async () => {
    for (const path of [config, directory]) {
      if (!(await available(path)) && (await canonical(path)) !== path)
        throw new CliWorktreePreparationFailed("worktree の作成先が別の場所を指しています。");
    }
  };
  const assertProject = async () => {
    if (!(await input.projectIsCurrent()))
      throw new CliWorktreePreparationFailed("プロジェクトの作業場所が変わりました。");
  };

  let startCommit: string | undefined;
  const remember = (
    record: PreparedCliWorktree,
    creation: NonNullable<PreparedCliWorktree["creation"]>,
  ) => {
    store.recordCliWorktreeCreation(record.id, creation);
    record.creation = creation;
  };
  const finishCreation = (record: PreparedCliWorktree, checkout: string) => {
    const creation = record.creation!;
    if (creation.checkout !== checkout) remember(record, { ...creation, checkout });
    git.releaseCreationLock(record.path, checkout, creation.lockReason!);
  };
  const add = async (record: PreparedCliWorktree) => {
    await assertDirectory();
    await assertProject();
    if (!record.creation || (await available(record.path))) {
      if (!startCommit) {
        const { start } = await defaultWorktreeStart(project, (path, branch) =>
          git.fetch(path, branch, deps.fetchDeadline()),
        );
        const resolved = await git.resolveStart(project.path, start);
        if (resolved.isErr()) throw new CliWorktreePreparationFailed(resolved.error.message);
        startCommit = resolved.value;
      }
      await assertProject();
      await assertDirectory();
      const directory = await deps.reserveDirectory(record.path);
      if (!directory)
        throw new CliWorktreePreparationFailed("worktree の作成先に別のファイルがあります。");
      remember(record, {
        directory,
        startCommit: record.creation?.startCommit ?? startCommit,
        lockReason: `sukuna-cli-import-${deps.id()}`,
      });
    }
    const { directory: owned, startCommit: start, lockReason } = record.creation!;
    if (!lockReason)
      throw new CliWorktreePreparationFailed("worktree の作成予約を確認できませんでした。");
    await assertProject();
    const excluded = await git.exclude(project.path);
    if (excluded.isErr()) throw new CliWorktreePreparationFailed(excluded.error.message);
    await assertDirectory();
    const added = await deps.withDirectory(record.path, owned, () =>
      git.add(project.path, record.path, record.branch, start, lockReason),
    );
    const checkout = await input.preparedCheckout(record);
    if (checkout) {
      finishCreation(record, checkout);
      return;
    }
    await deps.removeEmptyDirectory(record.path, owned);
    throw new CliWorktreePreparationFailed(
      added?.isErr() ? added.error.message : "作成した worktree の同一性を確認できませんでした。",
    );
  };

  const original = input.removedWorktree?.path;
  const isOriginal = (path: string) => path === original;
  const restore = async (record: PreparedCliWorktree) => {
    try {
      await add(record);
      return true;
    } catch (error) {
      if (
        !(error instanceof CliWorktreePreparationFailed) ||
        !input.canChangeReservation ||
        (await input.preparedCheckout(record))
      )
        throw error;
      store.abandonCliWorktree(record.id, deps.now());
      return false;
    }
  };
  const pending = store.preparedCliWorktree(key);
  let triedRestoring = false;
  if (pending && pending.removedAt === null) {
    lease.acquire([pending.id]);
    if (alreadyForked) return pending;
    const checkout = await input.preparedCheckout(pending);
    if (checkout && pending.creation) {
      finishCreation(pending, checkout);
      return pending;
    }
    const occupied = !(await available(pending.path));
    const belongsToReservation =
      deps.directoryIdentity(pending.path) === pending.creation?.directory;
    const listed = await git.list(project.path);
    if (listed.isErr()) throw new CliWorktreePreparationFailed(listed.error.message);
    if (
      occupied &&
      (!belongsToReservation || listed.value.some(({ path }) => path === pending.path))
    ) {
      if (!input.canChangeReservation) return pending;
      triedRestoring = isOriginal(pending.path);
    } else {
      triedRestoring = isOriginal(pending.path);
      if (await restore(pending)) return pending;
    }
  }
  if (alreadyForked)
    throw new CliWorktreePreparationFailed("分岐を作った worktree が見つかりません。");
  if (pending) store.abandonCliWorktree(pending.id, deps.now());

  const listed = await git.list(project.path);
  if (listed.isErr()) throw new CliWorktreePreparationFailed(listed.error.message);
  await assertDirectory();
  const occupied = listed.value.flatMap(({ path, branch }) =>
    branch ? [basename(path), branch] : [basename(path)],
  );
  occupied.push(
    ...store
      .cliWorktrees(key.projectId)
      .filter(({ removedAt }) => removedAt === null)
      .map(({ path }) => basename(path)),
  );
  if (
    !triedRestoring &&
    original &&
    join(directory, basename(original)) === original &&
    (await available(original))
  ) {
    if (!listed.value.some(({ path }) => path === original)) {
      const branch = await freeRestoredBranch(project.path, basename(original), git);
      if (typeof branch === "string") {
        const existingRegistration = input.removedWorktree?.removedAt === null;
        const record = {
          id: existingRegistration ? input.removedWorktree!.id : deps.id(),
          path: original,
          branch,
          removedAt: null,
          existingRegistration,
          creation: null,
        };
        lease.acquire([record.id]);
        if (store.reserveCliWorktree(key, record) && (await restore(record))) return record;
      }
    }
  }

  const date = new Date(deps.now());
  for (;;) {
    const branch = defaultWorktreeName(date, occupied, []);
    occupied.push(branch);
    const path = join(directory, branch);
    if (!(await available(path))) continue;
    const exists = await git.branchExists(project.path, branch);
    if (exists.isErr()) throw new CliWorktreePreparationFailed(exists.error.message);
    if (exists.value) continue;
    const record: PreparedCliWorktree = {
      id: deps.id(),
      path,
      branch,
      removedAt: null,
      existingRegistration: false,
      creation: null,
    };
    lease.acquire([record.id]);
    if (!store.reserveCliWorktree(key, record)) {
      if (!store.cliProject(key.projectId) || store.preparedCliWorktree(key))
        throw new CliWorktreePreparationFailed("引き継ぎに使う worktree の予約が変わりました。");
      continue;
    }
    try {
      await add(record);
      return record;
    } catch (error) {
      if (error instanceof CliWorktreePreparationFailed) {
        const latest = await git.list(project.path);
        const occupying = latest.isOk() && latest.value.find((entry) => entry.path === path);
        if (
          input.canChangeReservation &&
          occupying &&
          occupying.locked !== record.creation?.lockReason
        ) {
          store.abandonCliWorktree(record.id, deps.now());
          continue;
        }
        if (await available(path)) store.abandonCliWorktree(record.id, deps.now());
      }
      throw error;
    }
  }
}
