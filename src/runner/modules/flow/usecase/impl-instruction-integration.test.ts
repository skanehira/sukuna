import { existsSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import {
  previousPr,
  newPr,
  prepareGit,
  issue,
  implementation,
  request,
  uploadImage,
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
  addStock,
  failNextAgentOpen,
  sendStock,
  threadOf,
  draft,
  addParent,
  parent,
  parentEvents,
  sameIssueConversations,
  gitHead,
  gitBranch,
  leaveGithubBranch,
  failGit,
  advanceRunnerClock,
  queue,
  stopTurn,
  deliverQueued,
} from "../impl-instruction-test-support";
import { reportAgainGuidance } from "../domain/impl-instructions";

it("merge 確認中の実装で質問を先に送っても停止を保ち、指示でだけ戻って再確認する", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  github(head, "sukuna/issue-42");
  useAgent({
    rules: [
      { match: "^#42", steps: [{ text: "色を変更しました。" }, ready(head), { end: "success" }] },
      { match: "^祝日の色を直す", steps: [ready(head), { end: "success" }] },
    ],
    fallback: [{ hold: true }],
  });
  await startImplementation(true);
  await waitIdle("merge_confirm");
  const c = implementation();
  const before = events().filter(({ type }) => type === "state_changed");
  addStock(c.id, "question", "なぜこの色ですか");
  const asked = await sendStock(c.id, "questions");
  expect(asked.status, await asked.text()).toBe(200);
  expect(threadOf(c.id)?.kind).toBe("thread");
  expect(events().filter(({ type }) => type === "state_changed")).toEqual(before);
  expect((await send("祝日の色を直す")).status).toBe(202);
  await expect.poll(() => events().filter(({ type }) => type === "ready_for_merge").length).toBe(2);
  await waitIdle("merge_confirm");
  expect(issue().confirmBeforeMerge).toBe(true);
  expect(implementation().worktreeId).toBe(c.worktreeId);
  expect(messages().at(-1)).toMatchObject({
    origin: "developer",
    text: `祝日の色を直す\n\n${reportAgainGuidance}`,
  });
  expect(
    events()
      .filter(({ type }) => type === "state_changed")
      .slice(-2)
      .map(({ payload }) => payload),
  ).toMatchObject([
    { to: "implementing", cause: "impl_instruction" },
    { to: "stopped", stopReason: "merge_confirm" },
  ]);
});

it("許可後の CI 失敗に指示を送ると、同じ PR の rebase 報告にも再確認する", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  github(head, "sukuna/issue-42");
  useAgent({
    rules: [
      { match: "^#42", steps: [ready(head), { end: "success" }] },
      {
        match: "merge を許可",
        steps: [
          tool("report_ci_failed", {
            number: 42,
            checks: [{ name: "検査", bucket: "fail" }],
            timed_out: false,
            needs_human: "CI の実行環境の障害です",
            summary: "CI 失敗",
          }),
          { end: "success" },
        ],
      },
      {
        match: "^CI を確かめ直す",
        steps: [
          tool("report_ready_for_merge", {
            number: 42,
            pr_url: previousPr,
            head_sha: head,
            rebased: true,
            summary: "確認",
          }),
          { end: "success" },
        ],
      },
    ],
    fallback: [{ hold: true }],
  });
  await startImplementation(true);
  await waitIdle("merge_confirm");
  expect((await request("/api/issues/i/pr/allow-merge", "POST", { headSha: head })).status).toBe(
    202,
  );
  await waitIdle("ci_failed");
  expect((await send("CI を確かめ直す")).status).toBe(202);
  await waitIdle("merge_confirm");
  expect(events().filter(({ type }) => type === "ready_for_merge")).toHaveLength(2);
  expect(issue().confirmBeforeMerge).toBe(true);
});

