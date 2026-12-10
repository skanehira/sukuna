import { describe, expect, it } from "vite-plus/test";
import {
  begin,
  change,
  day,
  done,
  issue,
  merged,
  message,
  minute,
  resume,
  rows,
  starts,
  stop,
  turn,
  v1,
  type Kind,
  type Step,
} from "./flow-metrics-test-support";
import type { MetricsIssue } from "./flow-metrics";

const only = (issues: MetricsIssue[], options: Parameters<typeof rows>[1] = {}) => {
  const result = rows(issues, options);
  expect(result).toHaveLength(1);
  return result[0]!;
};

describe("人の介入なしで merge まで進んだ取り組み", () => {
  it.each([
    ["停止中 (question)", [stop("impl", "question"), resume("impl")], 0],
    ["停止中 (failed)", [stop("impl", "failed"), resume("impl")], 0],
    ["停止中 (ci_failed)", [stop("impl", "ci_failed"), resume("impl")], 0],
    ["停止中 (usage_limit)", [stop("impl", "usage_limit"), resume("impl")], 1],
    ["停止中 (dependency_withdrawn)", [stop("impl", "dependency_withdrawn"), resume("impl")], 1],
    [
      "停止中 (merge_confirm) から merge の許可",
      [
        stop("impl", "merge_confirm"),
        { type: "merge_allowed" },
        change("stopped", "implementing", "merge_allowed"),
      ],
      1,
    ],
    [
      "merge の前の確認で直しの指示",
      [
        stop("impl", "merge_confirm"),
        { type: "implementation_revision_requested" },
        change("stopped", "implementing", "impl_instruction"),
      ],
      0,
    ],
    ["開発者の発言 (developer)", [message("developer")], 0],
    ["開発者の発言 (queued)", [message("queued")], 0],
    ["開発者の発言 (interrupt)", [message("interrupt")], 0],
    ["開発者の発言 (stock)", [message("stock")], 0],
    ["開発者の回答 (answer_text)", [message("answer_text")], 0],
    ["アプリの指示 (flow)", [message("flow")], 1],
    [
      "許可の判断",
      [
        {
          kind: "impl",
          type: "permission_decision",
          payload: { request_id: "r", behavior: "allow" },
        },
      ],
      0,
    ],
    ["開発者が AI を止めた", [{ kind: "impl", type: "stopped", payload: { reason: "user" } }], 0],
    [
      "利用枠切れで会話が止まった",
      [{ kind: "impl", type: "stopped", payload: { reason: "usage_limit" } }],
      1,
    ],
    [
      "依存先の取り下げでアプリが止めた",
      [
        {
          kind: "impl",
          type: "stopped",
          payload: { reason: "user", flow_trigger: "dependency_withdrawn" },
        },
      ],
      1,
    ],
    ["開発者が再開した", [{ kind: "impl", type: "resumed", payload: { by: "developer" } }], 0],
    [
      "利用枠の戻りで再開した",
      [{ kind: "impl", type: "resumed", payload: { by: "usage_limit" } }],
      1,
    ],
  ] as const)(
    "%s の後に merge した取り組みは、介入なしの分子が %i になる",
    (_, middle, numerator) => {
      expect(only([issue(merged(...middle))]).pairs.autonomy.mergedWithoutIntervention).toEqual({
        numerator,
        denominator: 1,
        value: numerator,
      });
    },
  );

  it("merge のあとの開発者の発言は、merge した取り組みの介入に数えない", () => {
    expect(
      only([issue([...merged(), message("developer")])]).pairs.autonomy.mergedWithoutIntervention,
    ).toEqual({ numerator: 1, denominator: 1, value: 1 });
  });

  it.each([
    [[message("developer")], 1],
    [[message("developer"), message("developer")], 0],
  ] as const)(
    "merge 後に直させて始めた取り組みは、直しを始めた最初の発言を介入に数えない (発言 %#)",
    (messages, numerator) => {
      const steps = [
        ...merged(),
        { type: "reopened_for_fix", payload: { previousPrUrl: null } },
        change("done", "implementing", "reopened_for_fix"),
        ...messages,
        turn("impl"),
        ...done(),
      ];
      expect(only([issue(steps)]).pairs.autonomy.mergedWithoutIntervention).toEqual({
        numerator: 1 + numerator,
        denominator: 2,
        value: (1 + numerator) / 2,
      });
    },
  );

  it("取り下げた実装の取り組みは、終わった取り組みに数え、merge には数えない", () => {
    const withdrawn = issue(
      [...begin("impl"), change("implementing", "withdrawn", "withdraw")],
      "w",
      2,
    );
    const row = only([issue(merged()), withdrawn]);
    expect({
      ratio: row.pairs.autonomy.mergedWithoutIntervention,
      finished: row.stages.impl.finished,
      merged: row.stages.impl.merged,
    }).toEqual({ ratio: { numerator: 1, denominator: 2, value: 0.5 }, finished: 2, merged: 1 });
  });
});

