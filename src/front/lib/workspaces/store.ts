import { z } from "zod";
import type { ServerMessage } from "../../../shared/ws";
import type { Workspace, WorkspaceTarget } from "../../../shared/api/workspaces";
import { parseRoute } from "../routes";
import { transition, type TabState, type TabEvent } from "./transition";

type WorkspaceApi = {
  list(): Promise<Workspace[]>;
  create(name: string): Promise<Workspace>;
  contains(id: string, kind: WorkspaceTarget["kind"], target: string): Promise<boolean>;
  homeTerminal(id: string, workspaceId: string): Promise<boolean>;
};
export type WorkspaceDisplay = {
  space: Workspace;
  url: string;
  reset: boolean;
  revision?: number;
  history?: HistoryEntry;
  note?: { projectId: string; text: string };
  sameScreen?: boolean;
  pushHistory?: boolean;
};
type InboxCheck = { signal: AbortSignal; subscribe: () => Promise<boolean> };
type SavedProject = { project: string; note?: string };
type Destination = {
  id: string | null;
  url: string;
  reset: boolean;
  history?: HistoryEntry;
  saved?: SavedProject & { workspaceId: string };
  navigation?: { push: boolean; state: HistoryEntry };
};
type Snapshot = { spaces: Workspace[]; selected: Workspace | null; failed: boolean };
export type HistoryEntry = {
  workspaceId?: string;
  revision?: number;
  sukunaDepth?: number;
  sukunaEntry?: string;
};
const selectionKey = "sukuna:workspace";
const membershipSchema = z.object({
  projectIds: z.array(z.string()),
  revision: z.number().int().nonnegative(),
});
async function allowed(
  api: WorkspaceApi,
  space: Workspace,
  url: string,
  revision: number,
  history?: HistoryEntry,
) {
  if (history?.workspaceId && history.workspaceId !== space.id) return false;
  const { kind, id, query, thread } = parseRoute(url);
  if (kind === "search")
    return !history || (history.workspaceId === space.id && (history.revision ?? 0) === revision);
  if (kind === "settings") {
    const project = new URLSearchParams(query).get("project");
    return project === null || space.projectIds.includes(project);
  }
  if (kind === "project") return id !== undefined && space.projectIds.includes(id);
  if (id && (kind === "issue" || kind === "conversation" || kind === "terminal")) {
    if (!(await api.contains(space.id, kind, id)))
      return kind === "terminal" && api.homeTerminal(id, space.id);
    if (thread) return api.contains(space.id, "conversation", thread);
  }
  return true;
}

function sameMembers(left: Workspace, right: Workspace | undefined): right is Workspace {
  return (
    !!right &&
    left.id === right.id &&
    left.projectIds.length === right.projectIds.length &&
    left.projectIds.every((id, index) => id === right.projectIds[index])
  );
}

