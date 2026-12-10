import { z } from "zod";
import { eventSchema, type ConversationEvent } from "../../../../shared/events";
import { designRejectionCategorySchema } from "../../../../shared/issue/schema";
import {
  issueStopReasonSchema,
  stateChangedSchema,
  type IssueStopReason,
  type StateChanged,
} from "../../../../shared/issue/state";
import {
  flowMetricsRejectionReasonKeys,
  type FlowMetricsAverage,
  type FlowMetricsGroup,
  type FlowMetricsRatio,
  type FlowMetricsRejectionReason,
  type FlowMetricsRow,
} from "../../../../shared/api/flow-metrics";

export const reworkWindowDays = 14;
const reworkWindow = reworkWindowDays * 86_400_000;

export type MetricsRecord = { seq: number; type: string; payload: unknown; createdAt: number };
export type MetricsConversation = { id: string; kind: string; events: MetricsRecord[] };
export type MetricsIssue = {
  id: string;
  projectId: string;
  number: number;
  events: MetricsRecord[];
  conversations: MetricsConversation[];
};
export type MetricsFixReport = { projectId: string; createdAt: number; fixes: number[] };
export type FlowMetricsRecords = { issues: MetricsIssue[]; fixReports: MetricsFixReport[] };
export type FlowMetricsPeriod = { from: number; to: number; now: number; group: FlowMetricsGroup };

type Stage = "triage" | "design" | "impl";
type Harness = { name: string; version: string | null; commit: string };
type ConversationRecord = { createdAt: number; seq: number; event: ConversationEvent };
type Attempt = {
  stage: Stage;
  start: MetricsRecord;
  startCause: StateChanged["cause"];
  end: MetricsRecord | undefined;
  records: { record: MetricsRecord; change: StateChanged | undefined }[];
  conversation: ConversationRecord[];
  turns: ConversationRecord[];
  reworked: boolean;
};

const stageOfKind = (kind: string): Stage | undefined =>
  kind === "triage" || kind === "design" || kind === "impl" ? kind : undefined;
const stageOfState: Record<string, Stage | undefined> = {
  triage: "triage",
  design: "design",
  design_review: "design",
  implementing: "impl",
};
const stageOfRecord: Record<string, Stage> = {
  design_submitted: "design",
  design_rejected: "design",
  review_reported: "impl",
  implementation_revision_requested: "impl",
  implementation_done: "impl",
};
const interventionOrigins = ["developer", "queued", "interrupt", "stock", "answer_text"];
const parkingStops: IssueStopReason[] = ["question", "ci_failed"];
const interventionStops: IssueStopReason[] = ["question", "failed", "ci_failed"];
const submissionSchema = z.object({
  rejectionReasons: z
    .array(z.object({ category: designRejectionCategorySchema }))
    .nullable()
    .optional(),
  resolvedConflict: z.unknown().optional(),
});
const reviewSchema = z.object({ round: z.number().int(), high: z.number().int() });
const nudgeSchema = z.object({ conversationId: z.string() });

function startStage(change: StateChanged): Stage | undefined {
  if (change.to === "triage" && ["confirm", "ai_created", "reopen"].includes(change.cause))
    return "triage";
  if (change.to === "design" && change.cause === "triage_reported") return "design";
  if (change.to === "implementing" && ["impl_started", "reopened_for_fix"].includes(change.cause))
    return "impl";
}

function readChange(record: MetricsRecord) {
  if (record.type !== "state_changed") return;
  const parsed = stateChangedSchema.safeParse(record.payload);
  return parsed.success ? parsed.data : undefined;
}

function readConversation(record: MetricsRecord): ConversationRecord | undefined {
  const parsed = eventSchema.safeParse({ type: record.type, payload: record.payload });
  return parsed.success
    ? { createdAt: record.createdAt, seq: record.seq, event: parsed.data }
    : undefined;
}