it("CI 失敗の止まった会話へ指示を送ると実装中に戻り、作業中の次の指示は預ける", async () => {
  const path = prepareGit();
  const head = gitHead(path);
  useAgent({
    rules: [
      {
        match: "^#42",
        steps: [
          tool("report_ci_failed", {
            number: 42,
            checks: [{ name: "検査", bucket: "fail" }],
            timed_out: false,
            needs_human: "CI の実行環境の障害です",
            summary: "失敗",
          }),
          { end: "success" },
        ],
      },
    ],
    fallback: [{ hold: true }],
  });
  await startImplementation();
  await waitIdle("ci_failed");
  addStock(implementation().id, "instruction", "CI の失敗を直す", head);
  const delivered = await sendStock(implementation().id, "instructions");
  expect(delivered.status).toBe(200);
  expect(await delivered.json()).toMatchObject({
    instructions: { count: 1, delivery: "delivered" },
  });
  expect(issue().state).toBe("implementing");
  expect(implementation().runState).toBe("working");
  const queued = await send("終了後にログも直す", "next");
  expect(queued.status).toBe(202);
  expect(await queued.json()).toMatchObject({
    result: "queued",
    queueItem: { text: "終了後にログも直す" },
  });
  expect(messages().at(-1)).toMatchObject({
    origin: "stock",
    text: expect.stringContaining("CI の失敗を直す"),
  });
  expect(messages().at(-1)?.text).toContain("calendar.ts");
  expect(messages().at(-1)?.text.split("\n\n").at(-1)).toBe(reportAgainGuidance);
});

it("確認の報告を終える前に届いた修正指示は預け、旧版への許可を受け付けない", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  github(head, "sukuna/issue-42");
  useAgent({ rules: [{ match: "^#42", steps: [ready(head), { hold: true }] }] });
  await startImplementation(true);
  await expect.poll(() => issue().stopReason).toBe("merge_confirm");
  expect(implementation().runState).toBe("working");
  const queued = await send("確認前に修正してください");
  expect(queued.status).toBe(202);
  expect(await queued.json()).toMatchObject({
    result: "queued",
    queueItem: { text: `確認前に修正してください\n\n${reportAgainGuidance}` },
  });
  expect(issue()).toMatchObject({ state: "implementing", confirmBeforeMerge: true });
  expect((await request("/api/issues/i/pr/allow-merge", "POST", { headSha: head })).status).toBe(
    409,
  );
});

it("実装中に預けた指示が merge 前の確認で止まったあとに残れば、届く前の指示を送ると報告し直す案内を付けて届ける", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  github(head, "sukuna/issue-42");
  let releaseGate = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  useAgent(
    {
      rules: [{ match: "^#42", steps: [{ shell: "wait-for-queue" }, ready(head), { hold: true }] }],
      fallback: [{ hold: true }],
    },
    {
      "wait-for-queue": async () => {
        await gate;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    },
  );
  await startImplementation(true);
  const queued = await send("祝日の色を直す");
  expect(await queued.json()).toMatchObject({
    result: "queued",
    queueItem: { text: "祝日の色を直す" },
  });
  releaseGate();
  await expect.poll(() => issue().stopReason).toBe("merge_confirm");
  expect((await stopTurn()).status).toBe(200);
  await expect.poll(() => implementation().runState).toBe("stopped");
  expect(issue()).toMatchObject({ state: "stopped", stopReason: "merge_confirm" });
  expect(queue().map(({ text }) => text)).toEqual(["祝日の色を直す"]);

  expect((await deliverQueued()).status).toBe(200);

  expect(messages().at(-1)?.text).toBe(`祝日の色を直す\n\n${reportAgainGuidance}`);
});

