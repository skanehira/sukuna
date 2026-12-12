import type { ScreenContent } from "../../App";
import type {
  BufferController,
  FeatureModal,
  HeldKey,
  KeyHold,
  ReturnPoint,
} from "../../buffer/controller";
import type { RightView } from "../../buffer/right-window";
import { createCloseConfirmModal } from "../../components/lifecycle/CloseConfirmModal";
import {
  ConversationList,
  listTitle,
  issueDelete,
} from "../../components/lifecycle/ConversationList";
import { SearchResults, searchTitle } from "../../components/lifecycle/SearchResults";
import { ThreadPreview, threadView } from "../../components/lifecycle/ThreadPreview";
import type { LifecycleClock, LifecycleFeed } from "../../components/lifecycle/use-lifecycle";
import { ConversationApiError } from "../conversation/api";
import type { Conversation, ConversationApi } from "../conversation/types";
import { parseRoute, routeUrl, type Route } from "../routes";
import type { LifecycleApi } from "./api";
import {
  checkingMessage,
  closeFailureMessage,
  closingMessage,
  hasRemaining,
  initialCloseFlow,
  stepCloseFlow,
  type CloseFlowEffect,
  type CloseFlowEvent,
  type CloseFlowState,
} from "./close-flow";
import { firstKeys } from "../../buffer/hints";
import { closedMessage } from "./closing-worktree";

export type LifecycleOptions = {
  api: LifecycleApi;
  closing?: ReturnType<typeof createCloseRunner>;
};

type CloseRequest = { id: string; title: string; projectId: string; back: ReturnPoint };

function failureOf(error: unknown): { status: number | null; message: string } {
  if (error instanceof ConversationApiError)
    return { status: error.status, message: error.message };
  return {
    status: null,
    message: error instanceof Error ? error.message : "会話を閉じられませんでした",
  };
}

type CloseScreen = {
  api: Pick<LifecycleApi, "closingSummary" | "close">;
  controller: BufferController;
  reloadListings?: () => Promise<void>;
};

