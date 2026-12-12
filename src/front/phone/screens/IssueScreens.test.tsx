import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { DesignResponse } from "../../../shared/api/design";
import type { PrResponse } from "../../../shared/api/pr";
import { base, check, file } from "../../pages/issue/pr.test-support";
import { IssueApiError } from "../../pages/issue/issue-api";
import { issueApi, issueView } from "../../pages/issue/issue.test-support";
import { appServices, openPhone } from "../app.test-support";
import { createMemoryNavigation } from "../phone.test-support";

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => cleanup());

const design: DesignResponse = {
  issueId: "i1",
  state: "design_review",
  status: "reviewing",
  policy: "在庫を先に確保する。",
  checks: ["期限は 30 分でよいですか?"],
  files: [
    {
      path: "docs/stock.md",
      status: "modified",
      binary: false,
      hunks: [
        {
          oldStart: 7,
          newStart: 7,
          oldLines: 1,
          newLines: 1,
          lines: [
            { kind: "del", text: "出荷時に減らす", oldNo: 7, newNo: null },
            { kind: "add", text: "予約時に確保する", oldNo: null, newNo: 7 },
          ],
        },
      ],
    },
  ],
  reflection: { mode: "direct", failure: null, prUrl: null, reflectedCommit: null, carried: false },
  conflict: null,
  designConversationId: "design-1",
  submittedAt: 123,
  headCommit: "a".repeat(40),
  unsentInstructionCount: 0,
};

function reviewing() {
  return appServices("/issues/i1", {
    issues: {
      get: vi.fn(async () => issueView({ id: "i1", state: "design_review" })),
      project: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      confirm: vi.fn(),
    },
    design: {
      get: vi.fn(async () => design),
      approve: vi.fn(async () => ({ status: "reflecting" as const })),
      reject: vi.fn(async () => ({ deliveredStockIds: [] })),
    },
  });
}

it("（US-050）設計レビューで指摘を書いて「差し戻す」を押すと、書いた指摘で差し戻しを送り、一覧へ戻る", async () => {
  const { services } = reviewing();
  await openPhone(services);

  fireEvent.click(await screen.findByRole("button", { name: "指摘を書いて差し戻す" }));
  fireEvent.change(screen.getByRole("textbox", { name: "差し戻す指摘" }), {
    target: { value: "期限を 1 時間にしてください" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "差し戻す" }));
  });

  expect(vi.mocked(services.design.reject).mock.calls).toEqual([
    ["i1", "期限を 1 時間にしてください", null],
  ]);
  expect(services.navigation.current()).toBe("/");
});

it("（US-029）一覧から検索とプロジェクトを経て開いた設計レビューで「承認する」を押すと、承認を送って一覧に着き、ブラウザの戻るでも積んだ画面へ戻らない", async () => {
  const { services } = reviewing();
  const navigation = createMemoryNavigation("/");
  navigation.open("/search?q=%E5%9C%A8%E5%BA%AB");
  navigation.open("/projects/p1");
  navigation.open("/issues/i1/design");
  services.navigation = navigation;
  await openPhone(services);
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "承認する" }));
  });
  const arrived = navigation.current();

  await act(async () => navigation.browserBack());

  expect(vi.mocked(services.design.approve).mock.calls).toEqual([["i1", "a".repeat(40)]]);
  expect({ arrived, afterBack: navigation.current() }).toEqual({ arrived: "/", afterBack: "/" });
});

it("設計の承認が断られると、設計レビューに留まって「承認できませんでした: <サーバーの文>」を出す", async () => {
  const { services } = reviewing();
  vi.mocked(services.design.approve).mockRejectedValue(
    new Error("表示した後に設計が変わりました。読み直してから承認してください"),
  );
  await openPhone(services);

  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "承認する" }));
  });

  expect(vi.mocked(services.design.approve).mock.calls).toEqual([["i1", "a".repeat(40)]]);
  expect(screen.getByRole("alert").textContent).toBe(
    "承認できませんでした: 表示した後に設計が変わりました。読み直してから承認してください",
  );
  expect(services.navigation.current()).toBe("/issues/i1");
});

