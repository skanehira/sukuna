import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createApp } from "../../../app";
import { incomingWith } from "../../identity/test-support";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import {
  conversationEvents,
  conversations,
  issueEvents,
  issues,
  projects,
} from "../../../../shared/db/schema";
import { newIssue } from "../../../../shared/issue/rules";
import type { FlowMetricsRow } from "../../../../shared/api/flow-metrics";
import { createFlowMetricsDependencies } from "./flow-metrics-repository";

const minute = 60_000;
const day = 86_400_000;
const now = 100 * day;
const commits = { v1: "a".repeat(40), v2: "b".repeat(40) };
const harness = (version: string, commit: string, loaded = true) => ({
  name: "harness",
  version,
  commit,
  loaded,
});
let home: string;
let database: OpenedDatabase;

beforeEach(() => {
  home = createTempHome();
  database = openMigratedDatabase(home);
  database.db
    .insert(projects)
    .values([
      { id: "p", name: "在庫", path: home, defaultBranch: "main" },
      { id: "q", name: "注文", path: `${home}/q`, defaultBranch: "main" },
      { id: "removed", name: "解除", path: `${home}/r`, defaultBranch: "main", removedAt: day },
    ])
    .run();
});
afterEach(() => {
  database.close();
  removeTempHome(home);
});

const starts = {
  triage: { from: "draft", to: "triage", cause: "confirm" },
  design: { from: "triage", to: "design", cause: "triage_reported" },
  impl: { from: "ready", to: "implementing", cause: "impl_started" },
} as const;

function seedAttempt(
  id: string,
  number: number,
  kind: keyof typeof starts,
  at: number,
  turns: (object | undefined)[],
  projectId = "p",
  seq = 1,
) {
  database.db
    .insert(issues)
    .values(newIssue(id, projectId, number, at, false))
    .run();
  database.db
    .insert(issueEvents)
    .values({
      issueId: id,
      seq,
      type: "state_changed",
      payload: { ...starts[kind], stopReason: null, detail: null },
      createdAt: at,
    })
    .run();
  database.db
    .insert(conversations)
    .values({ id: `${id}-${kind}`, projectId, kind, issueId: id, cwd: home })
    .run();
  turns.forEach((value, index) =>
    database.db
      .insert(conversationEvents)
      .values({
        conversationId: `${id}-${kind}`,
        seq: index + 1,
        type: "turn_end",
        payload: {
          subtype: "success",
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          cost_usd: 0,
          duration_ms: 1,
          permission_denials: 0,
          ...(value ? { harness: value } : {}),
        },
        createdAt: at + (index + 1) * minute,
      })
      .run(),
  );
}

function request(query: string) {
  return createApp({
    build: "test",
    flowMetrics: createFlowMetricsDependencies(
      () => database.db,
      () => now,
    ),
  }).request(`/api/flow-metrics${query}`, undefined, incomingWith("127.0.0.1", 5000));
}

const ratio = (numerator: number, denominator: number) => ({
  numerator,
  denominator,
  value: denominator ? Math.round((numerator / denominator) * 1000) / 1000 : null,
});
const stops = {
  question: 0,
  failed: 0,
  usage_limit: 0,
  ci_failed: 0,
  merge_confirm: 0,
  dependency_withdrawn: 0,
};
function expectedRow(
  version: FlowMetricsRow["harness"],
  attempts: { triage?: number; design?: number; impl?: number },
  impl: Partial<FlowMetricsRow["stages"]["impl"]> = {},
): FlowMetricsRow {
  const total = (attempts.triage ?? 0) + (attempts.design ?? 0) + (attempts.impl ?? 0);
  const stage = (count = 0) => ({ attempts: count, parked: 0, nudged: 0, stops });
  const stages = {
    triage: stage(attempts.triage),
    design: {
      ...stage(attempts.design),
      submissions: 0,
      rejections: 0,
      rejectionReasons: {
        requirement_missed: 0,
        behavior_wrong: 0,
        inconsistent: 0,
        unclear: 0,
        scope: 0,
        request_changed: 0,
        other: 0,
        unclassified: 0,
      },
    },
    impl: {
      ...stage(attempts.impl),
      finished: 0,
      merged: 0,
      mergedWithoutIntervention: 0,
      reworked: 0,
      reworkPending: 0,
      mergeConfirmStopped: 0,
      mergeConfirmRevised: 0,
      reviewed: 0,
      mergedWithoutReview: 0,
      ...impl,
    },
  };
  return {
    harness: version,
    pairs: {
      autonomy: {
        mergedWithoutIntervention: ratio(
          stages.impl.mergedWithoutIntervention,
          stages.impl.finished,
        ),
        rework: ratio(stages.impl.reworked, stages.impl.merged - stages.impl.reworkPending),
      },
      designQuality: { rejection: ratio(0, 0), mergeConfirmRevision: ratio(0, 0) },
      stopping: { parked: ratio(0, total), nudged: ratio(0, total) },
      review: {
        rounds: { total: 0, count: 0, value: null },
        firstRoundHigh: { total: 0, count: 0, value: null },
      },
    },
    stages,
  };
}

