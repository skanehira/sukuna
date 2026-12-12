import { foldedDiff, type DiffKeys } from "../../buffer/hints";
import type { Answers } from "../../../shared/events";
import { providerNames } from "../../../shared/provider";
import { isLaunchTool } from "../../../shared/conversation/subagents";
import { toolQuestionTexts } from "../../../shared/recap/tool-questions";
import { bandAfter, type Band } from "../../buffer/band";
import type { LineInfo } from "../../buffer/line";
import type { Event } from "./types";

const RESULT_HEAD = "  ⎿  ";
const RESULT_INDENT = "     ";

export type ConversationLine = LineInfo & { image?: { url: string; alt: string } };
export type ToolUseEvent = Extract<Event, { type: "tool_use" }>;
export type ToolResultEvent = Extract<Event, { type: "tool_result" }>;
export type ResultSource = { use?: ToolUseEvent; follows: boolean };

export function askedTexts(
  use: ToolUseEvent,
  result: { is_error: boolean } | null,
): string[] | null {
  if (result === null || result.is_error) return null;
  return toolQuestionTexts(use.payload);
}
export function askedLines(seq: number, texts: readonly string[]): LineInfo[] {
  let seqLine = 0;
  return texts.flatMap((text, index): LineInfo[] => [
    ...(index === 0 ? [] : [{ kind: "text" as const, text: "", seq, seqLine: seqLine++ }]),
    ...text.split("\n").map((line): LineInfo => ({
      kind: "text",
      text: line,
      seq,
      seqLine: seqLine++,
      markdown: true,
    })),
  ]);
}
export function questionLines(
  use: ToolUseEvent,
  result: { is_error: boolean } | null,
): LineInfo[] | null {
  const texts = askedTexts(use, result);
  return texts && askedLines(use.seq, texts);
}
function askedQuestions(event: Event, lines: readonly unknown[]): boolean {
  return event.type === "tool_use" && (lines[0] as LineInfo | undefined)?.kind === "text";
}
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
      return `止まっています: ${detail?.replace(/\r\n?|\n/g, " ") ?? "作業に失敗しました"}`;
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
export const retractedMessageSeq = (event: Event) =>
  event.type === "retracted" ? event.payload.seq : null;

