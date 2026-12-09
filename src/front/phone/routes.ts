import { parseRoute } from "../lib/routes";

export type PhoneScreen =
  | { kind: "inbox" }
  | { kind: "projects" }
  | { kind: "search"; query: string }
  | { kind: "project"; id: string }
  | { kind: "conversation"; id: string; thread: string | null; tail: boolean }
  | { kind: "issue"; id: string; tail: boolean }
  | { kind: "unavailable" };
export type PhoneTab = "inbox" | "projects" | "search";

export const tabUrls: Record<PhoneTab, string> = {
  inbox: "/",
  projects: "/?tab=projects",
  search: "/search",
};

export function phoneScreen(url: string): PhoneScreen {
  const route = parseRoute(url);
  const params = new URLSearchParams(route.query);
  const tail = params.get("tail") === "1";
  if (route.kind === "home")
    return route.tab === "projects" ? { kind: "projects" } : { kind: "inbox" };
  if (route.kind === "search") return { kind: "search", query: params.get("q") ?? "" };
  if (route.kind === "project" && route.id && !route.view) return { kind: "project", id: route.id };
  if (route.kind === "conversation" && route.id && !route.view)
    return { kind: "conversation", id: route.id, thread: route.thread ?? null, tail };
  if (route.kind === "issue" && route.id) return { kind: "issue", id: route.id, tail };
  return { kind: "unavailable" };
}

function parentUrl(url: string): string {
  const screen = phoneScreen(url);
  return screen.kind === "conversation" && screen.thread
    ? `/conversations/${encodeURIComponent(screen.id)}`
    : "/";
}

export type PhoneNavigation = {
  current(this: void): string;
  subscribe(this: void, listener: () => void): () => void;
  open(this: void, url: string): void;
  replace(this: void, url: string): void;
  back(this: void): void;
};

type HistoryWindow = Pick<
  Window,
  "location" | "history" | "addEventListener" | "removeEventListener"
>;

export function createHistoryNavigation(browser: HistoryWindow): PhoneNavigation {
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const depth = (): number => {
    const state = browser.history.state as { phoneDepth?: unknown } | null;
    return typeof state?.phoneDepth === "number" ? state.phoneDepth : 0;
  };
  const current = () => `${browser.location.pathname}${browser.location.search}`;
  const replace = (url: string) => {
    browser.history.replaceState({ phoneDepth: depth() }, "", url);
    notify();
  };
  return {
    current,
    subscribe: (listener) => {
      if (listeners.size === 0) browser.addEventListener("popstate", notify);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) browser.removeEventListener("popstate", notify);
      };
    },
    open: (url) => {
      browser.history.pushState({ phoneDepth: depth() + 1 }, "", url);
      notify();
    },
    replace,
    back: () => {
      if (depth() > 0) browser.history.back();
      else replace(parentUrl(current()));
    },
  };
}
