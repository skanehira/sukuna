import { useMemo, useSyncExternalStore } from "react";
import { collectSubagents, type Subagent } from "../../../shared/conversation/subagents";
import { Frame } from "../../buffer/Frame";
import { ItemWindow } from "../../items/ItemWindow";
import type { ConversationSession } from "../../lib/conversation/session";
import type { Event } from "../../lib/conversation/types";
import { listStartLine, subagentColumns, subagentListLines } from "../../lib/subagent/lines";

export const subagentListView = "subagents";

export function SubagentList({
  session,
  now,
  open,
}: {
  session: ConversationSession;
  now(this: void): number;
  open(this: void, agent: Subagent<Event>): void;
}) {
  const snapshot = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  const { lines, start } = useMemo(() => {
    const agents = collectSubagents(snapshot.data ? session.eventRecords() : []);
    return { lines: subagentListLines(agents, now(), open), start: listStartLine(agents) };
  }, [snapshot, session, now, open]);
  const title = snapshot.data?.conversation.title ?? "";
  return (
    <Frame title={`サブエージェント: ${title}`} side="right">
      <ItemWindow
        side="right"
        viewName={subagentListView}
        lines={lines}
        columns={subagentColumns}
        startLine={start}
        restorePosition={false}
        ready={snapshot.data !== null}
        onReady={() => {}}
      />
    </Frame>
  );
}