it("期間に始まった精査・設計・実装の取り組みを、始めてからプラグインを読み込んで最初に終わった番の版ごとの行に数える", async () => {
  seedAttempt("unloaded-first", 1, "triage", 20 * day, [
    harness("0.9.0", "c".repeat(40), false),
    harness("0.1.0", commits.v1),
    harness("0.2.0", commits.v2),
  ]);
  seedAttempt("other-project", 2, "triage", 24 * day, [harness("0.1.0", commits.v1)], "q");
  seedAttempt("design", 3, "design", 21 * day, [harness("0.2.0", commits.v2)]);
  seedAttempt("unversioned", 4, "impl", 22 * day, [undefined, harness("0.1.0", commits.v1)]);
  database.db
    .insert(issueEvents)
    .values({
      issueId: "unversioned",
      seq: 2,
      type: "implementation_done",
      payload: {},
      createdAt: 23 * day,
    })
    .run();
  seedAttempt("before", 5, "triage", 10 * day - 1, [harness("0.1.0", commits.v1)]);
  seedAttempt("at-end", 6, "triage", 40 * day, [harness("0.1.0", commits.v1)]);
  seedAttempt("no-turn", 7, "design", 25 * day, []);

  const response = await request(`?from=${10 * day}&to=${40 * day}`);

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    from: 10 * day,
    to: 40 * day,
    now,
    group: "version",
    reworkWindowDays: 14,
    rows: [
      expectedRow({ name: "harness", version: "0.1.0", commits: [commits.v1] }, { triage: 2 }),
      expectedRow({ name: "harness", version: "0.2.0", commits: [commits.v2] }, { design: 1 }),
      expectedRow(
        null,
        { impl: 1 },
        {
          finished: 1,
          merged: 1,
          mergedWithoutIntervention: 1,
          mergedWithoutReview: 1,
        },
      ),
    ],
  });
});

it("プロジェクトを指定すると、そのプロジェクトの issue の取り組みだけを数える", async () => {
  seedAttempt("mine", 1, "triage", 20 * day, [harness("0.1.0", commits.v1)]);
  seedAttempt("other", 2, "design", 21 * day, [harness("0.1.0", commits.v1)], "q");

  const response = await request(`?from=${10 * day}&to=${40 * day}&project=p`);

  expect((await response.json()).rows).toEqual([
    expectedRow({ name: "harness", version: "0.1.0", commits: [commits.v1] }, { triage: 1 }),
  ]);
});

it("直す相手に挙げた issue の作成を、同じプロジェクトの merge した取り組みの手戻りに数える", async () => {
  const created = (issueId: string, seq: number, createdAt: number) => ({
    issueId,
    seq,
    type: "created",
    payload: { by: "developer", conversationId: null },
    createdAt,
  });
  seedAttempt("merged", 7, "impl", 20 * day, [harness("0.1.0", commits.v1)], "p", 2);
  database.db
    .insert(issueEvents)
    .values([
      created("merged", 1, 19 * day),
      { issueId: "merged", seq: 3, type: "implementation_done", payload: {}, createdAt: 21 * day },
    ])
    .run();
  database.db
    .insert(issues)
    .values(newIssue("fix", "p", 8, 22 * day, false))
    .run();
  database.db
    .insert(issueEvents)
    .values([
      { issueId: "fix", seq: 1, type: "comment", payload: {}, createdAt: 22 * day },
      created("fix", 2, 22 * day),
      {
        issueId: "fix",
        seq: 3,
        type: "triage_reported",
        payload: {
          result: "design",
          kind: "bug",
          urgent: false,
          score: null,
          priority: "medium",
          fixes: [7],
          summary: "直し",
        },
        createdAt: 22 * day + minute,
      },
    ])
    .run();

  const response = await request(`?from=${10 * day}&to=${40 * day}`);

  expect((await response.json()).rows[0].pairs.autonomy.rework).toEqual(ratio(1, 1));
});

it("期間を省くと、要求を受けた時刻までの 30 日を数える", async () => {
  const response = await request("");
  expect(await response.json()).toEqual({
    from: now - 30 * day,
    to: now,
    now,
    group: "version",
    reworkWindowDays: 14,
    rows: [],
  });
});

it.each([
  ["?group=day", 400, "invalid_input", "group には version か commit を指定してください。"],
  ["?from=1e3", 400, "invalid_input", "from と to には Unix ミリ秒の整数を指定してください。"],
  [`?from=${day}&to=${day}`, 400, "invalid_input", "from には to より前の時刻を指定してください。"],
  [`?from=0&to=${366 * day + 1}`, 400, "invalid_input", "期間は 366 日以内で指定してください。"],
  [
    "?project=missing",
    404,
    "not_found",
    "プロジェクトが見つかりません。project にはプロジェクトの ID を指定してください。",
  ],
  [
    "?project=",
    404,
    "not_found",
    "プロジェクトが見つかりません。project にはプロジェクトの ID を指定してください。",
  ],
])("%s は %i で断り、直し方を返す", async (query, status, code, message) => {
  const response = await request(query);
  expect({ status: response.status, body: await response.json() }).toEqual({
    status,
    body: { error: { code, message } },
  });
});

it.each([
  [`?from=0&to=${366 * day}`, 200],
  ["?project=removed", 200],
])("%s は受け付ける", async (query, status) => {
  expect((await request(query)).status).toBe(status);
});
