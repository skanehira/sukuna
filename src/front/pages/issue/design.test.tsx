import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { expect, it, vi } from "vite-plus/test";
import { emptyDesignRejection, type DesignResponse } from "../../../shared/api/design";
import { BufferController } from "../../buffer/controller";
import { Layout } from "../../buffer/Layout";
import { createConversationApi } from "../../lib/conversation/api";
import { ConversationCompletion } from "../../lib/conversation/completion";
import { stockMarks } from "../../lib/stock/marks";
import { createStockApi } from "../../lib/stock/api";
import { createStockWorkspace } from "../../lib/stock/workspace";
import { designSource, makeQuote } from "../../lib/stock/quote";
import type { LifecycleFeed } from "../../components/lifecycle/use-lifecycle";
import type { DesignApi } from "./design-api";
import { approvalConfirmation, designLines } from "./design-lines";
import { press } from "../../items/item-window.test-support";
import { DesignView } from "./design-view";

const design: DesignResponse = {
  issueId: "issue",
  state: "design_review",
  status: "reviewing",
  policy: "在庫を先に確保する。\n期限は 30 分。",
  checks: ["期限はよいですか?"],
  files: [
    {
      path: "docs/stock.md",
      status: "modified",
      binary: false,
      hunks: [
        {
          oldStart: 7,
          newStart: 8,
          oldLines: 1,
          newLines: 1,
          lines: [
            { kind: "del", text: "出荷時に減らす", oldNo: 7, newNo: null },
            { kind: "add", text: "予約時に確保する", oldNo: null, newNo: 8 },
          ],
        },
      ],
    },
  ],
  reflection: { mode: "direct", failure: null, prUrl: null, reflectedCommit: null, carried: false },
  conflict: null,
  designConversationId: "design",
  submittedAt: 123,
  headCommit: "a".repeat(40),
  unsentInstructionCount: 0,
};

it("方針と確かめたい点、変更前後のファイルの行を表示する", () => {
  expect(designLines(design)).toEqual([
    { kind: "heading", text: "修正方針" },
    { kind: "text", text: "在庫を先に確保する。", markdown: true, id: "design-policy:0" },
    { kind: "text", text: "期限は 30 分。", markdown: true, id: "design-policy:0" },
    { kind: "heading", text: "AI が確かめたい点  1 件" },
    { kind: "text", text: "期限はよいですか?", markdown: true, id: "design-check:0" },
    {
      kind: "heading",
      text: "設計書の差分  docs/stock.md",
      id: "design-file:docs/stock.md",
      designDiff: { path: "docs/stock.md" },
    },
    {
      kind: "del",
      text: "出荷時に減らす",
      id: JSON.stringify(["design-line", "docs/stock.md", "old", 7]),
      lineNumber: 7,
      designDiff: { path: "docs/stock.md", newNo: 8, row: { side: "old", line: 7 } },
    },
    {
      kind: "add",
      text: "予約時に確保する",
      id: JSON.stringify(["design-line", "docs/stock.md", "new", 8]),
      lineNumber: 8,
      designDiff: { path: "docs/stock.md", newNo: 8, row: { side: "new", line: 8 } },
    },
    { kind: "heading", text: "操作" },
    { kind: "menu", text: "承認して実装へ進める", action: "design.approve" },
    { kind: "menu", text: "指摘を書いて差し戻す", action: "design.reject" },
  ]);
});

