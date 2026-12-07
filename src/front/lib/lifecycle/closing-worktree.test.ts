import { expect, it } from "vite-plus/test";
import type { ClosedWorktree, ClosingWorktreePlan } from "../../../shared/lifecycle";
import { closedMessage, closingWorktreeLine } from "./closing-worktree";

const plan = (overrides: Partial<ClosingWorktreePlan>): ClosingWorktreePlan => ({
  name: "chat-20261206-2229",
  branch: "chat-20261206-2229",
  plan: "remove",
  reason: null,
  count: 0,
  sample: [],
  terminals: 0,
  ...overrides,
});

it.each<{ label: string; worktree: ClosingWorktreePlan | null; line: string | null }>([
  {
    label: "HEAD がブランチに無いまま消す",
    worktree: plan({ branch: null }),
    line: "閉じると、worktree chat-20261206-2229 を消します。",
  },
  {
    label: "開いているターミナルがあるまま消す",
    worktree: plan({ terminals: 1 }),
    line: "閉じると、worktree chat-20261206-2229 を消します。ブランチ chat-20261206-2229 は残ります。開いているターミナルは終わります。",
  },
  {
    label: "ほかの会話が使う",
    worktree: plan({ plan: "shared" }),
    line: "worktree chat-20261206-2229 は、ほかの会話が使っているので残ります。",
  },
  {
    label: "未コミットの変更が 1 件ある",
    worktree: plan({ plan: "blocked", reason: "uncommitted", count: 1, sample: ["src/a.ts"] }),
    line: "未コミットの変更 (src/a.ts) があるので、worktree chat-20261206-2229 は残ります。",
  },
  {
    label: "未コミットの変更が 3 件ある",
    worktree: plan({
      plan: "blocked",
      reason: "uncommitted",
      count: 3,
      sample: ["src/a.ts", "src/b.ts", "README.md"],
    }),
    line: "未コミットの変更 (src/a.ts ほか 2 件) があるので、worktree chat-20261206-2229 は残ります。",
  },
  {
    label: "未 push のコミットがある",
    worktree: plan({ plan: "blocked", reason: "unpushed" }),
    line: "未 push のコミットがあるので、worktree chat-20261206-2229 は残ります。",
  },
  {
    label: "ロックされている",
    worktree: plan({ plan: "blocked", reason: "locked" }),
    line: "worktree chat-20261206-2229 はロックされているので残ります。",
  },
  {
    label: "裏の作業が動いている",
    worktree: plan({ plan: "blocked", reason: "background" }),
    line: "裏の作業が動いているので、worktree chat-20261206-2229 は残ります。",
  },
  {
    label: "消せるかを判定できない",
    worktree: plan({ plan: "unknown" }),
    line: "worktree chat-20261206-2229 を消せるかは、閉じるときに確かめます。",
  },
])("締めくくりの確認の worktree の行は、$label とき「$line」になる", ({ worktree, line }) => {
  expect(closingWorktreeLine(worktree)).toBe(line);
});

const closed = (result: ClosedWorktree["result"], message: string | null = null) => ({
  name: "chat-20261206-2229",
  result,
  message,
});

it.each<{ label: string; worktree: ClosedWorktree | null; message: string }>([
  {
    label: "worktree を消した",
    worktree: closed("removed"),
    message:
      "会話: 在庫の設計 を閉じ、worktree chat-20261206-2229 を消しました。Space b の一覧から開き直せます",
  },
  {
    label: "worktree を残した",
    worktree: closed("blocked", "未 push のコミットがあるため消していません"),
    message:
      "会話: 在庫の設計 を閉じました。worktree chat-20261206-2229 は残しました: 未 push のコミットがあるため消していません",
  },
  {
    label: "消せるか確かめられなかった",
    worktree: closed("unknown"),
    message:
      "会話: 在庫の設計 を閉じました。worktree chat-20261206-2229 を消せるか確かめられなかったので残しました",
  },
  {
    label: "ほかの会話が使う worktree を残した",
    worktree: closed("shared"),
    message: "会話: 在庫の設計 を閉じました。Space b の一覧から開き直せます",
  },
])("会話を閉じたあとのメッセージは、$label とき「$message」になる", ({ worktree, message }) => {
  expect(closedMessage("在庫の設計", worktree)).toBe(message);
});