it("（US-081）設計書の差分の行を選んで指示を書くと、設計の会話のストックに行の引用で入る", async () => {
  const { services, conversation } = reviewing();
  await openPhone(services);
  fireEvent.click(await screen.findByRole("button", { name: /docs\/stock\.md/ }));

  const line = screen.getByText("予約時に確保する");
  const range = document.createRange();
  range.setStart(line.firstChild!, 2);
  range.setEnd(line.firstChild!, 4);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  fireEvent.click(await screen.findByRole("button", { name: "指示" }));
  fireEvent.change(screen.getByRole("textbox", { name: "指示" }), {
    target: { value: "確保の期限も書いてください" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "ストックする" }));
  });

  expect(conversation.stockApi.add.mock.calls).toEqual([
    [
      "design-1",
      {
        kind: "instruction",
        text: "確保の期限も書いてください",
        quote: {
          kind: "design_diff",
          mode: "line",
          path: "docs/stock.md",
          text: "予約時に確保する",
          start: { line: 7, row: { side: "new", line: 7 }, col: 0 },
          end: { line: 7, row: { side: "new", line: 7 }, col: 8 },
        },
      },
    ],
  ]);
});

it("（US-081）設計書の差分が 2 つのファイルにまたがるとき、2 つ目のファイルの行を選んで指示を書くと、そのファイルのパスと行の引用でストックに入る", async () => {
  const { services, conversation } = reviewing();
  vi.mocked(services.design.get).mockResolvedValue({
    ...design,
    files: [
      ...design.files,
      {
        path: "docs/order.md",
        status: "modified",
        binary: false,
        hunks: [
          {
            oldStart: 3,
            newStart: 3,
            oldLines: 0,
            newLines: 1,
            lines: [{ kind: "add", text: "注文を確定する", oldNo: null, newNo: 3 }],
          },
        ],
      },
    ],
  });
  await openPhone(services);
  fireEvent.click(await screen.findByRole("button", { name: /docs\/order\.md/ }));

  const line = screen.getByText("注文を確定する");
  const range = document.createRange();
  range.setStart(line.firstChild!, 0);
  range.setEnd(line.firstChild!, 2);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  fireEvent.click(await screen.findByRole("button", { name: "指示" }));
  fireEvent.change(screen.getByRole("textbox", { name: "指示" }), {
    target: { value: "確定の条件を書いてください" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "ストックする" }));
  });

  expect(conversation.stockApi.add.mock.calls).toEqual([
    [
      "design-1",
      {
        kind: "instruction",
        text: "確定の条件を書いてください",
        quote: {
          kind: "design_diff",
          mode: "line",
          path: "docs/order.md",
          text: "注文を確定する",
          start: { line: 3, row: { side: "new", line: 3 }, col: 0 },
          end: { line: 3, row: { side: "new", line: 3 }, col: 7 },
        },
      },
    ],
  ]);
});

it("（US-081）PR の確認を開くと、PR の番号と題名、CI の状況、変更したファイルが出て、ファイルを押すと差分を読める", async () => {
  const pr: PrResponse = {
    ...base,
    issueId: "i1",
    checks: [check("test", "success"), check("e2e", "running")],
    files: [file],
  };
  const { services } = appServices("/issues/i1/diff", {
    issues: {
      get: vi.fn(async () =>
        issueView({ id: "i1", state: "stopped", stopReason: "merge_confirm" }),
      ),
      project: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      confirm: vi.fn(),
    },
    pr: { get: vi.fn(async () => pr), allowMerge: vi.fn() },
  });
  await openPhone(services);

  const main = await screen.findByRole("main");
  expect(
    within(main).getByRole("heading", { name: "PR #128 予約カレンダーに祝日を表示する" }),
  ).toBeTruthy();
  expect(within(main).getByRole("list", { name: "CI" }).textContent).toBe("test成功e2e実行中");
  fireEvent.click(within(main).getByRole("button", { name: "src/calendar/holiday.ts +2 −1" }));
  expect([...main.querySelectorAll("[data-quote-line]")].map((line) => line.textContent)).toEqual([
    "const days = fetchHolidays()",
    "const days = fetchHolidays(year)",
    "",
    "return days",
  ]);
});

