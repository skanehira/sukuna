import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { SWRConfig, useSWRConfig } from "swr";
import type { WorktreeItem } from "../../shared/api/worktree";
import { BufferController } from "../buffer/controller";
import { Layout } from "../buffer/Layout";
import { ConversationApiError } from "../lib/conversation/api";
import type { WorktreeRemoved } from "../lib/worktree-api";
import { worktreeSelection, type WorktreeLocation } from "../lib/worktree-location";
import { isWorktreeListOf, WorktreeWindow } from "./worktree-window";

const main: WorktreeItem = {
  id: null,
  name: "main",
  path: "/sand/main",
  branch: "main",
  origin: "main",
  issue: null,
  conversations: [],
  uncommittedCount: 0,
  uncommittedSample: [],
  unpushedCount: 0,
  locked: null,
  missing: false,
  terminalId: null,
};
const next: WorktreeItem = {
  ...main,
  id: "w",
  name: "try-2",
  branch: "try-2",
  path: "/sand/main/.claude/worktrees/try-2",
  origin: "user",
  conversations: [{ id: "other", title: "別の会話", runState: "idle" }],
  uncommittedCount: 3,
  uncommittedSample: ["a.ts"],
  unpushedCount: 2,
};
const other: WorktreeItem = {
  ...next,
  id: "w2",
  name: "try-3",
  branch: "try-3",
  path: "/sand/main/.claude/worktrees/try-3",
};

function Refetch() {
  const { mutate } = useSWRConfig();
  return (
    <button type="button" onClick={() => void mutate(isWorktreeListOf("p"))}>
      一覧を取り直す
    </button>
  );
}

beforeEach(() => window.sessionStorage.clear());
async function mount(
  source: WorktreeLocation["source"],
  initial = [main, next],
  worktreeId: string | null = null,
) {
  let items = initial;
  const controller = new BufferController();
  const selection = worktreeSelection(window.sessionStorage);
  const api = {
    list: vi.fn(async () => items),
    create: vi.fn(async (_project: string, name: string) => {
      const item = { ...next, name };
      items = [...items, item];
      return { ...item, notice: null };
    }),
    remove: vi.fn(async (_id: string): Promise<WorktreeRemoved> => {
      throw new Error("変更があるため消していません");
    }),
    switch: vi.fn(async (_conversation: string, worktree: string | null) => {
      items = items.map((item) =>
        item.id === worktree
          ? {
              ...item,
              conversations: [
                ...item.conversations,
                { id: "c", title: "会話", runState: "idle" as const },
              ],
            }
          : item,
      );
    }),
  };
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <Refetch />
      <Layout
        controller={controller}
        main={null}
        right={
          <WorktreeWindow
            api={api}
            controller={controller}
            location={{
              source,
              projectId: "p",
              projectName: "project",
              conversationId: source === "project" ? null : "c",
              worktreeId,
            }}
            selection={selection}
            opening={1}
          />
        }
      />
    </SWRConfig>,
  );
  await waitFor(() =>
    expect(controller.windowLines("right").find((line) => line.id === "main")).toBeDefined(),
  );
  const select = async (id: string) => {
    await waitFor(() =>
      expect(controller.windowLines("right").some((line) => line.id === id)).toBe(true),
    );
    act(() => {
      controller.focus("right");
      controller.place(
        "right",
        controller.windowLines("right").findIndex((line) => line.id === id),
        0,
      );
    });
  };
  return { controller, api, selection, select };
}

it("一覧に使用中と変更の件数を出し、確認後に消せなければ理由を表示する", async () => {
  const { controller, api, select } = await mount("project");
  await select("w");
  expect(controller.currentLine("right")?.cols).toEqual([
    "try-2",
    "try-2",
    "会話 1 件 未コミット 3 未 push 2",
  ]);
  expect(
    screen.getByRole("region", { name: "worktree" }).querySelectorAll(".cm-editor"),
  ).toHaveLength(0);
  await act(() => controller.run("item.delete"));
  expect(controller.snapshot().confirmation?.text).toBe(
    "この worktree を消しますか? (y / n) 会話 1 件は、次に送ると同じ場所に作り直した worktree で続きます。開いているターミナルは終わります",
  );
  expect(api.remove).not.toHaveBeenCalled();
  act(() => {
    controller.answer(new KeyboardEvent("keydown", { key: "y" }));
  });
  await waitFor(() => expect(api.remove).toHaveBeenCalledExactlyOnceWith("w"));
  await waitFor(() =>
    expect(controller.snapshot().notice).toEqual({
      message: "変更があるため消していません",
      kind: "error",
    }),
  );
});

