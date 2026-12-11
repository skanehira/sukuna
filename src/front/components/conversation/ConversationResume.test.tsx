import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { Buffer } from "../../buffer/Buffer";
import { BufferController } from "../../buffer/controller";
import { Layout } from "../../buffer/Layout";
import type { Event } from "../../lib/conversation/types";
import { createResumeApi } from "../../lib/conversation/resume-api";
import { ConversationPreview } from "../../pages/conversation/ConversationPreview";
import { registerConversationResume } from "./ConversationResume";

let release: (() => void) | undefined;
afterEach(() => {
  cleanup();
  release?.();
});
const candidate = (id: string, title: string, age: number) => ({
  id,
  title,
  runState: "idle",
  closedAt: 10,
  lastActivityAt: age,
  threads: [],
});
const eventPage = (text: string) =>
  Response.json({
    events: [
      { seq: 1, createdAt: 5, type: "assistant_text", payload: { text, parent_tool_use_id: null } },
    ],
    hasMore: false,
  });

it("先に選んだ会話の応答が遅れて届いても選択中の履歴を保ち、Esc で元の位置に戻る", async () => {
  let resolveFirst!: (response: Response) => void;
  const first = new Promise<Response>((resolve) => {
    resolveFirst = resolve;
  });
  const observed: { path: string; method: string; signal?: AbortSignal | null }[] = [];
  const navigate = vi.fn();
  const controller = new BufferController({ navigate });
  const fetcher: typeof fetch = async (input, init) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    observed.push({ path, method: init?.method ?? "GET", signal: init?.signal });
    if (path === "/api/projects/p/conversations")
      return Response.json({
        conversations: [candidate("a", "先の履歴", 100), candidate("b", "後の履歴", 20)],
        issueThreads: [],
      });
    if (path.endsWith("/claude") || path.endsWith("/codex"))
      return Response.json({ sessions: [], nextCursor: null });
    if (path === "/api/conversations/a") return first;
    if (path === "/api/conversations/b")
      return Response.json({ conversation: { cwd: "/project", lastSeq: 1 } });
    if (path.includes("/conversations/b/events")) return eventPage("最後に選んだ履歴の本文");
    throw new Error("Unexpected route " + path);
  };
  release = registerConversationResume(
    controller,
    createResumeApi(fetcher),
    () => 100,
    () => ({ id: "p", name: "プロジェクト" }),
  );
  render(
    <Layout
      controller={controller}
      main={<Buffer side="main" lines={[{ kind: "text", text: "元の画面" }]} onReady={() => {}} />}
    />,
  );
  const main = screen.getByRole("textbox", { name: "バッファ" });
  await act(async () => {
    main.focus();
    await controller.command(":resume");
  });
  const dialog = screen.getByRole("dialog", { name: "会話を探す" });
  const search = within(dialog).getByRole("combobox");
  await act(async () => fireEvent.keyDown(search, { key: "ArrowDown" }));
  expect(await within(dialog).findByText("最後に選んだ履歴の本文", { exact: true })).toBeVisible();
  await act(async () =>
    resolveFirst(Response.json({ conversation: { cwd: "/project", lastSeq: 1 } })),
  );
  expect(within(dialog).getByText("最後に選んだ履歴の本文", { exact: true })).toBeVisible();
  await act(async () => fireEvent.keyDown(search, { key: "Escape" }));
  expect(main).toHaveFocus();
  expect(navigate).not.toHaveBeenCalled();
  expect(observed.find(({ path }) => path === "/api/conversations/a")?.signal?.aborted).toBe(true);
  expect(observed.map(({ path, method }) => [path, method])).toEqual([
    ["/api/projects/p/conversations", "GET"],
    ["/api/projects/p/cli-sessions/claude", "GET"],
    ["/api/projects/p/cli-sessions/codex", "GET"],
    ["/api/conversations/a", "GET"],
    ["/api/conversations/b", "GET"],
    ["/api/conversations/b/events?after=0&limit=2000", "GET"],
  ]);
});

async function openResume(fetcher: typeof fetch) {
  const navigate = vi.fn();
  const controller = new BufferController({ navigate });
  release = registerConversationResume(
    controller,
    createResumeApi(fetcher),
    () => 100,
    () => ({ id: "p", name: "プロジェクト" }),
  );
  render(
    <Layout
      controller={controller}
      main={<Buffer side="main" lines={[{ kind: "text", text: "元の画面" }]} onReady={() => {}} />}
    />,
  );
  const main = screen.getByRole("textbox", { name: "バッファ" });
  await act(async () => {
    main.focus();
    await controller.command(":resume");
  });
  const dialog = within(screen.getByRole("dialog", { name: "会話を探す" }));
  return { main, dialog, navigate, search: dialog.getByRole("combobox") };
}

