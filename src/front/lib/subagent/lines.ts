import type { ReactNode } from "react";
import { formatTurnElapsed } from "../../../shared/activity/stage";
import {
  isLaunchTool,
  type Subagent,
  type SubagentRun,
  type SubagentStatus,
} from "../../../shared/conversation/subagents";
import { bandAfter, type Band } from "../../buffer/band";
import { withImageModal, type ColumnDef, type LineInfo, type OpenImages } from "../../buffer/line";
import {
  eventLines,
  groupedLines,
  resultSource,
  resultSummaryId,
  withAiSpeaker,
  type ToolUseEvent,
} from "../conversation/lines";
import type { Event } from "../conversation/types";

export type SubagentEvent = Event;
type Tone = "wait" | "doing" | "done" | "muted";
const STATUS: Record<SubagentStatus, { word: string; tone: Tone }> = {
  unknown: { word: "不明", tone: "muted" },
  running: { word: "動作中", tone: "doing" },
  completed: { word: "完了", tone: "done" },
  failed: { word: "失敗", tone: "wait" },
  stopped: { word: "止まった", tone: "muted" },
};
const ENDED: Partial<Record<SubagentStatus, string>> = {
  completed: "完了しました",
  failed: "失敗しました",
  stopped: "止まりました",
};
export function statusWord(status: SubagentStatus): string {
  return STATUS[status].word;
}
export const subagentColumns: ColumnDef[] = [{ name: "subagent-head", widths: [4, 0] }];

export type SubagentListRow = {
  depth: number;
  status: SubagentStatus;
  tone: Tone;
  name: ReactNode;
  word: ReactNode;
  tools: ReactNode;
  count: ReactNode;
  time: ReactNode;
  started: string;
};

function pad(value: number): string {
  return String(value).padStart(2, "0");
}
export function startTime(at: number, now: number): string {
  const date = new Date(at);
  const today = new Date(now);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.toDateString() === today.toDateString()
    ? time
    : `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${time}`;
}

export function subagentListLines(
  agents: readonly Subagent<SubagentEvent>[],
  now: number,
  open: (agent: Subagent<SubagentEvent>) => void,
  render: (row: SubagentListRow) => ReactNode,
): LineInfo[] {
  if (!agents.length)
    return [
      { kind: "note", text: "この会話にサブエージェントはありません。" },
      { kind: "note", text: "AI が Agent ツールで作業を任せると、ここに並びます。" },
    ];
  return agents.map((agent) => {
    const { word, tone } = STATUS[agent.status];
    const indent = "  ".repeat(agent.depth);
    const name = agent.description;
    const tools = "ツール ";
    const count = `${agent.toolUses} 回`;
    const time = startTime(agent.startedAt, now);
    const wordAt = indent.length + name.length + 2;
    const toolsAt = wordAt + word.length + 2;
    const countAt = toolsAt + tools.length;
    return {
      kind: "row",
      id: `subagent:${agent.id}`,
      text: `${indent}${name}  ${word}  ${tools}${count}  ${time}`,
      node: (mark) =>
        render({
          depth: agent.depth,
          status: agent.status,
          tone,
          name: mark(name, indent.length),
          word: mark(word, wordAt),
          tools: mark(tools, toolsAt),
          count: mark(count, countAt),
          time: mark(time, countAt + count.length + 2),
          started: time,
        }),
      open: () => open(agent),
    };
  });
}

export function listStartLine(agents: readonly Subagent<SubagentEvent>[]): number {
  const running = agents.findIndex((agent) => agent.status === "running");
  return running >= 0 ? running : Math.max(0, agents.length - 1);
}

export type SubagentDisplay = {
  conversationId: string;
  cwd: string;
  now: number;
  openGroups: ReadonlySet<number>;
  openResults: ReadonlySet<number>;
  openDiffs: ReadonlySet<number>;
  openKey?: string | null;
  toggleGroup(seq: number): void;
  toggleResult(seq: number): void;
  openDiff(seq: number): void;
  openLaunch(toolUseId: string): void;
  openImages: OpenImages;
};

function inputText(launch: ToolUseEvent | null, key: string): string | null {
  const input = launch?.payload.input;
  const value =
    input !== null && typeof input === "object"
      ? (input as Record<string, unknown>)[key]
      : undefined;
  return typeof value === "string" ? value : null;
}
const truncatedNote: LineInfo = { kind: "note", text: "(長いため途中までを出しています)" };
function textLines(text: string, seq: number, extra: Partial<LineInfo> = {}): LineInfo[] {
  if (!text) return [];
  return text
    .split("\n")
    .map((line, seqLine) => ({ kind: "text", text: line, seq, seqLine, ...extra }));
}