it("止まった issue の作業中の会話に本文とストックを一緒に送ると、ストックと開発者の本文を記録して案内付きで預ける", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  github(head, "sukuna/issue-42");
  useAgent({ rules: [{ match: "^#42", steps: [ready(head), { hold: true }] }] });
  await startImplementation(true);
  await expect.poll(() => issue().stopReason).toBe("merge_confirm");
  const id = implementation().id;
  expect(implementation().runState).toBe("working");
  addStock(id, "instruction", "境界の日付も確認", undefined, "selected-date");
  const stockText =
    "ストックした指示が 1 件あります。順に対応してください。\n\n1. ターミナルの出力から\n> 休日の色\n境界の日付も確認";
  const developerText = "色を直してください";

  const sent = await request(`/api/conversations/${id}/messages`, "POST", {
    text: developerText,
    images: [],
    mode: "send",
    clientMessageId: "pr-feedback-queued",
    stockIds: ["selected-date"],
  });

  expect(sent.status, await sent.clone().text()).toBe(202);
  expect(queue()).toEqual([
    {
      id: expect.any(String),
      conversationId: id,
      text: `${stockText}\n\n${developerText}\n\n${reportAgainGuidance}`,
      images: [],
      position: 1,
      clientId: "pr-feedback-queued",
      createdAt: expect.any(Number),
      deliveryContext: {
        stockIds: ["selected-date"],
        original: { text: developerText, images: [] },
        originalRanges: [
          { from: stockText.length + 2, to: stockText.length + 2 + developerText.length },
        ],
      },
    },
  ]);
});

it.each([
  { source: "message", report: "ready_for_merge", reason: "merge_confirm" },
  { source: "stock", report: "ci_failed", reason: "ci_failed" },
] as const)(
  "修正を $source で預けた旧番の $report を拒み、配達した番の報告でだけ止まる",
  async ({ source, report, reason }) => {
    const path = prepareGit(true);
    const head = gitHead(path);
    github(head, "sukuna/issue-42");
    let releaseGate = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const update = (summary: string) =>
      report === "ready_for_merge"
        ? tool("report_ready_for_merge", {
            number: 42,
            pr_url: previousPr,
            head_sha: head,
            summary,
          })
        : tool("report_ci_failed", {
            number: 42,
            checks: [{ name: "build", bucket: "fail" }],
            timed_out: false,
            needs_human: "CI の実行環境の障害です",
            summary,
          });
    useAgent(
      {
        rules: [
          {
            match: "^#42",
            steps: [
              { text: "修正を受け付ける見通しです" },
              ready(head),
              { shell: "wait-for-old-revision" },
              update("旧番からの報告"),
              { end: "success" },
            ],
          },
          { match: "祝日の色を直す", steps: [update("配達後の報告"), { end: "success" }] },
        ],
        fallback: [{ hold: true }],
      },
      {
        "wait-for-old-revision": async () => {
          await gate;
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      },
    );
    await startImplementation(true);
    await expect.poll(() => issue().stopReason).toBe("merge_confirm");
    const active = implementation();
    expect(active.runState).toBe("working");
    const delivered = messages();
    if (source === "stock") {
      addStock(active.id, "instruction", "祝日の色を直す", head);
      const response = await sendStock(active.id, "instructions");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ instructions: { delivery: "queued" } });
    } else {
      const response = await send("祝日の色を直す");
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ result: "queued" });
    }
    expect(issue().state).toBe("implementing");
    expect(messages()).toEqual(delivered);
    const queued = queue();
    if (source === "message")
      expect(queued).toEqual([
        {
          id: expect.any(String),
          conversationId: active.id,
          text: `祝日の色を直す\n\n${reportAgainGuidance}`,
          images: [],
          position: 1,
          clientId: "impl-test",
          createdAt: expect.any(Number),
          deliveryContext: {
            original: { text: "祝日の色を直す", images: [] },
            originalRanges: [{ from: 0, to: 7 }],
          },
        },
      ]);
    else
      expect(queued.at(-1)).toEqual({
        id: expect.any(String),
        conversationId: active.id,
        text: reportAgainGuidance,
        images: [],
        position: 2,
        clientId: null,
        createdAt: expect.any(Number),
        deliveryContext: { originalRanges: [], guidanceFor: [queued[0]!.id] },
      });
    releaseGate();
    await waitIdle(reason);
    expect(messages()).toHaveLength(delivered.length + 1);
    expect(messages().at(-1)?.text).toBe(queued.map(({ text }) => text).join("\n\n"));
    const reported = events().filter(({ type }) => type === report);
    expect(reported).toHaveLength(report === "ready_for_merge" ? 2 : 1);
    expect(reported.at(-1)?.payload).toMatchObject({ summary: "配達後の報告" });
    expect(implementation().worktreeId).toBe(active.worktreeId);
  },
);

