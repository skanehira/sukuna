import type { ClosedWorktree, ClosingWorktreePlan } from "../../../shared/lifecycle";

export function closingWorktreeLine(worktree: ClosingWorktreePlan | null): string | null {
  if (!worktree) return null;
  const { name } = worktree;
  switch (worktree.plan) {
    case "remove":
      return (
        `閉じると、worktree ${name} を消します。` +
        (worktree.branch === null ? "" : `ブランチ ${worktree.branch} は残ります。`) +
        (worktree.terminals > 0 ? "開いているターミナルは終わります。" : "")
      );
    case "shared":
      return `worktree ${name} は、ほかの会話が使っているので残ります。`;
    case "unknown":
      return `worktree ${name} を消せるかは、閉じるときに確かめます。`;
    case "blocked":
      return blockedLine(worktree);
  }
}

function blockedLine({ name, reason, count, sample }: ClosingWorktreePlan): string {
  switch (reason) {
    case "uncommitted":
      return `未コミットの変更 (${sample[0]}${count > 1 ? ` ほか ${count - 1} 件` : ""}) があるので、worktree ${name} は残ります。`;
    case "unpushed":
      return `未 push のコミットがあるので、worktree ${name} は残ります。`;
    case "locked":
      return `worktree ${name} はロックされているので残ります。`;
    default:
      return `裏の作業が動いているので、worktree ${name} は残ります。`;
  }
}

export function closedMessage(title: string, worktree: ClosedWorktree | null): string {
  const closed = `会話: ${title} を閉じました。`;
  switch (worktree?.result) {
    case "removed":
      return `会話: ${title} を閉じ、worktree ${worktree.name} を消しました。Space b の一覧から開き直せます`;
    case "blocked":
      return `${closed}worktree ${worktree.name} は残しました: ${worktree.message}`;
    case "unknown":
      return `${closed}worktree ${worktree.name} を消せるか確かめられなかったので残しました`;
    default:
      return `${closed}Space b の一覧から開き直せます`;
  }
}
