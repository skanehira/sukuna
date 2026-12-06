import { describe, expect, it } from "vite-plus/test";
import { issueFieldInput, issueFormLines } from "./issue-form-lines";
import { issueView } from "./issue.test-support";

describe("親と依存の欄の読み方", () => {
  it.each(["40", "#40", "４０", "＃４０"])("親に「%s」と書くと 40 と読む", (text) => {
    expect(issueFieldInput("parentNumber", text)).toEqual({ parentNumber: 40 });
  });

  it.each([
    { field: "parentNumber", text: "", value: { parentNumber: null } },
    { field: "dependsOn", text: "　 ", value: { dependsOn: [] } },
  ] as const)("$field を空か空白だけにすると無しと読む", ({ field, text, value }) => {
    expect(issueFieldInput(field, text)).toEqual(value);
  });

  it.each(["41 43", "#41　#43", "41、43", "41,43"])(
    "依存に「%s」と書くと 41 と 43 と読む",
    (text) => {
      expect(issueFieldInput("dependsOn", text)).toEqual({ dependsOn: [41, 43] });
    },
  );

  it.each([
    { field: "parentNumber", text: "abc", message: "親は issue の番号で書いてください" },
    { field: "parentNumber", text: "4.5", message: "親は issue の番号で書いてください" },
    { field: "parentNumber", text: "0", message: "親は issue の番号で書いてください" },
    { field: "parentNumber", text: "41 43", message: "親は issue の番号で書いてください" },
    { field: "dependsOn", text: "abc", message: "依存は issue の番号で書いてください" },
  ] as const)("$field に「$text」と書くと読まずに $message", ({ field, text, message }) => {
    expect(() => issueFieldInput(field, text)).toThrow(new Error(message));
  });
});

describe("（US-004）本文の行", () => {
  const body = "## 背景\n- 在庫を `確保` する\n\n| 案 | 期限 |\n| --- | --- |";
  const pair = (value: string) => ({
    id: "body",
    kind: "pair",
    colDef: "issue-fields",
    cols: ["本文", value],
    text: `本文  ${value}`,
  });
  const block = (text: string, id: string) => ({ kind: "text", text, markdown: true, id });

  it("下書きでは、値の桁を空けた項目の行の下に本文を段落のかたまりで出し、どの行でも本文の入力欄を開ける", () => {
    const open = () => {};
    const lines = issueFormLines(
      "reservation-api",
      issueView({ state: "draft", body }),
      true,
      open,
    );
    const edit = { editLabel: "本文", open };

    expect(lines.slice(2, 8)).toEqual([
      { ...pair(""), ...edit },
      { ...block("## 背景", "body:0"), ...edit },
      { ...block("- 在庫を `確保` する", "body:0"), ...edit },
      { ...block("| 案 | 期限 |", "body:1"), ...edit },
      { ...block("| --- | --- |", "body:1"), ...edit },
      expect.objectContaining({ kind: "field", id: "parentNumber" }),
    ]);
  });

  it("確定した issue では、注記を項目の行の値の桁に出し、かたまりには入れず、入力欄を開く処理を付けない", () => {
    const lines = issueFormLines("reservation-api", issueView({ state: "triage", body }), true);

    expect(lines.slice(2, 8)).toEqual([
      pair("(会話で AI に頼んで直します)"),
      block("## 背景", "body:0"),
      block("- 在庫を `確保` する", "body:0"),
      block("| 案 | 期限 |", "body:1"),
      block("| --- | --- |", "body:1"),
      expect.objectContaining({ kind: "field", id: "parentNumber" }),
    ]);
  });

  it("本文が空なら、項目の行だけを出す", () => {
    const lines = issueFormLines("reservation-api", issueView({ state: "draft", body: "" }), true);

    expect(lines.slice(2, 4)).toEqual([
      pair(""),
      expect.objectContaining({ kind: "field", id: "parentNumber" }),
    ]);
  });
});