export function createWorkspaceStore({
  api,
  storage,
  display,
  suspend,
  verified,
  reportMoveFailure,
}: {
  api: WorkspaceApi;
  storage: Pick<Storage, "getItem" | "setItem">;
  display: (value: WorkspaceDisplay | null, temporary?: boolean) => void;
  suspend?: () => (() => void) | undefined;
  verified?: () => void;
  reportMoveFailure?: (message: string) => void;
}) {
  let state: TabState = { phase: "unselected", request: 0, failed: false };
  let snapshot: Snapshot = { spaces: [], selected: null, failed: false };
  let operation = 0;
  let destination: Destination = { id: null, url: "/", reset: false };
  let confirmed: Destination | undefined;
  let resume: (() => void) | undefined;
  let connecting: (InboxCheck & { pending?: Promise<boolean>; subscribed?: boolean }) | undefined;
  let candidates = 0;
  const memberships = new Map<string, { projectIds: string[]; revision: number }>();
  function rememberMembers(spaces: Workspace[]) {
    for (const space of spaces) {
      const key = "sukuna:members:" + space.id;
      let previous = memberships.get(space.id);
      if (!previous) {
        const raw = storage.getItem(key);
        if (raw) {
          try {
            previous = membershipSchema.safeParse(JSON.parse(raw)).data;
          } catch {
            previous = undefined;
          }
        }
      }
      const lost = previous?.projectIds.some((id) => !space.projectIds.includes(id)) ?? false;
      const revision = (previous?.revision ?? 0) + Number(lost);
      if (previous && sameMembers(space, { ...space, projectIds: previous.projectIds })) {
        memberships.set(space.id, previous);
        continue;
      }
      const next = { projectIds: space.projectIds, revision };
      memberships.set(space.id, next);
      storage.setItem(key, JSON.stringify(next));
    }
  }
  const reconnects = new Set<() => void>();
  function finishChecks() {
    const ready = resume;
    resume = undefined;
    ready?.();
    if (state.phase === "checking") return;
    reconnects.forEach((done) => done());
    reconnects.clear();
  }
  const creating = new Set<string>();
  let saving = false;
  const listeners = new Set<() => void>();
  function send(event: TabEvent) {
    const result = transition(state, event);
    state = result.state;
    return result.effect;
  }
  function publish(spaces: Workspace[], selected: Workspace | null) {
    snapshot = { spaces, selected, failed: state.failed };
    listeners.forEach((listener) => listener());
  }
  function fail(request: number) {
    if (send({ type: "failure", request }) !== "retry") return;
    confirmed = undefined;
    publish(snapshot.spaces, null);
    display(null);
  }
  async function verify(event: TabEvent, target: Destination, show?: (url: string) => void) {
    if (send(event) !== "verify") return;
    destination = target;
    const request = state.request;
    candidates++;
    const resuming = target === confirmed;
    if (resuming || show) resume ??= suspend?.();
    else if (snapshot.selected || confirmed) {
      connecting = undefined;
      publish([], null);
      if (event.type === "changed" || event.type === "request") display(null, true);
      else display(null);
    }
    try {
      const spaces = await api.list();
      if (request !== state.request || state.phase !== "checking") return;
      rememberMembers(spaces);
      const saved = target.saved;
      const moved =
        saved &&
        spaces.find((s) => s.id === saved.workspaceId && s.projectIds.includes(saved.project));
      const space =
        moved ??
        spaces.find((s) => s.id === target.id) ??
        (spaces.length === 1 ? spaces[0] : undefined);
      const revision = space ? memberships.get(space.id)!.revision : 0;
      const next =
        moved && saved ? "/settings?project=" + encodeURIComponent(saved.project) : target.url;
      const requestedHistory = target.history ?? target.navigation?.state;
      const permitted = !!space && (await allowed(api, space, next, revision, requestedHistory));
      if (request !== state.request || state.phase !== "checking") return;
      const changed =
        !!confirmed && (confirmed.id !== space?.id || confirmed.history?.revision !== revision);
      if (permitted && !changed && connecting && !connecting.subscribed) {
        const connection = connecting;
        const accepted = await (connection.pending ??= connection.subscribe());
        if (request !== state.request || state.phase !== "checking") return;
        if (!accepted) {
          fail(request);
          return;
        }
        connection.subscribed = true;
        await verify(event, target, show);
        return;
      }
      const effect = send({ type: "response", request, selected: !!space });
      if (effect === "none") return;
      if (!space) {
        confirmed = undefined;
        publish(spaces, null);
        display(null);
        return;
      }
      const route = parseRoute(next);
      const missing =
        event.type === "open" &&
        spaces.length === 1 &&
        !target.history?.workspaceId &&
        !route.thread &&
        (route.kind === "issue" || route.kind === "conversation");
      const url = permitted ? next : missing ? "/not-found" : "/";
      const reset = target.reset || !permitted || changed;
      const history = {
        ...(permitted && !target.reset ? requestedHistory : {}),
        workspaceId: space.id,
        revision,
      };
      destination = confirmed = { id: space.id, url, reset: false, history };
      storage.setItem(selectionKey, space.id);
      publish(spaces, space);
      if (resuming && !reset) return;
      if (show && !changed) show(url);
      else
        display({
          space,
          url,
          reset,
          ...(revision ? { revision } : {}),
          ...(history.sukunaDepth !== undefined ? { history } : {}),
          ...(permitted && target.navigation?.push ? { pushHistory: true } : {}),
          ...(moved && saved?.note ? { note: { projectId: saved.project, text: saved.note } } : {}),
          ...(resuming && permitted && target.id === space.id ? { sameScreen: true } : {}),
        });
    } catch {
      fail(request);
    } finally {
      if (request === state.request) {
        connecting = undefined;
        finishChecks();
      }
      if (request === state.request && state.phase === "visible") verified?.();
    }
  }
  function refresh() {
    return verify({ type: "changed", membership: true }, destination);
  }
  async function refreshCandidates() {
    if (state.phase === "checking") return refresh();
    const id = ++candidates;
    try {
      const spaces = await api.list();
      if (id !== candidates) return;
      const current = spaces.find((s) => s.id === snapshot.selected?.id);
      if (snapshot.selected && !sameMembers(snapshot.selected, current)) return refresh();
      publish(spaces, current ?? null);
    } catch {
      if (id === candidates && !snapshot.selected && !state.failed) await refresh();
    }
  }
  return {
    snapshot: () => snapshot,
    operation: () => operation,
    saving: () => saving,
    subscribe(this: void, listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open(next: string, history: HistoryEntry = {}) {
      operation++;
      return verify(
        { type: "open" },
        { id: storage.getItem(selectionKey), url: next, reset: false, history },
      );
    },
    select(id: string) {
      if (snapshot.selected?.id === id && state.phase === "visible") return;
      operation++;
      storage.setItem(selectionKey, id);
      return verify({ type: "switch" }, { id, url: "/", reset: true });
    },
    navigate(
      this: void,
      next: string,
      show: (url: string) => void,
      history?: HistoryEntry,
      navigation?: Destination["navigation"],
    ) {
      operation++;
      return verify(
        { type: history ? "history" : "navigate" },
        { id: destination.id, url: next, reset: false, history, navigation },
        show,
      );
    },
    rememberView(this: void, url: string, history: HistoryEntry) {
      if (state.phase !== "visible" || history.workspaceId !== destination.id) return false;
      if (url !== destination.url) {
        const previous = parseRoute(destination.url);
        const next = parseRoute(url);
        if (previous.kind !== "issue" || next.kind !== "issue" || previous.id !== next.id)
          return false;
      }
      destination = confirmed = {
        ...destination,
        url,
        history: { ...history, revision: history.revision ?? 0 },
      };
      return true;
    },
    refresh,
    async reconnect(verifyServer?: () => Promise<boolean>, inbox?: InboxCheck) {
      const request = state.request;
      if (verifyServer) {
        resume ??= suspend?.();
        let ready = false;
        try {
          ready = await verifyServer();
        } finally {
          if (!ready && request === state.request && state.phase !== "checking") finishChecks();
        }
        if (!ready) return false;
      }
      if (inbox?.signal.aborted) return false;
      const connection = inbox && { ...inbox };
      connecting = connection;
      const disconnected = () => {
        if (connecting !== connection || state.phase !== "checking") return;
        connecting = undefined;
        fail(state.request);
        finishChecks();
      };
      connection?.signal.addEventListener("abort", disconnected);
      try {
        if (request === state.request || (inbox && state.phase === "visible")) void refresh();
        if (state.phase === "checking") await new Promise<void>((done) => reconnects.add(done));
        return state.phase === "visible" && !inbox?.signal.aborted;
      } finally {
        connection?.signal.removeEventListener("abort", disconnected);
      }
    },
    receive(this: void, message?: ServerMessage) {
      if (!message) return state.failed ? refreshCandidates() : refresh();
      if (message.topic !== "inbox" || message.type !== "changed") return;
      const { project_ids, conversation_ids, issue_ids } = message.payload;
      if (
        !project_ids ||
        conversation_ids?.length ||
        issue_ids?.length ||
        message.payload.membership_changed === false
      )
        return;
      return project_ids.length && !state.failed ? refresh() : refreshCandidates();
    },
    create(name: string) {
      const key = name.trim();
      if (creating.has(key)) throw new Error("同じ名前で作成中です。完了をお待ちください。");
      creating.add(key);
      return api
        .create(key)
        .then(async (space) => {
          await refreshCandidates();
          return space;
        })
        .finally(() => creating.delete(key));
    },
    async move(id: string, write: () => Promise<string>, token: number, origin: string) {
      try {
        return await this.save(id, write, token);
      } catch (error) {
        if (state.phase === "checking") await new Promise<void>((done) => reconnects.add(done));
        if (operation !== token || snapshot.selected?.id !== origin) return true;
        if (!reportMoveFailure) throw error;
        reportMoveFailure(
          error instanceof Error
            ? error.message
            : "所属を変更できませんでした。もう一度お試しください。",
        );
        return true;
      }
    },
    async save(
      id: string,
      write: () => Promise<string | SavedProject>,
      token = operation,
      active = () => true,
    ) {
      if (saving) return false;
      saving = true;
      try {
        const result = await write();
        if (token !== operation || !active()) {
          if (state.phase !== "unselected") await refresh();
          return true;
        }
        const saved = typeof result === "string" ? { project: result } : result;
        await verify(
          { type: "request" },
          { id: destination.id, url: "/", reset: true, saved: { ...saved, workspaceId: id } },
        );
        return true;
      } catch (error) {
        if (state.phase !== "unselected") await refresh();
        throw error;
      } finally {
        saving = false;
      }
    },
    close() {
      operation++;
      candidates++;
      confirmed = undefined;
      send({ type: "close" });
      display(null);
      finishChecks();
    },
  };
}
export type WorkspaceStore = ReturnType<typeof createWorkspaceStore>;