it.each([
  {
    label: "差分が大きすぎて GitHub が差分を返さないと、ファイルの一覧と取得できない旨を出す",
    issue: { state: "stopped", stopReason: "merge_confirm" },
    usesGithub: true,
    pr: { ...base, issueId: "i1", diffTooLarge: true, files: [{ ...file, hunks: [] }] },
    shown: [
      "PR #128 予約カレンダーに祝日を表示する",
      "CI の検査はありません",
      "差分が大きすぎて GitHub から取得できません。PC のターミナルで確かめてください",
      "src/calendar/holiday.ts +2 −1",
    ],
  },
  {
    label: "GitHub を使わないプロジェクトで merge 済みなら、会話の差分で見られる旨を出す",
    issue: { state: "done" },
    usesGithub: false,
    pr: { ...base, issueId: "i1", source: "none", pr: null, waitingMergeConfirm: false },
    shown: ["merge 済みです。変更は会話の差分で見られます"],
  },
  {
    label: "PR も実装のブランチも無いときにプロジェクトを読めないと、読めなかった理由を出す",
    issue: { state: "implementing" },
    usesGithub: null,
    pr: { ...base, issueId: "i1", source: "none", pr: null, waitingMergeConfirm: false },
    shown: ["プロジェクトを読めませんでした"],
  },
] as const)("PR の確認で、$label", async ({ issue, usesGithub, pr, shown }) => {
  const { services } = appServices("/issues/i1/diff", {
    issues: {
      get: vi.fn(async () => issueView({ id: "i1", ...issue })),
      project: vi.fn(async (id: string) => {
        if (usesGithub === null) throw new Error("プロジェクトを読めませんでした");
        return { ...(await issueApi(issueView()).project(id)), usesGithub };
      }),
      create: vi.fn(),
      update: vi.fn(),
      confirm: vi.fn(),
    },
    pr: { get: vi.fn(async () => pr as PrResponse), allowMerge: vi.fn() },
  });
  await openPhone(services);

  const main = await screen.findByRole("main");
  await waitFor(() =>
    expect([...main.querySelectorAll("h2, p, li")].map((element) => element.textContent)).toEqual(
      shown,
    ),
  );
});

function waitingMerge() {
  const pr: PrResponse = { ...base, issueId: "i1", implConversationId: "impl-1", files: [file] };
  return appServices("/issues/i1/diff", {
    issues: {
      get: vi.fn(async () =>
        issueView({ id: "i1", state: "stopped", stopReason: "merge_confirm" }),
      ),
      project: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      confirm: vi.fn(),
    },
    pr: {
      get: vi.fn(async () => pr),
      allowMerge: vi.fn(async () => ({ state: "implementing" as const })),
    },
  });
}

function selectAcross(from: string, to: string) {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const nodes: Node[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
  const start = nodes.find((node) => node.textContent === from)!;
  const end = nodes.find((node) => node.textContent === to)!;
  const range = document.createRange();
  range.setStart(start, 0);
  range.setEnd(end, end.textContent!.length);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
}

it("（US-081）PR の差分で削除の行から前後の文脈の行までを選んで指示をストックすると、削除の行は元の側、文脈の行は新しい側の行番号で引用する", async () => {
  const { services, conversation } = waitingMerge();
  const pr: PrResponse = {
    ...base,
    issueId: "i1",
    implConversationId: "impl-1",
    files: [
      {
        ...file,
        path: "src/stock.ts",
        additions: 1,
        deletions: 1,
        hunks: [
          {
            oldStart: 10,
            oldLines: 3,
            newStart: 10,
            newLines: 3,
            lines: [" 在庫を読む", "+在庫を確保する", "-在庫を減らす", " 結果を返す"],
          },
        ],
      },
    ],
  };
  vi.mocked(services.pr.get).mockResolvedValue(pr);
  await openPhone(services);
  fireEvent.click(await screen.findByRole("button", { name: "src/stock.ts +1 −1" }));

  selectAcross("在庫を減らす", "結果を返す");
  fireEvent.click(await screen.findByRole("button", { name: "指示" }));
  fireEvent.change(screen.getByRole("textbox", { name: "指示" }), {
    target: { value: "減らす処理を残してください" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "ストックする" }));
  });

  expect(conversation.stockApi.add.mock.calls).toEqual([
    [
      "impl-1",
      {
        kind: "instruction",
        text: "減らす処理を残してください",
        quote: {
          kind: "pr_diff",
          mode: "line",
          path: "src/stock.ts",
          commit: base.pr!.headSha,
          text: "在庫を減らす\n結果を返す",
          start: { side: "old", line: 11, col: 0 },
          end: { side: "new", line: 12, col: 5 },
        },
      },
    ],
  ]);
});