it("（US-009）修正方針は空行で段落のかたまりに分け、確かめたい点は改行と空行を保って 1 件ずつ 1 つのかたまりにし、見出しの行には印を付けない", () => {
  const lines = designLines({
    ...design,
    policy: "## 方針\n- 期限は 30 分\n\n```ts\na\n\nb\n```",
    checks: [
      "期限は 30 分で\n\nよいですか?",
      "| 案 | 期限 |\n| --- | --- |\n| A | `30 分` |\n\nどちらにしますか?",
    ],
    files: [],
  });
  const policy = (text: string, block: number) => ({
    kind: "text",
    text,
    markdown: true,
    id: `design-policy:${block}`,
  });
  const check = (text: string, point: number) => ({
    kind: "text",
    text,
    markdown: true,
    id: `design-check:${point}`,
  });
  expect(lines.slice(0, 17)).toEqual([
    { kind: "heading", text: "修正方針" },
    policy("## 方針", 0),
    policy("- 期限は 30 分", 0),
    policy("```ts", 1),
    policy("a", 1),
    policy("", 1),
    policy("b", 1),
    policy("```", 1),
    { kind: "heading", text: "AI が確かめたい点  2 件" },
    check("期限は 30 分で", 0),
    check("", 0),
    check("よいですか?", 0),
    check("| 案 | 期限 |", 1),
    check("| --- | --- |", 1),
    check("| A | `30 分` |", 1),
    check("", 1),
    check("どちらにしますか?", 1),
  ]);
});

it.each([
  { checks: [" \n ", "期限は?"], shown: ["AI が確かめたい点  1 件", "期限は?"] },
  { checks: ["", " \n\t"], shown: ["AI が確かめたい点  0 件", "ありません"] },
])("空白だけの確かめたい点は出さず件数にも数えない ($checks)", ({ checks, shown }) => {
  const lines = designLines({ ...design, checks, files: [] }).map(({ text }) => text);
  expect(lines.slice(lines.indexOf("期限は 30 分。") + 1, -4)).toEqual(shown);
});

it("変更がなければ空である理由を出し、差分の読み取り失敗はその文を表示する", () => {
  expect(designLines({ ...design, checks: [], files: [] }).map(({ text }) => text)).toEqual(
    expect.arrayContaining([
      "AI が確かめたい点  0 件",
      "ありません",
      "設計書の変更はありません。承認すると、何も反映せずに実装待ちになります",
    ]),
  );
  const diffError =
    "設計のコミットが見つかりません。差し戻して、AI に設計の完了を報告し直させてください";
  expect(designLines({ ...design, files: [], diffError }).map(({ text }) => text)).toContain(
    diffError,
  );
});

it.each([
  { status: "none", front: "設計はまだありません。設計の AI が作ると、ここに出ます" },
  { status: "designing", front: "設計を直しています" },
  { status: "reviewing", front: "修正方針" },
  { status: "reflecting", front: "設計書を既定ブランチへ反映しています" },
  {
    status: "merging_pr",
    front:
      "承認済み。設計書の PR https://github.com/example/design/pull/1 の CI を待って、AI が merge します",
  },
  {
    status: "merge_failed",
    front:
      "設計書の PR https://github.com/example/design/pull/1 を merge できませんでした: CI に失敗。設計の会話で指示を送ると、AI が merge を続けます",
  },
  {
    status: "approved",
    front: "承認済み (PR https://github.com/example/design/pull/1 で反映したコミット bbbbbbb)",
  },
] as const)("$status の先頭の案内と操作", ({ status, front }) => {
  const lines = designLines({
    ...design,
    status,
    reflection: {
      mode: "pr",
      prUrl: "https://github.com/example/design/pull/1",
      reflectedCommit: "b".repeat(40),
      failure: status === "merge_failed" ? "CI に失敗" : null,
      carried: false,
    },
  });
  expect(lines[0].text).toBe(front);
  expect(lines.filter(({ kind }) => kind === "menu")).toHaveLength(status === "reviewing" ? 2 : 0);
});

const resolving = {
  ...design,
  state: "design",
  status: "resolving_conflict",
  conflict: { paths: ["design.md"], carried: null, reason: null, changedPaths: [] },
} satisfies DesignResponse;

it("衝突の解消待ちは、ぶつかったファイルと AI が解いていることを先頭に出し、操作を出さない", () => {
  const lines = designLines(resolving);
  expect({ front: lines[0].text, menus: lines.filter(({ kind }) => kind === "menu") }).toEqual({
    front:
      "承認済み。既定ブランチの変更とぶつかったため (design.md)、AI が既定ブランチを取り込んで衝突を解いています",
    menus: [],
  });
});