it("画面の merge 許可から実装会話が完了し、同じ会話へ指示すると別の PR になる", async () => {
  const path = prepareGit(true);
  const head = gitHead(path);
  const setPr = github(head, "sukuna/issue-42", true);
  useAgent({
    rules: [
      { match: "^#42", steps: [ready(head), { end: "success" }] },
      { match: "merge を許可", steps: [merged(head, previousPr), { end: "success" }] },
      { match: "^この issue の PR", steps: [ready(head, newPr), { end: "success" }] },
    ],
    fallback: [{ hold: true }],
  });
  await startImplementation(true);
  await waitIdle("merge_confirm");
  const old = implementation();
  const allowed = await request("/api/issues/i/pr/allow-merge", "POST", { headSha: head });
  expect(allowed.status).toBe(202);
  await waitIdle();
  expect(events().some(({ type }) => type === "merge_allowed")).toBe(true);
  setPr("OPEN", "sukuna/issue-42");
  const sent = await send("休日の表示を直す");
  expect(sent.status).toBe(202);
  expect(implementation().id).toBe(old.id);
  expect(implementation().worktreeId).not.toBe(old.worktreeId);
  expect(implementation().cwd).toBe(join(path, ".claude/worktrees/issue-42"));
  expect(issue().closedAt).toBeNull();
  expect(events().find(({ type }) => type === "reopened_for_fix")?.payload).toEqual({
    previousPrUrl: previousPr,
  });
  expect(messages().at(-1)).toMatchObject({
    text: `この issue の PR ${previousPr} は merge 済みです。既定ブランチの最新から作った worktree で、新しい PR を作って次の点を直してください\n\n休日の表示を直す`,
    origin: "developer",
  });
  await waitIdle("merge_confirm");
  expect(issue().prUrl).toBe(newPr);
  const response = await request("/api/issues/i/pr");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ earlierPrUrls: [previousPr], pr: { url: newPr } });
});

it.each([
  {
    label: "GitHub に同じ名前のブランチが残っていれば",
    arrange: (path: string, head: string) => leaveGithubBranch(path, "sukuna/issue-42", head),
  },
  {
    label: "GitHub のブランチを読めなければ",
    arrange: () => failGit("impl.originHasBranch", "fatal: unable to access"),
  },
])(
  "merge の後に直させるとき、$label -2 を付けた名前で worktree とブランチを作る",
  async ({ arrange }) => {
    const path = prepareGit(true);
    const head = gitHead(path);
    const setPr = github(head, "sukuna/issue-42", true);
    useAgent({
      rules: [
        { match: "^#42", steps: [ready(head), { end: "success" }] },
        { match: "merge を許可", steps: [merged(head, previousPr), { end: "success" }] },
      ],
      fallback: [{ hold: true }],
    });
    await startImplementation(true);
    await waitIdle("merge_confirm");
    const allowed = await request("/api/issues/i/pr/allow-merge", "POST", { headSha: head });
    expect(allowed.status).toBe(202);
    await waitIdle();
    arrange(path, head);
    setPr("OPEN", "sukuna/issue-42-2");

    const sent = await send("休日の表示を直す");

    const cwd = implementation().cwd;
    expect({ status: sent.status, cwd, branch: gitBranch(cwd) }).toEqual({
      status: 202,
      cwd: join(path, ".claude/worktrees/issue-42-2"),
      branch: "sukuna/issue-42-2",
    });
  },
);