it("PR の確認で「merge を許可する」を押すと、表示した PR の先頭のコミットで許可を送り、一覧へ戻る", async () => {
  const { services } = waitingMerge();
  await openPhone(services);

  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "merge を許可する" }));
  });

  expect(vi.mocked(services.pr.allowMerge).mock.calls).toEqual([["i1", base.pr!.headSha]]);
  expect(services.navigation.current()).toBe("/");
});

it("PR の確認で指摘を書いて送ると (応答の前にもう一度押しても 1 回だけ)、ストックの指示だけを添えて実装の会話へ届け、一覧に着く", async () => {
  const { services, conversation } = waitingMerge();
  conversation.stockItems.push({
    id: "stock-8",
    conversationId: "impl-1",
    kind: "question",
    text: "年はどこから取りますか?",
    quote: { kind: "terminal", mode: "line", text: "fetchHolidays()" },
    state: "stocked",
    stale: false,
    sentAt: null,
    sentSeq: null,
    thread: null,
    githubCommentUrl: null,
  });
  conversation.stockItems.push({
    id: "stock-9",
    conversationId: "impl-1",
    kind: "instruction",
    text: "祝日の年を渡して",
    quote: { kind: "terminal", mode: "line", text: "fetchHolidays()" },
    state: "stocked",
    stale: false,
    sentAt: null,
    sentSeq: null,
    thread: null,
    githubCommentUrl: null,
  });
  await openPhone(services);

  fireEvent.click(await screen.findByRole("button", { name: "指摘を書いて戻す" }));
  fireEvent.change(screen.getByRole("textbox", { name: "戻す指摘" }), {
    target: { value: "祝日の取得を年ごとにしてください" },
  });
  const send = screen.getByRole("button", { name: "送る" });
  fireEvent.click(send);
  fireEvent.click(send);
  await waitFor(() => expect(services.navigation.current()).toBe("/"));

  expect(conversation.api.send.mock.calls.map(([id, body]) => [id, body])).toEqual([
    [
      "impl-1",
      {
        text: "祝日の取得を年ごとにしてください",
        images: [],
        mode: "send",
        clientMessageId: "id-1",
        stockIds: ["stock-9"],
      },
    ],
  ]);
});

it.each([
  {
    reason: "利用枠切れ",
    stopReason: "usage_limit",
    stopDetail: "利用枠を使い切りました",
    runState: "usage_limited",
    button: "いま再開する",
  },
  {
    reason: "失敗",
    stopReason: "failed",
    stopDetail: "AI の処理が失敗しました",
    runState: "failed",
    button: "再開する",
  },
] as const)(
  "$reason で止まった issue で「$button」を押すと、担当の会話に再開を送る",
  async ({ stopReason, stopDetail, runState, button }) => {
    const { services, conversation } = appServices("/issues/i1", {
      issues: {
        get: vi.fn(async () =>
          issueView({
            id: "i1",
            state: "stopped",
            stopReason,
            stopDetail,
            stoppedFrom: "implementing",
            conversations: [{ id: "impl-1", kind: "impl", runState }],
          }),
        ),
        project: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        confirm: vi.fn(),
      },
    });
    await openPhone(services);

    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: button }));
    });

    expect(conversation.api.resume.mock.calls).toEqual([["impl-1"]]);
  },
);