const blankCandidates = () => Response.json({ conversations: [], issueThreads: [] });
const blankHistory = () => Response.json({ sessions: [], nextCursor: null });
const requestPath = (input: Parameters<typeof fetch>[0]) =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
const cliCandidates = () =>
  Response.json({
    sessions: [
      { id: "payment", title: "決済の再試行", lastActivityAt: 50 },
      { id: "other", title: "ほかの作業", lastActivityAt: 100 },
    ],
    nextCursor: null,
  });

it("CLI の引き継ぎをボタンで始めると、完了前も Tab と Esc が使え、遅れて成功しても元の画面に留まる", async () => {
  let complete!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    complete = resolve;
  });
  const { main, dialog, navigate, search } = await openResume(async (input) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (path.endsWith("/conversations")) return blankCandidates();
    if (path.endsWith("/claude")) return blankHistory();
    if (path.endsWith("/codex")) return cliCandidates();
    if (path.endsWith("/other")) return Response.json({ messages: [] });
    if (path.endsWith("/other/open")) return pending;
    throw new Error("Unexpected route " + path);
  });
  const open = await dialog.findByRole("button", { name: "Sukuna で開く" });
  expect(open).toBeEnabled();
  open.focus();

  await act(async () => fireEvent.click(open));
  expect(dialog.getByText("引き継ぎ中")).toBeVisible();
  expect(search).toHaveFocus();
  await act(async () => fireEvent.keyDown(document.activeElement!, { key: "Tab" }));
  expect(dialog.getByRole("button", { name: "閉じる" })).toHaveFocus();
  await act(async () => fireEvent.keyDown(document.activeElement!, { key: "Escape" }));
  expect(main).toHaveFocus();
  expect(screen.queryByRole("dialog", { name: "会話を探す" })).toBeNull();

  await act(async () => complete(Response.json({ conversationId: "opened" })));
  expect(screen.getByRole("status", { name: "メッセージ" })).toHaveTextContent(
    "CLI の会話を引き継ぎました",
  );
  expect(navigate).not.toHaveBeenCalled();
});

