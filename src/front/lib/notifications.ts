import { z } from "zod";
import type { ProjectsResponse } from "../../shared/inbox/schema";
import {
  NOTIFICATION_LIST_LIMIT,
  notificationsResponseSchema,
  type NotificationItem,
} from "../../shared/inbox/notification";
import type { ServerMessage } from "../../shared/ws";

export function createBrowserNotifications(deps: { title(value: string): void }) {
  return {
    updateTitle: (snapshot: ProjectsResponse) => {
      const count = snapshot.urgent.filter(({ unread }) => unread).length;
      deps.title(count === 0 ? "sukuna" : "(" + count + ") sukuna");
    },
  };
}

export type LocalNotification = "update" | "proposal" | "restore";
export type CenterItem = NotificationItem & { local?: LocalNotification; projectId?: string };
export type HeaderButton = "collapse" | "dismiss-all";
export type CenterMode = "hidden" | "banner" | "open";
export type CenterSnapshot = {
  items: CenterItem[];
  mode: CenterMode;
  banner: CenterItem | null;
  cursor: string;
  now: number;
};
export type ChooseResult = { kind: "open"; url: string } | { kind: "reload" } | { kind: "removed" };

export const BANNER_MS = 6_000;
export const CLOCK_MS = 60_000;
export const LOAD_FAILURE = "通知を読み込めませんでした";
export const headerButtons: readonly HeaderButton[] = ["collapse", "dismiss-all"];

const errorSchema = z.object({ error: z.object({ message: z.string() }) });

export function createNotificationsApi(fetcher: typeof fetch) {
  return {
    list: async (): Promise<NotificationItem[]> => {
      const response = await fetcher("/api/notifications");
      if (!response.ok) throw new Error(LOAD_FAILURE);
      return notificationsResponseSchema.parse(await response.json()).notifications;
    },
    dismiss: async (ids: string[]): Promise<void> => {
      const response = await fetcher("/api/notifications/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      if (response.ok) return;
      const failure = errorSchema.safeParse(await response.json().catch(() => null));
      throw new Error(
        failure.success
          ? failure.data.error.message
          : "通知を消せませんでした。もう一度試してください。",
      );
    },
  };
}

const newestFirst = (a: CenterItem, b: CenterItem) =>
  b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id);

