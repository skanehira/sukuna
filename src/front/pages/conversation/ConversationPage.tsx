import { useSyncExternalStore, type ReactNode } from "react";
import { ConversationSettingsButton } from "../../components/conversation/ConversationSettings";
import { queuedStockIds } from "../../../shared/conversation/api";
// oxlint-disable-next-line no-restricted-imports -- 外部システムとの同期: 会話画面のキーと入力欄の操作を登録し、画面を離れると解除する
import { useEffect } from "react";
import { Buffer } from "../../buffer/Buffer";
import type { BufferMarks } from "../../buffer/marks";
import { Frame } from "../../buffer/Frame";
import type { ColumnDef, LineInfo } from "../../buffer/line";
import type { ConversationSession } from "../../lib/conversation/session";
import type { WorkMonitor } from "../../lib/conversation/work-monitor";
import { conversationDisplay } from "./tool-images";

const empty: LineInfo[] = [];

const loading = [{ kind: "skeleton" as const, text: "読み込み中" }];
export function ConversationPage({
  session,
  activity,
  openAtTail = false,
  subscribe,
  recordSeq,
  recordLine,
  recordColumn,
  queuedStockId,
  marks,
  positionKey,
  title,
  tabs,
  head = empty,
  footer = empty,
  columns,
  monitor,
}: {
  session: ConversationSession;
  activity?: ReactNode;
  openAtTail?: boolean;
  subscribe?: (session: ConversationSession, monitor?: WorkMonitor) => () => void;
  recordSeq?: number;
  recordLine?: number;
  recordColumn?: number;
  queuedStockId?: string;
  marks?: BufferMarks;
  positionKey?: string;
  title?: string;
  tabs?: ReactNode;
  head?: LineInfo[];
  footer?: LineInfo[];
  columns?: ColumnDef[];
  monitor?: WorkMonitor;
}) {
  const { data } = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  useEffect(() => {
    const disconnect = session.connect(monitor);
    const unsubscribe = subscribe?.(session, monitor);
    return () => {
      unsubscribe?.();
      disconnect();
    };
  }, [session, subscribe, monitor]);
  useEffect(() => {
    session.surround(head, footer);
  }, [session, head, footer]);
  return (
    <Frame
      title={title ?? (data ? `会話: ${data.conversation.title}` : "会話")}
      side="main"
      active
      aside={
        data ? (
          <ConversationSettingsButton
            store={session.store}
            controller={session.controller}
            provider={data.conversation.provider}
          />
        ) : undefined
      }
    >
      {tabs}
      <Buffer
        side="main"
        viewName="conversation"
        posKey={positionKey ?? `/conversations/${session.id}:main`}
        lines={loading}
        display={conversationDisplay(session.id)}
        marks={marks}
        columns={columns}
        followTail
        scrollPastEnd
        restorePosition={
          queuedStockId === undefined &&
          (recordSeq !== undefined ||
            (!openAtTail &&
              (session.controller.options.restoringPosition === true || !session.recap)))
        }
        onReady={(handle) => {
          session.surround(head, footer);
          session.bind(handle, openAtTail);
          if (queuedStockId) {
            const id = session
              .snapshot()
              .data?.queue.find((item) => queuedStockIds(item).includes(queuedStockId))?.id;
            const index = id
              ? session
                  .bodyLines()
                  .findIndex((line) => line.kind === "queued" && line.id === `queue:${id}`)
              : -1;
            if (index >= 0) handle.jumpTo(index, { remember: false });
            else session.controller.notify("選んだ届く前の指示が見つかりません");
            return;
          }
          if (recordSeq === undefined) return;
          let record = handle.findSeq(recordSeq, recordLine);
          if (record === null) {
            if (recordLine !== undefined) session.expandDiff(recordSeq, true);
            const target = session.openRecord(recordSeq, recordLine);
            record = handle.findSeq(target?.seq ?? recordSeq, target ? target.seqLine : recordLine);
          }
          if (record !== null) handle.jumpTo(record, { remember: false, column: recordColumn });
        }}
      />
      {activity}
    </Frame>
  );
}