it("Claude Code の取得失敗を表示していても、Codex CLI の候補を絞り込んで履歴を読める", async () => {
  const seen: string[] = [];
  const { dialog, search } = await openResume(async (input) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen.push(path);
    if (path.endsWith("/conversations")) return blankCandidates();
    if (path.endsWith("/claude")) return Response.json({ message: "offline" }, { status: 500 });
    if (path.endsWith("/codex")) return cliCandidates();
    if (path.endsWith("/other")) return Response.json({ messages: [] });
    if (path.endsWith("/payment"))
      return Response.json({ messages: [{ role: "assistant", text: "決済履歴の本文" }] });
    throw new Error("Unexpected route " + path);
  });

  expect(await dialog.findByText("Claude Code の会話を取得できませんでした")).toBeVisible();
  await act(async () => fireEvent.change(search, { target: { value: "決再試" } }));
  expect(await dialog.findByText("決済履歴の本文", { exact: true })).toBeVisible();
  expect(dialog.getByText("Claude Code の会話を取得できませんでした")).toBeVisible();
  expect(dialog.getByRole("option", { name: /決済の再試行/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(dialog.queryByRole("option", { name: /ほかの作業/ })).toBeNull();
  expect(seen).toContain("/api/projects/p/cli-sessions/codex/payment");
});

it("作業場所の読み取りをやり直す間も、作業場所のモーダル内で Esc が使える", async () => {
  const workspaces = vi.fn(async () => new Response(null, { status: 500 }));
  const { dialog, search } = await openResume(async (input) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (path.endsWith("/conversations")) return blankCandidates();
    if (path.endsWith("/claude")) return blankHistory();
    if (path.endsWith("/codex")) return cliCandidates();
    if (path.endsWith("/other")) return Response.json({ messages: [] });
    if (path.endsWith("/other/open"))
      return Response.json(
        {
          error: {
            code: "conflict",
            message: "作業場所を選んでください",
            details: { reason: "workspace_required" },
          },
        },
        { status: 409 },
      );
    if (path.endsWith("/worktrees")) return workspaces();
    throw new Error("Unexpected route " + path);
  });
  await act(async () => fireEvent.change(search, { target: { value: "ほか" } }));
  const open = await dialog.findByRole("button", { name: "Sukuna で開く" });
  expect(open).toBeEnabled();
  await act(async () => fireEvent.click(open));
  const workspace = within(await screen.findByRole("dialog", { name: "作業場所を選ぶ" }));
  expect(workspace.getByText("引き継ぎに使う作業場所を選んでください。")).toBeVisible();
  const retry = await workspace.findByRole("button", { name: "再試行" });
  retry.focus();

  await act(async () => fireEvent.click(retry));
  expect(workspaces).toHaveBeenCalledTimes(2);
  expect(workspace.getByRole("button", { name: "プロジェクトのディレクトリ" })).toHaveFocus();
  await act(async () => fireEvent.keyDown(document.activeElement!, { key: "Escape" }));
  const restored = within(screen.getByRole("dialog", { name: "会話を探す" })).getByRole("combobox");
  expect(restored).toHaveFocus();
  expect(restored).toHaveValue("ほか");
  expect(screen.getByRole("button", { name: "Sukuna で開く" })).toBeEnabled();
});

it("成否不明の再試行で作業場所を選ばず戻ると、明示的な再試行だけを復元する", async () => {
  const requests: unknown[] = [];
  const { dialog } = await openResume(async (input, init) => {
    const path = requestPath(input);
    if (path.endsWith("/conversations")) return blankCandidates();
    if (path.endsWith("/claude")) return blankHistory();
    if (path.endsWith("/codex")) return cliCandidates();
    if (path.endsWith("/other")) return Response.json({ messages: [] });
    if (path.endsWith("/worktrees")) return Response.json({ worktrees: [] });
    if (path.endsWith("/other/open")) {
      if (typeof init?.body !== "string") throw new Error("確定の要求には JSON の本文が必要です");
      requests.push(JSON.parse(init.body));
      return Response.json(
        {
          error: {
            code: "conflict",
            message:
              requests.length === 1
                ? "分岐の結果を確認できませんでした"
                : "作業場所を選んでください",
            details:
              requests.length === 1
                ? { reason: "fork_outcome_unknown", attemptId: "attempt" }
                : { reason: "workspace_required" },
          },
        },
        { status: 409 },
      );
    }
    throw new Error("Unexpected route " + path);
  });
  await act(async () =>
    fireEvent.click(await dialog.findByRole("button", { name: "Sukuna で開く" })),
  );
  await act(async () => fireEvent.click(dialog.getByRole("button", { name: "もう一度分岐する" })));
  const workspace = within(await screen.findByRole("dialog", { name: "作業場所を選ぶ" }));
  await act(async () => fireEvent.click(workspace.getByRole("button", { name: "戻る" })));
  const restored = within(screen.getByRole("dialog", { name: "会話を探す" }));
  expect(restored.getByText("分岐の結果を確認できませんでした", { exact: true })).toBeVisible();
  await act(async () => fireEvent.keyDown(restored.getByRole("combobox"), { key: "Enter" }));
  expect(requests).toEqual([{}, { retryUnknownAttemptId: "attempt" }]);
  await act(async () =>
    fireEvent.click(restored.getByRole("button", { name: "もう一度分岐する" })),
  );
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "プロジェクトのディレクトリ" })),
  );
  expect(requests).toEqual([
    {},
    { retryUnknownAttemptId: "attempt" },
    { retryUnknownAttemptId: "attempt" },
    { workspace: { kind: "project" }, retryUnknownAttemptId: "attempt" },
  ]);
});

