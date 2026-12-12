import { useMemo, useSyncExternalStore } from "react";
import { collectSubagents, type Subagent } from "../../../shared/conversation/subagents";
import { Frame } from "../../buffer/Frame";
import { resolveHints } from "../../buffer/hints";
import { ItemWindow } from "../../items/ItemWindow";
import type { ConversationSession } from "../../lib/conversation/session";
import type { Event } from "../../lib/conversation/types";
import { listStartLine, subagentListLines, type SubagentListRow } from "../../lib/subagent/lines";
import "./SubagentList.css";

export const subagentListView = "subagents";

const statusPaths = {
  completed: "m5 8 2 2 4-4",
  running: "M8 2a6 6 0 1 1-6 6",
  failed: "m6 6 4 4m0-4-4 4",
  stopped: "M6 6h4v4H6Z",
  unknown: "M6 6a2 2 0 1 1 3 1.8L8 9m0 2v.1",
};

function renderRow(row: SubagentListRow) {
  return (
    <div className="subagent-grid">
      <span
        className="subagent-name truncate text-[14px] font-medium"
        style={{ paddingLeft: `min(50%, ${row.depth}rem)` }}
      >
        {row.depth > 0 ? <span aria-hidden="true">└ </span> : null}
        {row.name}
      </span>
      {"  "}
      <span
        className={`subagent-status flex items-center ${row.tone === "doing" || row.tone === "wait" ? "font-bold" : "font-medium"}`}
        style={{ color: `var(--color-${row.tone})` }}
      >
        <svg
          aria-hidden="true"
          width="15"
          height="15"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="8" cy="8" r="6" opacity={row.status === "running" ? 0.25 : 1} />
          <path d={statusPaths[row.status]} />
        </svg>
        <span>{row.word}</span>
      </span>
      {"  "}
      <span className="subagent-count text-right text-[12px] text-muted tabular-nums">
        <span className="subagent-label">{row.tools}</span>
        <svg
          className="subagent-wrench"
          aria-hidden="true"
          width="14"
          height="14"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
        >
          <path d="M18 5a5.5 5.5 0 0 1-7 7l-6 6a2 2 0 0 1-3-3l6-6a5.5 5.5 0 0 1 7-7l-4 4 1 2 2 1Z" />
        </svg>
        <span className="inline-block min-w-[6ch] max-w-full text-right">{row.count}</span>
      </span>
      {"  "}
      <time
        className="text-right text-[12px] text-muted tabular-nums"
        aria-label={`開始 ${row.started}`}
      >
        {row.time}
      </time>
    </div>
  );
}

function alignColumns(header: HTMLDivElement | null) {
  const list = header?.parentElement?.querySelector('[role="listbox"]');
  if (!header || !list) return;
  const observer = new ResizeObserver(([entry]) => {
    header.style.width = `${entry.contentRect.width}px`;
  });
  observer.observe(list);
  return () => observer.disconnect();
}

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
  const { lines, start, count } = useMemo(() => {
    const agents = collectSubagents(snapshot.data ? session.eventRecords() : []);
    return {
      lines: subagentListLines(agents, now(), open, renderRow),
      start: listStartLine(agents),
      count: agents.length,
    };
  }, [snapshot, session, now, open]);
  const title = snapshot.data?.conversation.title ?? "";
  const loaded =
    snapshot.data !== null && session.receivedThrough() >= snapshot.data.conversation.lastSeq;
  const { controller } = session;
  const finishSearch = () => {
    if (controller.searchingItems("right")) controller.closeCommand();
  };
  const button = (action: "view.prev" | "right.close", label: string) => {
    const hint = resolveHints([[action, label]], controller.entries(), controller.actions)[0];
    return (
      <button
        type="button"
        tabIndex={-1}
        className="grid grid-cols-[minmax(0,1fr)_auto] rounded px-1.5 py-0.5 hover:bg-raised"
        onClick={() => {
          finishSearch();
          if (action === "view.prev") controller.previousRight();
          else controller.closeRight();
        }}
      >
        {hint ? (
          <span className="mr-1 truncate font-mono text-ink" title={hint[0]}>
            {hint[0]}
          </span>
        ) : null}
        <span className="col-start-2">{label}</span>
      </button>
    );
  };
  return (
    <Frame
      title={`サブエージェント: ${title}`}
      side="right"
      preserveCommandFocus
      beforeFocus={() => controller.cancelVimSearch("conversation")}
      heading={
        <span className="subagent-title">
          <span>サブエージェント</span>
          <small className="justify-self-start text-[12px] font-medium text-muted">{count}件</small>
          <span className="subagent-subject truncate font-medium text-muted">{title}</span>
        </span>
      }
      aside={
        <span className="subagent-actions grid grid-flow-col auto-cols-[minmax(0,max-content)] items-center font-normal whitespace-nowrap">
          {controller.right.state().stack.length > 0 ? button("view.prev", "戻る") : null}
          {button("right.close", "閉じる")}
        </span>
      }
      columnHeader={
        count > 0 ? (
          <div
            ref={alignColumns}
            className="subagent-grid subagent-columns shrink-0 border-b border-line pr-3 pl-5 text-[12px] text-muted"
          >
            <span>状態</span>
            <span>作業内容</span>
            <span className="text-right">ツール</span>
            <span className="text-right">開始時刻</span>
          </div>
        ) : null
      }
    >
      <ItemWindow
        side="right"
        viewName={subagentListView}
        widthContainer="frame"
        preserveRowPosition
        focusOnPick={(line) => {
          if (line.kind === "row") finishSearch();
        }}
        lines={lines}
        startLine={start}
        initialPosition={count > 0 ? { line: start, pending: !loaded } : undefined}
        restorePosition={false}
        ready={snapshot.data !== null}
        onReady={() => {}}
      />
    </Frame>
  );
}