export function createNotificationCenter(deps: {
  scoped?: boolean;
  locals?: Map<string, CenterItem>;
  workspaceId?: string;
  projectIds?: string[];
  api: { list(): Promise<NotificationItem[]>; dismiss(ids: string[]): Promise<void> };
  report(message: string): void;
  schedule(callback: () => void, ms: number): () => void;
  now(): number;
  id(): string;
}) {
  const localKey = (type: LocalNotification, projectId?: string) =>
    type === "proposal" ? "proposal:" + (projectId ?? deps.workspaceId) : type;
  const restored = () =>
    [...(deps.locals ?? [])].flatMap(([key, item]) => {
      if (item.projectId) return deps.projectIds?.includes(item.projectId) ? [item] : [];
      return item.local && key === localKey(item.local) ? [item] : [];
    });
  let state: CenterSnapshot = {
    items: restored().sort(newestFirst),
    mode: "hidden",
    banner: null,
    cursor: "collapse",
    now: deps.now(),
  };
  const listeners = new Set<() => void>();
  let stopBanner: (() => void) | undefined;
  let bannerLeft = BANNER_MS;
  let bannerSince = 0;
  let hovered = false;
  let visible = true;
  let loads = 0;
  const incoming = new Set<string>();
  const dismissing = new Set<string>();
  const dismissed = new Set<string>();
  const reloading = new Set<{ added: Set<string>; removed: Set<string> }>();

  const update = (patch: Partial<CenterSnapshot>) => {
    if (patch.mode !== undefined && patch.mode !== "banner") hovered = false;
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };
  const stopCounting = () => {
    if (!stopBanner) return;
    stopBanner();
    stopBanner = undefined;
    bannerLeft -= deps.now() - bannerSince;
  };
  const count = () => {
    if (stopBanner || state.mode !== "banner" || hovered || !visible) return;
    bannerSince = deps.now();
    stopBanner = deps.schedule(() => {
      stopBanner = undefined;
      update({ mode: "hidden", banner: null });
    }, bannerLeft);
  };
  const showBanner = (item: CenterItem) => {
    stopCounting();
    bannerLeft = BANNER_MS;
    update({ mode: "banner", banner: item });
    count();
  };
  const hideBanner = () => {
    stopCounting();
    update({ mode: "hidden", banner: null });
  };
  const cursorAfterRemoval = (items: CenterItem[], removed: readonly string[]): string => {
    if (!removed.includes(state.cursor)) return state.cursor;
    const index = state.items.findIndex(({ id }) => id === state.cursor);
    const remaining = new Set(items.map(({ id }) => id));
    const after = state.items.slice(index + 1).find(({ id }) => remaining.has(id));
    const before = state.items
      .slice(0, index)
      .reverse()
      .find(({ id }) => remaining.has(id));
    return after?.id ?? before?.id ?? "collapse";
  };
  const setItems = (items: CenterItem[]) => {
    let server = 0;
    const sorted = [...items]
      .sort(newestFirst)
      .filter(({ local }) => local !== undefined || ++server <= NOTIFICATION_LIST_LIMIT);
    const removed = state.items.filter(({ id }) => !sorted.some((item) => item.id === id));
    const removedIds = removed.map(({ id }) => id);
    const cursor = cursorAfterRemoval(sorted, removedIds);
    if (state.banner && removedIds.includes(state.banner.id)) {
      stopCounting();
      update({ items: sorted, cursor, mode: "hidden", banner: null });
    } else update({ items: sorted, cursor });
  };
  const add = (item: CenterItem) => {
    if (state.items.some(({ id }) => id === item.id)) return;
    reloading.forEach(({ added }) => added.add(item.id));
    setItems([item, ...state.items]);
    if (state.mode !== "open") showBanner(item);
  };
  const remove = (ids: readonly string[]) => {
    deps.locals?.forEach((item, key) => {
      if (ids.includes(item.id)) deps.locals?.delete(key);
    });
    reloading.forEach(({ removed }) => ids.forEach((id) => removed.add(id)));
    setItems(state.items.filter(({ id }) => !ids.includes(id)));
  };
  const restore = (items: CenterItem[]) => {
    reloading.forEach(({ removed }) => items.forEach(({ id }) => removed.delete(id)));
    setItems([
      ...state.items,
      ...items.filter((item) => !state.items.some(({ id }) => id === item.id)),
    ]);
  };
  const dismissOnServer = (items: CenterItem[]) => {
    const server = items.filter(({ local }) => local === undefined);
    remove(items.map(({ id }) => id));
    if (server.length === 0) return Promise.resolve(true);
    const ids = server.map(({ id }) => id);
    ids.forEach((id) => dismissing.add(id));
    return deps.api.dismiss(ids).then(
      () => {
        ids.forEach((id) => dismissing.delete(id));
        if (deps.scoped) remove(ids);
        return true;
      },
      async (error: unknown) => {
        ids.forEach((id) => dismissing.delete(id));
        if (deps.scoped) await reload();
        else restore(server);
        deps.report(error instanceof Error ? error.message : "通知を消せませんでした。");
        return false;
      },
    );
  };
  const reload = async () => {
    const load = ++loads;
    const existing = new Set(state.items.map((item) => item.id));
    const changes = { added: new Set<string>(), removed: new Set<string>() };
    reloading.add(changes);
    try {
      const items = await deps.api.list();
      if (load !== loads) return;
      const listed = new Set(items.map((item) => item.id));
      for (const id of dismissed) if (!listed.has(id)) dismissed.delete(id);
      const kept = state.items.filter(
        ({ id, local }) => local !== undefined || changes.added.has(id),
      );
      setItems([
        ...items.filter(
          ({ id }) =>
            (!deps.scoped || (!dismissing.has(id) && !dismissed.has(id))) &&
            !changes.removed.has(id) &&
            !kept.some((item) => item.id === id),
        ),
        ...kept,
        ...restored().filter((local) => !kept.some((item) => item.id === local.id)),
      ]);
      const fresh = state.items.find((item) => incoming.has(item.id) && !existing.has(item.id));
      incoming.clear();
      if (fresh && state.mode !== "open") showBanner(fresh);
    } catch {
      if (load === loads) {
        incoming.clear();
        deps.report(LOAD_FAILURE);
      }
    } finally {
      reloading.delete(changes);
    }
  };
  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: () => {
      void reload();
      let stop: () => void = () => {};
      const tick = () => {
        update({ now: deps.now() });
        stop = deps.schedule(tick, CLOCK_MS);
      };
      stop = deps.schedule(tick, CLOCK_MS);
      return () => {
        stop();
        stopCounting();
        loads++;
        incoming.clear();
      };
    },
    reload,
    receive: (message: ServerMessage) => {
      if (message.topic !== "app") return;
      if (message.type === "notification") {
        if (deps.scoped) {
          incoming.add(message.payload.id);
          void reload();
          return;
        }
        add(message.payload);
      } else if (message.type === "notification_dismissed") {
        if (deps.scoped)
          message.payload.ids.forEach((id) => {
            if (dismissing.has(id)) dismissed.add(id);
          });
        remove(message.payload.ids);
      }
    },
    addLocal: (
      local: LocalNotification,
      content: Pick<NotificationItem, "title" | "body" | "level" | "url">,
      projectId?: string,
    ) => {
      const previous = state.items.filter((item) => item.local === local).map(({ id }) => id);
      if (previous.length) remove(previous);
      const item: CenterItem = {
        id: "local-" + deps.id(),
        kind: "alert",
        created_at: new Date(deps.now()).toISOString(),
        local,
        ...content,
        ...(projectId ? { projectId } : {}),
      };
      deps.locals?.set(localKey(local, projectId), item);
      add(item);
    },
    open: () => {
      stopCounting();
      update({ mode: "open", banner: null, cursor: state.items[0]?.id ?? "collapse" });
    },
    collapse: () => {
      if (state.mode === "banner") hideBanner();
      else update({ mode: "hidden" });
    },
    move: (step: number) => {
      const row = state.items.findIndex(({ id }) => id === state.cursor) + 1;
      const next = Math.max(0, Math.min(state.items.length, row + step));
      if (next === row) return;
      update({ cursor: next === 0 ? "collapse" : state.items[next - 1]!.id });
    },
    moveTo: (edge: "first" | "last") => {
      update({ cursor: edge === "first" ? "collapse" : (state.items.at(-1)?.id ?? "collapse") });
    },
    focus: (id: string) => {
      const valid =
        id === "collapse" ||
        (id === "dismiss-all" && state.items.length > 0) ||
        state.items.some((item) => item.id === id);
      if (valid && id !== state.cursor) update({ cursor: id });
    },
    dismiss: (id: string) => {
      const item = state.items.find((entry) => entry.id === id);
      if (item) void dismissOnServer([item]);
    },
    dismissAll: async () => {
      const shown = state.items;
      if (shown.length === 0) return;
      update({ cursor: "collapse" });
      if (await dismissOnServer(shown)) {
        if (shown.some(({ local }) => local === undefined)) await reload();
      }
    },
    choose: (id: string): ChooseResult => {
      const item = state.items.find((entry) => entry.id === id);
      if (!item) return { kind: "removed" };
      if (item.local === "update") return { kind: "reload" };
      void dismissOnServer([item]);
      if (item.url === null) return { kind: "removed" };
      stopCounting();
      update({ mode: "hidden", banner: null });
      return { kind: "open", url: item.url };
    },
    hover: (next: boolean) => {
      hovered = next;
      if (next) stopCounting();
      else count();
    },
    visibility: (next: boolean) => {
      visible = next;
      if (next) count();
      else stopCounting();
    },
  };
}

export type NotificationCenterPort = ReturnType<typeof createNotificationCenter>;

export function formatNotificationTime(created: number, now: number): string {
  const at = new Date(created);
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(today.getDate() - 1);
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  if (sameDay(at, today)) return time;
  if (sameDay(at, yesterday)) return `昨日、${time}`;
  const day = `${pad(at.getMonth() + 1)}/${pad(at.getDate())} ${time}`;
  return at.getFullYear() === today.getFullYear() ? day : `${at.getFullYear()}/${day}`;
}