it("プロジェクトが見つからない理由を残し、選び直しで先頭のプロジェクトを Enter で開く", async () => {
  let reply!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    reply = resolve;
  });
  await openResume(async (input) => {
    const path = requestPath(input);
    if (path === "/api/projects")
      return Response.json({ projects: [{ id: "other", name: "別のプロジェクト" }] });
    if (path === "/api/projects/p/conversations") return response;
    if (path.endsWith("/conversations")) return blankCandidates();
    if (path.endsWith("/claude") || path.endsWith("/codex")) return blankHistory();
    throw new Error("Unexpected route " + path);
  });
  await act(async () => reply(new Response(null, { status: 404 })));
  const chooser = within(screen.getByRole("dialog", { name: "プロジェクトを選ぶ" }));
  expect(chooser.getByText("プロジェクトが見つかりません", { exact: true })).toBeVisible();
  expect(chooser.getByRole("option", { name: "別のプロジェクト" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await act(async () => fireEvent.keyDown(chooser.getByRole("combobox"), { key: "Enter" }));
  expect(screen.getByRole("dialog", { name: "会話を探す" })).toBeVisible();
});

it("履歴の 404 で一覧を読み直しても、別の会話を自動で開ける選択にしない", async () => {
  const { dialog, navigate, search } = await openResume(async (input) => {
    const path = requestPath(input);
    if (path.endsWith("/conversations"))
      return Response.json({
        conversations: [candidate("gone", "消えた履歴", 100), candidate("other", "もう一件", 50)],
        issueThreads: [],
      });
    if (path.endsWith("/claude") || path.endsWith("/codex")) return blankHistory();
    if (path.endsWith("/gone")) return new Response(null, { status: 404 });
    throw new Error("Unexpected route " + path);
  });
  expect(await dialog.findByText("会話が見つかりません", { exact: true })).toBeVisible();
  expect(dialog.getByRole("option", { name: /もう一件/ })).toHaveAttribute(
    "aria-selected",
    "false",
  );
  await act(async () => fireEvent.keyDown(search, { key: "Enter" }));
  expect(navigate).not.toHaveBeenCalled();
});

it("切り替え前の質問・選択肢・許可の確認を履歴順に読み取れる", async () => {
  const events: Event[] = [
    {
      seq: 1,
      createdAt: 0,
      type: "question",
      payload: {
        request_id: "ask",
        questions: [
          {
            question: "保存先は？",
            header: "確認",
            options: [{ label: "共有先", description: "" }],
            multi_select: false,
          },
        ],
      },
    },
    {
      seq: 2,
      createdAt: 0,
      type: "permission_request",
      payload: { request_id: "permission", tool_name: "Write", title: "ファイルの更新", input: {} },
    },
    { seq: 3, createdAt: 0, type: "provider_changed", payload: { from: "claude", to: "codex" } },
  ];
  const { dialog } = await openResume(async (input) => {
    const path = requestPath(input);
    if (path.endsWith("/conversations"))
      return Response.json({
        conversations: [candidate("a", "切り替えた会話", 100)],
        issueThreads: [],
      });
    if (path.endsWith("/claude") || path.endsWith("/codex")) return blankHistory();
    if (path.endsWith("/a"))
      return Response.json({ conversation: { cwd: "/project", lastSeq: events.length } });
    if (path.includes("/a/events")) return Response.json({ events, hasMore: false });
    throw new Error("Unexpected route " + path);
  });
  const pane = within(dialog.getByRole("region", { name: "プレビュー" }));
  const buffer = await pane.findByRole("textbox", { name: "バッファ" });
  expect(buffer.textContent).toMatch(
    /Q1\. 保存先は？\s*共有先\s*許可の確認: ファイルの更新（切り替え前の確認）\s*プロバイダーを Codex に切り替えました/,
  );
  expect(within(buffer).queryByRole("button")).toBeNull();
});

it("プレビューのツールのまとまり、個別の結果、長い差分をそれぞれ操作できる", async () => {
  const events: Event[] = [
    {
      seq: 1,
      createdAt: 0,
      type: "tool_result",
      payload: {
        tool_use_id: "edit",
        content: "更新した結果",
        bytes: 15,
        truncated: false,
        is_error: false,
      },
    },
    {
      seq: 2,
      createdAt: 0,
      type: "diff",
      payload: {
        tool_use_id: "edit",
        path: "/project/a.txt",
        change: "create",
        hunks: [],
        content: Array.from({ length: 26 }, (_, index) => `差分の行 ${index + 1}`).join("\n"),
        truncated: false,
      },
    },
  ];
  const { dialog } = await openResume(async (input) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (path.endsWith("/conversations"))
      return Response.json({
        conversations: [candidate("a", "ツールの履歴", 100)],
        issueThreads: [],
      });
    if (path.endsWith("/claude") || path.endsWith("/codex")) return blankHistory();
    if (path.endsWith("/a"))
      return Response.json({ conversation: { cwd: "/project", lastSeq: events.length } });
    if (path.includes("/a/events")) return Response.json({ events, hasMore: false });
    throw new Error("Unexpected route " + path);
  });
  const pane = within(dialog.getByRole("region", { name: "プレビュー" }));
  const group = await pane.findByRole("button", { name: /ツールの実行を表示/ });
  await act(async () => fireEvent.click(group));
  const result = await pane.findByRole("button", { name: /結果を表示/ });
  const expandedGroup = pane.getByRole("button", { name: /ツールの実行を隠す/ });
  expandedGroup.focus();
  await act(async () => fireEvent.keyDown(expandedGroup, { key: "Tab" }));
  expect(result).toHaveFocus();
  await act(async () => fireEvent.keyDown(result, { key: "Enter" }));
  expect(await pane.findByText(/更新した結果/)).toBeVisible();

  const diff = pane.getByRole("button", { name: /残り 16 行/ });
  await act(async () => fireEvent.click(diff));
  expect(await pane.findByText(/差分の行 26/)).toBeVisible();
  expect(pane.getByText(/更新した結果/)).toBeVisible();

  const expandedResult = pane.getByRole("button", { name: /結果を隠す/ });
  expandedResult.focus();
  await act(async () => fireEvent.keyDown(expandedResult, { key: " " }));
  expect(pane.queryByText(/更新した結果/)).toBeNull();
  expect(pane.getByText(/差分の行 26/)).toBeVisible();
});

