import { useRef } from "react";
import { isSubagentRecord, SubagentOwners } from "../../../shared/conversation/subagents";
import { bandAfter, type Band } from "../../buffer/band";
import { Buffer, type BufferHandle } from "../../buffer/Buffer";
import { BufferControllerContext } from "../../buffer/controller";
import type { LineInfo } from "../../buffer/line";
import {
  eventLines,
  groupedLines,
  historyToolLines,
  questionDisplayLines,
  retiredPermissionLine,
  retiredPermissionRequests,
  resultSummaryId,
  retractedMessageSeq,
  withAiSpeaker,
} from "../../lib/conversation/lines";
import type { ResumePreview } from "../../lib/conversation/resume-api";
import { conversationDisplay } from "./tool-images";

type Folds = { groups: Set<number>; results: Set<number>; diffs: Set<number> };
type Block = { event: ResumePreview["events"][number]; lines: LineInfo[] };

function previewLines(
  preview: ResumePreview,
  open: Folds,
  toggle: (kind: keyof Folds, seq: number) => void,
): LineInfo[] {
  const id = preview.id ?? "";
  const owners = new SubagentOwners();
  const events = preview.events.filter((event) => !isSubagentRecord(event, owners.owner(event)));
  const retracted = new Set(events.map(retractedMessageSeq));
  const retiredPermissions = retiredPermissionRequests(events);
  const blocks: Block[] = [];
  const firstToolUses = new Map<string, Block>();
  let lastVisible: Block | undefined;
  for (const event of events) {
    let lines: LineInfo[];
    if (event.type === "tool_result") {
      const use = firstToolUses.get(event.payload.tool_use_id);
      const follows = use !== undefined && lastVisible === use;
      if (use?.event.type === "tool_use")
        use.lines = historyToolLines(use.event, id, preview.cwd, event);
      const expanded = open.results.has(event.seq);
      lines = eventLines(event, id, preview.cwd, null, expanded, {
        use: use?.event.type === "tool_use" ? use.event : undefined,
        follows,
      }).map((line) =>
        line.id === resultSummaryId(event.seq)
          ? { ...line, disclosure: expanded, open: () => toggle("results", event.seq) }
          : line,
      );
    } else if (event.type === "tool_use") {
      lines = historyToolLines(event, id, preview.cwd, null);
    } else if (event.type === "question") {
      lines = questionDisplayLines(event, {}, "retired");
    } else if (event.type === "permission_request" && retiredPermissions.has(event.seq)) {
      lines = [retiredPermissionLine(event)];
    } else if (event.type === "diff") {
      lines = eventLines(event, id, preview.cwd);
      const summary = lines.at(-1);
      if (summary?.kind === "menu") {
        const expanded = open.diffs.has(event.seq);
        const rest = eventLines(event, id, preview.cwd, null, true).slice(lines.length - 1);
        lines = [
          ...lines.slice(0, -1),
          {
            kind: "tool",
            id: summary.id,
            seq: event.seq,
            text: expanded ? "▾ 残りの差分を隠す" : `▸ 残り ${rest.length} 行を表示`,
            disclosure: expanded,
            open: () => toggle("diffs", event.seq),
          },
          ...(expanded ? rest : []),
        ];
      }
    } else {
      lines = retracted.has(event.seq) ? [] : eventLines(event, id, preview.cwd);
    }
    const block = { event, lines };
    blocks.push(block);
    if (event.type === "tool_use" && !firstToolUses.has(event.payload.tool_use_id))
      firstToolUses.set(event.payload.tool_use_id, block);
    if (lines.length > 0) lastVisible = block;
  }
  let band: Band | null = null;
  return groupedLines(
    blocks,
    null,
    (seq) => open.groups.has(seq),
    (seq) => toggle("groups", seq),
  ).flatMap(({ lines }, index) => {
    const shown = withAiSpeaker(blocks[index]!.event, band, lines).map((line) =>
      line.seqs && line.seq !== undefined
        ? { ...line, disclosure: open.groups.has(line.seq) }
        : line,
    );
    band = bandAfter(shown, band);
    return shown;
  });
}

export function ConversationPreview({ preview }: { preview: ResumePreview }) {
  const handle = useRef<BufferHandle | null>(null);
  const open = useRef<Folds>({ groups: new Set(), results: new Set(), diffs: new Set() });
  function toggle(kind: keyof Folds, seq: number) {
    const folded = open.current[kind];
    if (!folded.delete(seq)) folded.add(seq);
    handle.current?.replaceAll(previewLines(preview, open.current, toggle));
  }
  const lines = previewLines(preview, open.current, toggle);
  return (
    <BufferControllerContext.Provider value={null}>
      <Buffer
        side="main"
        lines={lines}
        display={preview.id ? conversationDisplay(preview.id) : undefined}
        temporary
        restorePosition={false}
        onReady={(buffer) => {
          handle.current = buffer;
        }}
      />
    </BufferControllerContext.Provider>
  );
}