it("止まった issue で担当の会話を読めないと、「止まる前にしていたこと」に読めなかった理由を出す", async () => {
  const { services, conversation } = appServices("/issues/i1", {
    issues: {
      get: vi.fn(async () =>
        issueView({
          id: "i1",
          state: "stopped",
          stopReason: "failed",
          stopDetail: "AI の処理が失敗しました",
          stoppedFrom: "implementing",
          conversations: [{ id: "impl-1", kind: "impl", runState: "failed" }],
        }),
      ),
      project: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      confirm: vi.fn(),
    },
  });
  conversation.api.events.mockRejectedValue(new Error("会話を読めませんでした"));
  await openPhone(services);

  const heading = await screen.findByRole("heading", { name: "止まる前にしていたこと" });
  await waitFor(() =>
    expect(heading.nextElementSibling?.textContent).toBe("会話を読めませんでした"),
  );
});

it("設計レビューを開いているあいだに issue の変化が届くと、設計を読み直して新しい修正方針を出す", async () => {
  const { services } = reviewing();
  let changed = () => {};
  services.watchIssue = vi.fn((_id: string, receive: () => void) => {
    changed = receive;
    return () => {};
  });
  await openPhone(services);
  await screen.findByText("在庫を先に確保する。");
  vi.mocked(services.design.get).mockResolvedValue({ ...design, policy: "期限を設定から読む。" });

  await act(async () => {
    changed();
  });

  expect(await screen.findByText("期限を設定から読む。")).toBeTruthy();
});

const issueApis = (issue: Parameters<typeof issueView>[0]) => ({
  get: vi.fn(async () => issueView({ id: "i1", ...issue })),
  project: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  confirm: vi.fn(),
});

it.each([
  {
    label: "設計レビューの修正方針",
    url: "/issues/i1",
    patch: () => ({
      issues: issueApis({ state: "design_review" }),
      design: {
        get: vi.fn(async () => ({
          ...design,
          policy: "予約の画面\n![予約の画面](https://example.com/shot.png)",
        })),
        approve: vi.fn(),
        reject: vi.fn(),
      },
    }),
    open: async () => {},
    src: "https://example.com/shot.png",
    referrer: "no-referrer",
  },
  {
    label: "PR の確認の動作確認",
    url: "/issues/i1/diff",
    patch: () => ({
      issues: issueApis({ state: "stopped", stopReason: "merge_confirm" }),
      pr: {
        get: vi.fn(async () => ({
          ...base,
          issueId: "i1",
          files: [file],
          evidence: {
            markdown: "予約の画面\n![予約の画面](https://example.com/shot.png)",
            images: [],
          },
        })),
        allowMerge: vi.fn(),
      },
    }),
    open: async () => {
      fireEvent.click(await screen.findByRole("button", { name: "PR の本文を開く" }));
    },
    src: "https://example.com/shot.png",
    referrer: "no-referrer",
  },
  {
    label: "issue の概要の本文",
    url: "/issues/i1",
    patch: () => ({
      issues: issueApis({
        state: "ready",
        body: "予約の画面\n![予約の画面](/Users/me/shot.png)",
      }),
    }),
    open: async () => {},
    src: "/api/local-images?path=%2FUsers%2Fme%2Fshot.png",
    referrer: null,
  },
])(
  "（US-081）$label の Markdown の画像は、その行のすぐ下に並び、押すと画像のビューアに出る",
  async ({ url, patch, open, src, referrer }) => {
    const { services } = appServices(url, patch());
    await openPhone(services);
    await open();
    const line = (await screen.findByText("[画像: 予約の画面]")).parentElement!;
    const strip = line.nextElementSibling!;
    const shown = strip.querySelector("img")!;

    fireEvent.click(within(strip as HTMLElement).getByRole("button", { name: "予約の画面" }));

    const viewer = screen.getByRole("dialog", { name: "画像のビューア" });
    const large = viewer.querySelector("img")!;
    expect({
      strip: strip.getAttribute("aria-label"),
      shown: [shown.getAttribute("src"), shown.getAttribute("referrerpolicy")],
      title: within(viewer).getByRole("heading").textContent,
      large: [large.getAttribute("src"), large.getAttribute("referrerpolicy")],
    }).toEqual({
      strip: "画像の並び",
      shown: [src, referrer],
      title: "画像 1 / 1",
      large: [src, referrer],
    });
  },
);