it.each([
  {
    status: 404,
    message: "worktree がありません",
    expected: { mark: "main", selection: null, listCalls: 2 },
  },
  {
    status: 409,
    message: "変更があるため消していません",
    expected: { mark: "w", selection: "w", listCalls: 1 },
  },
])(
  "プロジェクトの画面で選んだ worktree を消すと status $status のとき、エラーを出して印 $expected.mark とタブの選んだ worktree を決める",
  async ({ status, message, expected }) => {
    window.sessionStorage.setItem("sukuna:worktree:p", "w");
    const { controller, api, selection, select } = await mount("project", [main, next], "w");
    api.remove.mockRejectedValueOnce(new ConversationApiError(status, "error", message));
    await select("w");
    await act(() => controller.run("item.delete"));
    act(() => {
      controller.answer(new KeyboardEvent("keydown", { key: "y" }));
    });
    await waitFor(() => expect(controller.snapshot().notice).toEqual({ message, kind: "error" }));

    await waitFor(() =>
      expect({
        rows: controller
          .windowLines("right")
          .filter((line) => line.kind === "row")
          .map((line) => line.id),
        mark: controller.windowLines("right").find((line) => line.mark === "●")?.id,
        selection: selection.read("p"),
        listCalls: api.list.mock.calls.length,
      }).toEqual({ rows: ["main", "w"], ...expected }),
    );
  },
);

it("プロジェクトの画面で選んでいない worktree を消すと、タブの選んだ worktree と印をそのままにする", async () => {
  window.sessionStorage.setItem("sukuna:worktree:p", "w");
  const { controller, api, selection, select } = await mount("project", [main, next, other], "w");
  api.remove.mockResolvedValueOnce({
    removedBranch: false,
    keptBranch: null,
    movedConversationIds: [],
  });
  api.list.mockResolvedValue([main, next]);
  await select("w2");
  await act(() => controller.run("item.delete"));
  act(() => {
    controller.answer(new KeyboardEvent("keydown", { key: "y" }));
  });
  await waitFor(() => expect(api.remove).toHaveBeenCalledExactlyOnceWith("w2"));

  await waitFor(() =>
    expect({
      rows: controller
        .windowLines("right")
        .filter((line) => line.kind === "row")
        .map((line) => line.id),
      mark: controller.windowLines("right").find((line) => line.mark === "●")?.id,
      selection: selection.read("p"),
    }).toEqual({ rows: ["main", "w"], mark: "w", selection: "w" }),
  );
});

it("（US-065）アプリが作ったブランチを残して worktree を消すと、消したことと残したブランチと理由を表示する", async () => {
  const { controller, api, select } = await mount("project");
  api.remove.mockResolvedValueOnce({
    removedBranch: false,
    keptBranch: { name: "try-2", message: "未 push のコミットがあるため残しました" },
    movedConversationIds: [],
  });
  await select("w");
  await act(() => controller.run("item.delete"));
  act(() => {
    controller.answer(new KeyboardEvent("keydown", { key: "y" }));
  });

  await waitFor(() =>
    expect(controller.snapshot().notice).toEqual({
      message:
        "worktree try-2 を消しました。ブランチ try-2 は残しました: 未 push のコミットがあるため残しました",
      kind: "info",
    }),
  );
});

it("会話の画面から開いた一覧でタブの選んだ worktree を消すと、タブの選んだ worktree を解除する", async () => {
  window.sessionStorage.setItem("sukuna:worktree:p", "w");
  const { controller, api, selection, select } = await mount("conversation");
  api.remove.mockResolvedValueOnce({
    removedBranch: false,
    keptBranch: null,
    movedConversationIds: [],
  });
  await select("w");
  await act(() => controller.run("item.delete"));
  act(() => {
    controller.answer(new KeyboardEvent("keydown", { key: "y" }));
  });
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));

  expect({ selection: selection.read("p"), message: controller.snapshot().notice }).toEqual({
    selection: null,
    message: null,
  });
});

it("会話の一覧から作業場所を切り替えると印を移し、失敗時はその印を保つ", async () => {
  const { controller, api, select } = await mount("conversation");
  await select("w");
  await act(async () => controller.open());
  await waitFor(() =>
    expect(controller.windowLines("right").find((line) => line.mark === "●")?.id).toBe("w"),
  );
  expect(api.switch).toHaveBeenCalledExactlyOnceWith("c", "w");
  expect(controller.snapshot().notice).toBeNull();

  api.switch.mockRejectedValueOnce(new Error("AI が動いているあいだは切り替えられません"));
  await select("main");
  await act(async () => controller.open());
  await waitFor(() =>
    expect(controller.snapshot().notice).toEqual({
      kind: "error",
      message: "AI が動いているあいだは切り替えられません",
    }),
  );
  expect(controller.windowLines("right").find((line) => line.mark === "●")?.id).toBe("w");
});

