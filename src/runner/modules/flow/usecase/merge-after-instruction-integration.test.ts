import { expect, it } from "vite-plus/test";
import {
  previousPr,
  prepareGit,
  issue,
  send,
  messages,
  tool,
  github,
  startImplementation,
  waitIdle,
  ready,
  merged,
  events,
  useAgent,
  gitHead,
  notifyMerged,
  turnRunning,
  toolResults,
  setPrUrl,
  implementation,
} from "../impl-instruction-test-support";
import { reportAgainGuidance } from "../domain/impl-instructions";

const ciFailed = tool("report_ci_failed", {
  number: 42,
  checks: [{ name: "検査", bucket: "fail" }],
  timed_out: false,
  needs_human: "CI の実行環境から外部のレジストリに届きません",
  summary: "外部の取得に失敗",
});
const needsHuman = tool("report_needs_human", {
  number: 42,
  questions: [{ text: "許可なしに merge しました。PR の画面を開くと完了になります" }],
  summary: "許可なしに merge",
});
const released = { stdout: "", stderr: "", exitCode: 0 };
const fixedHead = "c".repeat(40);
const doneEvent = () => events().find(({ type }) => type === "implementation_done");

it.each([
  {
    finish: "report_implementation_done",
    reply: [merged(fixedHead, previousPr), { end: "success" as const }],
    summary: "完了",
  },
  {
    finish: "/flow/notify",
    reply: [{ end: "success" as const }],
    summary: "GitHub で merge されました",
  },
])(
  "CI の失敗で止まった issue に指示を送り、報告し直さずに先頭のコミットが変わった PR が merge されると、$finish で完了になる",
  async ({ finish, reply, summary }) => {
    const path = prepareGit(true);
    const head = gitHead(path);
    const setPr = github(head, "sukuna/issue-42");
    useAgent({
      rules: [
        { match: "^#42", steps: [ready(head), ciFailed, { end: "success" }] },
        { match: "^CIが通ったらマージしてOK", steps: reply },
      ],
      fallback: [{ hold: true }],
    });
    await startImplementation();
    await waitIdle("ci_failed");
    setPr("MERGED", "sukuna/issue-42", fixedHead);

    expect((await send("CIが通ったらマージしてOK")).status).toBe(202);
    if (finish === "/flow/notify") await notifyMerged();
    await waitIdle();

    expect(messages().at(-1)?.text).toBe(`CIが通ったらマージしてOK\n\n${reportAgainGuidance}`);
    expect(doneEvent()?.payload).toEqual({ prUrl: previousPr, mergeCommit: fixedHead, summary });
  },
);

it("merge 前の確認で止まった issue に指示を送ったあと AI が許可なしに merge すると、AI の完了の報告は断られ、PR の画面からの知らせで完了になる", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  const setPr = github(head, "sukuna/issue-42");
  useAgent({
    rules: [
      { match: "^#42", steps: [ready(head), { end: "success" }] },
      {
        match: "^直したら merge して",
        steps: [merged(fixedHead, previousPr), needsHuman, { end: "success" }],
      },
    ],
    fallback: [{ hold: true }],
  });
  await startImplementation(true);
  await waitIdle("merge_confirm");
  setPr("MERGED", "sukuna/issue-42", fixedHead);

  expect((await send("直したら merge して")).status).toBe(202);
  await waitIdle("question");

  expect(toolResults().at(-2)).toBe(
    "merge を確かめられませんでした: この実装への merge の許可がありません。merge したなら、report_needs_human で、許可なしに merge したことと、開発者が PR の画面を開くと issue が完了になることを書いて報告してください",
  );
  await notifyMerged();
  await waitIdle();
  expect(doneEvent()?.payload).toEqual({
    prUrl: previousPr,
    mergeCommit: fixedHead,
    summary: "GitHub で merge されました",
  });
});