it("issue の概要の本文の相対パスの画像は、読み込まずに「[画像: <代わりの文>]」の文字だけを出す", async () => {
  const { services } = appServices("/issues/i1", {
    issues: issueApis({ state: "ready", body: "![図](docs/a.png)\n以上" }),
  });
  await openPhone(services);

  const line = (await screen.findByText("[画像: 図]")).parentElement!;
  expect(line.nextElementSibling?.textContent).toBe("以上");
});

it("issue の概要の画像を画像のビューアで見ているあいだに issue が消えると、ビューアを閉じて「開いた対象が見つかりません」を出す", async () => {
  let changed = () => {};
  const get = vi.fn(async () =>
    issueView({ id: "i1", state: "ready", body: "![予約の画面](/Users/me/shot.png)" }),
  );
  const { services } = appServices("/issues/i1", {
    issues: { ...issueApis({}), get },
    watchIssue: vi.fn((_id: string, listener: () => void) => {
      changed = listener;
      return () => {};
    }),
  });
  await openPhone(services);
  fireEvent.click(await screen.findByRole("button", { name: "予約の画面" }));
  const opened = screen.queryAllByRole("dialog", { name: "画像のビューア" }).length;
  get.mockRejectedValue(
    new IssueApiError(
      "not_found",
      "issue またはプロジェクトが見つかりません。読み直してください。",
    ),
  );

  await act(async () => changed());
  const message = (await screen.findByText(/^開いた対象が見つかりません/)).textContent;

  expect({
    opened,
    viewer: screen.queryAllByRole("dialog", { name: "画像のビューア" }).length,
    message,
    url: services.navigation.current(),
  }).toEqual({
    opened: 1,
    viewer: 0,
    message: "開いた対象が見つかりません。一覧から選び直してください",
    url: "/issues/i1",
  });
});

it("（US-081）設計レビューの方針で段落をまたいで表を開き、確認点は別にタップで開く", async () => {
  const { services } = reviewing();
  vi.mocked(services.design.get).mockResolvedValue({
    ...design,
    policy: "<details>\n<summary>方針</summary>\n先頭\n\n|項目|値|\n|---|---|\n|数|1|\n</details>",
    checks: ["<details>\n確認\n</details>"],
  });
  await openPhone(services);
  const policy = await screen.findByRole("button", { name: "方針" });
  fireEvent.click(policy);
  expect(screen.getByRole("table").parentElement).toHaveClass("overflow-x-auto");
  fireEvent.click(screen.getByRole("button", { name: "詳細" }));
  fireEvent.click(policy);
  expect(screen.queryByText("先頭")).toBeNull();
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.getByText("確認")).toBeVisible();
});

it("（US-081）PR の本文内の見出しをタップしても外側は開いたまま表だけを開閉する", async () => {
  const { services } = waitingMerge();
  vi.mocked(services.pr.get).mockResolvedValue({
    ...base,
    issueId: "i1",
    evidence: { markdown: "<details open>\n|列|値|\n|---|---|\n|番号|2|\n</details>", images: [] },
  });
  await openPhone(services);
  const body = await screen.findByRole("button", { name: "PR の本文を開く" });
  fireEvent.click(body);
  expect(screen.getByRole("table").parentElement).toHaveClass("overflow-x-auto");
  fireEvent.click(screen.getByRole("button", { name: "詳細" }));
  expect(screen.queryByRole("table")).toBeNull();
  expect(body).toHaveAttribute("aria-expanded", "true");
});

it("（US-081）issue の概要で見出しをタップすると表が開閉し、表の後の文が残る", async () => {
  const { services } = appServices("/issues/i1", {
    issues: issueApis({
      state: "ready",
      body: "<details><summary>結果</summary>\n|列|値|\n|---|---|\n|番号|2|\n</details>\n次",
    }),
  });
  await openPhone(services);
  const header = await screen.findByRole("button", { name: "結果" });
  fireEvent.click(header);
  expect(screen.getByRole("table").parentElement).toHaveClass("overflow-x-auto");
  fireEvent.click(header);
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.getByText("次")).toBeVisible();
});