function issueAttempts(issue: MetricsIssue): Attempt[] {
  const events = [...issue.events].sort((a, b) => a.seq - b.seq);
  const changes = new Map(events.map((record) => [record, readChange(record)]));
  const attempts: Attempt[] = [];
  for (const record of events) {
    const change = changes.get(record);
    const stage = change && startStage(change);
    if (!change || !stage) continue;
    attempts.push({
      stage,
      start: record,
      startCause: change.cause,
      end: undefined,
      records: [],
      conversation: [],
      turns: [],
      reworked: false,
    });
  }
  const nextStart = (attempt: Attempt) =>
    attempts.find((next) => next.stage === attempt.stage && next.start.seq > attempt.start.seq)
      ?.start;
  for (const attempt of attempts) {
    const limit = nextStart(attempt)?.seq ?? Infinity;
    attempt.end = events.find(
      (record) =>
        record.seq > attempt.start.seq &&
        record.seq < limit &&
        ((attempt.stage === "impl" && record.type === "implementation_done") ||
          changes.get(record)?.cause === "withdraw"),
    );
  }
  const latest = (stage: Stage, before: (start: MetricsRecord) => boolean) =>
    attempts.findLast((attempt) => attempt.stage === stage && before(attempt.start));
  const kinds = new Map(issue.conversations.map(({ id, kind }) => [id, stageOfKind(kind)]));
  let stoppedStage: Stage | undefined;
  for (const record of events) {
    const change = changes.get(record);
    let stage: Stage | undefined = stageOfRecord[record.type];
    if (change?.to === "stopped") {
      stoppedStage = change.from === "stopped" ? stoppedStage : stageOfState[change.from ?? ""];
      stage = stoppedStage;
    }
    if (record.type === "report_nudged") {
      const nudge = nudgeSchema.safeParse(record.payload);
      stage = nudge.success ? kinds.get(nudge.data.conversationId) : undefined;
    }
    const attempt = stage && latest(stage, (start) => start.seq < record.seq);
    if (attempt && (!attempt.end || record.seq <= attempt.end.seq))
      attempt.records.push({ record, change });
  }
  for (const conversation of issue.conversations) {
    const stage = stageOfKind(conversation.kind);
    if (!stage) continue;
    for (const record of conversation.events) {
      const attempt = latest(stage, (start) => start.createdAt <= record.createdAt);
      const read = attempt && readConversation(record);
      if (!read) continue;
      if (read.event.type === "turn_end") attempt.turns.push(read);
      else if (!attempt.end || record.createdAt < attempt.end.createdAt)
        attempt.conversation.push(read);
    }
  }
  const order = (a: ConversationRecord, b: ConversationRecord) =>
    a.createdAt - b.createdAt || a.seq - b.seq;
  for (const attempt of attempts) {
    attempt.turns.sort(order);
    attempt.conversation.sort(order);
  }
  return attempts;
}

function markRework(issue: MetricsIssue, attempts: Attempt[], fixReports: MetricsFixReport[]) {
  const merges = attempts.filter(
    (attempt) => attempt.stage === "impl" && attempt.end?.type === "implementation_done",
  );
  const mark = (at: number, before: (merge: MetricsRecord) => boolean) => {
    const attempt = merges.findLast((merge) => before(merge.end!));
    if (attempt && at - attempt.end!.createdAt <= reworkWindow) attempt.reworked = true;
  };
  for (const record of issue.events) {
    if (record.type === "reopened_for_fix" || readChange(record)?.cause === "reopen")
      mark(record.createdAt, (merge) => merge.seq < record.seq);
  }
  for (const report of fixReports) {
    if (report.projectId === issue.projectId && report.fixes.includes(issue.number))
      mark(report.createdAt, (merge) => merge.createdAt < report.createdAt);
  }
}

function attemptHarness(attempt: Attempt): Harness | null {
  for (const { event } of attempt.turns) {
    if (event.type !== "turn_end") continue;
    const harness = event.payload.harness;
    if (!harness) return null;
    if (harness.loaded)
      return { name: harness.name, version: harness.version, commit: harness.commit };
  }
  return null;
}

function stops(attempt: Attempt) {
  return attempt.records.flatMap(({ change }) =>
    change?.to === "stopped" && change.stopReason ? [change.stopReason] : [],
  );
}