export function historyToolLines(
  event: ToolUseEvent,
  id: string,
  cwd: string,
  result: ToolResultEvent | null,
) {
  return (
    questionLines(event, result?.payload ?? null) ??
    eventLines(event, id, cwd, result?.payload.content ?? null)
  );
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
    if (!GROUPED_EVENTS.has(event.type) || askedQuestions(event, lines)) {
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
  if (use && questionLines(use, event.payload)) return [];
  const saved = content
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((text, seqLine) => ({ text, seqLine }));
  const filled = saved.filter(({ text }) => text.trim() !== "");
  const report = use !== undefined && isLaunchTool(use.payload.name);
  const body =
    report && filled.length
      ? saved.slice(filled[0].seqLine, filled[filled.length - 1].seqLine + 1)
      : filled;
  const truncation = truncated ? "出力の一部は保存されていません" : null;
  const unsaved = omitted ? `画像 ${omitted} 件は保存できなかったため表示できません` : null;
  const label = use && !follows ? toolLabel(use.payload.name, use.payload.input, cwd) : null;
  if (filled.length === 0 && images.length === 0)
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
    filled.length ? `${filled.length} 行` : null,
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
  const following: (Omit<ConversationLine, "seq"> | Omit<ConversationLine, "kind" | "seq">)[] = [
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
  const tool = (lines: typeof following, offset: number) =>
    lines.map((line, index): ConversationLine => ({
      kind: "tool",
      ...line,
      text: `${index + offset === 0 ? RESULT_HEAD : RESULT_INDENT}${line.text}`,
      seq,
    }));
  return [
    summary,
    ...(report
      ? [
          ...body.map(({ text, seqLine }): ConversationLine => ({
            kind: "text",
            text,
            seq,
            seqLine,
            markdown: true,
          })),
          ...tool(following, body.length),
        ]
      : tool([...body, ...following], 0)),
  ];
}
type QuestionDisplay = "pending" | "answered" | "retired";

/** 画面の 1 行は改行を含められないので、改行を含む文を行ごとに分け、2 行目からは本文の行にする */
export function splitLines(line: LineInfo): LineInfo[] {
  const [first, ...rest] = line.text.split("\n");
  return [
    { ...line, text: first },
    ...rest.map((text): LineInfo => ({
      kind: "text",
      text,
      seq: line.seq,
      ...(line.noQuote ? { noQuote: true as const } : {}),
      ...(line.markdown ? { markdown: true as const } : {}),
    })),
  ];
}
export function questionPrefix(line: LineInfo): number {
  return line.kind === "ask" ? (/^Q\d+\. /.exec(line.text)?.[0].length ?? 0) : 0;
}

function withoutLeadingQuestionNumber(question: string): string {
  return question.replace(/^\s*Q\d+(?:\s*[.:：．)）]\s*|\s+)/i, "");
}
export function questionDisplayLines(
  question: Extract<Event, { type: "question" }>,
  answers: Answers,
  display: QuestionDisplay,
): LineInfo[] {
  const pending = display === "pending";
  const lines = question.payload.questions.flatMap((item, index): LineInfo[] => {
    const answer = answers[index];
    const choices = item.options.map((option, choice): LineInfo => {
      if (display === "retired") return { kind: "text", text: option.label, seq: question.seq };
      const selected = answer?.choices.includes(option.label) ?? false;
      return {
        kind: "menu",
        text: option.label,
        cols: [option.label],
        action: pending ? `conversation.choice.${index}.${choice}` : "conversation.answered",
        done: selected,
        group: `question:${index}`,
        seq: question.seq,
      };
    });
    return [
      ...splitLines({
        kind: "ask",
        text: `Q${index + 1}. ${withoutLeadingQuestionNumber(item.question)}`,
        seq: question.seq,
        markdown: true,
      }),
      ...choices,
      ...(pending
        ? [
            {
              kind: "menu" as const,
              text: `Q${index + 1} に文章で答える`,
              action: `conversation.answer.${index}`,
              group: `question:${index}`,
              seq: question.seq,
            },
          ]
        : []),
      ...(answer?.text
        ? splitLines({
            kind: "text",
            text: `→ あなたの回答${pending ? " (まだ送っていない)" : ""}: ${answer.text}`,
            noQuote: true,
            seq: question.seq,
          })
        : []),
    ];
  });
  if (pending) {
    const count = Object.values(answers).filter(
      (answer) => answer.choices.length || answer.text?.trim(),
    ).length;
    const total = question.payload.questions.length;
    const description =
      count === total ? "1 通にまとめて AI に届く" : `答えていない質問が ${total - count} 件ある`;
    lines.push({
      kind: "menu",
      text: `回答をまとめて送る (${count} / ${total} 件)  ${description}`,
      cols: [`回答をまとめて送る (${count} / ${total} 件)`, description],
      action: "conversation.answers.send",
      group: "send",
      seq: question.seq,
      main: true,
    });
  }
  return lines.map((line, seqLine) => ({ ...line, seqLine }));
}

export function retiredPermissionRequests(events: readonly Event[]): ReadonlySet<number> {
  const requests = new Map<string, number>();
  const retired = new Set<number>();
  for (const event of events) {
    if (event.type === "permission_request") requests.set(event.payload.request_id, event.seq);
    else if (event.type === "permission_decision") requests.delete(event.payload.request_id);
    else if (event.type === "provider_changed") {
      for (const seq of requests.values()) retired.add(seq);
      requests.clear();
    }
  }
  return retired;
}

export function retiredPermissionLine(
  event: Extract<Event, { type: "permission_request" }>,
): LineInfo {
  return { kind: "note", seq: event.seq, text: retiredPermissionText(event) };
}

export function retiredPermissionText(event: Extract<Event, { type: "permission_request" }>) {
  return `許可の確認: ${event.payload.title ?? event.payload.tool_name}（切り替え前の確認）`;
}

export function eventLines(
  event: Event,
  id: string,
  cwd: string,
  result: string | null = null,
  expanded = false,
  source: ResultSource = { follows: true },
  keys?: DiffKeys,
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
      if (origin === "question_rewrite") return [line("separator", "質問の書き直しを頼みました")];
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
            line("menu", foldedDiff(lines.length - 10, keys), {
              action: `conversation.diff.${seq}`,
              id: `diff:${seq}`,
            }),
          ]
        : lines;
    }
    case "answer": {
      const answers = Object.entries(event.payload.answers).map(
        ([index, answer]) =>
          `Q${Number(index) + 1}: ${[answer.choices.join("、"), answer.text].filter(Boolean).join(": ")}`,
      );
      return [line("speaker", "あなた"), ...(answers.length === 0 ? [] : body(answers.join("\n")))];
    }
    case "permission_decision":
      return [line("note", event.payload.behavior === "allow" ? "許可しました" : "拒否しました")];
    case "stopped":
      return [
        line(
          "separator",
          stoppedText(event.payload.reason, event.payload.detail, event.payload.resets_at),
        ),
      ];
    case "provider_changed":
      return [
        line("separator", `プロバイダーを ${providerNames[event.payload.to]} に切り替えました`),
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
