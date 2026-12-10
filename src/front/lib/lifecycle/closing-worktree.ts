import type { ClosedWorktree } from "../../../shared/lifecycle";

export function closedMessage(title: string, worktree: ClosedWorktree | null): string {
  const closed = `会話: ${title} を閉じました。`;
  switch (worktree?.result) {
    case "removed": {
      const kept = worktree.keptBranch
        ? `ブランチ ${worktree.keptBranch.name} は残しました: ${worktree.keptBranch.message}。`
        : "";
      return `会話: ${title} を閉じ、worktree ${worktree.name} を消しました。${kept}Space b の一覧から開き直せます`;
    }
    case "blocked":
      return `${closed}worktree ${worktree.name} は残しました: ${worktree.message}`;
    case "unknown":
      return `${closed}worktree ${worktree.name} を消せるか確かめられなかったので残しました`;
    default:
      return `${closed}Space b の一覧から開き直せます`;
  }
}
