import type { ReactNode } from "react";
// oxlint-disable-next-line no-restricted-imports -- ネットワーク購読: 右に出ているあいだ、主のウィンドウに無い会話 (スレッド) の記録を購読する
import { useEffect } from "react";
import { collectSubagents } from "../../../shared/conversation/subagents";
import type { BufferController, RecordTarget } from "../../buffer/controller";
import { isThreadRight, type RightView } from "../../buffer/right-window";
import { SubagentList, subagentListView } from "../../components/subagent/SubagentList";
import { SubagentWindow, subagentView } from "../../components/subagent/SubagentWindow";
import type { ConversationSession } from "../conversation/session";
import { SubagentViewState } from "./view-state";

const sendNotice = "サブエージェントの表示からは送れません。会話の AI に指示を送ってください";

function Following({ follow, children }: { follow(this: void): () => void; children: ReactNode }) {
  useEffect(() => follow(), [follow]);
  return children;
}

export function createSubagentWorkspace({
  controller,
  now,
  session,
  mainSession,
  follow,
}: {
  controller: BufferController;
  now(this: void): number;
  session(this: void, id: string): ConversationSession | undefined;
  mainSession(this: void): { session: ConversationSession; parent: string } | undefined;
  follow(this: void, session: ConversationSession): () => void;
}) {
  const following = new Map<ConversationSession, () => () => void>();
  const followOf = (value: ConversationSession) => {
    const subscribe = following.get(value) ?? (() => follow(value));
    following.set(value, subscribe);
    return subscribe;
  };
  const states = new Map<string, SubagentViewState>();
  const stateOf = (target: string) => {
    const state = states.get(target) ?? new SubagentViewState();
    states.set(target, state);
    return state;
  };
  const open = (conversationId: string, agentId: string, parent: string, record?: RecordTarget) => {
    const target = `${conversationId}/${agentId}`;
    stateOf(target).place(record);
    controller.openRight({ view: subagentView, target, parent });
  };
  const attach = (value: ConversationSession, parent: string) => {
    value.openSubagent = (agentId, record) => {
      const main = mainSession();
      open(value.id, agentId, main?.session === value ? main.parent : parent, record);
    };
  };
  const openList = () => {
    const right = controller.right.current;
    if (controller.snapshot().active === "right" && right && isThreadRight(right) && right.parent) {
      controller.openRight({ view: subagentListView, target: right.target, parent: right.parent });
      return;
    }
    const main = mainSession();
    if (main)
      controller.openRight({
        view: subagentListView,
        target: main.session.id,
        parent: main.parent,
      });
    else controller.notify("会話を開くと、サブエージェントの一覧を使えます。");
  };
  const watchStatus = () => {
    let watched: ConversationSession | undefined;
    let unwatch: (() => void) | undefined;
    let counted = -1;
    let running = 0;
    let shown: string | null = null;
    let clear: (() => void) | undefined;
    const refresh = () => {
      const current = mainSession()?.session;
      if (current !== watched) {
        unwatch?.();
        watched = current;
        counted = -1;
        unwatch = current?.subscribe(() => queueMicrotask(refresh));
      }
      const records = current?.eventRecords() ?? [];
      if (records.length !== counted) {
        counted = records.length;
        running = collectSubagents(records).filter((agent) => agent.status === "running").length;
      }
      const text = running ? `サブエージェント 動作中 ${running}` : null;
      if (text === shown) return;
      shown = text;
      clear?.();
      clear = text ? controller.registerStatusItem("subagents", text, "doing") : undefined;
    };
    const stop = controller.subscribe(refresh);
    refresh();
    return () => {
      stop();
      unwatch?.();
      clear?.();
    };
  };
  return {
    attach,
    start() {
      const removers = [
        controller.actions.register({
          name: "subagent.list",
          label: "サブエージェントの一覧",
          group: "質問と指示",
          where: "会話",
          run: openList,
        }),
        ...["prompt.open", "stock.question", "stock.instruct"].map((name) =>
          controller.registerActionInterceptor(name, {
            views: [subagentView],
            run: () => {
              controller.notify(sendNotice);
              return true;
            },
          }),
        ),
        controller.setVisualHints(subagentView, [
          ["y", "コピー"],
          ["Esc", "やめる"],
        ]),
        watchStatus(),
      ];
      return () => removers.forEach((remove) => remove());
    },
    right(view: RightView): ReactNode | null {
      if (view.view === subagentListView) {
        const value = session(view.target);
        const parent = view.parent ?? view.target;
        return value ? (
          <Following key={view.target} follow={followOf(value)}>
            <SubagentList
              session={value}
              now={now}
              open={(agent) => open(value.id, agent.id, parent)}
            />
          </Following>
        ) : null;
      }
      if (view.view !== subagentView) return null;
      const split = view.target.indexOf("/");
      const value = session(view.target.slice(0, split));
      const agentId = view.target.slice(split + 1);
      const parent = view.parent ?? value?.id ?? "";
      return value && split > 0 ? (
        <Following key={view.target} follow={followOf(value)}>
          <SubagentWindow
            session={value}
            agentId={agentId}
            state={stateOf(view.target)}
            now={now}
            openChild={(child) =>
              value.subagentStarted(child)
                ? open(value.id, child, parent)
                : controller.notify("このツールの実行では、サブエージェントが始まっていません")
            }
          />
        </Following>
      ) : null;
    },
  };
}
