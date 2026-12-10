export type WorktreeConflict = {
  code: "conflict";
  message: string;
  details: {
    reason: "main" | "flow" | "running" | "locked" | "uncommitted" | "unpushed";
    count: number;
    sample: string[];
  };
};
export type WorktreeSafetyInput = {
  main: boolean;
  origin: "user" | "flow";
  issue: { number: number; state: string } | null;
  conversations: { title: string | null; runState: string }[];
  locked: string | null;
  uncommittedCount: number;
  uncommittedSample: string[];
  unpushedCount: number;
  head: string;
  mergedPrHeads: string[];
};

export function worktreeSafety(input: WorktreeSafetyInput): {
  allowed: boolean;
  unpushedCount: number;
  conflict: WorktreeConflict | null;
} {
  const unpushedCount =
    input.issue !== null && input.mergedPrHeads.includes(input.head) ? 0 : input.unpushedCount;
  const reject = (
    reason: WorktreeConflict["details"]["reason"],
    message: string,
    count = 0,
    sample: string[] = [],
  ) => ({
    allowed: false,
    unpushedCount,
    conflict: { code: "conflict" as const, message, details: { reason, count, sample } },
  });
  if (input.main) return reject("main", "プロジェクトのディレクトリは消せません");
  if (
    input.origin === "flow" &&
    input.issue !== null &&
    !["done", "withdrawn"].includes(input.issue.state)
  )
    return reject(
      "flow",
      `issue #${input.issue.number} の自動フローが使っています。issue が閉じると片付けられます`,
    );
  const running = input.conversations.find((conversation) =>
    ["working", "waiting_answer", "waiting_permission"].includes(conversation.runState),
  );
  if (running)
    return reject(
      "running",
      `会話: ${running.title ?? "無題"} の AI が動いています。止めてから消してください`,
    );
  if (input.locked !== null)
    return reject("locked", `この worktree はロックされています: ${input.locked}`);
  if (input.uncommittedCount > 0) {
    const rest = input.uncommittedCount > 1 ? ` ほか ${input.uncommittedCount - 1} 件` : "";
    return reject(
      "uncommitted",
      `未コミットの変更があるため消していません (${input.uncommittedSample[0]}${rest})`,
      input.uncommittedCount,
      input.uncommittedSample,
    );
  }
  if (unpushedCount > 0)
    return reject("unpushed", "未 push のコミットがあるため消していません", unpushedCount);
  return { allowed: true, unpushedCount, conflict: null };
}

export type BranchRemovalInput = {
  branchCreated: boolean;
  tip: string | null;
  openedElsewhere: boolean;
  unpushedCount: number;
  publishedTips: string[];
};
export type BranchRemovalDecision =
  | { action: "none" }
  | { action: "keep"; message: string }
  | { action: "delete"; tip: string };

export const BRANCH_CHANGED_MESSAGE = "確かめているあいだにブランチが変わったため残しました";
export const branchDeleteFailedMessage = (line: string) => `ブランチを消せませんでした: ${line}`;

export function branchRemoval(input: BranchRemovalInput): BranchRemovalDecision {
  if (!input.branchCreated || input.tip === null) return { action: "none" };
  if (input.openedElsewhere)
    return { action: "keep", message: "ほかの worktree で開いているため残しました" };
  if (input.unpushedCount > 0 && !input.publishedTips.includes(input.tip))
    return { action: "keep", message: "未 push のコミットがあるため残しました" };
  return { action: "delete", tip: input.tip };
}
