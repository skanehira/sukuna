import type { Provider } from "../../../../shared/provider";
import type { RunState } from "../../../../shared/events";

export type RecapConversation = {
  id: string;
  cwd: string;
  provider: Provider;
  reflectedSeq: number;
  failedAt: number | null;
};

export type RecapTurn = {
  startSeq: number;
  endSeq: number;
  events: { seq: number; type: string; payload: unknown; createdAt: number }[];
};

export type AutoClosed = {
  closedAt: number;
  seq: number;
  runState: RunState;
  projectId: string;
  issueId: string | null;
  threads: string[];
};

export interface RecapRepository {
  get(id: string): RecapConversation | undefined;
  unfinished(): { id: string; endSeq: number }[];
  nextTurn(id: string, after: number): RecapTurn | undefined;
  questions(id: string): { id: string; text: string }[];
  pendingChoices(id: string): number;
  fail(id: string, reflectedSeq: number, time: number | null): boolean;
  save(
    id: string,
    reflectedSeq: number,
    turn: RecapTurn,
    summary: {
      questions: { id: string; seq: number; text: string }[];
      answered: string[];
      requested: string[];
    },
    now: number,
  ): AutoClosed | null;
}
