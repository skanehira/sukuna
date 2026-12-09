import { expect, it } from "vite-plus/test";
import {
  previousPr,
  prepareGit,
  issue,
  send,
  tool,
  github,
  startImplementation,
  waitIdle,
  ready,
  merged,
  events,
  useAgent,
  gitHead,
  toolResults,
} from "../impl-instruction-test-support";

const ciFailed = tool("report_ci_failed", {
  number: 42,
  checks: [{ name: "型検査", bucket: "fail" }],
  timed_out: false,
  summary: "型の誤り",
});
const fixRequest = (round: number) =>
  `CI の失敗を直してください (${round} 回目)。直して push したら、report_ready_for_merge を呼び直してください`;
const released = { stdout: "", stderr: "", exitCode: 0 };
const stages = () =>
  events()
    .filter(({ type }) => type === "stage_changed")
    .map(({ payload }) => payload);

it("CI が失敗すると AI に直させ、報告し直した PR が merge されると、停止中にならずに完了になる", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  const setPr = github(head, "sukuna/issue-42");
  const merge = "gh pr merge";
  useAgent(
    {
      rules: [
        {
          match: "^#42",
          steps: [
            ready(head),
            ciFailed,
            ready(head),
            { shell: merge },
            merged(head, previousPr),
            { end: "success" },
          ],
        },
      ],
      fallback: [{ hold: true }],
    },
    {
      [merge]: () => {
        setPr("MERGED");
        return released;
      },
    },
  );

  await startImplementation();
  await waitIdle();

  expect(toolResults()).toEqual([
    "CI を待って merge してください",
    fixRequest(1),
    "CI を待って merge してください",
    "",
    "完了にしました。番を終えてください",
  ]);
  expect(
    events().flatMap(({ type, payload }) =>
      type === "state_changed" ? [(payload as { to: string }).to] : [],
    ),
  ).toEqual(["implementing", "done"]);
  expect(stages()).toEqual([
    { stage: "implement" },
    { stage: "ci" },
    { stage: "ci_fix", round: 1 },
    { stage: "ci" },
  ]);
  expect(events().find(({ type }) => type === "ci_failed")?.payload).toEqual({
    checks: [{ name: "型検査", bucket: "fail" }],
    timedOut: false,
    needsHuman: null,
    fixRound: 1,
    summary: "型の誤り",
  });
});

it("3 回直しても CI が通らないと 4 回目の報告で停止中になり、開発者の指示のあとは周回を 1 から数え直す", async () => {
  prepareGit();
  useAgent({
    rules: [
      { match: "^#42", steps: [ciFailed, ciFailed, ciFailed, ciFailed, { end: "success" }] },
      { match: "^別の方法で直して", steps: [ciFailed, { hold: true }] },
    ],
    fallback: [{ hold: true }],
  });

  await startImplementation();
  await waitIdle("ci_failed");

  expect(toolResults()).toEqual([
    fixRequest(1),
    fixRequest(2),
    fixRequest(3),
    "停止中にしました。番を終えてください",
  ]);
  expect(events().findLast(({ type }) => type === "state_changed")?.payload).toEqual({
    from: "implementing",
    to: "stopped",
    stopReason: "ci_failed",
    detail: "型検査: 3 回直しても通りませんでした",
    cause: "ci_failed",
  });
  expect(stages()).toEqual([
    { stage: "implement" },
    { stage: "ci_fix", round: 1 },
    { stage: "ci_fix", round: 2 },
    { stage: "ci_fix", round: 3 },
  ]);

  expect((await send("別の方法で直して")).status).toBe(202);
  await expect.poll(() => toolResults().length).toBe(5);
  expect(toolResults().at(-1)).toBe(fixRequest(1));
  expect(issue().state).toBe("implementing");
});

it("催促を受けた後に直させた AI が報告し直さずに番を終えると、もう一度催促する", async () => {
  prepareGit();
  const gate = "催促の番を始める";
  let nudgedTurns = 0;
  useAgent(
    {
      rules: [
        { match: "^#42", steps: [{ end: "success" }] },
        {
          match: "^この issue の結果を report_ready_for_merge で報告してください",
          steps: [{ shell: gate }, ciFailed, { end: "success" }],
        },
      ],
      fallback: [{ hold: true }],
    },
    {
      [gate]: ({ signal }) =>
        ++nudgedTurns === 1
          ? released
          : new Promise((resolve) =>
              signal.addEventListener("abort", () => resolve(released), { once: true }),
            ),
    },
  );

  await startImplementation();

  await expect.poll(() => nudgedTurns, { timeout: 3000 }).toBe(2);
  expect(events().filter(({ type }) => type === "report_nudged")).toHaveLength(2);
  expect(issue().state).toBe("implementing");
});
