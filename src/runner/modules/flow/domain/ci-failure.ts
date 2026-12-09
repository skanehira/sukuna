import type { FlowEvent } from "./evaluate";
import { implementationReviewBoundary } from "./impl-history";

const fixLimit = 3;

type CiFailureReport = {
  checks: readonly { name: string; bucket: "fail" | "cancel" | "pending" }[];
  timedOut: boolean;
  needsHuman: string | null;
};
type CiFailureOutcome = { kind: "stop"; detail: string } | { kind: "fix"; round: number };

export function requestedCiFix(event: FlowEvent) {
  return (
    event.type === "ci_failed" &&
    typeof (event.payload as { fixRound?: unknown } | null)?.fixRound === "number"
  );
}

export function ciFailureOutcome(
  events: readonly FlowEvent[],
  report: CiFailureReport,
): CiFailureOutcome {
  if (report.timedOut) return { kind: "stop", detail: "CI が 60 分で終わりませんでした" };
  const names = report.checks
    .filter(({ bucket }) => bucket !== "pending")
    .map(({ name }) => name)
    .join("、");
  if (report.needsHuman !== null)
    return { kind: "stop", detail: `${names}: ${report.needsHuman.split(/\r?\n/, 1)[0]}` };
  const boundary = implementationReviewBoundary(events);
  const rounds = events.filter((event) => event.seq > boundary && requestedCiFix(event)).length;
  return rounds >= fixLimit
    ? { kind: "stop", detail: `${names}: ${fixLimit} 回直しても通りませんでした` }
    : { kind: "fix", round: rounds + 1 };
}
