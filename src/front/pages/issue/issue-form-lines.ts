import { issueNumberSchema, type IssueInput, type IssueView } from "../../../shared/issue/schema";
import type { ColumnDef, FieldDef, LineInfo } from "../../buffer/line";
import { halfWidthDigits } from "../../items/field-value";
import { paragraphParts } from "../../items/markdown-paragraphs";

export const issueFormTitle = "issue の作成・編集";
export const issueFields = {
  title: "題名",
  body: "本文",
  parentNumber: "親",
  dependsOn: "依存",
  priority: "優先度",
  confirmBeforeMerge: "merge 前の確認",
};
export type IssueField = keyof typeof issueFields;
export const issueFormColumns: ColumnDef[] = [{ name: "issue-fields", widths: [10, 0] }];

export const priorityLabels = { high: "高", medium: "中", low: "低" };

export function isClosedIssue(issue: IssueView | null): boolean {
  return issue?.state === "done" || issue?.state === "withdrawn";
}

export function mayEditIssueField(issue: IssueView | null, field: IssueField): boolean {
  return (
    !isClosedIssue(issue) &&
    (issue === null || issue.state === "draft" || (field !== "title" && field !== "body"))
  );
}

export function issueFieldValue(
  field: IssueField,
  issue: IssueView | null,
  confirmDefault: boolean,
): string {
  switch (field) {
    case "title":
      return issue?.title ?? "";
    case "body":
      return issue?.body ?? "";
    case "parentNumber":
      return issue?.parent ? `#${issue.parent.number}` : "";
    case "dependsOn":
      return issue?.dependsOn.map(({ number }) => `#${number}`).join(" ") ?? "";
    case "priority":
      return issue?.priority ?? "";
    case "confirmBeforeMerge":
      return String(issue?.confirmBeforeMerge ?? confirmDefault);
  }
}

function normalizeNumbers(text: string): string {
  return halfWidthDigits(text)
    .replace(/＃/g, "#")
    .replace(/\u3000/g, " ")
    .trim();
}

function issueNumber(value: string) {
  if (!/^#?\d+$/.test(value)) return null;
  const result = issueNumberSchema.safeParse(Number(value.replace(/^#/, "")));
  return result.success ? result.data : null;
}

export function issueFieldInput(field: IssueField, raw: string): IssueInput {
  switch (field) {
    case "title": {
      const value = raw.trim();
      if (/[\r\n]/.test(value)) throw new Error("題名は 1 行で書いてください");
      return { title: value };
    }
    case "body":
      return { body: raw.trim() };
    case "parentNumber": {
      const value = normalizeNumbers(raw);
      const number = issueNumber(value);
      if (value && number === null) throw new Error("親は issue の番号で書いてください");
      return { parentNumber: number };
    }
    case "dependsOn": {
      const value = normalizeNumbers(raw);
      const numbers = value ? value.split(/[\s、,]+/).map(issueNumber) : [];
      if (numbers.includes(null)) throw new Error("依存は issue の番号で書いてください");
      return { dependsOn: numbers.filter((number) => number !== null) };
    }
    case "priority":
      return { priority: raw === "" ? null : (raw as keyof typeof priorityLabels) };
    case "confirmBeforeMerge":
      return { confirmBeforeMerge: raw === "true" };
  }
}

export function issuePair(id: string, label: string, value: string): LineInfo {
  const cols = [label, value];
  return { id, kind: "pair", colDef: "issue-fields", cols, text: cols.join("  ") };
}

function issueMenu(name: string, text: string, description?: string): LineInfo {
  return {
    kind: "menu",
    id: name,
    action: name,
    text: [text, description].filter(Boolean).join("  "),
    cols: [text, description ?? ""],
  };
}

const choices = (entries: [string, string][]) =>
  entries.map(([value, label]) => ({ value, label }));
const LOCKED_NOTE = "(会話で AI に頼んで直します)";

function issueField(
  field: Exclude<IssueField, "body">,
  issue: IssueView | null,
  confirmDefault: boolean,
): LineInfo {
  const editable = mayEditIssueField(issue, field);
  const value = issueFieldValue(field, issue, confirmDefault);
  const draft = issue === null || issue.state === "draft";
  const definition: FieldDef =
    field === "priority"
      ? {
          name: field,
          label: issueFields[field],
          type: "choice",
          value,
          options: choices([
            ["high", "高"],
            ["medium", "中"],
            ["low", "低"],
            ...(draft ? ([["", "なし"]] as [string, string][]) : []),
          ]),
          emptyLabel: "なし",
          editable,
        }
      : field === "confirmBeforeMerge"
        ? {
            name: field,
            label: issueFields[field],
            type: "choice",
            value,
            options: choices([
              ["true", "する"],
              ["false", "しない"],
            ]),
            editable,
          }
        : {
            name: field,
            label: issueFields[field],
            type: "text",
            value,
            allowEmpty: true,
            editable,
            ...(field === "title" && !editable && !isClosedIssue(issue)
              ? { note: LOCKED_NOTE }
              : {}),
          };
  return {
    kind: "field",
    id: field,
    colDef: "issue-fields",
    text: issueFields[field],
    field: definition,
  };
}

function bodyLines(issue: IssueView | null, open: (() => void) | undefined): LineInfo[] {
  const locked = issue !== null && issue.state !== "draft" && !isClosedIssue(issue);
  const edit = open ? { editLabel: issueFields.body, open } : {};
  return [
    { ...issuePair("body", issueFields.body, locked ? LOCKED_NOTE : ""), ...edit },
    ...paragraphParts(issue?.body ?? "", issue?.id ?? "draft").flatMap(({ lines, meta }, block) =>
      lines.map((text): LineInfo => ({
        kind: "text",
        text,
        markdown: true,
        id: `body:${block}`,
        ...meta,
        ...edit,
      })),
    ),
  ];
}

export function issueFormLines(
  project: string,
  issue: IssueView | null,
  confirmDefault: boolean,
  openBody?: () => void,
): LineInfo[] {
  const closed = isClosedIssue(issue);
  const projectField: FieldDef = {
    name: "project",
    label: "プロジェクト",
    type: "text",
    value: project,
    editable: false,
  };
  return [
    {
      kind: "field",
      id: "project",
      colDef: "issue-fields",
      text: projectField.label,
      field: projectField,
    },
    issueField("title", issue, confirmDefault),
    ...bodyLines(issue, mayEditIssueField(issue, "body") ? openBody : undefined),
    issueField("parentNumber", issue, confirmDefault),
    issueField("dependsOn", issue, confirmDefault),
    issueField("priority", issue, confirmDefault),
    issueField("confirmBeforeMerge", issue, confirmDefault),
    ...(closed
      ? [{ kind: "note" as const, text: "閉じた issue は直せません。再開してから直します。" }]
      : []),
    { kind: "heading", text: "操作" },
    ...(issue === null || issue.state === "draft"
      ? [
          { ...issueMenu("issue.confirm", "確定する", "AI が精査を始める"), main: true },
          issueMenu("issue.save-draft", "下書きとして保存する"),
        ]
      : [issueMenu("back", "戻る")]),
  ];
}
