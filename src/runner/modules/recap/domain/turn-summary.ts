import { z } from "zod";
import { toolTarget } from "../../../../shared/activity/last-action";
import type { SummaryInput } from "./summarizer-port";

const number = z.number().int().positive();
const deltaSchema = z.strictObject({
  questions: z.array(z.strictObject({ start: number, end: number, sufficient: z.boolean() })),
  answered: z.array(z.string()),
});

const linePayload = z.object({
  text: z.string(),
  origin: z.string().optional(),
  question_ids: z.array(z.string()).optional(),
  parent_tool_use_id: z.string().nullable().optional(),
});
const toolPayload = z.object({ name: z.string(), input: z.unknown() });

type TurnEvent = { seq: number; type: string; payload: unknown };
type Line = { seq: number; text: string };
export function turnLines(events: TurnEvent[], cwd: string) {
  const entries: SummaryInput["entries"] = [];
  const lines = new Map<number, Line>();
  let lastAssistantLines = new Set<number>();
  for (const event of events) {
    if (event.type === "tool_use") {
      const { name, input } = toolPayload.parse(event.payload);
      const label = `${name}(${toolTarget(name, input, cwd)})`.replace(/[\r\n]/g, " ");
      entries.push({ text: `ツール: ${label}` });
      continue;
    }
    if (event.type !== "user_message" && event.type !== "assistant_text") continue;
    const { text, origin, parent_tool_use_id: parentToolUseId } = linePayload.parse(event.payload);
    if (
      origin === "flow" ||
      origin === "resume" ||
      origin === "question_rewrite" ||
      parentToolUseId
    )
      continue;
    const speaker = event.type === "user_message" ? "developer" : "assistant";
    const utterance = new Set<number>();
    for (const line of text.split(/\r\n|\n|\r/)) {
      const number = lines.size + 1;
      lines.set(number, { seq: event.seq, text: line });
      entries.push({ number, speaker, text: line });
      utterance.add(number);
    }
    if (speaker === "assistant") lastAssistantLines = utterance;
  }
  return { entries, lines, lastAssistantLines };
}

export function applySummary(
  output: unknown,
  input: SummaryInput,
  { lines, lastAssistantLines }: ReturnType<typeof turnLines>,
) {
  const parsed = deltaSchema.safeParse(output);
  if (!parsed.success) return null;
  const delta = parsed.data;
  const ranges = [...delta.questions].sort((a, b) => a.start - b.start);
  const addedQuestions = [];
  let previousEnd = 0;
  for (const { start, end, sufficient } of ranges) {
    if (start <= previousEnd) return null;
    if (!lastAssistantLines.has(start) || !lastAssistantLines.has(end)) return null;
    previousEnd = end;
    const texts = [];
    for (let number = start; number <= end; number++) texts.push(lines.get(number)?.text ?? "");
    const first = texts.findIndex((text) => text.trim());
    if (first < 0) return null;
    const last = texts.findLastIndex((text) => text.trim());
    addedQuestions.push({
      seq: lines.get(start)?.seq ?? 0,
      text: texts.slice(first, last + 1).join("\n"),
      sufficient,
    });
  }
  const knownQuestions = new Set(input.questions.map(({ id }) => id));
  if (delta.answered.some((id) => !knownQuestions.has(id))) return null;
  return {
    questions: addedQuestions,
    answered: [...new Set(delta.answered)],
  };
}

export function requestedRewrite(events: TurnEvent[]): string[] | null {
  const request = events.find(({ type }) => type === "user_message");
  if (!request) return null;
  const { origin, question_ids: ids } = linePayload.parse(request.payload);
  return origin === "question_rewrite" ? (ids ?? []) : null;
}
