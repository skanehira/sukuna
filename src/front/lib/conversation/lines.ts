import { bandAfter, type Band } from "../../buffer/band";
import type { LineInfo } from "../../buffer/line";
import type { Event, Project } from "./types";

const RESULT_HEAD = "  ⎿  ";
const RESULT_INDENT = "     ";

export type ConversationLine = LineInfo & { image?: { url: string; alt: string } };
export type ToolUseEvent = Extract<Event, { type: "tool_use" }>;
export type ToolResultEvent = Extract<Event, { type: "tool_result" }>;
export type ResultSource = { use?: ToolUseEvent; follows: boolean };

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
export function toolSubject(name: string, input: unknown, cwd: string): string {
  const args = record(input);
  const path = args.file_path ?? args.notebook_path ?? args.path;
  if (typeof path === "string")
    return path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
  const value =
    name === "Bash"
      ? args.command
      : name === "WebFetch"
        ? args.url
        : name === "Agent" || name === "Task"
          ? args.description
          : args.pattern;
  return typeof value === "string" ? value.split("\n")[0] : "";
}
function toolTarget(
  name: string,
  input: unknown,
  result: string | null,
  id: string,
  cwd: string,
): { url: string } | undefined {
  const args = record(input);
  if (["Read", "Edit", "Write", "NotebookEdit"].includes(name)) {
    const path = toolSubject(name, input, cwd);
    if (path)
      return {
        url: `/conversations/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}&line=1`,
      };
  }
  if (name.startsWith("mcp__sukuna__issue_") && name !== "mcp__sukuna__issue_list") {
    let issue = args;
    if (name === "mcp__sukuna__issue_create") {
      try {
        const parsed = record(JSON.parse(result ?? "{}"));
        issue = record(parsed.issue ?? parsed);
      } catch {
        return;
      }
    }
    const target = issue.number;
    if (typeof target === "string" || typeof target === "number")
      return { url: `/issues/${encodeURIComponent(target)}` };
  }
}
export function stoppedText(
  reason: string,
  detail?: string,
  resetsAt?: number | null,
  closed = false,
): string {
  switch (reason) {
    case "user":
      return "止めました";
    case "restarted":
      return "作業が止まりました (AI を動かすプロセスが再起動しました)";
    case "credits_required":
      return "止まっています: クレジットの購入が要ります";
    case "usage_limit":
      return closed
        ? "利用枠切れで止まっています。続きを送ると再開します"
        : `止まっています: 利用枠を使い切りました。${resetsAt == null ? "15 分ごとに再開を試みます" : `${new Date(resetsAt).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })} に戻り、自動で再開します`}`;
    default:
      return `止まっています: ${detail ?? "作業に失敗しました"}`;
  }
}
export function conversationImageUrl(conversationId: string, imageId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/images/${encodeURIComponent(imageId)}`;
}
function imageIdOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]*$/, "");
}
function toolLabel(name: string, input: unknown, cwd: string): string {
  const tool = name.startsWith("mcp__") ? name.split("__").at(-1)! : name;
  return `${tool}(${toolSubject(name, input, cwd)})`;
}
const BAND_TOOL_EVENTS: ReadonlySet<Event["type"]> = new Set(["tool_use", "tool_result", "diff"]);
export function withAiSpeaker(event: Event, before: Band | null, lines: LineInfo[]): LineInfo[] {
  const at = lines.findIndex((line) => line.kind !== "separator");
  if (at < 0 || (!BAND_TOOL_EVENTS.has(event.type) && lines[at].seqs === undefined)) return lines;
  if (bandAfter(lines.slice(0, at), before) === "ai") return lines;
  return [...lines.slice(0, at), { kind: "speaker", text: "AI" }, ...lines.slice(at)];
}
export function resultSource<B extends { event: Event; lines: readonly LineInfo[] }>(
  blocks: readonly B[],
  result: ToolResultEvent,
): { use?: B; follows: boolean } {
  const use = blocks.find(
    (block) =>
      block.event.type === "tool_use" &&
      block.event.payload.tool_use_id === result.payload.tool_use_id,
  );
  return {
    use,
    follows: use !== undefined && blocks.findLast((block) => block.lines.length > 0) === use,
  };
}
const GROUPED_EVENTS: ReadonlySet<Event["type"]> = new Set([
  "tool_use",
  "tool_result",
  "diff",
  "permission_decision",
]);
export type ToolGroup = { from: number; to: number; count: number; failed: number };
export function toolGroups(
  records: readonly { event: Event; lines: readonly unknown[] }[],
  unreadSeq: number | null = null,
): ToolGroup[] {
  const groups: ToolGroup[] = [];
  let current: (ToolGroup & { uses: Set<string> }) | null = null;
  records.forEach(({ event, lines }, index) => {
    if (lines.length === 0) return;
    if (!GROUPED_EVENTS.has(event.type)) {
      current = null;
      return;
    }
    if (!current || event.seq === unreadSeq) {
      current = { from: index, to: index + 1, count: 0, failed: 0, uses: new Set() };
      groups.push(current);
    }
    current.to = index + 1;
    if (event.type === "tool_use") {
      current.uses.add(event.payload.tool_use_id);
      current.count += 1;
    } else if (event.type === "tool_result") {
      if (!current.uses.has(event.payload.tool_use_id)) current.count += 1;
      if (event.payload.is_error) current.failed += 1;
    }
  });
  return groups.map(({ from, to, count, failed }) => ({ from, to, count, failed }));
}
export function toolGroupId(seq: number): string {
  return `tools:${seq}`;
}
function toolGroupLine(group: ToolGroup, seqs: number[], open: boolean): LineInfo {
  const count = [
    group.count ? `${group.count} 件` : "続き",
    group.failed ? `失敗 ${group.failed} 件` : null,
  ]
    .filter(Boolean)
    .join("・");
  return {
    kind: "tool",
    text: `${open ? "▾ ツールの実行を隠す" : "▸ ツールの実行を表示"} (${count})`,
    seq: seqs[0],
    id: toolGroupId(seqs[0]),
    seqs,
  };
}
export type GroupedBlock<B> = { lines: LineInfo[]; head: B | null };
export function groupedLines<B extends { event: Event; lines: LineInfo[] }>(
  blocks: readonly B[],
  unreadSeq: number | null,
  isOpen: (seq: number) => boolean,
  toggle: (seq: number) => void,
): GroupedBlock<B>[] {
  const placed: GroupedBlock<B>[] = blocks.map((block) => ({ lines: block.lines, head: null }));
  for (const group of toolGroups(blocks, unreadSeq)) {
    const members = blocks.slice(group.from, group.to);
    const head = members[0];
    const seq = head.event.seq;
    const open = isOpen(seq);
    const summary: LineInfo = {
      ...toolGroupLine(
        group,
        members.filter((block) => block.lines.length > 0).map((block) => block.event.seq),
        open,
      ),
      open: () => toggle(seq),
    };
    members.forEach((block, offset) => {
      placed[group.from + offset] = {
        head,
        lines: block === head ? [summary, ...(open ? block.lines : [])] : open ? block.lines : [],
      };
    });
  }
  return placed;
}
export function resultSummaryId(seq: number): string {
  return `result:${seq}`;
}
function resultLines(
  event: ToolResultEvent,
  id: string,
  cwd: string,
  open: boolean,
  { use, follows }: ResultSource,
): ConversationLine[] {
  const { seq } = event;
  const { content, truncated, is_error, images = [], omitted_images: omitted = 0 } = event.payload;
  const body = content
    .replaceAll("\r\n", "\n")
    .split("\n")
    .flatMap((text, seqLine) => (text.trim() === "" ? [] : [{ text, seqLine }]));
  const truncation = truncated ? "出力の一部は保存されていません" : null;
  const unsaved = omitted ? `画像 ${omitted} 件は保存できなかったため表示できません` : null;
  const label = use && !follows ? toolLabel(use.payload.name, use.payload.input, cwd) : null;
  if (body.length === 0 && images.length === 0)
    return [
      {
        kind: "tool",
        text: [
          `${RESULT_HEAD}${is_error ? "失敗 " : ""}(${["出力なし", label].filter(Boolean).join("・")})`,
          truncation,
          unsaved,
        ]
          .filter(Boolean)
          .join("  "),
        seq,
      },
    ];
  const count = [
    body.length ? `${body.length} 行` : null,
    images.length ? `画像 ${images.length} 件` : null,
    is_error ? "失敗" : null,
    label,
  ]
    .filter(Boolean)
    .join("・");
  const summary: ConversationLine = {
    kind: "tool",
    text: `  ${open ? "▾ 結果を隠す" : "▸ 結果を表示"} (${count})`,
    seq,
    id: resultSummaryId(seq),
  };
  if (!open) return [summary];
  const opened: (Omit<ConversationLine, "seq"> | Omit<ConversationLine, "kind" | "seq">)[] = [
    ...body,
    ...(truncation ? [{ text: truncation }] : []),
    ...images.map((image, index) => {
      const alt = `画像 ${index + 1} / ${images.length}`;
      return {
        kind: "image" as const,
        text: alt,
        image: { url: conversationImageUrl(id, image.id), alt },
      };
    }),
    ...(unsaved ? [{ text: unsaved }] : []),
  ];
  return [
    summary,
    ...opened.map((line, index): ConversationLine => ({
      kind: "tool",
      ...line,
      text: `${index === 0 ? RESULT_HEAD : RESULT_INDENT}${line.text}`,
      seq,
    })),
  ];
}
export function eventLines(
  event: Event,
  id: string,
  cwd: string,
  result: string | null = null,
  expanded = false,
  source: ResultSource = { follows: true },
): ConversationLine[] {
  const { seq } = event;
  const line = (kind: LineInfo["kind"], text: string, extra: Partial<LineInfo> = {}): LineInfo => ({
    kind,
    text,
    seq,
    ...extra,
  });
  const body = (text: string): LineInfo[] =>
    text.split("\n").map((text, seqLine) => line("text", text, { seqLine }));
  switch (event.type) {
    case "user_message": {
      const { origin, text, images } = event.payload;
      if (origin === "answer_text" || origin === "resume") return [];
      if (origin === "flow") return [line("separator", "自動フローが指示を送りました")];
      if (origin === "finish_proposal") return [line("separator", "確定事項の案を求めました")];
      return [
        line("speaker", "あなた"),
        ...(text === "" ? [] : body(text)),
        ...images.map((image, index): ConversationLine => {
          const alt = `画像 ${index + 1} / ${images.length}`;
          return {
            ...line("image", alt),
            image: { url: conversationImageUrl(id, imageIdOf(image.path)), alt },
          };
        }),
      ];
    }
    case "assistant_text":
      return [
        line("speaker", "AI"),
        ...body(event.payload.text).map((text): LineInfo => ({ ...text, markdown: true })),
      ];
    case "tool_use": {
      const { name, input } = event.payload;
      const target = toolTarget(name, input, result, id, cwd);
      return [
        line("tool", `● ${toolLabel(name, input, cwd)}`, {
          seqLine: 0,
          ...(target ? { target } : {}),
        }),
      ];
    }
    case "tool_result":
      return resultLines(event, id, cwd, expanded, source);
    case "diff": {
      let seqLine = 0;
      const created = (event.payload.content ?? "").split("\n");
      if (created.at(-1) === "") created.pop();
      const hunks =
        event.payload.change === "create"
          ? [{ old_start: 1, new_start: 1, lines: created.map((text) => `+${text}`) }]
          : event.payload.hunks;
      const lines = hunks.flatMap((hunk) => {
        let oldLine = hunk.old_start,
          newLine = hunk.new_start;
        return hunk.lines.map((text) => {
          const kind = text.startsWith("+") ? "add" : text.startsWith("-") ? "del" : "code";
          const number = kind === "del" ? oldLine : newLine;
          if (kind !== "add") oldLine++;
          if (kind !== "del") newLine++;
          return line(kind, `${number} ${text}`, { seqLine: seqLine++ });
        });
      });
      return lines.length > 25 && !expanded
        ? [
            ...lines.slice(0, 10),
            line("menu", `残り ${lines.length - 10} 行 (Enter か zo で開く)`, {
              action: `conversation.diff.${seq}`,
              id: `diff:${seq}`,
            }),
          ]
        : lines;
    }
    case "answer":
      return [
        line("speaker", "あなた"),
        ...Object.entries(event.payload.answers).map(([index, answer], seqLine) =>
          line(
            "text",
            `Q${Number(index) + 1}: ${[answer.choices.join("、"), answer.text].filter(Boolean).join(": ")}`,
            { seqLine },
          ),
        ),
      ];
    case "permission_decision":
      return [line("note", event.payload.behavior === "allow" ? "許可しました" : "拒否しました")];
    case "stopped":
      return [
        line(
          "separator",
          stoppedText(event.payload.reason, event.payload.detail, event.payload.resets_at),
        ),
      ];
    case "resumed":
      return [line("separator", "再開しました")];
    case "auto_closed": {
      const numbers = event.payload.issues.map((number) => `#${number}`).join("、");
      return [
        line(
          "separator",
          `issue ${numbers} を作ったので、この会話を閉じました。続きを送ると再開します`,
        ),
      ];
    }
    default:
      return [];
  }
}
export function switchLines(projects: Project[], currentProject?: string): LineInfo[] {
  return projects.flatMap((project) => [
    { kind: "heading" as const, text: project.name },
    ...project.conversations.map((conversation): LineInfo => ({
      kind: "row",
      text: `会話: ${conversation.title}`,
      id: `conversation:${conversation.id}`,
      target: { url: `/conversations/${encodeURIComponent(conversation.id)}` },
    })),
    ...project.issues
      .filter((issue) => !["draft", "done", "withdrawn"].includes(issue.state))
      .map((issue): LineInfo => ({
        kind: "row",
        text: `#${issue.number} ${issue.title}`,
        id: `issue:${issue.id}`,
        target: { url: `/issues/${encodeURIComponent(issue.id)}` },
      })),
    {
      kind: "menu" as const,
      text: `${project.name} で会話を始める`,
      action: `conversation.start.${project.id}`,
    },
    ...(project.id === currentProject
      ? [
          {
            kind: "menu" as const,
            text: "worktree を作って会話を始める",
            action: `conversation.worktree.${project.id}`,
          },
        ]
      : []),
  ]);
}
