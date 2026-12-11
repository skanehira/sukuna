import type Database from "better-sqlite3";
import {
  timelineCommentSchema,
  timelineReportSchema,
  type TimelineComment,
  type TimelineEntry,
  type TimelineReport,
} from "./schema";
import { timelineJournal, type TimelineEvent } from "./timeline-replay";

type PlanRow = { id: string; timeline_seed: string | null; journal: string | null };
type EventRow = Omit<TimelineEvent, "payload"> & { id: string; payload: string };
type ReportRow = TimelineReport & { throughSeq: number };

const parseJson = (value: string | null) => (value === null ? null : JSON.parse(value));

export function readTimelinePlans(database: Database.Database, ids: readonly string[]) {
  if (!ids.length) return new Map<string, TimelineEntry[]>();
  const keys = JSON.stringify(ids);
  const plans = database
    .prepare(
      `SELECT c.id, c.timeline_seed, i.journal FROM conversations c
       LEFT JOIN timeline_imports i ON i.conversation_id=c.id
       WHERE c.id IN (SELECT value FROM json_each(?))`,
    )
    .all(keys) as PlanRow[];
  const rows = database
    .prepare(
      `WITH calls AS (
         SELECT conversation_id, seq, type, payload, created_at,
                json_extract(payload, '$.tool_use_id') AS call_id
         FROM conversation_events
         WHERE conversation_id IN (SELECT value FROM json_each(?))
           AND type='tool_use'
           AND json_extract(payload, '$.name') IN ('mcp__sukuna__timeline_tasks', 'mcp__timeline__timeline_tasks', 'timeline_tasks')
       )
       SELECT conversation_id AS id, seq, type, payload, created_at AS createdAt FROM calls
       UNION ALL
       SELECT e.conversation_id, e.seq, e.type, e.payload, e.created_at
       FROM conversation_events e
       WHERE e.conversation_id IN (SELECT value FROM json_each(?))
         AND (
           e.type='subagent_started' OR
           (e.type='tool_result' AND EXISTS (
             SELECT 1 FROM calls WHERE calls.conversation_id=e.conversation_id
               AND calls.call_id=json_extract(e.payload, '$.tool_use_id')
           ))
         )
       ORDER BY id, seq`,
    )
    .all(keys, keys) as EventRow[];
  const events = new Map<string, TimelineEvent[]>();
  for (const row of rows) {
    const group = events.get(row.id) ?? [];
    group.push({ ...row, payload: JSON.parse(row.payload) });
    events.set(row.id, group);
  }
  return new Map(
    plans.map(({ id, timeline_seed, journal }) => [
      id,
      timelineJournal(events.get(id) ?? [], parseJson(journal), parseJson(timeline_seed)),
    ]),
  );
}

export function readTimelineReports(database: Database.Database, id: string) {
  return database
    .prepare(
      `SELECT created_at AS at, text, through_seq AS throughSeq FROM timeline_reports
       WHERE conversation_id=? ORDER BY created_at DESC, through_seq DESC`,
    )
    .all(id) as ReportRow[];
}

function parsedArray<T>(
  value: string | null,
  schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } },
): T[] {
  const entries = parseJson(value);
  return Array.isArray(entries)
    ? entries.flatMap((entry) => {
        const parsed = schema.safeParse(entry);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
}

export function readTimeline(database: Database.Database, id: string) {
  const journal = readTimelinePlans(database, [id]).get(id) ?? [];
  const imported = database
    .prepare("SELECT reports, comments FROM timeline_imports WHERE conversation_id=?")
    .get(id) as { reports: string; comments: string } | undefined;
  const reports = [
    ...readTimelineReports(database, id).map(({ at, text }) => ({ at, text })),
    ...parsedArray<TimelineReport>(imported?.reports ?? null, timelineReportSchema).reverse(),
  ].sort((a, b) => b.at - a.at);
  const comments = parsedArray<TimelineComment>(imported?.comments ?? null, timelineCommentSchema);
  return { journal, reports, comments };
}

export function readLatestTimelineReport(database: Database.Database, id: string) {
  const generated = database
    .prepare(
      `SELECT created_at AS at, text, MAX(through_seq) OVER () AS throughSeq FROM timeline_reports
       WHERE conversation_id=? ORDER BY created_at DESC, through_seq DESC LIMIT 1`,
    )
    .get(id) as ReportRow | undefined;
  const row = database
    .prepare("SELECT reports FROM timeline_imports WHERE conversation_id=?")
    .get(id) as { reports: string } | undefined;
  const imported = parsedArray(row?.reports ?? null, timelineReportSchema)
    .reverse()
    .sort((a, b) => b.at - a.at)[0];
  const latest = imported && imported.at > (generated?.at ?? -Infinity) ? imported : generated;
  return { throughSeq: generated?.throughSeq, savedAt: generated?.at, text: latest?.text };
}