describe("merge のあとの手戻り", () => {
  const mergedAt = 10 * day;
  const mergedIssue = (...after: Step[]) =>
    issue([...begin("impl", mergedAt - day), ...done(mergedAt), ...after], "i", 7);
  const rework = (row: ReturnType<typeof only>) => ({
    rework: row.pairs.autonomy.rework,
    pending: row.stages.impl.reworkPending,
  });
  const reopenedForFix = (at: number): Step[] => [
    { type: "reopened_for_fix", payload: { previousPrUrl: null }, at },
    { ...change("done", "implementing", "reopened_for_fix"), at },
  ];

  it.each([
    ["ちょうど 14 日", 14 * day, 1],
    ["14 日を過ぎて", 14 * day + 1, 0],
  ])("merge から %s のちに直させると、手戻りの分子が %i になる", (_, after, numerator) => {
    expect(
      rework(
        only([mergedIssue(...reopenedForFix(mergedAt + after))], { now: mergedAt + 20 * day }),
      ),
    ).toEqual({
      rework: { numerator, denominator: 1, value: numerator },
      pending: 0,
    });
  });

  it("merge のあとに再開すると手戻りに数える", () => {
    const reopen = { ...change("done", "triage", "reopen"), at: mergedAt + day };
    expect(rework(only([mergedIssue(reopen)], { now: mergedAt + 20 * day }))).toEqual({
      rework: { numerator: 1, denominator: 1, value: 1 },
      pending: 0,
    });
  });

  it.each([
    {
      by: "merge の後に作った同じプロジェクトの issue",
      createdAt: mergedAt + day,
      projectId: "p",
      fixes: [7],
      numerator: 1,
    },
    {
      by: "merge の前に作った issue",
      createdAt: mergedAt - 1,
      projectId: "p",
      fixes: [7],
      numerator: 0,
    },
    {
      by: "ほかのプロジェクトの issue",
      createdAt: mergedAt + day,
      projectId: "q",
      fixes: [7],
      numerator: 0,
    },
    {
      by: "merge の後に作った同じプロジェクトの issue",
      createdAt: mergedAt + day,
      projectId: "p",
      fixes: [8],
      numerator: 0,
    },
  ])(
    "merge した 7 番に対し、$by が直す相手に $fixes を挙げると、手戻りの分子が $numerator になる",
    ({ createdAt, projectId, fixes, numerator }) => {
      const fixReports = [{ projectId, createdAt, fixes }];
      expect(rework(only([mergedIssue()], { now: mergedAt + 20 * day, fixReports }))).toEqual({
        rework: { numerator, denominator: 1, value: numerator },
        pending: 0,
      });
    },
  );

  it.each([
    ["14 日たつ直前", 14 * day - 1, { numerator: 0, denominator: 0, value: null }, 1],
    ["ちょうど 14 日", 14 * day, { numerator: 0, denominator: 1, value: 0 }, 0],
  ])(
    "手戻りの無い merge は、要求が merge から %s なら分母に入らない (入る)",
    (_, age, ratio, pending) => {
      expect(rework(only([mergedIssue()], { now: mergedAt + age }))).toEqual({
        rework: ratio,
        pending,
      });
    },
  );

  it("14 日たっていない merge も、手戻りがすでにあれば分母に入る", () => {
    expect(
      rework(only([mergedIssue(...reopenedForFix(mergedAt + day))], { now: mergedAt + 2 * day })),
    ).toEqual({
      rework: { numerator: 1, denominator: 1, value: 1 },
      pending: 0,
    });
  });

  it("手戻りは、出来事より前に merge した最後の取り組みに数える", () => {
    const fixReports = [{ projectId: "p", createdAt: mergedAt + 3 * day, fixes: [7] }];
    const steps = [...reopenedForFix(mergedAt + day), turn("impl"), ...done(mergedAt + 2 * day)];
    expect(rework(only([mergedIssue(...steps)], { now: mergedAt + 30 * day, fixReports }))).toEqual(
      {
        rework: { numerator: 2, denominator: 2, value: 1 },
        pending: 0,
      },
    );
  });
});