it("PR の本文を開き直しても、節の開閉は維持し、閉じた間は画像を出さない", async () => {
  const { services } = waitingMerge();
  vi.mocked(services.pr.get).mockResolvedValue({
    ...base,
    issueId: "i1",
    evidence: {
      markdown:
        "<details>\n![画像](https://example.test/a.png)\n</details>\n<details open><summary>補足</summary>\n文\n</details>",
      images: [],
    },
  });
  await openPhone(services);
  const outer = await screen.findByRole("button", { name: "PR の本文を開く" });
  fireEvent.click(outer);
  fireEvent.click(screen.getByRole("button", { name: "詳細" }));
  fireEvent.click(screen.getByRole("button", { name: "補足" }));
  fireEvent.click(outer);
  expect(screen.queryByRole("button", { name: "画像" })).toBeNull();
  fireEvent.click(outer);
  expect(screen.getByRole("button", { name: "画像" })).toBeVisible();
  expect(screen.getByRole("button", { name: "補足" })).toHaveAttribute("aria-expanded", "false");
});

it("修正方針で複数の段落を開いても、画像と図のビューアは選んだ段落に限る", async () => {
  const { services } = reviewing();
  const first = "![前](https://example.test/a.png)\n~~~mermaid\nA\n~~~";
  const second = "![次](https://example.test/b.png)\n~~~mermaid\nB\n~~~";
  vi.mocked(services.design.get).mockResolvedValue({
    ...design,
    policy: "<details>\n" + first + "\n\n" + second + "\n</details>",
  });
  await openPhone(services, async () => '<svg viewBox="0 0 100 100"></svg>');
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "詳細" })));
  const diagrams = screen
    .getAllByRole("button", { name: /図 / })
    .map((el) => el.getAttribute("aria-label"));
  fireEvent.click(screen.getByRole("button", { name: "前" }));
  const viewer = screen.getByRole("dialog", { name: "画像のビューア" });
  expect([within(viewer).getByRole("heading").textContent, diagrams]).toEqual([
    "画像 1 / 1",
    ["図 1 / 1", "図 1 / 1"],
  ]);
});

it("同じ設計の再取得で節を保ち、別の版では方針と確認点を閉じ直す", async () => {
  const { services } = reviewing();
  let refresh = () => {};
  services.watchIssue = vi.fn((_id: string, receive: () => void) => {
    refresh = receive;
    return () => {};
  });
  const submitted = {
    ...design,
    policy: "<details>\n案\n</details>",
    checks: ["<details>\n点\n</details>"],
  };
  vi.mocked(services.design.get).mockResolvedValue(submitted);
  await openPhone(services);
  const headers = () => screen.getAllByRole("button", { name: "詳細" });
  for (const header of headers()) fireEvent.click(header);
  await act(async () => refresh());
  expect(headers().map((el) => el.getAttribute("aria-expanded"))).toEqual(["true", "true"]);
  vi.mocked(services.design.get).mockResolvedValue({ ...submitted, submittedAt: 456 });
  await act(async () => refresh());
  expect(headers().map((el) => el.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
});

it("概要の見出しのダブルクリックは1度だけ開き、次のタップでは閉じる", async () => {
  const { services } = appServices("/issues/i1", {
    issues: issueApis({ state: "ready", body: "<details>\n本文\n</details>" }),
  });
  await openPhone(services);
  const header = screen.getByRole("button", { name: "詳細" });
  fireEvent.click(header, { detail: 1 });
  fireEvent.click(header, { detail: 2 });
  fireEvent.doubleClick(header);
  expect(header).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(header, { detail: 1 });
  expect(header).toHaveAttribute("aria-expanded", "false");
});

it("同じ描画までに異なる見出しを続けて押すと両方の本文が出る", async () => {
  const { services } = appServices("/issues/i1", {
    issues: issueApis({
      state: "ready",
      body: "<details>\n甲\n</details>\n<details>\n乙\n</details>",
    }),
  });
  await openPhone(services);
  act(() => {
    for (const header of screen.getAllByRole("button", { name: "詳細" })) fireEvent.click(header);
  });
  expect(screen.getByText("甲")).toBeVisible();
  expect(screen.getByText("乙")).toBeVisible();
});
