import type { RunState, StopReason } from "../../../../shared/events";

export type AutoClosed = {
  closedAt: number;
  seq: number;
  runState: RunState;
  projectId: string;
  issueId: string | null;
  threads: string[];
};

export interface AutoCloseStore {
  closeIfDone(id: string, turnEndAt: number, now: number): AutoClosed | null;
}

export type AutoCloseThread = {
  runState: RunState;
  stopReason: StopReason | null;
  pendingQuestions: number;
  backgroundTasks: number;
  backgroundWait: boolean;
};

export type AutoCloseInput = {
  kind: "chat" | "triage" | "design" | "impl" | "thread";
  closed: boolean;
  runState: RunState;
  pendingQuestions: number;
  queuedInstructions: number;
  backgroundTasks: number;
  backgroundWait: boolean;
  noQuestionTurnAt: number | null;
  issues: { number: number; createdAt: number }[];
  threads: AutoCloseThread[];
};

export type AutoCloseJudgement =
  | { closes: false; recordsTurn: boolean }
  | { closes: true; recordsTurn: true; issues: number[] };

function endedWithoutWaiting(input: AutoCloseInput): boolean {
  return (
    input.kind === "chat" &&
    !input.closed &&
    input.runState === "idle" &&
    input.pendingQuestions === 0 &&
    input.queuedInstructions === 0 &&
    input.backgroundTasks === 0 &&
    !input.backgroundWait
  );
}

function settled(thread: AutoCloseThread): boolean {
  if (thread.runState === "stopped" && thread.stopReason === "user") return true;
  return (
    thread.runState === "idle" &&
    thread.pendingQuestions === 0 &&
    thread.backgroundTasks === 0 &&
    !thread.backgroundWait
  );
}

export function judgeAutoClose(input: AutoCloseInput): AutoCloseJudgement {
  if (!endedWithoutWaiting(input)) return { closes: false, recordsTurn: false };
  const since = input.noQuestionTurnAt;
  const issues = input.issues
    .filter(({ createdAt }) => since === null || createdAt > since)
    .map(({ number }) => number)
    .sort((a, b) => a - b);
  if (issues.length === 0 || !input.threads.every(settled))
    return { closes: false, recordsTurn: true };
  return { closes: true, recordsTurn: true, issues };
}