describe("設計の差し戻し", () => {
  const submitted = (extra: object = {}): Step => ({
    type: "design_submitted",
    payload: { rejectionReasons: null, ...extra },
  });
  const rejected: Step = { type: "design_rejected", payload: {} };
  const backToDesign = change("design_review", "design", "design_rejected");
  const reasons = (...categories: string[]) => ({
    rejectionReasons: categories.map((category) => ({ category, summary: "指摘" })),
  });

  it("差し戻しの割合と、後の報告の分類ごとの数を返し、分類の無い差し戻しは分類なしに数える", () => {
    const steps = [
      ...begin("design"),
      submitted(),
      rejected,
      backToDesign,
      submitted(reasons("requirement_missed", "requirement_missed", "unclear")),
      rejected,
      backToDesign,
      submitted(),
      rejected,
      backToDesign,
    ];
    const row = only([issue(steps)]);
    expect({ rejection: row.pairs.designQuality.rejection, design: row.stages.design }).toEqual({
      rejection: { numerator: 3, denominator: 3, value: 1 },
      design: {
        attempts: 1,
        parked: 0,
        nudged: 0,
        stops: {
          question: 0,
          failed: 0,
          usage_limit: 0,
          ci_failed: 0,
          merge_confirm: 0,
          dependency_withdrawn: 0,
        },
        submissions: 3,
        rejections: 3,
        rejectionReasons: {
          requirement_missed: 1,
          behavior_wrong: 0,
          inconsistent: 0,
          unclear: 1,
          scope: 0,
          request_changed: 0,
          other: 0,
          unclassified: 2,
        },
      },
    });
  });

  it("衝突の解消待ちの報告と、その報告への差し戻しは数えない", () => {
    const resolved = {
      resolvedConflict: { paths: [], carried: false, reason: "changed", changedPaths: [] },
    };
    const steps = [
      ...begin("design"),
      submitted(),
      { type: "design_approved" },
      submitted(resolved),
      rejected,
    ];
    expect(only([issue(steps)]).pairs.designQuality.rejection).toEqual({
      numerator: 0,
      denominator: 1,
      value: 0,
    });
  });
});

describe("レビュー", () => {
  const review = (round: number, high = 0): Step => ({
    type: "review_reported",
    payload: { round, high, medium: 0, decision: 0, preexisting: 0 },
  });

  it("周回は番号が戻るたびに区切って足し、初回の high は最初の r1 の件数を平均する", () => {
    const issues = [
      issue(
        merged(review(1, 3), review(2), review(3), review(4), review(5), review(1, 9), review(2)),
        "a",
        1,
      ),
      issue(merged(review(1, 1), review(2), review(2)), "b", 2),
      issue(merged(review(2)), "c", 3),
      issue(merged(), "d", 4),
    ];
    const row = only(issues);
    expect({
      review: row.pairs.review,
      reviewed: row.stages.impl.reviewed,
      mergedWithoutReview: row.stages.impl.mergedWithoutReview,
    }).toEqual({
      review: {
        rounds: { total: 11, count: 3, value: 3.667 },
        firstRoundHigh: { total: 4, count: 2, value: 2 },
      },
      reviewed: 3,
      mergedWithoutReview: 1,
    });
  });
});

describe("組にした指標", () => {
  it("組ごとに分子と分母と値を返し、分母が 0 の値は null にする", () => {
    const issues = [
      issue(merged(), "a", 1),
      issue(merged(), "b", 2),
      issue(merged(message("developer")), "c", 3),
    ];
    expect(only(issues, { now: 0 }).pairs).toEqual({
      autonomy: {
        mergedWithoutIntervention: { numerator: 2, denominator: 3, value: 0.667 },
        rework: { numerator: 0, denominator: 0, value: null },
      },
      designQuality: {
        rejection: { numerator: 0, denominator: 0, value: null },
        mergeConfirmRevision: { numerator: 0, denominator: 0, value: null },
      },
      stopping: {
        parked: { numerator: 0, denominator: 3, value: 0 },
        nudged: { numerator: 0, denominator: 3, value: 0 },
      },
      review: {
        rounds: { total: 0, count: 0, value: null },
        firstRoundHigh: { total: 0, count: 0, value: null },
      },
    });
  });
});