it("完了した実装に存在しない添付を送っても書きかけと完了のまま残す", async () => {
  const path = prepareGit();
  const head = gitHead(path);
  useAgent({ rules: [{ match: "^#42", steps: [merged(head), { end: "success" }] }] });
  await startImplementation();
  await waitIdle();
  const c = implementation();
  const before = { issue: issue(), events: events(), messages: messages() };
  const text = "修正したい内容";
  expect(
    (
      await request(`/api/conversations/${c.id}/draft`, "PUT", {
        text,
        images: [],
        clientId: "review",
        editedAt: 1_000_000,
      })
    ).status,
  ).toBe(200);
  const response = await request(`/api/conversations/${c.id}/messages`, "POST", {
    text,
    images: ["missing-attachment"],
    mode: "send",
    clientMessageId: "missing-image",
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "invalid_input" } });
  expect(issue()).toEqual(before.issue);
  expect(events()).toEqual(before.events);
  expect(messages()).toEqual(before.messages);
  expect(draft(c.id)).toMatchObject({ text });
  expect(existsSync(join(path, ".claude/worktrees/issue-42"))).toBe(false);

  const image = await uploadImage(c.id);
  const sent = await request(`/api/conversations/${c.id}/messages`, "POST", {
    text,
    images: [image],
    mode: "send",
    clientMessageId: "valid-image",
  });
  expect(sent.status).toBe(202);
  expect(messages()).toHaveLength(before.messages.length + 1);
  expect(messages().at(-1)).toMatchObject({
    text: `${localPrefix}\n\n${text}`,
    images: [{ path: `images/${c.id}/${image}.png`, media_type: "image/png" }],
  });
});

const localPrefix =
  "この issue の変更は既定ブランチに入っています。既定ブランチの最新から作った worktree で、次の点を直してください";

it.each(["message", "resume"] as const)(
  "完了後の作業場所が作れなければ書きかけを残し、%s で作り直す",
  async (mode) => {
    const path = prepareGit();
    const head = gitHead(path);
    useAgent({
      rules: [{ match: "^#42", steps: [merged(head), { end: "success" }] }],
      fallback: [{ hold: true }],
    });
    await startImplementation();
    await waitIdle();
    const c = implementation();
    const blocked = join(path, ".claude/worktrees/issue-42");
    writeFileSync(blocked, "使用中");
    const text = "予約時刻を直す";
    const savedDraft = await request(`/api/conversations/${c.id}/draft`, "PUT", {
      text,
      images: [],
      clientId: "review",
      editedAt: 1_000_000,
    });
    expect(savedDraft.status).toBe(200);
    const before = messages();
    const failed = await send(text);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ error: { code: "worktree_failed" } });
    expect(issue()).toMatchObject({ state: "stopped", stopReason: "failed", closedAt: null });
    expect(events().find(({ type }) => type === "reopened_for_fix")?.payload).toEqual({
      previousPrUrl: null,
    });
    expect(messages()).toEqual(before);
    expect(draft(c.id)).toMatchObject({ text });
    rmSync(blocked);
    const success =
      mode === "message"
        ? await send(text)
        : await request(`/api/conversations/${c.id}/resume`, "POST");
    expect(success.status).toBe(202);
    expect(issue().state).toBe("implementing");
    expect(implementation().cwd).toBe(blocked);
    expect(messages().at(-1)).toMatchObject(
      mode === "message"
        ? { origin: "developer", text: `${localPrefix}\n\n${text}` }
        : { origin: "flow", text: localPrefix },
    );
    expect(events().filter(({ type }) => type === "reopened_for_fix")).toHaveLength(1);
  },
);