export function createCloseRunner() {
  let screen: CloseScreen | undefined;
  let suspended = false;
  const waiting: (() => void)[] = [];
  const sent = new Set<CloseRequest>();
  function deliver(action: () => void) {
    if (suspended || !screen) waiting.push(action);
    else action();
  }
  function flush() {
    if (!suspended && screen) waiting.splice(0).forEach(deliver);
  }
  function resume() {
    suspended = false;
    flush();
  }
  let state: CloseFlowState<CloseRequest> = initialCloseFlow;
  let hold: KeyHold | null = null;
  let heldKeys: HeldKey[] | undefined;
  let modal: FeatureModal | null = null;
  const pending = (request: number) =>
    (state.kind === "checking" || state.kind === "closing") && state.request === request;
  const dispatch = (event: CloseFlowEvent<CloseRequest>) => {
    const owner =
      event.type === "failed" && state.kind !== "idle" ? state.target.projectId : undefined;
    const step = stepCloseFlow(state, event);
    state = step.state;
    step.effects.forEach((effect) => perform(effect, owner));
  };
  const clearMessage = () => {
    const shown = screen?.controller.snapshot().notice?.message;
    if (shown === checkingMessage || shown === closingMessage)
      screen?.controller.update({ notice: null });
  };
  const check = async (id: string, request: number) => {
    if (!screen) return;
    try {
      const summary = await screen.api.closingSummary(id);
      const checked = () => {
        if (!pending(request) || !screen) return;
        if (!hasRemaining(summary) && hold?.waiting()) {
          waiting.push(checked);
          return;
        }
        const { confirmation, modal: shown, imageModal } = screen.controller.snapshot();
        dispatch({
          type: "checked",
          summary,
          modalAvailable: !confirmation && !shown && !imageModal,
        });
      };
      deliver(checked);
    } catch (error) {
      deliver(() => {
        if (pending(request)) dispatch({ type: "failed", ...failureOf(error) });
      });
    }
  };
  function report(target: CloseRequest, message: string, level: "info" | "error" = "info") {
    if (sent.delete(target))
      screen?.controller.notify(message, level, { projectId: target.projectId });
  }
  const notifyClosed = (target: CloseRequest, worktree: Parameters<typeof closedMessage>[1]) => {
    if (!screen) return;
    const listKey = firstKeys(screen.controller.entries(), "normal", "conversation.list");
    report(target, closedMessage(target.title, worktree, listKey));
  };
  const close = async (target: CloseRequest, stopIfWorking: boolean, request: number) => {
    if (!screen) return;
    sent.add(target);
    try {
      const { worktree } = await screen.api.close(target.id, stopIfWorking);
      deliver(() => {
        if (pending(request)) dispatch({ type: "closed", worktree });
        else notifyClosed(target, worktree);
      });
    } catch (error) {
      const { status, message } = failureOf(error);
      deliver(() => {
        if (pending(request)) {
          sent.delete(target);
          dispatch({ type: "failed", status, message });
        } else report(target, closeFailureMessage(status, message), "error");
      });
    }
  };
  const finish = async (target: CloseRequest, worktree: Parameters<typeof closedMessage>[1]) => {
    if (!screen) return;
    const { controller, reloadListings } = screen;
    const route = parseRoute(controller.options.url ?? "/");
    if (route.kind === "conversation" && route.id === target.id) await controller.navigate("/");
    else await reloadListings?.();
    deliver(() => notifyClosed(target, worktree));
  };
  function perform(effect: CloseFlowEffect<CloseRequest>, projectId?: string) {
    switch (effect.kind) {
      case "check":
        void check(effect.id, effect.request);
        return;
      case "close":
        if (state.kind === "closing")
          void close(state.target, effect.stopIfWorking, effect.request);
        return;
      case "holdKeys":
        hold = screen!.controller.holdKeys(
          () => dispatch({ type: "cancel" }),
          heldKeys && state.kind === "checking"
            ? { keys: heldKeys, point: state.target.back, ready: flush }
            : undefined,
        );
        heldKeys = undefined;
        return;
      case "releaseKeys":
        heldKeys = undefined;
        hold?.end(effect.deliver);
        hold = null;
        return;
      case "openModal":
        modal = createCloseConfirmModal({
          title: effect.target.title,
          summary: effect.summary,
          confirm: () =>
            deliver(() => {
              if (state.kind === "confirming" && state.target === effect.target)
                dispatch({ type: "confirm" });
            }),
          cancel: () => dispatch({ type: "cancel" }),
        });
        screen!.controller.openModal(modal, effect.target.back);
        return;
      case "closeModal":
        if (modal) screen?.controller.closeModal(modal, effect.restore);
        modal = null;
        return;
      case "notify":
        screen?.controller.notify(
          effect.message,
          effect.level,
          projectId ? { projectId } : undefined,
        );
        return;
      case "clearMessage":
        clearMessage();
        return;
      case "finish":
        void finish(effect.target, effect.worktree);
        return;
    }
  }
  return {
    open(id: string, title: string, projectId: string) {
      if (!screen || suspended) return;
      if ([...sent].some((target) => target.id === id)) {
        screen.controller.notify(closingMessage);
        return;
      }
      dispatch({
        type: "open",
        target: {
          id,
          title: title || "(題名なし)",
          projectId,
          back: screen.controller.returnPoint(),
        },
      });
    },
    suspend() {
      suspended = true;
    },
    resume,
    retain(projectIds: readonly string[] | undefined, sameScreen: boolean) {
      for (const target of sent)
        if (projectIds && !projectIds.includes(target.projectId)) sent.delete(target);
      if (
        state.kind !== "idle" &&
        (!sameScreen || state.kind === "closing" || !projectIds?.includes(state.target.projectId))
      )
        dispatch({ type: "navigate" });
    },
    start(next: CloseScreen) {
      screen = next;
      const { controller } = next;
      const unsubscribe = controller.onLeave(() => dispatch({ type: "navigate" }));
      if (state.kind === "checking") {
        perform({ kind: "holdKeys" });
        controller.update({ notice: { message: checkingMessage, kind: "info" } });
      } else if (state.kind === "confirming") {
        perform({ kind: "openModal", target: state.target, summary: state.summary });
      }
      resume();
      return () => {
        unsubscribe();
        heldKeys = hold?.take();
        hold = null;
        modal = null;
        clearMessage();
        screen = undefined;
      };
    },
  };
}

