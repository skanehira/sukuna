import { useMemo, useState } from "react";
// oxlint-disable-next-line no-restricted-imports -- 外部システムとの同期: スレッドを表示している間だけ配信先へ閲覧中と伝える
import { useEffect } from "react";
import type { ServerMessage } from "../../../shared/ws";
import { Frame } from "../../buffer/Frame";
import type { LineInfo } from "../../buffer/line";
import { ConversationApiError } from "../../lib/conversation/api";
import { bandAfter, type Band } from "../../buffer/band";
import {
  eventLines,
  resultSource,
  resultSummaryId,
  withAiSpeaker,
} from "../../lib/conversation/lines";
import type { ConversationApi, Event } from "../../lib/conversation/types";
import { singleLine } from "../../lib/lifecycle/rows";
import { toolImageDisplay } from "../../pages/conversation/tool-images";
import { LifecycleBuffer } from "./LifecycleBuffer";
import { useLifecycleData, type LifecycleFeed } from "./use-lifecycle";

export const threadView = "thread";

function threadChanged(message: ServerMessage) {
  return message.type === "event" || message.type === "state" || message.type === "changed";
}

async function loadThread(api: ConversationApi, id: string, parentId: string) {
  const { conversation } = await api.get(id);
  if (conversation.kind !== "thread" || conversation.parentConversationId !== parentId)
    throw new ConversationApiError(404, "not_found", "この会話のスレッドが見つかりません");
  const events: Event[] = [];
  let after = 0;
  while (true) {
    const page = await api.events(id, after);
    events.push(...page.events);
    if (!page.hasMore) break;
    const next = page.events.at(-1)?.seq ?? after;
    if (next <= after) throw new Error("スレッドの続きが読み込めませんでした");
    after = next;
  }
  return {
    title: conversation.title,
    cwd: conversation.cwd,
    events,
    lastSeq: events.at(-1)?.seq ?? 0,
  };
}

function recordLines(
  events: Event[],
  id: string,
  cwd: string,
  opened: ReadonlySet<number>,
  toggle: (seq: number) => void,
  openExternal: (url: string) => void,
): LineInfo[] {
  const blocks: { event: Event; lines: LineInfo[] }[] = [];
  let band: Band | null = null;
  return events.flatMap((event) => {
    let lines;
    if (event.type === "tool_result") {
      const { use, follows } = resultSource(blocks, event);
      lines = eventLines(event, id, cwd, null, opened.has(event.seq), {
        ...(use?.event.type === "tool_use" ? { use: use.event } : {}),
        follows,
      });
    } else lines = eventLines(event, id, cwd);
    const opening = lines.map((line): LineInfo => {
      const image = line.image;
      if (image) return { ...line, open: () => openExternal(image.url) };
      return line.id === resultSummaryId(event.seq)
        ? { ...line, open: () => toggle(event.seq) }
        : line;
    });
    blocks.push({ event, lines: opening });
    const shown = withAiSpeaker(event, band, opening);
    band = bandAfter(shown, band);
    return shown;
  });
}

export function ThreadPreview({
  api,
  id,
  parentId,
  subscribe,
  showConversation,
  openExternal,
}: {
  api: ConversationApi;
  id: string;
  parentId: string;
  subscribe: LifecycleFeed;
  showConversation: (id: string) => () => void;
  openExternal: (url: string) => void;
}) {
  const { data, error } = useLifecycleData(
    ["thread-preview", api, id, parentId],
    () => loadThread(api, id, parentId),
    subscribe,
    "conversation:" + id,
    threadChanged,
    (thread) => thread.lastSeq,
  );
  const [opened, setOpened] = useState<ReadonlySet<number>>(() => new Set());
  const missing = error instanceof ConversationApiError && error.status === 404;
  const thread = missing ? undefined : data;
  const displayed = thread !== undefined;
  useEffect(() => {
    if (displayed) return showConversation(id);
  }, [displayed, id, showConversation]);
  const lines = useMemo((): LineInfo[] => {
    const failure = error
      ? {
          kind: "note" as const,
          text: error instanceof Error ? singleLine(error.message) : "スレッドを読めませんでした",
        }
      : undefined;
    if (!thread) return [failure ?? { kind: "skeleton", text: "読み込み中" }];
    const toggle = (seq: number) =>
      setOpened((current) => {
        const next = new Set(current);
        if (!next.delete(seq)) next.add(seq);
        return next;
      });
    const records = recordLines(thread.events, id, thread.cwd, opened, toggle, openExternal);
    const content: LineInfo[] = records.length
      ? records
      : [{ kind: "note", text: "このスレッドにまだ記録はありません" }];
    return failure ? [...content, failure] : content;
  }, [thread, error, id, opened, openExternal]);
  return (
    <Frame title={thread ? "スレッド: " + thread.title : "スレッド"} side="right">
      <LifecycleBuffer
        side="right"
        viewName={threadView}
        lines={lines}
        display={toolImageDisplay}
        temporary={!displayed}
      />
    </Frame>
  );
}