it("完了した子へ修正の指示を送れば完了した親が実装待ちに戻る", async () => {
  const path = prepareGit();
  const head = gitHead(path);
  addParent();
  useAgent({
    rules: [{ match: "^#42", steps: [merged(head), { end: "success" }] }],
    fallback: [{ hold: true }],
  });
  await startImplementation(false, "parent");
  await expect
    .poll(async () => {
      await advanceRunnerClock(100);
      return implementation().runState;
    })
    .toBe("idle");
  await waitIdle();
  const parentState = () => parent().state;
  await expect.poll(parentState).toBe("done");
  expect((await send("実装を直す")).status).toBe(202);
  await expect.poll(parentState).toBe("ready");
  expect(parentEvents().at(-1)?.payload).toMatchObject({ cause: "child_reopened" });
  expect(sameIssueConversations()).toHaveLength(1);
});

it("用意した worktree で AI を開けなければ、次の指示も同じ作業場所と前置きで届ける", async () => {
  const path = prepareGit();
  const head = gitHead(path);
  useAgent({
    rules: [{ match: "^#42", steps: [merged(head), { end: "success" }] }],
    fallback: [{ hold: true }],
  });
  await startImplementation();
  await waitIdle();
  const before = messages();
  failNextAgentOpen();
  const failure = await send("休日の表示を直す");
  expect(failure.status).toBe(500);
  expect(issue()).toMatchObject({ state: "stopped", stopReason: "failed" });
  expect(messages()).toEqual(before);
  expect((await send("休日の表示を直す")).status).toBe(202);
  expect(implementation().cwd).toBe(join(path, ".claude/worktrees/issue-42"));
  expect(messages().at(-1)).toMatchObject({
    text: `${localPrefix}\n\n休日の表示を直す`,
    origin: "developer",
  });
  expect(events().filter(({ type }) => type === "reopened_for_fix")).toHaveLength(1);
});

it("merge 前の PR の指摘から本文と選んだ指示を実装の会話へ一度で届ける", async () => {
  const cwd = prepareGit(true);
  const head = gitHead(cwd);
  github(head, "sukuna/issue-42");
  useAgent({
    rules: [
      { match: "^#42", steps: [ready(head), { end: "success" }] },
      { match: "ストックした指示が 2 件あります。", steps: [ready(head), { end: "success" }] },
    ],
  });
  await startImplementation(true);
  await waitIdle("merge_confirm");
  const id = implementation().id;
  addStock(id, "instruction", "差分の色も確認", head, "selected-color");
  addStock(id, "instruction", "境界の日付も確認", head, "selected-date");
  addStock(id, "instruction", "選ばなかった指示", head, "unselected");
  addStock(id, "question", "日付を変えた理由は何ですか", head);
  const before = messages().length;
  const url = `/api/conversations/${id}/messages`;
  const input = {
    text: "色を直してください",
    images: [],
    mode: "send",
    clientMessageId: "pr-feedback-1",
    stockIds: ["selected-color", "selected-date"],
  };
  const sent = await request(url, "POST", input);
  expect(sent.status, await sent.clone().text()).toBe(202);
  const receipt = await sent.json();
  await expect
    .poll(() => events().filter(({ type }) => type === "ready_for_merge"))
    .toHaveLength(2);
  await waitIdle("merge_confirm");

  const replay = await request(url, "POST", input);
  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual(receipt);
  const delivered = messages().slice(before);
  expect(delivered).toHaveLength(1);
  expect(delivered[0]?.text).toContain("色を直してください");
  expect(delivered[0]?.text).toContain("差分の色も確認");
  expect(delivered[0]?.text).toContain("境界の日付も確認");
  expect(delivered[0]?.text).not.toContain("選ばなかった指示");
  expect(delivered[0]?.text).not.toContain("日付を変えた理由は何ですか");
  const stocks = await request(`/api/conversations/${id}/stock`);
  expect(await stocks.json()).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({ id: "selected-color", state: "sent", sentSeq: expect.any(Number) }),
      expect.objectContaining({ id: "selected-date", state: "sent", sentSeq: expect.any(Number) }),
      expect.objectContaining({ id: "unselected", state: "stocked" }),
      expect.objectContaining({ id: "question", state: "stocked" }),
    ]),
  });
});