it("issue の一覧の Enter は切り替えず案内し、プロジェクトの Enter はタブだけを変更する", async () => {
  const issue = await mount("issue");
  await issue.select("w");
  await act(async () => issue.controller.open());
  await waitFor(() =>
    expect(issue.controller.snapshot().notice?.message).toBe(
      "issue の作業場所は自動フローが決めます",
    ),
  );
  expect(issue.api.switch).not.toHaveBeenCalled();
  cleanup();
  const project = await mount("project");
  await project.select("w");
  await act(async () => project.controller.open());
  await waitFor(() => expect(project.selection.read("p")).toBe("w"));
  expect(project.api.switch).not.toHaveBeenCalled();
});

it("作成で失敗した名前を保ち、成功時は追加した行を選択する", async () => {
  const { controller, api, select } = await mount("project", [main]);
  await select("main");
  act(() => {
    controller.update({ number: "1" });
    controller.open();
  });
  await waitFor(() => expect(controller.snapshot().prompt?.label).toBe("worktree の名前"));
  act(() => controller.replacePromptText("try-2"));
  api.create.mockRejectedValueOnce(new Error("同じ名前があります"));
  await act(() => controller.submitPrompt("try-2"));
  expect(controller.snapshot().notice?.message).toBe("同じ名前があります");
  expect(controller.promptText()).toBe("try-2");
  act(() => controller.clearMessage(new KeyboardEvent("keydown", { key: "Enter" })));
  await act(() => controller.submitPrompt("try-2"));
  await waitFor(() => expect(controller.currentLine("right")?.id).toBe("w"));
  expect(controller.snapshot().notice).toBeNull();
});

it("一覧の更新に失敗しても、確定した切り替え先に印を移す", async () => {
  const current: WorktreeItem["conversations"] = [{ id: "c", title: "会話", runState: "idle" }];
  const { api, controller, select } = await mount("conversation", [
    { ...main, conversations: current },
    next,
  ]);
  api.list.mockRejectedValueOnce(new Error("一覧を一時的に取得できません"));
  await select("w");
  await act(async () => controller.open());
  await waitFor(() =>
    expect(controller.windowLines("right")).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: "一覧を一時的に取得できません" })]),
    ),
  );
  expect(controller.windowLines("right").find((line) => line.mark === "●")?.id).toBe("w");
});

it("プロジェクトの画面から開き、選んだ worktree が取り直した一覧に無いと、main に印を付けてタブの選んだ worktree も解除する", async () => {
  window.sessionStorage.setItem("sukuna:worktree:p", "gone");
  const { controller, selection } = await mount("project", [main, next], "gone");

  expect({
    mark: controller.windowLines("right").find((line) => line.mark === "●")?.id,
    selection: selection.read("p"),
  }).toEqual({ mark: "main", selection: null });
});

it.each([
  { refetched: [main, other], expected: { mark: "w2", selection: "w2" } },
  { refetched: [main], expected: { mark: "main", selection: null } },
])(
  "プロジェクトの画面で一覧を取り直す間に別の worktree を選ぶと、取り終えた一覧にその worktree が無いときだけ解除する (印 $expected.mark)",
  async ({ refetched, expected }) => {
    window.sessionStorage.setItem("sukuna:worktree:p", "w");
    const { controller, api, selection, select } = await mount("project", [main, next, other], "w");
    let finish = (_items: WorktreeItem[]) => {};
    api.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "一覧を取り直す" }));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    await select("w2");
    await act(async () => controller.open());
    await waitFor(() => expect(selection.read("p")).toBe("w2"));

    await act(async () => finish(refetched));
    await waitFor(() =>
      expect(controller.windowLines("right").some((line) => line.id === "w")).toBe(false),
    );

    expect({
      mark: controller.windowLines("right").find((line) => line.mark === "●")?.id,
      selection: selection.read("p"),
    }).toEqual(expected);
  },
);

it("プロジェクトの画面で一覧の取得の途中に worktree を作って選ぶと、その取得が作る前の一覧で終わっても、作った worktree を選んだまま残す", async () => {
  const { controller, api, selection, select } = await mount("project", [main]);
  let finish = (_items: WorktreeItem[]) => {};
  api.list.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "一覧を取り直す" }));
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  await select("main");
  act(() => {
    controller.update({ number: "1" });
    controller.open();
  });
  await waitFor(() => expect(controller.snapshot().prompt?.label).toBe("worktree の名前"));
  act(() => controller.replacePromptText("try-2"));
  await act(() => controller.submitPrompt("try-2"));
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(3));
  await select("w");
  await act(async () => controller.open());
  await waitFor(() =>
    expect(controller.windowLines("right").find((line) => line.mark === "●")?.id).toBe("w"),
  );

  await act(async () => finish([main]));
  api.list.mockResolvedValueOnce([main, { ...next, name: "try-2" }, other]);
  fireEvent.click(screen.getByRole("button", { name: "一覧を取り直す" }));
  await waitFor(() =>
    expect(controller.windowLines("right").some((line) => line.id === "w2")).toBe(true),
  );

  expect({
    mark: controller.windowLines("right").find((line) => line.mark === "●")?.id,
    selection: selection.read("p"),
  }).toEqual({ mark: "w", selection: "w" });
});