function intervened(attempt: Attempt) {
  if (stops(attempt).some((reason) => interventionStops.includes(reason))) return true;
  if (attempt.records.some(({ record }) => record.type === "implementation_revision_requested"))
    return true;
  let fixStarted = attempt.startCause === "reopened_for_fix";
  return attempt.conversation.some(({ event }) => {
    if (event.type === "user_message" && interventionOrigins.includes(event.payload.origin)) {
      if (!fixStarted) return true;
      fixStarted = false;
      return false;
    }
    return (
      event.type === "permission_decision" ||
      (event.type === "stopped" &&
        event.payload.reason === "user" &&
        !event.payload.flow_trigger) ||
      (event.type === "resumed" && event.payload.by === "developer")
    );
  });
}

function reviewRounds(attempt: Attempt) {
  const reviews = attempt.records.flatMap(({ record }) => {
    if (record.type !== "review_reported") return [];
    const parsed = reviewSchema.safeParse(record.payload);
    return parsed.success ? [parsed.data] : [];
  });
  if (!reviews.length) return;
  let total = 0;
  let segment = 0;
  let previous = 0;
  for (const { round } of reviews) {
    if (round < previous) {
      total += segment;
      segment = 0;
    }
    segment = Math.max(segment, round);
    previous = round;
  }
  return { rounds: total + segment, firstRound: reviews.find(({ round }) => round === 1) };
}

function emptyStops(): Record<IssueStopReason, number> {
  return Object.fromEntries(issueStopReasonSchema.options.map((reason) => [reason, 0])) as Record<
    IssueStopReason,
    number
  >;
}

function emptyRow() {
  const stage = () => ({ attempts: 0, parked: 0, nudged: 0, stops: emptyStops() });
  return {
    triage: stage(),
    design: {
      ...stage(),
      submissions: 0,
      rejections: 0,
      rejectionReasons: Object.fromEntries(
        flowMetricsRejectionReasonKeys.map((key) => [key, 0]),
      ) as Record<FlowMetricsRejectionReason, number>,
    },
    impl: {
      ...stage(),
      finished: 0,
      merged: 0,
      mergedWithoutIntervention: 0,
      reworked: 0,
      reworkPending: 0,
      mergeConfirmStopped: 0,
      mergeConfirmRevised: 0,
      reviewed: 0,
      mergedWithoutReview: 0,
    },
    rounds: 0,
    firstRoundHigh: 0,
    firstRounds: 0,
  };
}
type RowCounts = ReturnType<typeof emptyRow>;

function countDesign(counts: RowCounts["design"], attempt: Attempt) {
  let last: z.infer<typeof submissionSchema> | undefined;
  let waiting = 0;
  const classify = (reasons: z.infer<typeof submissionSchema>["rejectionReasons"]) => {
    const categories = new Set(reasons?.map(({ category }) => category));
    if (!categories.size) counts.rejectionReasons.unclassified += waiting;
    for (const category of categories) counts.rejectionReasons[category] += waiting;
    waiting = 0;
  };
  for (const { record } of attempt.records) {
    if (record.type === "design_submitted") {
      const parsed = submissionSchema.safeParse(record.payload);
      if (!parsed.success) continue;
      classify(parsed.data.rejectionReasons);
      last = parsed.data;
      if (last.resolvedConflict === undefined) counts.submissions++;
    }
    if (record.type === "design_rejected" && last && last.resolvedConflict === undefined) {
      counts.rejections++;
      waiting++;
    }
  }
  classify(null);
}

function countImpl(row: RowCounts, attempt: Attempt, now: number) {
  const counts = row.impl;
  const merged = attempt.end?.type === "implementation_done";
  const reasons = stops(attempt);
  if (attempt.end) counts.finished++;
  if (merged) {
    counts.merged++;
    if (!intervened(attempt)) counts.mergedWithoutIntervention++;
    if (attempt.reworked) counts.reworked++;
    else if (now - attempt.end!.createdAt < reworkWindow) counts.reworkPending++;
  }
  if (reasons.includes("merge_confirm")) counts.mergeConfirmStopped++;
  let lastStop: IssueStopReason | undefined;
  for (const { record, change } of attempt.records) {
    if (change?.to === "stopped") lastStop = change.stopReason ?? undefined;
    if (record.type === "implementation_revision_requested" && lastStop === "merge_confirm") {
      counts.mergeConfirmRevised++;
      break;
    }
  }
  const review = reviewRounds(attempt);
  if (review) {
    counts.reviewed++;
    row.rounds += review.rounds;
    if (review.firstRound) {
      row.firstRounds++;
      row.firstRoundHigh += review.firstRound.high;
    }
  } else if (merged) counts.mergedWithoutReview++;
}

