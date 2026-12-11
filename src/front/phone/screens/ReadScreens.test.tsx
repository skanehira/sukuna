import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { LifecycleFeed } from "../../components/lifecycle/use-lifecycle";
import type { ProgressResponse } from "../../../shared/progress/schema";
import { appServices, openPhone } from "../app.test-support";

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => cleanup());

const task = (
  id: string,
  parent: string | null,
  title: string,
  status: "completed" | "in_progress",
) => ({
  id,
  parent,
  title,
  status,
  weight: 1,
  completed: status === "completed" ? 1 : 0.5,
  units: "",
});

it("（US-081）会話の「…」からタイムラインを開くと、既定のタスクの木を状態・題名・進み具合の行で読める", async () => {
  const progress: ProgressResponse = {
    conversationId: "c1",
    activity: null,
    readError: null,
    timeline: {
      defaultTreeId: "root",
      trees: [
        {
          id: "root",
          title: "予約の期限",
          status: "in_progress",
          completed: 0.5,
          parts: { pending: 0, in_progress: 1, completed: 1, blocked: 0 },
          leaves: { pending: 0, in_progress: 1, completed: 1, blocked: 0, total: 2 },
          startedAt: null,
        },
        {
          id: "later",
          title: "後の木",
          status: "in_progress",
          completed: 0.5,
          parts: { pending: 0, in_progress: 1, completed: 0, blocked: 0 },
          leaves: { pending: 0, in_progress: 1, completed: 0, blocked: 0, total: 1 },
          startedAt: null,
        },
      ],
      tasks: [
        task("later", null, "後の木", "in_progress"),
        task("root", null, "予約の期限", "in_progress"),
        task("plan", "root", "計画を立てる", "completed"),
        task("build", "root", "期限を実装する", "in_progress"),
      ],
      history: [],
      reports: [],
      comments: [],
      unresolvedComments: [],
    },
  };
  const { services } = appServices("/conversations/c1");
  services.conversations.progress = vi
    .fn()
    .mockResolvedValueOnce(progress)
    .mockResolvedValue({ ...progress, timeline: null });
  let receive: Parameters<LifecycleFeed>[1] = () => {};
  const unsubscribe = vi.fn();
  services.watchTimeline = vi.fn((_topic, listener) => {
    receive = listener;
    return unsubscribe;
  });
  await openPhone(services);

  fireEvent.click(await screen.findByRole("button", { name: "この会話" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "タイムライン" }));
  });

  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
    "◐ 予約の期限進行中50.00%",
    "● 計画を立てる完了100.00%",
    "◐ 期限を実装する進行中50.00%",
  ]);
  expect(services.watchTimeline).toHaveBeenCalledWith(
    "conversation:c1",
    expect.any(Function),
    undefined,
  );
  await act(async () =>
    receive({
      topic: "conversation:c1",
      seq: 3,
      type: "event",
      payload: {
        type: "provider_changed",
        conversation_id: "c1",
        seq: 3,
        created_at: 3,
        sdk_uuid: null,
        payload: { from: "claude", to: "codex" },
      },
    }),
  );
  expect(screen.queryByRole("list", { name: "タスクの木" })).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "戻る" })));
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("（US-081）会話のファイルの一覧で名前を絞り込み (欄から外れずに書き続けられる)、ファイルを押すと中身を行番号付きで読める", async () => {
  const files = {
    list: vi.fn(async () => ({
      files: ["README.md", "src/order/confirm.ts", "src/order/cancel.ts"],
      truncated: false,
      changed: [],
    })),
    content: vi.fn(async (_id: string, path: string) => ({
      path,
      kind: "text" as const,
      size: 30,
      content: "export function confirm() {\n  return true;\n}\n",
    })),
  };
  const { services } = appServices("/conversations/c1/files", { files: () => files });
  await openPhone(services);

  const field = await screen.findByRole("searchbox", { name: "ファイルの名前" });
  field.focus();
  fireEvent.change(field, { target: { value: "confirm" } });
  expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual(["confirm.ts"]);
  expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "ファイルの名前" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("link", { name: "confirm.ts" }));
  });

  expect(services.navigation.current()).toBe(
    "/conversations/c1/file?path=src%2Forder%2Fconfirm.ts",
  );
  expect(files.content.mock.calls.map(([id, path]) => [id, path])).toEqual([
    ["c1", "src/order/confirm.ts"],
  ]);
  expect(
    [...document.querySelectorAll("[data-line-number]")].map((line) => line.textContent),
  ).toEqual(["1export function confirm() {", "2  return true;", "3}", "4"]);
});

it("ファイルの一覧で、API がファイルの一部だけを返すと、一部だけを出している旨を出す", async () => {
  const files = {
    list: vi.fn(async () => ({ files: ["README.md"], truncated: true, changed: [] })),
    content: vi.fn(),
  };
  const { services } = appServices("/conversations/c1/files", { files: () => files });
  await openPhone(services);

  await screen.findByRole("link", { name: "README.md" });

  expect([...screen.getByRole("main").querySelectorAll("p")].map((row) => row.textContent)).toEqual(
    ["ファイルが多いため、一部だけを出しています"],
  );
});