it.each([
  {
    stopReason: "question",
    front:
      "承認済み。既定ブランチとの衝突について、AI が判断を求めています。設計の会話で答えると続きます",
  },
  { stopReason: "usage_limit", front: "承認済み。利用枠が戻ると、AI が衝突の解消を続けます" },
  {
    stopReason: "dependency_withdrawn",
    front: "承認済み。依存先が取り下げられたため、衝突の解消を止めています",
  },
  {
    stopReason: "failed",
    front:
      "承認済み。既定ブランチとの衝突を解く途中で、AI が止まりました。設計の会話で再開するか指示を送ると続きます",
  },
] as const)(
  "衝突の解消待ちで止まると、止まった理由 $stopReason の文を先頭に出す",
  ({ stopReason, front }) => {
    expect(
      designLines({ ...resolving, state: "stopped" }, new Set(), undefined, stopReason)[0].text,
    ).toBe(front);
  },
);

it.each([
  {
    reason: "changed",
    text: "衝突した箇所のほかにも変わった設計書があるため (docs/b.md)",
  },
  {
    reason: "file_conflict",
    text: "ファイルの削除か名前の変更がぶつかったため (docs/b.md)",
  },
  { reason: "empty", text: "解いた結果、設計書の変更が無くなったため" },
  { reason: "mode_changed", text: "反映のしかたが変わったため" },
  { reason: "unregistering", text: "プロジェクトの登録を解除しているため" },
] as const)("引き継げなかった設計レビューは、理由 $reason の文と操作を出す", ({ reason, text }) => {
  const lines = designLines({
    ...design,
    conflict: { paths: ["docs/a.md"], carried: false, reason, changedPaths: ["docs/b.md"] },
  });
  expect({
    front: lines[0].text,
    menus: lines.filter(({ kind }) => kind === "menu").length,
  }).toEqual({
    front: `AI が既定ブランチとの衝突を解きました。${text}、読み直して承認してください`,
    menus: 2,
  });
});

it("引き継げなかった版を承認して反映に失敗したら、引き継げなかった文の代わりに失敗の理由を出す", () => {
  const lines = designLines({
    ...design,
    conflict: { paths: ["docs/a.md"], carried: false, reason: "empty", changedPaths: [] },
    reflection: { ...design.reflection, failure: "既定ブランチへ push できませんでした" },
  });
  expect(lines[0].text).toBe("反映できませんでした: 既定ブランチへ push できませんでした");
});

it("引き継いだ承認で反映した設計は、AI が衝突を解いて反映したコミットを出す", () => {
  const lines = designLines({
    ...design,
    state: "ready",
    status: "approved",
    reflection: { ...design.reflection, reflectedCommit: "c".repeat(40), carried: true },
  });
  expect(lines[0].text).toBe(
    "承認済み (AI が既定ブランチとの衝突を解いて反映したコミット ccccccc)",
  );
});

it.each([
  { paths: ["a.md", "b.md", "c.md"], listed: "a.md、b.md、c.md" },
  { paths: ["a.md", "b.md", "c.md", "d.md"], listed: "a.md、b.md、c.md ほか 1 件" },
])(
  "ぶつかったファイルは 3 件まで並べ、4 件以上は残りの件数を出す ($listed)",
  ({ paths, listed }) => {
    expect(designLines({ ...resolving, conflict: { ...resolving.conflict, paths } })[0].text).toBe(
      `承認済み。既定ブランチの変更とぶつかったため (${listed})、AI が既定ブランチを取り込んで衝突を解いています`,
    );
  },
);

it("バイナリの差分にはファイルパスと表示できない理由を出す", () => {
  const file = { ...design.files[0], binary: true };
  expect(
    designLines({ ...design, files: [file] })
      .map(({ text }) => text)
      .slice(5, 7),
  ).toEqual(["設計書の差分  docs/stock.md", "バイナリのため差分を出しません"]);
});

