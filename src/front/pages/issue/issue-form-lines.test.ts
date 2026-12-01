import { describe, expect, it } from "vite-plus/test";
import { issueFieldInput } from "./issue-form-lines";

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
