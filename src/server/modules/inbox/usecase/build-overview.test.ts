import { err } from "neverthrow";
import { describe, expect, it } from "vite-plus/test";
import type { InboxDependencies, InboxIssue, InboxProject } from "../domain/ports";
import { buildOverview } from "./build-overview";

const deps: InboxDependencies = {
  repository: { load: () => err({ code: "internal", message: "使わない" }) },
  resetTime: () => "12:34",
};
function issue(
  number: number,
  state: InboxIssue["state"],
  keptWorktreeIds: string[],
  closedAt: number | null = null,
): InboxIssue {
  return {
    id: `i${number}`,
    projectId: "p",
    number,
    title: `項目 ${number}`,
    state,
    stopReason: null,
    parentId: null,
    priority: null,
    createdAt: 10,
    closedAt,
    events: keptWorktreeIds.map((worktreeId, index) => ({
      seq: index + 1,
      type: "worktree_kept",
      payload: { worktreeId },
      createdAt: 0,
    })),
  };
}
function row(number: number, status: string, keptWorktree: { id: string; path: string } | null) {
  return {
    key: `issue:i${number}`,
    id: `i${number}`,
    number,
    title: `項目 ${number}`,
    status,
    lastActivityAt: 10,
    unread: false,
    activity: null,
    keptWorktree,
  };
}

describe("プロジェクトの画面の組み立て", () => {
  it("完了と取り下げの行は、状況に出す残した worktree の id とパスを持ち、ほかの状態の行は持たない", () => {
    const project: InboxProject = {
      id: "p",
      name: "shop-api",
      flowPaused: false,
      autoStages: [],
      conversations: [],
      issues: [
        issue(1, "done", ["w1"], 2),
        issue(2, "withdrawn", []),
        issue(3, "done", ["w2", "w3"], 1),
        issue(4, "draft", ["w4"]),
        issue(5, "withdrawn", ["w5"], 3),
      ],
      dependencies: [],
      worktrees: [
        { id: "w1", path: "/p/w1", removedAt: null },
        { id: "w2", path: "/p/w2", removedAt: null },
        { id: "w3", path: "/p/w3", removedAt: 5 },
        { id: "w4", path: "/p/w4", removedAt: null },
        { id: "w5", path: "/p/w5", removedAt: null },
      ],
    };

    expect(buildOverview(project, deps, false, false).issueSections).toEqual([
      { state: "draft", total: 1, rows: [row(4, "—", null)] },
      {
        state: "done",
        total: 2,
        rows: [
          row(1, "worktree を残しました: /p/w1", { id: "w1", path: "/p/w1" }),
          row(3, "worktree を残しました: /p/w2", { id: "w2", path: "/p/w2" }),
        ],
      },
      {
        state: "withdrawn",
        total: 2,
        rows: [
          row(5, "worktree を残しました: /p/w5", { id: "w5", path: "/p/w5" }),
          row(2, "—", null),
        ],
      },
    ]);
  });
});