describe("止まり方", () => {
  it("質問か CI の失敗で止まった取り組みと、催促した取り組みを、段階をまとめて数える", () => {
    const nudge = (kind: Kind): Step => ({
      type: "report_nudged",
      payload: { conversationId: `i-${kind}` },
    });
    const issues = [
      issue([...begin("triage"), stop("triage", "question")], "a", 1),
      issue([...begin("design"), nudge("design"), stop("design", "usage_limit")], "i", 2),
      issue([...begin("impl"), stop("impl", "ci_failed")], "c", 3),
      issue([...begin("impl"), stop("impl", "failed")], "d", 4),
    ];
    expect(only(issues).pairs.stopping).toEqual({
      parked: { numerator: 2, denominator: 4, value: 0.5 },
      nudged: { numerator: 1, denominator: 4, value: 0.25 },
    });
  });

  it("停止中から停止中へ移したものは、もとの段階の停止に 1 つずつ数える", () => {
    const steps = [
      ...begin("design"),
      stop("design", "question"),
      change("stopped", "stopped", "dependency_withdrawn", "dependency_withdrawn"),
      { ...change("ready", "stopped", "dependency_withdrawn", "dependency_withdrawn") },
    ];
    const row = only([issue(steps)]);
    expect({ design: row.stages.design.stops, impl: row.stages.impl.stops }).toEqual({
      design: {
        question: 1,
        failed: 0,
        usage_limit: 0,
        ci_failed: 0,
        merge_confirm: 0,
        dependency_withdrawn: 1,
      },
      impl: {
        question: 0,
        failed: 0,
        usage_limit: 0,
        ci_failed: 0,
        merge_confirm: 0,
        dependency_withdrawn: 0,
      },
    });
  });
});

describe("merge の前の確認", () => {
  it("merge の前の確認で止まった取り組みのうち、指示で直させたものを、直させた回数によらず 1 つと数える", () => {
    const revise = (reason: string) => [
      stop("impl", reason),
      { type: "implementation_revision_requested" },
      change("stopped", "implementing", "impl_instruction"),
    ];
    const issues = [
      issue([...begin("impl"), ...revise("merge_confirm")], "a", 1),
      issue(
        [
          ...begin("impl"),
          stop("impl", "merge_confirm"),
          change("stopped", "implementing", "merge_allowed"),
        ],
        "b",
        2,
      ),
      issue([...begin("impl"), ...revise("ci_failed")], "c", 3),
      issue([...begin("impl"), ...revise("merge_confirm"), ...revise("merge_confirm")], "d", 4),
    ];
    expect(only(issues).pairs.designQuality.mergeConfirmRevision).toEqual({
      numerator: 2,
      denominator: 3,
      value: 0.667,
    });
  });
});

describe("取り組みの切り出し", () => {
  it.each(["ai_created", "reopen"])(
    "精査待ちへの移り変わりの cause が %s なら、精査の取り組みを始める",
    (cause) => {
      const steps = [...begin("triage"), change("done", "triage", cause), turn("triage")];
      expect(only([issue(steps)]).stages.triage.attempts).toBe(2);
    },
  );
});

describe("読めない記録", () => {
  it("payload の読めない行は数えずに飛ばす", () => {
    const steps = [
      { type: "state_changed", payload: { to: "triage" } },
      starts.triage,
      { kind: "triage" as const, type: "turn_end", payload: {} },
      turn("triage"),
    ];
    expect(
      rows([issue(steps)]).map((row) => [row.harness?.version, row.stages.triage.attempts]),
    ).toEqual([["0.1.0", 1]]);
  });
});

describe("行の分け方", () => {
  const v2 = { ...v1, commit: "b".repeat(40) };
  const issues = [
    issue([starts.triage, turn("triage", v1)], "a", 1),
    issue([starts.triage, turn("triage", v2)], "b", 2),
  ];

  it.each([
    ["version", [{ name: "harness", version: "0.1.0", commits: [v1.commit, v2.commit] }]],
    [
      "commit",
      [
        { name: "harness", version: "0.1.0", commits: [v1.commit] },
        { name: "harness", version: "0.1.0", commits: [v2.commit] },
      ],
    ],
  ] as const)("group が %s なら、その単位で行を分ける", (group, harnesses) => {
    expect(rows(issues, { group }).map((row) => row.harness)).toEqual(harnesses);
  });

  it("期間の始まりちょうどに始めた取り組みは入れ、終わりちょうどに始めた取り組みは入れない", () => {
    const at = (time: number, id: string) =>
      issue([{ ...starts.triage, at: time }, turn("triage")], id);
    expect(
      rows([at(minute, "a"), at(2 * minute, "b")], { from: minute, to: 2 * minute }).map(
        (row) => row.stages.triage.attempts,
      ),
    ).toEqual([1]);
  });
});