function countAttempt(row: RowCounts, attempt: Attempt, now: number) {
  const stage = row[attempt.stage];
  const reasons = stops(attempt);
  stage.attempts++;
  for (const reason of reasons) stage.stops[reason]++;
  if (reasons.some((reason) => parkingStops.includes(reason))) stage.parked++;
  if (attempt.records.some(({ record }) => record.type === "report_nudged")) stage.nudged++;
  if (attempt.stage === "design") countDesign(row.design, attempt);
  if (attempt.stage === "impl") countImpl(row, attempt, now);
}

const rounded = (value: number) => Math.round(value * 1000) / 1000;
const ratio = (numerator: number, denominator: number): FlowMetricsRatio => ({
  numerator,
  denominator,
  value: denominator ? rounded(numerator / denominator) : null,
});
const average = (total: number, count: number): FlowMetricsAverage => ({
  total,
  count,
  value: count ? rounded(total / count) : null,
});

function finishRow(
  harness: FlowMetricsRow["harness"],
  { triage, design, impl, rounds, firstRoundHigh, firstRounds }: RowCounts,
): FlowMetricsRow {
  const stages = [triage, design, impl];
  const sum = (key: "attempts" | "parked" | "nudged") =>
    stages.reduce((total, stage) => total + stage[key], 0);
  return {
    harness,
    pairs: {
      autonomy: {
        mergedWithoutIntervention: ratio(impl.mergedWithoutIntervention, impl.finished),
        rework: ratio(impl.reworked, impl.merged - impl.reworkPending),
      },
      designQuality: {
        rejection: ratio(design.rejections, design.submissions),
        mergeConfirmRevision: ratio(impl.mergeConfirmRevised, impl.mergeConfirmStopped),
      },
      stopping: {
        parked: ratio(sum("parked"), sum("attempts")),
        nudged: ratio(sum("nudged"), sum("attempts")),
      },
      review: {
        rounds: average(rounds, impl.reviewed),
        firstRoundHigh: average(firstRoundHigh, firstRounds),
      },
    },
    stages: { triage, design, impl },
  };
}

export function flowMetricsRows(
  records: FlowMetricsRecords,
  period: FlowMetricsPeriod,
): FlowMetricsRow[] {
  const counted = records.issues
    .flatMap((issue) => {
      const attempts = issueAttempts(issue);
      markRework(issue, attempts, records.fixReports);
      return attempts;
    })
    .filter(
      (attempt) =>
        attempt.start.createdAt >= period.from &&
        attempt.start.createdAt < period.to &&
        attempt.turns.length > 0,
    )
    .sort((a, b) => a.start.createdAt - b.start.createdAt);
  const rows = new Map<string, { harness: FlowMetricsRow["harness"]; counts: RowCounts }>();
  for (const attempt of counted) {
    const harness = attemptHarness(attempt);
    const key = harness
      ? JSON.stringify([
          harness.name,
          period.group === "version" ? harness.version : harness.commit,
        ])
      : "";
    const row = rows.get(key) ?? {
      harness: harness && { name: harness.name, version: harness.version, commits: [] },
      counts: emptyRow(),
    };
    rows.set(key, row);
    if (harness && !row.harness?.commits.includes(harness.commit))
      row.harness?.commits.push(harness.commit);
    countAttempt(row.counts, attempt, period.now);
  }
  const unversioned = rows.get("");
  rows.delete("");
  return [...rows.values(), ...(unversioned ? [unversioned] : [])].map(({ harness, counts }) =>
    finishRow(harness, counts),
  );
}
