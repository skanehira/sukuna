import { foldedDiff, type DiffKeys } from "../../buffer/hints";
import {
  designCarryRefusal,
  designPathList,
  type DesignResponse,
} from "../../../shared/api/design";
import type { IssueStopReason } from "../../../shared/issue/state";
import type { LineInfo } from "../../buffer/line";
import { paragraphParts } from "../../items/markdown-paragraphs";

export const designViewName = "issue-design";
const noChanges = "設計書の変更はありません。承認すると、何も反映せずに実装待ちになります";
const beforeApproval = "設計を承認して、実装へ進めますか?";
const noDesign = "設計はまだありません。設計の AI が作ると、ここに出ます";

export function approvalConfirmation(count: number): string {
  return count === 0
    ? beforeApproval
    : `${beforeApproval} 送っていない指示が ${count} 件あります。承認しても送られずに残ります`;
}

const stoppedWhileResolving: Partial<Record<IssueStopReason, string>> = {
  question:
    "承認済み。既定ブランチとの衝突について、AI が判断を求めています。設計の会話で答えると続きます",
  usage_limit: "承認済み。利用枠が戻ると、AI が衝突の解消を続けます",
  dependency_withdrawn: "承認済み。依存先が取り下げられたため、衝突の解消を止めています",
};
const stoppedResolvingFailed =
  "承認済み。既定ブランチとの衝突を解く途中で、AI が止まりました。設計の会話で再開するか指示を送ると続きます";

function notice(
  { state, status, reflection, conflict }: DesignResponse,
  stopReason: IssueStopReason | null,
): string | undefined {
  const { failure, prUrl, reflectedCommit } = reflection;
  if (status === "none") return noDesign;
  if (status === "resolving_conflict") {
    if (state === "stopped")
      return (stopReason && stoppedWhileResolving[stopReason]) ?? stoppedResolvingFailed;
    return `承認済み。既定ブランチの変更とぶつかったため (${designPathList(conflict?.paths ?? [])})、AI が既定ブランチを取り込んで衝突を解いています`;
  }
  if (status === "reflecting") return "設計書を既定ブランチへ反映しています";
  if (status === "merging_pr")
    return `承認済み。設計書の PR ${prUrl} の CI を待って、AI が merge します`;
  if (status === "merge_failed")
    return `設計書の PR ${prUrl} を merge できませんでした${failure ? `: ${failure}` : ""}。設計の会話で指示を送ると、AI が merge を続けます`;
  if (status === "approved") {
    if (!reflectedCommit) return "承認済み (設計書の変更はありません)";
    if (reflection.carried)
      return `承認済み (AI が既定ブランチとの衝突を解いて反映したコミット ${reflectedCommit.slice(0, 7)})`;
    return `承認済み (${prUrl ? `PR ${prUrl} で` : ""}反映したコミット ${reflectedCommit.slice(0, 7)})`;
  }
  if (failure) return `反映できませんでした: ${failure}`;
  if (status === "reviewing" && conflict?.carried === false && conflict.reason)
    return `AI が既定ブランチとの衝突を解きました。${designCarryRefusal(conflict.reason, conflict.changedPaths)}、読み直して承認してください`;
  if (status === "designing") return "設計を直しています";
}

function changeLines(
  design: DesignResponse,
  expanded: ReadonlySet<string>,
  toggle?: (path: string) => void,
  keys?: DiffKeys,
): LineInfo[] {
  if (design.diffError) return [{ kind: "note", text: design.diffError }];
  if (!design.files.length) return [{ kind: "note", text: noChanges }];
  return design.files.flatMap(({ path, binary, hunks }): LineInfo[] => {
    const heading: LineInfo = {
      kind: "heading",
      text: `設計書の差分  ${path.replace(/\r?\n/g, "\\n")}`,
      id: `design-file:${path}`,
      designDiff: { path },
    };
    if (binary) return [heading, { kind: "note", text: "バイナリのため差分を出しません" }];
    const rows = hunks.flatMap(({ newStart, lines }) => {
      let newLine = Math.max(1, newStart);
      return lines.map(({ kind, oldNo, newNo, text }): LineInfo => {
        const position = newNo ?? newLine;
        if (newNo !== null) newLine = newNo + 1;
        const row =
          newNo === null && oldNo !== null
            ? { side: "old" as const, line: oldNo }
            : { side: "new" as const, line: position };
        return {
          kind: kind === "ctx" ? "code" : kind,
          text,
          id: JSON.stringify(["design-line", path, row.side, row.line]),
          lineNumber: newNo ?? oldNo ?? undefined,
          designDiff: { path, newNo: position, row },
        };
      });
    });
    if (rows.length <= 25 || expanded.has(path)) return [heading, ...rows];
    return [
      heading,
      ...rows.slice(0, 10),
      {
        kind: "note",
        text: foldedDiff(rows.length - 10, keys),
        designDiff: { path },
        open: toggle && (() => toggle(path)),
      },
    ];
  });
}

export function designSubmission(design: DesignResponse) {
  return JSON.stringify([
    design.issueId,
    design.designConversationId,
    design.submittedAt,
    design.headCommit,
  ]);
}

export function designLines(
  design: DesignResponse,
  expanded: ReadonlySet<string> = new Set(),
  toggle?: (path: string) => void,
  stopReason: IssueStopReason | null = null,
  keys?: DiffKeys,
): LineInfo[] {
  const front = notice(design, stopReason);
  if (design.status === "none") return [{ kind: "note", text: noDesign }];
  const scope = designSubmission(design);
  const checks = design.checks.filter((text) => text.trim());
  const prose = (text: string, id: string): LineInfo => ({
    kind: "text",
    text,
    markdown: true,
    id,
  });
  return [
    ...(front ? [{ kind: "note" as const, text: front }] : []),
    { kind: "heading", text: "修正方針" },
    ...paragraphParts(design.policy ?? "", scope).flatMap(({ lines, meta }, block) =>
      lines.map((text) => ({ ...prose(text, `design-policy:${block}`), ...meta })),
    ),
    { kind: "heading", text: `AI が確かめたい点  ${checks.length} 件` },
    ...(checks.length
      ? checks.flatMap((check, point) =>
          check.split(/\r?\n/).map((text) => ({
            ...prose(text, "design-check:" + point),
            ...(/<details/i.test(check) ? { foldScope: scope + ":" + point } : {}),
          })),
        )
      : [{ kind: "note" as const, text: "ありません" }]),
    ...changeLines(design, expanded, toggle, keys),
    ...(design.status === "reviewing"
      ? [
          { kind: "heading" as const, text: "操作" },
          { kind: "menu" as const, text: "承認して実装へ進める", action: "design.approve" },
          { kind: "menu" as const, text: "指摘を書いて差し戻す", action: "design.reject" },
        ]
      : []),
  ];
}
