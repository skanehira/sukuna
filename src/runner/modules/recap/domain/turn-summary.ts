import { z } from "zod";
import { toolTarget } from "../../../../shared/activity/last-action";
import type { SummaryInput } from "./summarizer-port";

const number = z.number().int().positive();
const deltaSchema = z.strictObject({
  questions: z.array(number),
  answered: z.array(z.string()),
});

const linePayload = z.object({
  text: z.string(),
  origin: z.string().optional(),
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
    if (origin === "flow" || origin === "resume" || parentToolUseId) continue;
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
  const addedQuestions = [];
  for (const number of [...new Set(delta.questions)].sort((a, b) => a - b)) {
    const line = lines.get(number);
    if (!lastAssistantLines.has(number) || !line?.text.trim()) return null;
    addedQuestions.push(line);
  }
  const knownQuestions = new Set(input.questions.map(({ id }) => id));
  if (delta.answered.some((id) => !knownQuestions.has(id))) return null;
  return {
    questions: addedQuestions,
    answered: [...new Set(delta.answered)],
  };
}
export type RecapDelta = NonNullable<ReturnType<typeof applySummary>>;
