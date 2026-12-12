import { expect, it } from "vite-plus/test";
import type { ClosedWorktree } from "../../../shared/lifecycle";
import { closedMessage } from "./closing-worktree";

const closed = (
  result: ClosedWorktree["result"],
  message: string | null = null,
  keptBranch: ClosedWorktree["keptBranch"] = null,
) => ({
  name: "chat-20261206-2229",
  result,
  message,
  keptBranch,
});

it.each<{ label: string; worktree: ClosedWorktree | null; message: string }>([
  {
    label: "worktree を消した",
    worktree: closed("removed"),
    message:
      "会話: 在庫の設計 を閉じ、worktree chat-20261206-2229 を消しました。Space b の一覧から開き直せます",
  },
  {
    label: "worktree を消し、アプリが作ったブランチを残した",
    worktree: closed("removed", null, {
      name: "chat-20261206-2229",
      message: "未 push のコミットがあるため残しました",
    }),
    message:
      "会話: 在庫の設計 を閉じ、worktree chat-20261206-2229 を消しました。ブランチ chat-20261206-2229 は残しました: 未 push のコミットがあるため残しました。Space b の一覧から開き直せます",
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

it("会話を閉じた後の案内には今の一覧のキーを出し、割り当てがなければ案内を省く", () => {
  expect([closedMessage("在庫", null, ", B"), closedMessage("在庫", null, null)]).toEqual([
    "会話: 在庫 を閉じました。, B の一覧から開き直せます",
    "会話: 在庫 を閉じました。",
  ]);
});