function recordLines(run: SubagentRun<SubagentEvent>, display: SubagentDisplay): LineInfo[] {
  const { conversationId: id, cwd } = display;
  const toolLines = (event: ToolUseEvent, result: string | null) =>
    eventLines(event, id, cwd, result).map((line) =>
      isLaunchTool(event.payload.name)
        ? { ...line, open: () => display.openLaunch(event.payload.tool_use_id) }
        : line,
    );
  const blocks: { event: SubagentEvent; lines: LineInfo[] }[] = [];
  for (const event of run.records) {
    if (event.type === "tool_result") {
      const { use, follows } = resultSource(blocks, event);
      if (use?.event.type === "tool_use") use.lines = toolLines(use.event, event.payload.content);
      const summary = resultSummaryId(event.seq);
      blocks.push({
        event,
        lines: withImageModal(
          eventLines(event, id, cwd, null, display.openResults.has(event.seq), {
            use: use?.event.type === "tool_use" ? use.event : undefined,
            follows,
          }),
          display.openImages,
        ).map((line) =>
          line.id === summary ? { ...line, open: () => display.toggleResult(event.seq) } : line,
        ),
      });
    } else if (event.type === "tool_use") blocks.push({ event, lines: toolLines(event, null) });
    else if (event.type === "diff")
      blocks.push({
        event,
        lines: eventLines(event, id, cwd, null, display.openDiffs.has(event.seq), undefined, {
          openKey: display.openKey,
          expandKey: null,
        }).map((line) =>
          line.kind === "menu"
            ? { ...line, action: undefined, open: () => display.openDiff(event.seq) }
            : line,
        ),
      });
    else blocks.push({ event, lines: eventLines(event, id, cwd) });
  }
  let band: Band | null = null;
  return groupedLines(
    blocks,
    null,
    (seq) => display.openGroups.has(seq),
    (seq) => display.toggleGroup(seq),
  ).flatMap(({ lines }, index) => {
    const shown = withAiSpeaker(blocks[index].event, band, lines);
    band = bandAfter(shown, band);
    return shown;
  });
}

function endLines(run: SubagentRun<SubagentEvent>): LineInfo[] {
  const word = ENDED[run.status];
  const spoke = run.records.some((event) => event.type === "assistant_text");
  if (run.end) {
    const { summary, truncated, usage } = run.end.payload;
    const report =
      !spoke || run.status === "failed" || run.status === "stopped"
        ? [
            { kind: "separator" as const, text: "報告", seq: run.end.seq },
            ...textLines(summary, run.end.seq, { markdown: true }),
            ...(truncated ? [truncatedNote] : []),
          ]
        : [];
    const detail = [
      usage ? formatTurnElapsed(0, { now: () => usage.duration_ms }) : null,
      usage ? `ツール ${usage.tool_uses} 回` : null,
    ].filter(Boolean);
    return [
      ...report,
      {
        kind: "separator",
        text: `${word}${detail.length ? ` (${detail.join(" · ")})` : ""}`,
        seq: run.end.seq,
      },
    ];
  }
  if (run.status === "running") return [{ kind: "note", text: "動作中…" }];
  if (run.status === "stopped")
    return [{ kind: "separator", text: "止まりました (会話の AI とともに止まったため)" }];
  if (run.result && word) {
    const result = run.result;
    return [
      ...(spoke
        ? []
        : [
            { kind: "separator" as const, text: "報告", seq: result.seq },
            ...textLines(result.payload.content, result.seq, { markdown: true }),
            ...(result.payload.truncated ? [truncatedNote] : []),
          ]),
      { kind: "separator", text: word, seq: result.seq },
    ];
  }
  return [];
}

export function subagentWindowLines(
  agent: Subagent<SubagentEvent>,
  display: SubagentDisplay,
): LineInfo[] {
  const pair = (label: string, value: string): LineInfo => ({
    kind: "pair",
    text: `${label}  ${value}`,
    cols: [label, value],
    colDef: "subagent-head",
  });
  const head: LineInfo[] = [
    pair("種類", agent.subagentType ?? "既定"),
    pair("状況", statusWord(agent.status)),
    pair("開始", startTime(agent.startedAt, display.now)),
    pair("ツール", `${agent.toolUses} 回`),
  ];
  const body = agent.runs.flatMap((run, index) => {
    const prompt =
      run.started?.payload.prompt ?? (index === 0 ? inputText(agent.launch, "prompt") : null);
    const request: LineInfo[] = [
      { kind: "separator", text: index === 0 ? "依頼" : "続きの依頼", seq: run.start.seq },
      ...(prompt === null ? [] : textLines(prompt, run.start.seq, { markdown: true })),
      ...(run.started?.payload.prompt_truncated ? [truncatedNote] : []),
    ];
    return [...request, ...recordLines(run, display), ...endLines(run)];
  });
  return [...head, ...body];
}