it("承認するときに送っていない指示の件数を添える", () => {
  expect(approvalConfirmation(0)).toBe("設計を承認して、実装へ進めますか?");
  expect(approvalConfirmation(2)).toBe(
    "設計を承認して、実装へ進めますか? 送っていない指示が 2 件あります。承認しても送られずに残ります",
  );
});

it("同じ変更後の行に位置する削除行と追加行をどちらも引用する", () => {
  const lines = designLines(design);
  expect(
    makeQuote(
      designSource("docs/stock.md", lines),
      lines.map(({ text }) => text),
      {
        mode: "line",
        ranges: [
          { line: 6, from: 0, to: 8 },
          { line: 7, from: 0, to: 9 },
        ],
      },
    ),
  ).toEqual({
    kind: "design_diff",
    path: "docs/stock.md",
    text: "出荷時に減らす\n予約時に確保する",
    mode: "line",
    start: { line: 8, col: 0, row: { side: "old", line: 7 } },
    end: { line: 8, col: 8, row: { side: "new", line: 8 } },
  });
});

it("共通の一文字の引用も、実際に選んだ追加行に印を付ける", () => {
  const rows = designLines(design);
  const del = rows.find((line) => line.kind === "del")!;
  del.text = "予約時に減らす";
  const source = designSource("docs/stock.md", rows);
  const lines = rows.map(({ text }) => text);
  const addIndex = rows.findIndex((line) => line.kind === "add");
  const quote = makeQuote(source, lines, {
    mode: "char",
    ranges: [{ line: addIndex, from: 0, to: 1 }],
  });
  expect(quote?.text).toBe("予");
  expect([...stockMarks(source, lines, [], quote ?? undefined)]).toEqual([
    [addIndex, { symbol: "›" }],
  ]);
  rows.splice(addIndex, 1);
  expect([
    ...stockMarks(
      designSource("docs/stock.md", rows),
      rows.map(({ text }) => text),
      [],
      quote ?? undefined,
    ),
  ]).toEqual([]);
});

it("矩形内の UTF-16 サロゲートの後半を選んでも、完全な文字を持つ行に印を付ける", () => {
  const rows = designLines(design);
  const index = rows.findIndex((line) => line.kind === "add");
  rows[index].text = "a😀Z";
  const source = designSource("docs/stock.md", rows);
  const lines = rows.map(({ text }) => text);
  const quote = makeQuote(source, lines, {
    mode: "block",
    ranges: [{ line: index, from: 2, to: 3 }],
  });
  expect(quote?.text).toBe("😀");
  expect([...stockMarks(source, lines, [], quote ?? undefined)]).toEqual([
    [index, { symbol: "›" }],
  ]);
});

const noFeed = () => () => {};
const marksOf = (window: HTMLElement) =>
  [...window.querySelectorAll(".item-mark")].map((mark) => mark.textContent).join("");
function stockServer() {
  const added = vi.fn();
  let stored: object[] = [];
  const stockFetch: typeof fetch = async (_request, init) => {
    if (init?.method !== "POST") return Response.json({ items: stored, threads: [] });
    if (typeof init.body !== "string") throw new Error("ストックの本文がありません");
    const body = JSON.parse(init.body) as object;
    added(body);
    const item = {
      ...body,
      id: `stock-${stored.length}`,
      conversationId: "design",
      stale: false,
      state: "stocked",
      sentAt: null,
      sentSeq: null,
      thread: null,
      githubCommentUrl: null,
    };
    stored = [...stored, item];
    return Response.json({ item });
  };
  return { added, stockFetch };
}

