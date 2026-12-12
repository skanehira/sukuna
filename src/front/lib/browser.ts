import type { WorkspaceDisplay, WorkspaceStore } from "./workspaces/store";
import { BufferController } from "../buffer/controller";
import { browserClipboard } from "../buffer/clipboard";
import { isThreadRight } from "../buffer/right-window";
import { PositionStore } from "../buffer/position-store";
import { openRoute, parseRoute, type Route } from "./routes";
import { z } from "zod";
import { rightViews } from "./right-views";
const historyState = z.object({
  workspaceId: z.string().optional(),
  revision: z.number().optional(),
  sukunaDepth: z.number().int().nonnegative(),
  sukunaEntry: z.string().optional(),
});
export function watchWorkspaceHistory(
  browser: Window,
  store: WorkspaceStore,
  waiting: () => boolean,
) {
  const open = () =>
    store.open(
      browser.location.pathname + browser.location.search,
      historyState.safeParse(browser.history.state).data ?? {},
    );
  const pop = () => {
    if (waiting()) void open();
  };
  browser.addEventListener("popstate", pop);
  return { open, stop: () => browser.removeEventListener("popstate", pop) };
}
export function createBrowserController(
  browser: Window,
  open: (route: Route) => void,
  workspace?: {
    id: string;
    reset: boolean;
    revision?: number;
    initial?: Pick<WorkspaceDisplay, "url" | "history" | "pushHistory">;
    navigate: WorkspaceStore["navigate"];
    rememberView?: WorkspaceStore["rememberView"];
  },
): { controller: BufferController; dispose: () => void } {
  const positions = new PositionStore(
    browser.sessionStorage,
    {
      schedule: (fn, ms) => {
        const id = browser.setTimeout(fn, ms);
        return () => browser.clearTimeout(id);
      },
    },
    workspace,
  );
  let active = true;
  const initial = workspace?.initial
    ? workspace.initial.history
    : historyState.safeParse(browser.history.state).data;
  let depth = initial?.sukunaDepth ?? 0;
  const stateFor = (entry?: string, sukunaDepth = depth) => ({
    sukunaDepth,
    ...(workspace ? { workspaceId: workspace.id } : {}),
    ...(workspace?.revision ? { revision: workspace.revision } : {}),
    ...(entry === undefined ? {} : { sukunaEntry: entry }),
  });
  const writeHistory = (
    url: string | undefined,
    state: ReturnType<typeof stateFor>,
    push: boolean,
  ) => {
    if (push) browser.history.pushState(state, "", url);
    else browser.history.replaceState(state, "", url);
  };
  writeHistory(
    workspace?.initial?.url,
    stateFor(initial?.sukunaEntry),
    !!workspace?.initial?.pushHistory,
  );
  const controller = new BufferController({
    positions,
    rightViews,
    url: `${browser.location.pathname}${browser.location.search}`,
    entry: initial?.sukunaEntry,
    now: () => browser.performance.now(),
    navigate(destination, entry, replace) {
      if (!active) return;
      const current = parseRoute(browser.location.pathname + browser.location.search);
      const next = parseRoute(destination);
      const sameIssue =
        current.kind === "issue" &&
        next.kind === "issue" &&
        current.id === next.id &&
        current.view !== "edit" &&
        next.view !== "edit";
      const push = !replace && !sameIssue;
      const state = stateFor(entry, depth + Number(push));
      const show = (url: string) => {
        if (!active) return;
        const permitted = destination === url;
        if (!permitted) controller.changeScreen(url);
        const history = permitted ? state : stateFor();
        depth = history.sukunaDepth;
        writeHistory(url, history, permitted && push);
        workspace?.rememberView?.(url, history);
        display(url, history.sukunaEntry);
      };
      if (workspace) return workspace.navigate(destination, show, undefined, { push, state });
      show(destination);
    },
    replaceViewUrl(url, entry) {
      if (!active || workspace?.rememberView?.(url, stateFor(entry)) === false) return;
      browser.history.replaceState(stateFor(entry), "", url);
    },
    back() {
      if (!active || depth === 0) return false;
      controller.beginNavigation();
      browser.history.back();
      return true;
    },
  });
  controller.options.clipboard = browserClipboard(
    browser.document,
    browser.navigator,
    browser.isSecureContext,
    controller.notify,
  );
  const display = (url: string, entry?: string, initial = false) => {
    const route = parseRoute(url);
    const destination =
      route.kind === "conversation" && route.view
        ? route.view
        : route.kind === "project" && route.view
          ? `project-${route.view}`
          : route.kind;
    const storedRight = controller.right.state();
    const restoringThread =
      (storedRight.current !== null && isThreadRight(storedRight.current)) ||
      storedRight.stack.some(isThreadRight);
    if (!initial || restoringThread || ["grep", "files", "changes"].includes(destination)) {
      const previous = controller.right.current;
      controller.right.navigate(destination, route.id ?? "");
      controller.positions.setRight(controller.right.state());
      controller.update({});
      if (previous && !controller.right.current && !route.thread) {
        if (controller.snapshot().active === "right") {
          controller.positions.setActive("main");
          controller.update({ active: "main" });
        }
        controller.focus("main");
      }
    }
    if (route.kind === "conversation" && route.id && route.thread) {
      const current = controller.right.current;
      if (
        !(
          current &&
          isThreadRight(current) &&
          current.target === route.thread &&
          current.parent === route.id
        )
      )
        controller.openRight({ view: "thread", target: route.thread, parent: route.id });
    }
    openRoute(url, open, entry);
  };
  const pop = () => {
    controller.beginNavigation();
    const state = historyState.safeParse(browser.history.state).data;
    depth = state?.sukunaDepth ?? 0;
    const url = `${browser.location.pathname}${browser.location.search}`;
    const show = (next: string) => {
      if (!active) return;
      const entry = next === url ? state?.sukunaEntry : undefined;
      browser.history.replaceState(stateFor(entry), "", next);
      workspace?.rememberView?.(next, stateFor(entry));
      controller.changeScreen(next, entry, true);
      display(next, entry);
    };
    if (workspace) void workspace.navigate(url, show, state ?? {});
    else show(url);
  };
  browser.addEventListener("pagehide", positions.flush);
  browser.addEventListener("popstate", pop);
  display(`${browser.location.pathname}${browser.location.search}`, initial?.sukunaEntry, true);
  return {
    controller,
    dispose() {
      active = false;
      browser.removeEventListener("pagehide", positions.flush);
      browser.removeEventListener("popstate", pop);
      positions.flush();
    },
  };
}
