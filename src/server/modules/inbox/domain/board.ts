import type { CardSign, ColumnName, RowPlacement } from "../../../../shared/inbox/schema";
import type { IssueState } from "../../../../shared/issue/state";

export type CardPlacement = { column: ColumnName; sign: CardSign };

export function boardPlacement(
  kind: "conversation" | "issue",
  state: IssueState | null,
  placement: RowPlacement | null,
): CardPlacement | null {
  if (placement?.section === "decision" || placement?.section === "instruction")
    return { column: "urgent", sign: placement.section };
  if (placement?.section === "working") {
    const sign = placement.reason === "flow_waiting" ? "waiting" : "working";
    if (kind === "conversation") return { column: "chat", sign: "working" };
    if (state === "triage" || state === "design") return { column: "prepare", sign };
    if (state === "implementing") return { column: "implementing", sign };
    return null;
  }
  switch (kind === "issue" ? state : null) {
    case "ready":
      return { column: "waiting", sign: "waiting" };
    case "done":
      return { column: "done", sign: "done" };
    case "withdrawn":
      return { column: "done", sign: "withdrawn" };
    case "draft":
      return { column: "draft", sign: "draft" };
    default:
      return null;
  }
}

const stateNames: Partial<Record<string, string>> = {
  draft: "下書き",
  triage: "精査",
  design: "設計",
  design_review: "設計レビュー",
  ready: "実装待ち",
  implementing: "実装中",
  done: "完了",
  withdrawn: "取り下げ",
};

export function urgentStage(issue: { state: IssueState; activeState: string } | null): string {
  if (issue === null) return "会話";
  if (issue.state === "stopped") return `${stateNames[issue.activeState] ?? "停止中"}で停止`;
  return stateNames[issue.state] ?? issue.state;
}