export function createLifecycleWorkspace({
  api,
  closing = createCloseRunner(),
  controller,
  conversations,
  subscribe,
  clock,
  showConversation,
  lookup,
  reloadListings,
}: LifecycleOptions & {
  controller: BufferController;
  conversations: ConversationApi;
  subscribe: LifecycleFeed;
  clock: LifecycleClock;
  showConversation: (id: string) => () => void;
  lookup: (id: string) => Conversation | undefined;
  reloadListings?: () => Promise<void>;
}) {
  const openClose = () => {
    const route = parseRoute(controller.options.url ?? "/");
    const conversation = route.id ? lookup(route.id) : undefined;
    if (
      route.kind === "issue" ||
      (route.kind === "conversation" && conversation?.kind === "issue")
    ) {
      controller.notify("締めくくれるのは会話です。" + issueDelete(controller), "error");
      return;
    }
    if (route.kind === "conversation" && !route.view && conversation?.kind === "chat") {
      closing.open(conversation.id, conversation.title, conversation.projectId);
      return;
    }
    controller.notify("締めくくる操作は会話の表示で使えます", "error");
  };
  const openList = () => controller.navigate("/convs");
  const find = (args: string[]) => {
    const q = args.join(" ").trim();
    if (!q) return controller.notify("検索する語を入れてください", "error");
    if (Array.from(q).length > 200)
      return controller.notify("検索する語は 200 文字までです", "error");
    return controller.navigate(
      routeUrl({ kind: "search", query: new URLSearchParams({ q }).toString() }),
    );
  };
  return {
    closeFromRow(id: string, title: string, projectId: string) {
      closing.open(id, title, projectId);
    },
    start() {
      const unregister = [
        closing.start({ api, controller, reloadListings }),
        controller.actions.register({
          name: "conversation.close",
          label: "会話を締めくくる",
          group: "開く・戻る",
          where: "会話",
          views: ["conversation", "issue"],
          run: openClose,
        }),
        controller.actions.register({
          name: "conversation.list",
          label: listTitle,
          group: "開く・戻る",
          where: "どこでも",
          run: openList,
        }),
        controller.actions.register({
          name: "search.open",
          label: searchTitle,
          group: "そのほか",
          where: "どこでも",
          run: () => controller.openCommand("find "),
        }),
        controller.commands.register({
          name: "close",
          label: "会話を締めくくる",
          where: "会話",
          run: openClose,
        }),
        controller.commands.register({ name: "convs", label: listTitle, run: openList }),
        controller.commands.register({ name: "find", label: searchTitle, run: find }),
      ];
      return () => unregister.forEach((remove) => remove());
    },
    screen(route: Route): ScreenContent | undefined {
      if (route.kind === "convs")
        return {
          kind: "ready",
          fullWindow: true,
          title: listTitle,
          content: (
            <ConversationList
              api={api}
              conversations={conversations}
              controller={controller}
              subscribe={subscribe}
              clock={clock}
            />
          ),
        };
      if (route.kind !== "search") return;
      const query = new URLSearchParams(route.query).get("q")?.trim() ?? "";
      if (Array.from(query).length > 200)
        return {
          kind: "error",
          error: { code: "invalid_input", message: "検索する語は 200 文字までです" },
        };
      return {
        kind: "ready",
        fullWindow: true,
        title: searchTitle,
        content: (
          <SearchResults
            query={query}
            api={api}
            conversations={conversations}
            subscribe={subscribe}
            clock={clock}
          />
        ),
      };
    },
    right(view: RightView) {
      if (view.view === threadView) {
        const route = parseRoute(controller.options.url ?? "/");
        if (route.kind !== "conversation" || !route.id || route.thread !== view.target) return null;
        return (
          <ThreadPreview
            key={view.target}
            id={view.target}
            parentId={route.id}
            api={conversations}
            subscribe={subscribe}
            showConversation={showConversation}
          />
        );
      }
      return null;
    },
  };
}
