import { z } from "zod";
import { defaultLeader } from "../../shared/settings/key-notation";
import {
  keymapSchema,
  type KeymapConfig,
  type KeymapEntry,
} from "../../shared/settings/keymap-schema";
import { settingsSchema, type Settings } from "../../shared/settings/settings-schema";
import {
  harnessRefreshFailure,
  harnessRefreshResponse,
  type HarnessView,
} from "../../shared/settings/harness";
import {
  stepHarnessRefresh,
  type RefreshState,
  type RefreshEvent,
} from "../components/settings/harness-refresh";
import type { KeymapPort } from "../buffer/keymap/registry";

type SettingsRead = Settings & { keymapRevision?: string };
type ReadPurpose = "open" | "save" | "restore" | "keymap" | "initial-keymap";
type SettingsApi = {
  load(): Promise<SettingsRead>;
  replace(entries: KeymapEntry[], revision?: string, leader?: string): Promise<KeymapConfig | null>;
  saveHarness(repository: string | null): Promise<void>;
  refreshHarness(repository: string): Promise<HarnessView>;
};

const apiMessage = z.object({ error: z.object({ message: z.string() }) });

export function createSettingsApi(fetcher: typeof fetch): SettingsApi {
  async function body(response: Response, fallback: string) {
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error(apiMessage.safeParse(data).data?.error.message ?? fallback);
    return data;
  }
  return {
    async load() {
      const response = await fetcher("/api/settings");
      const settings = settingsSchema.parse(await body(response, "設定を読み込めませんでした。"));
      const revision = response.headers.get("X-Keymap-Revision");
      return revision === null ? settings : { ...settings, keymapRevision: revision };
    },
    async replace(entries, revision, leader = defaultLeader) {
      const response = await fetcher("/api/settings/keymap", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(revision === undefined ? {} : { "If-Match": revision }),
        },
        body: JSON.stringify({ leader, entries }),
      });
      if (revision !== undefined && response.status === 412) return null;
      return keymapSchema.parse(await body(response, "キーの割り当てを保存できませんでした。"));
    },
    async refreshHarness(repository) {
      const response = await fetcher("/api/settings/harness/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repository }),
      }).catch(() => null);
      if (!response) throw new Error(harnessRefreshFailure);
      const parsed = harnessRefreshResponse.safeParse(await body(response, harnessRefreshFailure));
      if (!parsed.success) throw new Error(harnessRefreshFailure);
      return parsed.data.harness;
    },
    async saveHarness(repository) {
      const response = await fetcher("/api/settings/harness", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repository }),
      });
      await body(response, "ハーネスの設定を保存できませんでした。");
    },
  };
}