async function renderReview(
  unsentInstructionCount: number,
  options?: {
    url?: string;
    stockFetch: typeof fetch;
    get?: DesignApi["get"];
    subscribe?: LifecycleFeed;
  },
) {
  const notify = vi.fn();
  const controller = new BufferController({
    url: options?.url ?? "/issues/issue",
    navigate: vi.fn(),
    notify,
  });
  const conversations = createConversationApi(async () => new Response(null, { status: 404 }));
  const env = { now: () => 0, id: () => "tab", clientId: "tab", schedule: noFeed };
  const stock =
    options &&
    createStockWorkspace({
      controller,
      api: createStockApi(options.stockFetch),
      conversations,
      env,
      completion: new ConversationCompletion(conversations, env),
      subscribe: noFeed,
      showConversation: noFeed,
      openFile: () => {},
      queuedId: () => undefined,
    });
  const stop = stock?.start();
  const approve = vi.fn<DesignApi["approve"]>(async () => ({ status: "reflecting" }));
  const reject = vi.fn<DesignApi["reject"]>(async () => ({ deliveredStockIds: [] }));
  const showConversation = vi.fn();
  const mounted = render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <Layout
        controller={controller}
        main={
          <DesignView
            id="issue"
            title="予約を確保する"
            positionKey="/issues/issue/design"
            controller={controller}
            design={{
              api: {
                get: options?.get ?? (async () => ({ ...design, unsentInstructionCount })),
                approve,
                reject,
              },
              enterStock: stock?.enterIssue,
              stockSession: stock?.session,
            }}
            subscribe={options?.subscribe ?? noFeed}
            stopDetail={null}
            showConversation={showConversation}
          />
        }
      />
    </SWRConfig>,
  );
  await screen.findByText("修正方針", { exact: true });
  await act(async () => {});
  return {
    controller,
    notify,
    approve,
    reject,
    showConversation,
    dispose() {
      mounted.unmount();
      stop?.();
    },
  };
}

it("n で取り消し、承認確認の y で表示した版だけを送る", async () => {
  const { controller, notify, approve, showConversation } = await renderReview(2);
  const keys = { isComposing: false, altKey: false, ctrlKey: false, metaKey: false };
  await act(() => controller.run("design.approve"));
  expect(controller.snapshot().confirmation?.text).toBe(approvalConfirmation(2));
  await act(() => controller.answer({ key: "n", ...keys }));
  expect({
    confirmation: controller.snapshot().confirmation,
    notices: notify.mock.calls,
    approved: approve.mock.calls,
  }).toEqual({ confirmation: null, notices: [], approved: [] });
  await act(() => controller.run("design.approve"));
  await act(async () => {
    controller.answer({ key: "y", ...keys });
    await vi.waitFor(() => expect(showConversation).toHaveBeenCalledOnce());
  });
  expect({ approved: approve.mock.calls, notices: notify.mock.calls }).toEqual({
    approved: [["issue", design.headCommit]],
    notices: [],
  });
});

it("空の差し戻しは送らずにお知らせを出して入力欄を残す", async () => {
  const { controller, notify, reject } = await renderReview(0);
  await act(() => controller.run("design.reject"));
  const input = await screen.findByRole("textbox", { name: "差し戻し" });
  await act(() => fireEvent.keyDown(input, { key: "Escape" }));
  await act(() => fireEvent.keyDown(input, { key: "Enter" }));
  expect(notify).toHaveBeenCalledWith(emptyDesignRejection.message, "error");
  expect(reject).not.toHaveBeenCalled();
  expect(screen.getByRole("textbox", { name: "差し戻し" })).toBeVisible();
});

it("指摘を書いて差し戻すと、設計の会話へ移り、メッセージは出さない", async () => {
  const { controller, notify, reject, showConversation } = await renderReview(0);
  await act(() => controller.run("design.reject"));
  await screen.findByRole("textbox", { name: "差し戻し" });
  await act(async () => {
    await controller.submitPrompt("在庫の引き当ては注文の確定時に行ってください");
  });
  expect({
    rejected: reject.mock.calls.map(([id, text]) => [id, text]),
    shown: showConversation.mock.calls.length,
    notices: notify.mock.calls,
  }).toEqual({
    rejected: [["issue", "在庫の引き当ては注文の確定時に行ってください"]],
    shown: 1,
    notices: [],
  });
});

