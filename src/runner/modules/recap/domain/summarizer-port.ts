import type { Provider } from "../../../../shared/provider";

export type SummaryInput = {
  questions: { id: string; text: string }[];
  entries: (
    | { number: number; speaker: "developer" | "assistant"; text: string }
    | { text: string }
  )[];
};

export interface SummarizerPort {
  summarize(input: SummaryInput, signal: AbortSignal, provider: Provider): Promise<unknown>;
}