export function createSettingsStore(
  api: SettingsApi,
  onReadError: (error: unknown) => void = () => {},
) {
  let current: Settings | null = null;
  let readRevision = 0;
  let savedKeymap: KeymapConfig | undefined;
  const readWaiters: {
    source: ReadPurpose;
    resolve: (result: Promise<SettingsRead>) => void;
  }[] = [];
  let backgroundPending = false;
  let pendingRead: Promise<SettingsRead> | undefined;
  let writes = 0;
  let refreshAfterWrite = false;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((listener) => listener());
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  let manual: RefreshState = { kind: "idle" };
  let nextRequest = 0;
  let pendingHarnessSaves = 0;
  const savingHarness = () => pendingHarnessSaves > 0;
  const transition = (event: RefreshEvent) => {
    const result = stepHarnessRefresh(manual, event);
    manual = result.state;
    return result;
  };
  const subscribeHarness = (listener: () => void) => {
    const unsubscribe = subscribe(listener);
    return () => {
      unsubscribe();
      transition({ type: "close" });
    };
  };
  const readSettings = (
    source: "caller" | "background" | "internal" = "internal",
  ): Promise<SettingsRead> => {
    if (writes > 0) refreshAfterWrite = true;
    backgroundPending ||= source === "background";
    let manualFailure: Error | undefined;
    const confirmation = manual.kind === "pending" && manual.reply ? manual.request : undefined;
    const request = api
      .load()
      .then((settings) => {
        if (pendingRead === request && writes === 0) {
          current = settings;
          ++readRevision;
          transition(
            settings.harness.repository === null
              ? { type: "delete" }
              : { type: "loaded", view: settings.harness },
          );
          savedKeymap = settings.keymap;
          emit();
        }
        return settings;
      })
      .catch((error: unknown) => {
        if (pendingRead !== request || writes > 0) throw error;
        if (confirmation !== undefined) {
          const result = transition({
            type: "failure",
            request: confirmation,
            message: harnessRefreshFailure,
          });
          if (result.effect === "notify") {
            emit();
            manualFailure = new Error(result.message);
            if (source !== "caller") onReadError(manualFailure);
          }
        }
        const needsSettingsError =
          (backgroundPending && !manualFailure) ||
          readWaiters.some((waiter) => waiter.source === "restore");
        const keymapWillNotify = readWaiters.some(
          (waiter) => waiter.source === "keymap" || waiter.source === "initial-keymap",
        );
        if (needsSettingsError && !keymapWillNotify && source !== "caller") onReadError(error);
        throw error;
      })
      .finally(() => {
        if (pendingRead !== request) return;
        pendingRead = undefined;
        if (writes === 0) {
          backgroundPending = false;
          for (const waiter of readWaiters.splice(0)) waiter.resolve(request);
        }
      });
    pendingRead = request;
    return source === "caller"
      ? request.catch((error: unknown) => {
          throw manualFailure ?? error;
        })
      : request;
  };
  const refresh = () => {
    transition({ type: "external" });
    return writes > 0 ? readLatest("open") : readSettings("caller");
  };
  const refreshInBackground = () => {
    transition({ type: "external" });
    if (writes > 0) refreshAfterWrite = true;
    else void readSettings("background").catch(() => {});
  };
  const readLatest = (source: ReadPurpose) => {
    const result = new Promise<SettingsRead>((resolve) => {
      readWaiters.push({ source, resolve });
    });
    if (writes > 0) refreshAfterWrite = true;
    else if (source !== "initial-keymap" || !pendingRead)
      void readSettings(source === "save" ? "background" : "internal").catch(() => {});
    return result;
  };
  const refreshAfterSave = async () => {
    await readLatest("save").catch(() => {});
  };
  const open = () => {
    const previous = manual;
    transition({ type: "open" });
    if (previous.kind !== manual.kind) emit();
    return readLatest("open");
  };
  const keymap = {
    load: async () => savedKeymap ?? (await readLatest("initial-keymap")).keymap,
    async loadLatest() {
      const settings = await readLatest("keymap");
      return settings.keymapRevision === undefined
        ? settings.keymap
        : { ...settings.keymap, revision: settings.keymapRevision };
    },
    subscribe,
    async replace(entries: KeymapEntry[], revision?: string, leader?: string) {
      refreshAfterWrite ||= pendingRead !== undefined;
      pendingRead = undefined;
      ++writes;
      try {
        const keymap =
          leader !== undefined
            ? await api.replace(entries, revision, leader)
            : revision === undefined
              ? await api.replace(entries)
              : await api.replace(entries, revision);
        if (keymap === null) return null;
        savedKeymap = keymap;
        if (current) current = { ...current, keymap };
        emit();
        return keymap;
      } finally {
        if (--writes === 0 && refreshAfterWrite) {
          refreshAfterWrite = false;
          refreshInBackground();
        }
      }
    },
  } satisfies KeymapPort;
  const saveHarness = async (repository: string | null) => {
    ++pendingHarnessSaves;
    emit();
    try {
      await api.saveHarness(repository);
      await refreshAfterSave();
    } finally {
      --pendingHarnessSaves;
      emit();
    }
  };
  const updateHarness = async (editing = false) => {
    if (!current) return;
    const request = ++nextRequest;
    const view = current.harness;
    const start = transition({ type: "send", request, view, blocked: editing || savingHarness() });
    if (start.effect !== "send") return;
    emit();
    let reply: HarnessView;
    try {
      reply = await api.refreshHarness(view.repository!);
    } catch (error) {
      const message = error instanceof Error ? error.message : harnessRefreshFailure;
      const result = transition({ type: "failure", request, message });
      if (result.effect === "notify") {
        emit();
        onReadError(new Error(result.message));
        await readSettings().catch(() => {});
      }
      return;
    }
    if (transition({ type: "response", request, view: reply }).effect === "read")
      await readSettings().catch(() => {});
  };
  return {
    snapshot: () => current,
    readRevision: () => readRevision,
    subscribe,
    open,
    refresh,
    refreshInBackground,
    refreshAfterSave,
    readForRestore: () => readLatest("restore"),
    keymap,
    saveHarness,
    updateHarness,
    subscribeHarness,
    refreshState: () => manual,
    savingHarness,
  };
}

export type SettingsStore = ReturnType<typeof createSettingsStore>;