it("引用の位置を開いて Space c を押すと追加行のパスと行を持つ指示をストックする", async () => {
  const added = vi.fn();
  let stored: object[] = [];
  const view = await renderReview(0, {
    url:
      "/issues/issue/design?path=docs%2Fstock.md&line=8&col=3&quoteSide=new&quoteRow=8&quote=" +
      encodeURIComponent("に確保する"),
    async stockFetch(_request, init) {
      if (init?.method !== "POST") return Response.json({ items: stored, threads: [] });
      if (typeof init.body !== "string") throw new Error("ストックの本文がありません");
      const body = JSON.parse(init.body) as object;
      added(body);
      const item = {
        ...body,
        id: "stock",
        conversationId: "design",
        stale: false,
        state: "stocked",
        sentAt: null,
        sentSeq: null,
        thread: null,
        githubCommentUrl: null,
      };
      stored = [item];
      return Response.json({ item });
    },
  });
  try {
    await waitFor(() => expect(view.controller.currentLine("main")?.text).toBe("予約時に確保する"));
    const window = screen.getByRole("listbox");
    await act(async () => {
      window.focus();
      fireEvent.keyDown(window, { key: " " });
      fireEvent.keyDown(window, { key: "c" });
    });
    expect(await screen.findByRole("textbox", { name: "指示" })).toBeVisible();
    await waitFor(() => expect(marksOf(window)).toContain("›"));
    await act(async () => {
      view.controller.setPromptDraft("在庫の確保を確認してください");
      await view.controller.submitPrompt("在庫の確保を確認してください");
    });
    await waitFor(() => expect(marksOf(window)).toContain("!"));
    expect(added).toHaveBeenCalledExactlyOnceWith({
      kind: "instruction",
      text: "在庫の確保を確認してください",
      quote: {
        kind: "design_diff",
        mode: "line",
        path: "docs/stock.md",
        text: "予約時に確保する",
        start: { line: 8, col: 0, row: { side: "new", line: 8 } },
        end: { line: 8, col: 8, row: { side: "new", line: 8 } },
      },
    });
  } finally {
    act(() => view.dispose());
  }
});

it("V で差分の 2 行を選んで Space c を押すと、2 行の line の引用で指示をストックし、2 行に印が付く", async () => {
  const server = stockServer();
  const view = await renderReview(0, { stockFetch: server.stockFetch });
  try {
    const window = screen.getByRole("listbox");
    await act(async () => {
      window.focus();
      view.controller.place("main", 6, 0);
    });
    await act(async () => press(window, "Vj<Space>c"));
    expect(await screen.findByRole("textbox", { name: "指示" })).toBeVisible();
    await act(async () => {
      view.controller.setPromptDraft("確保の時点を確かめて");
      await view.controller.submitPrompt("確保の時点を確かめて");
    });
    await waitFor(() => expect(marksOf(window)).toBe("!!"));
    expect(server.added).toHaveBeenCalledExactlyOnceWith({
      kind: "instruction",
      text: "確保の時点を確かめて",
      quote: {
        kind: "design_diff",
        mode: "line",
        path: "docs/stock.md",
        text: "出荷時に減らす\n予約時に確保する",
        start: { line: 8, col: 0, row: { side: "old", line: 7 } },
        end: { line: 8, col: 8, row: { side: "new", line: 8 } },
      },
    });
  } finally {
    act(() => view.dispose());
  }
});

it("表示を取り直して差分の上に行が増えても、カーソルは同じ差分の行に残る", async () => {
  let refresh = () => {};
  let policy = design.policy;
  const view = await renderReview(0, {
    stockFetch: stockServer().stockFetch,
    get: async () => ({ ...design, policy }),
    subscribe: (_topic, listener) => {
      refresh = () => listener();
      return () => {};
    },
  });
  try {
    act(() => view.controller.place("main", 7, 0));
    policy = `${design.policy}\n\n戻すときは在庫を返す。`;
    await act(async () => refresh());
    await waitFor(() => expect(screen.getByText("戻すときは在庫を返す。")).toBeVisible());

    expect(view.controller.currentLine("main")?.text).toBe("予約時に確保する");
  } finally {
    act(() => view.dispose());
  }
});