it("プレビューの結果に同じ ID の先頭のツール名を表示する", async () => {
  const events: Event[] = [
    {
      seq: 1,
      createdAt: 0,
      type: "tool_use",
      payload: {
        tool_use_id: "tool",
        name: "Bash",
        input: { command: "first" },
        parent_tool_use_id: null,
      },
    },
    {
      seq: 2,
      createdAt: 0,
      type: "tool_use",
      payload: {
        tool_use_id: "tool",
        name: "Bash",
        input: { command: "second" },
        parent_tool_use_id: null,
      },
    },
    {
      seq: 3,
      createdAt: 0,
      type: "tool_result",
      payload: {
        tool_use_id: "tool",
        content: "結果",
        bytes: 6,
        truncated: false,
        is_error: false,
      },
    },
  ];
  render(<ConversationPreview preview={{ id: "history", cwd: "/project", events }} />);
  await act(async () =>
    fireEvent.click(await screen.findByRole("button", { name: /ツールの実行を表示/ })),
  );
  expect(screen.getByRole("button", { name: "▸ 結果を表示 (1 行・Bash(first))" })).toBeVisible();
});

it("プレビューを展開してから一覧の会話を選ぶと検索欄へ戻り、同じ会話は展開を保つ", async () => {
  const reads: string[] = [];
  const { dialog, search } = await openResume(async (input) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (path.endsWith("/conversations"))
      return Response.json({
        conversations: [candidate("a", "ツールの履歴", 100), candidate("b", "別の履歴", 50)],
        issueThreads: [],
      });
    if (path.endsWith("/claude") || path.endsWith("/codex")) return blankHistory();

    reads.push(path);
    if (path === "/api/conversations/a" || path === "/api/conversations/b")
      return Response.json({ conversation: { cwd: "/project", lastSeq: 1 } });
    if (path.includes("/a/events"))
      return Response.json({
        events: [
          {
            seq: 1,
            createdAt: 0,
            type: "tool_result",
            payload: {
              tool_use_id: "read",
              content: "履歴の出力",
              bytes: 15,
              truncated: false,
              is_error: false,
            },
          },
        ],
        hasMore: false,
      });
    if (path.includes("/b/events")) return eventPage("別の会話の本文");
    throw new Error("Unexpected route " + path);
  });
  const pane = within(dialog.getByRole("region", { name: "プレビュー" }));
  const collapsed = await pane.findByRole("button", { name: /ツールの実行を表示/ });
  await act(async () => fireEvent.click(collapsed));
  const expanded = await pane.findByRole("button", { name: /ツールの実行を隠す/ });
  expect(expanded).toHaveFocus();

  await act(async () => fireEvent.click(dialog.getByRole("option", { name: /ツールの履歴/ })));
  expect(search).toHaveFocus();
  expect(expanded).toBeVisible();

  await act(async () => fireEvent.change(search, { target: { value: "ツール" } }));
  expect(dialog.getAllByRole("option")).toHaveLength(1);
  const navigationKeys = [
    { key: "ArrowDown" },
    { key: "ArrowUp" },
    { key: "n", ctrlKey: true },
    { key: "p", ctrlKey: true },
  ];
  for (const key of navigationKeys) {
    expanded.focus();
    await act(async () => fireEvent.keyDown(expanded, key));
    expect(search).toHaveFocus();
    expect(expanded).toBeVisible();
  }
  expect(reads).toEqual(["/api/conversations/a", "/api/conversations/a/events?after=0&limit=2000"]);

  await act(async () => fireEvent.change(search, { target: { value: "" } }));
  expanded.focus();
  await act(async () => fireEvent.click(dialog.getByRole("option", { name: /別の履歴/ })));
  expect(search).toHaveFocus();
  expect(await pane.findByText("別の会話の本文", { exact: true })).toBeVisible();
});
