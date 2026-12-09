import type { ScreenContent } from "../../App";
import type { BufferController, FeatureModal, KeyHold, ReturnPoint } from "../../buffer/controller";
import type { RightView } from "../../buffer/right-window";
import { createCloseConfirmModal } from "../../components/lifecycle/CloseConfirmModal";
import { ConversationList, listTitle } from "../../components/lifecycle/ConversationList";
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
  initialCloseFlow,
  stepCloseFlow,
  type CloseFlowEffect,
  type CloseFlowEvent,
  type CloseFlowState,
} from "./close-flow";
import { closedMessage } from "./closing-worktree";

export type LifecycleOptions = { api: LifecycleApi };

type CloseRequest = { id: string; title: string; back: ReturnPoint };

function failureOf(error: unknown): { status: number | null; message: string } {
  if (error instanceof ConversationApiError)
    return { status: error.status, message: error.message };
  return {
    status: null,
    message: error instanceof Error ? error.message : "会話を閉じられませんでした",
  };
}

function createCloseRunner({
  api,
  controller,
  reloadListings,
}: {
  api: LifecycleApi;
  controller: BufferController;
  reloadListings?: () => Promise<void>;
}) {
  let state: CloseFlowState<CloseRequest> = initialCloseFlow;
  let hold: KeyHold | null = null;
  let modal: FeatureModal | null = null;
  let opening = controller.screenOpening();
  const pending = (request: number) =>
    (state.kind === "checking" || state.kind === "closing") && state.request === request;
  const dispatch = (event: CloseFlowEvent<CloseRequest>) => {
    const step = stepCloseFlow(state, event);
    state = step.state;
    step.effects.forEach(perform);
  };
  const clearMessage = () => {
    const shown = controller.snapshot().notice?.message;
    if (shown === checkingMessage || shown === closingMessage) controller.update({ notice: null });
  };
  const check = async (id: string, request: number) => {
    try {
      const summary = await api.closingSummary(id);
      if (!pending(request)) return;
      const { confirmation, modal: shown, imageModal } = controller.snapshot();
      dispatch({
        type: "checked",
        summary,
        modalAvailable: !confirmation && !shown && !imageModal,
      });
    } catch (error) {
      if (pending(request)) dispatch({ type: "failed", ...failureOf(error) });
    }
  };
  const close = async (target: CloseRequest, stopIfWorking: boolean, request: number) => {
    try {
      const { worktree } = await api.close(target.id, stopIfWorking);
      if (pending(request)) dispatch({ type: "closed", worktree });
      else controller.notify(closedMessage(target.title, worktree));
    } catch (error) {
      const { status, message } = failureOf(error);
      if (pending(request)) dispatch({ type: "failed", status, message });
      else controller.notify(closeFailureMessage(status, message), "error");
    }
  };
  const finish = async (target: CloseRequest, message: string) => {
    const route = parseRoute(controller.options.url ?? "/");
    if (route.kind === "conversation" && route.id === target.id) await controller.navigate("/");
    else await reloadListings?.();
    controller.notify(message);
  };
  function perform(effect: CloseFlowEffect<CloseRequest>) {
    switch (effect.kind) {
      case "check":
        opening = controller.screenOpening();
        void check(effect.id, effect.request);
        return;
      case "close":
        if (state.kind === "closing")
          void close(state.target, effect.stopIfWorking, effect.request);
        return;
      case "holdKeys":
        hold = controller.holdKeys(() => dispatch({ type: "cancel" }));
        return;
      case "releaseKeys":
        hold?.end(effect.deliver);
        hold = null;
        return;
      case "openModal":
        modal = createCloseConfirmModal({
          title: effect.target.title,
          summary: effect.summary,
          confirm: () => dispatch({ type: "confirm" }),
          cancel: () => dispatch({ type: "cancel" }),
        });
        controller.openModal(modal, effect.target.back);
        return;
      case "closeModal":
        if (modal) controller.closeModal(modal, effect.restore);
        modal = null;
        return;
      case "notify":
        controller.notify(effect.message, effect.level);
        return;
      case "clearMessage":
        clearMessage();
        return;
      case "finish":
        void finish(effect.target, effect.message);
        return;
    }
  }
  return {
    open(id: string, title: string) {
      dispatch({
        type: "open",
        target: { id, title: title || "(題名なし)", back: controller.returnPoint() },
      });
    },
    start() {
      return controller.subscribe(() => {
        if (state.kind !== "idle" && controller.screenOpening() !== opening)
          dispatch({ type: "navigate" });
      });
    },
  };
}

export function createLifecycleWorkspace({
  api,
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
  const closing = createCloseRunner({ api, controller, reloadListings });
  const openClose = () => {
    const route = parseRoute(controller.options.url ?? "/");
    const conversation = route.id ? lookup(route.id) : undefined;
    if (
      route.kind === "issue" ||
      (route.kind === "conversation" && conversation?.kind === "issue")
    ) {
      controller.notify(
        "締めくくれるのは会話です。issue は、一覧・ツリー・プロジェクトの画面で dd を押して取り下げます",
        "error",
      );
      return;
    }
    if (route.kind === "conversation" && !route.view && conversation?.kind === "chat") {
      closing.open(conversation.id, conversation.title);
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
    closeFromRow(id: string, title: string) {
      closing.open(id, title);
    },
    start() {
      const unregister = [
        closing.start(),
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
