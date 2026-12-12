import { useMemo, useRef, useSyncExternalStore } from "react";
// oxlint-disable-next-line no-restricted-imports -- 外部システムとの同期: 届いた記録の行と移る先の記録を CodeMirror の既存バッファへ dispatch する
import { useEffect } from "react";
import { collectSubagents } from "../../../shared/conversation/subagents";
import { Buffer, type BufferHandle } from "../../buffer/Buffer";
import { Frame } from "../../buffer/Frame";
import { diffKeys } from "../../buffer/hints";
import type { LineInfo } from "../../buffer/line";
import type { ConversationSession } from "../../lib/conversation/session";
import { subagentColumns, subagentWindowLines } from "../../lib/subagent/lines";
import type { SubagentViewState } from "../../lib/subagent/view-state";
import { conversationDisplay } from "../../pages/conversation/tool-images";

export const subagentView = "subagent";

export function SubagentWindow({
  session,
  agentId,
  state,
  now,
  openChild,
}: {
  session: ConversationSession;
  agentId: string;
  state: SubagentViewState;
  now(this: void): number;
  openChild(this: void, agentId: string): void;
}) {
  const snapshot = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  const view = useSyncExternalStore(state.subscribe, state.snapshot, state.snapshot);
  const handle = useRef<BufferHandle | null>(null);
  const agent = useMemo(
    () =>
      snapshot.data
        ? collectSubagents(session.eventRecords()).find((value) => value.id === agentId)
        : undefined,
    [snapshot, session, agentId],
  );
  const { groups, results, diffs } = view;
  const { controller } = session;
  const bindings = useSyncExternalStore(controller.subscribe, controller.bindingSnapshot);
  const { openKey } = diffKeys(bindings, { controller, view: subagentView });
  const lines = useMemo((): LineInfo[] => {
    if (!snapshot.data) return [{ kind: "skeleton", text: "読み込み中" }];
    if (!agent) return [{ kind: "note", text: "このサブエージェントの記録が見つかりません。" }];
    return subagentWindowLines(agent, {
      conversationId: session.id,
      cwd: snapshot.data.conversation.cwd,
      now: now(),
      openGroups: groups,
      openResults: results,
      openDiffs: diffs,
      openKey,
      toggleGroup: state.toggleGroup,
      toggleResult: state.toggleResult,
      openDiff: state.openDiff,
      openLaunch: openChild,
      openImages: (urls, index) => session.controller.openImageModal(urls, index),
    });
  }, [snapshot, agent, session, state, now, openChild, groups, results, diffs, openKey]);
  const previous = useRef(lines);
  const received = useRef(snapshot);
  const place = (target: BufferHandle) => {
    const record = view.placement;
    if (!record) return;
    const index = target.findSeq(record.seq, record.seqLine) ?? target.findSeq(record.seq);
    if (index !== null) {
      state.place(undefined);
      target.jumpTo(index, { remember: false });
      return;
    }
    const group = previous.current.find((line) => line.seqs?.includes(record.seq));
    if (group?.seqs && !groups.has(group.seqs[0])) state.openGroup(group.seqs[0]);
    else state.place(undefined);
  };
  useEffect(() => {
    const target = handle.current;
    if (!target) return;
    if (previous.current !== lines) {
      const last = previous.current.length - 1;
      const cursor = session.controller.windowPosition("right")?.line;
      const arrived = received.current !== snapshot;
      previous.current = lines;
      received.current = snapshot;
      target.replaceAll(
        lines,
        arrived && cursor === last && lines.length > 0
          ? { position: { line: lines.length - 1 } }
          : undefined,
      );
    }
    place(target);
  });
  return (
    <Frame side="right" title={`サブエージェント: ${agent?.description ?? ""}`}>
      <Buffer
        side="right"
        viewName={subagentView}
        lines={lines}
        columns={subagentColumns}
        display={conversationDisplay(session.id)}
        restorePosition={false}
        ready={snapshot.data !== null}
        onReady={(value) => {
          handle.current = value;
          previous.current = lines;
          received.current = snapshot;
          place(value);
        }}
      />
    </Frame>
  );
}