it("実装を始めてから PR の用意の報告が 1 件も無い issue は、指示のあとに merge されても、AI の報告でも知らせでも完了にならない", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  const setPr = github(head, "sukuna/issue-42");
  useAgent({
    rules: [
      { match: "^#42", steps: [ciFailed, { end: "success" }] },
      { match: "^merge して", steps: [merged(head, previousPr), { end: "success" }] },
    ],
    fallback: [{ hold: true }],
  });
  await startImplementation();
  await waitIdle("ci_failed");
  setPrUrl(previousPr);
  setPr("MERGED");

  expect((await send("merge して")).status).toBe(202);
  await expect.poll(() => implementation().runState).toBe("idle");
  await notifyMerged();

  expect(toolResults().at(-1)).toBe(
    "merge を確かめられませんでした: この実装で用意した PR の URL を指定してください。merge の手順を見直してから、もう一度報告してください",
  );
  expect(issue().state).toBe("implementing");
  expect(doneEvent()).toBeUndefined();
});

it("指示より後に PR の用意を報告したあと先頭のコミットが変わった PR は、merge されても完了にならない", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  const setPr = github(head, "sukuna/issue-42");
  useAgent(
    {
      rules: [
        { match: "^#42", steps: [ready(head), ciFailed, { end: "success" }] },
        {
          match: "^直して merge して",
          steps: [
            ready(head),
            { shell: "push-and-merge" },
            merged(fixedHead, previousPr),
            { end: "success" },
          ],
        },
      ],
      fallback: [{ hold: true }],
    },
    {
      "push-and-merge": () => {
        setPr("MERGED", "sukuna/issue-42", fixedHead);
        return Promise.resolve(released);
      },
    },
  );
  await startImplementation();
  await waitIdle("ci_failed");

  expect((await send("直して merge して")).status).toBe(202);
  await expect.poll(() => implementation().runState).toBe("idle");
  await notifyMerged();

  expect(toolResults().slice(-3)).toEqual([
    "CI を待って merge してください",
    "",
    "merge を確かめられませんでした: PR の状態か merge のコミットが一致しません。merge の手順を見直してから、もう一度報告してください",
  ]);
  expect(issue().state).toBe("implementing");
  expect(doneEvent()).toBeUndefined();
});

it("CI の失敗で止まった issue に指示を送ったあと、裏のタスクの終わりで SDK が始めた番から PR の用意を報告すると受け付けられる", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  github(head, "sukuna/issue-42");
  const agent = useAgent(
    {
      rules: [
        { match: "^#42", steps: [ready(head), ciFailed, { end: "success" }] },
        {
          match: "^CI を待ってから報告して",
          steps: [{ background: "ci" }, { end: "success" }],
          after_background: [{ shell: "sdk-turn-known" }, ready(head), { end: "success" }],
        },
      ],
      fallback: [{ hold: true }],
    },
    {
      "sdk-turn-known": async () => {
        await expect.poll(turnRunning).toBe(true);
        return released;
      },
    },
  );
  await startImplementation();
  await waitIdle("ci_failed");
  expect((await send("CI を待ってから報告して")).status).toBe(202);
  await expect.poll(() => events().filter(({ type }) => type === "ai_started").length).toBe(1);
  await expect.poll(() => toolResults().length).toBe(2);

  agent.finishBackground("ci");

  await expect.poll(() => toolResults().length).toBe(4);
  expect(toolResults().at(-1)).toBe("CI を待って merge してください");
  expect(events().filter(({ type }) => type === "ready_for_merge")).toHaveLength(2);
});

it("SDK が始めた番が動いているあいだに CI の失敗で止まった issue へ指示を送ると、届けたあとにその番から呼んだ PR の用意の報告が受け付けられる", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  github(head, "sukuna/issue-42");
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const agent = useAgent(
    {
      rules: [
        {
          match: "^#42",
          steps: [ready(head), { background: "ci" }, ciFailed, { end: "success" }],
          after_background: [{ shell: "sdk-turn-held" }, { end: "success" }],
        },
        { match: "^CI が通ったら merge して", steps: [ready(head), { end: "success" }] },
      ],
      fallback: [{ hold: true }],
    },
    {
      "sdk-turn-held": async () => {
        await gate;
        return released;
      },
    },
  );
  await startImplementation();
  await waitIdle("ci_failed");
  agent.finishBackground("ci");
  await expect.poll(turnRunning).toBe(true);

  expect((await send("CI が通ったら merge して")).status).toBe(202);
  release();

  await expect.poll(() => events().filter(({ type }) => type === "ready_for_merge").length).toBe(2);
  expect(toolResults().at(-1)).toBe("CI を待って merge してください");
  expect(issue().state).toBe("implementing");
});