const longDesign: DesignResponse = {
  ...design,
  files: [
    {
      ...design.files[0],
      hunks: [
        {
          oldStart: 1,
          newStart: 1,
          oldLines: 30,
          newLines: 30,
          lines: Array.from({ length: 30 }, (_, index) => ({
            kind: "ctx" as const,
            text: `行 ${index + 1}`,
            oldNo: index + 1,
            newNo: index + 1,
          })),
        },
      ],
    },
  ],
};

it.each(["<CR>", "zo"])("畳んだ「残り n 行」の行には番号が出ず、%s で開く", async (keys) => {
  const view = await renderReview(0, {
    stockFetch: stockServer().stockFetch,
    get: async () => longDesign,
  });
  try {
    const window = screen.getByRole("listbox");
    const fold = screen
      .getByText("残り 20 行 (Enter か zo で開く)")
      .closest<HTMLElement>("[data-line]")!;
    const number = fold.querySelector(".item-line-number")?.textContent;
    await act(async () => {
      window.focus();
      view.controller.place("main", Number(fold.dataset.line), 0);
    });

    await act(async () => press(window, keys));

    expect({ number, last: await screen.findByText("行 30") }).toEqual({
      number: "",
      last: expect.any(HTMLElement),
    });
  } finally {
    act(() => view.dispose());
  }
});

it("（US-009）閉じていないコードの囲みを含む確かめたい点の次の点は、コードとして描かれない", async () => {
  const view = await renderReview(0, {
    stockFetch: stockServer().stockFetch,
    get: async () => ({ ...design, checks: ["```ts\nconst a = 1;", "**次の点**"] }),
  });

  try {
    expect(screen.getByText("const a = 1;").closest("pre")).not.toBeNull();
    expect(screen.getByText("次の点").tagName).toBe("STRONG");
    expect(screen.getByText("次の点").closest("pre")).toBeNull();
  } finally {
    act(() => view.dispose());
  }
});

it("（US-009）修正方針は段落をまとめて開閉し、確認点は隣と差分を保つ", async () => {
  const view = await renderReview(0, {
    stockFetch: async () => new Response(null, { status: 404 }),
    get: async () => ({
      ...design,
      policy: "<details><summary>案</summary>\n方針1\n\n方針2\n</details>",
      checks: ["<details>\n確認1\n</details>", "<details>\n確認2\n</details>"],
    }),
  });
  try {
    fireEvent.click(screen.getByRole("button", { name: "案" }));
    expect(screen.getByText("方針1")).toBeVisible();
    expect(screen.getByText("方針2")).toBeVisible();
    fireEvent.click(screen.getAllByRole("button", { name: "詳細" })[1]);
    fireEvent.click(screen.getByRole("button", { name: "案" }));
    expect(screen.queryByText("方針2")).toBeNull();
    expect(screen.queryByText("確認1")).toBeNull();
    expect(screen.getByText("確認2")).toBeVisible();
    expect(screen.getByText("予約時に確保する")).toBeVisible();
    act(() => view.controller.place("main", 2, 0));
    expect(screen.getByText("方針1")).toBeVisible();
  } finally {
    act(() => view.dispose());
  }
});

it("設計の再取得では開閉を保ち、新しい提出では修正方針と確認点を初期値に戻す", async () => {
  let refresh = () => {};
  let submittedAt = 123;
  const view = await renderReview(0, {
    stockFetch: stockServer().stockFetch,
    get: async () => ({
      ...design,
      submittedAt,
      policy: "<details>\n案\n</details>\n版" + submittedAt,
      checks: ["<details>\n点\n</details>"],
    }),
    subscribe: (_topic, listener) => {
      refresh = () => listener();
      return () => {};
    },
  });
  try {
    const headings = () => screen.getAllByRole("button", { name: "詳細" });
    for (const header of headings()) fireEvent.click(header);
    await act(async () => refresh());
    expect(headings().map((el) => el.getAttribute("aria-expanded"))).toEqual(["true", "true"]);
    submittedAt++;
    await act(async () => refresh());
    expect(await screen.findByText("版124")).toBeVisible();
    expect(headings().map((el) => el.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
  } finally {
    act(() => view.dispose());
  }
});
