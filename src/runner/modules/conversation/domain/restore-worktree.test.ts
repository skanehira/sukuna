import { expect, it } from "vite-plus/test";
import {
  existingWorktreeAction,
  restoreDecision,
  restoredBranchCandidate,
} from "./restore-worktree";

const project = "/repo";

it.each([
  ["印が無ければ何もしない", { cwd: project, worktreeId: null, removedWorktreeId: null }, "none"],
  [
    "印があり、worktree が空でプロジェクトのディレクトリにいれば作り直す",
    { cwd: project, worktreeId: null, removedWorktreeId: "w" },
    "restore",
  ],
  [
    "印があっても worktree を持っていれば印を消すだけにする",
    { cwd: project, worktreeId: "other", removedWorktreeId: "w" },
    "clear",
  ],
] as const)("%s", (_name, conversation, expected) => {
  expect(restoreDecision(conversation, project)).toBe(expected);
});

it.each([
  ["記録があり Git の一覧にもフォルダにもあれば、それを使う", true, true, true, "use"],
  ["記録があり Git の一覧にだけあれば作らない", true, true, false, "blocked"],
  ["記録がありフォルダにだけあれば作らない", true, false, true, "blocked"],
] as const)("%s", (_name, recorded, listed, present, expected) => {
  expect(existingWorktreeAction({ recorded, listed, present })).toBe(expected);
});

it("作り直すブランチの名前は、1 回目は worktree の名前、2 回目から -2、-3 を付ける", () => {
  expect([1, 2, 3].map((attempt) => restoredBranchCandidate("chat-1", attempt))).toEqual([
    "chat-1",
    "chat-1-2",
    "chat-1-3",
  ]);
});
