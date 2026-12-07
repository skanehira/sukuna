import { expect, test } from "vite-plus/test";
import { fileRange } from "./scope";

test.each([
  ["/conversations/c1", { kind: "conversation", id: "c1" }],
  ["/conversations/c1/file?path=a.ts&line=1", { kind: "conversation", id: "c1" }],
  ["/projects/p1/file?path=a.ts&line=1", { kind: "project", id: "p1" }],
  ["/projects/p1/grep?q=a", { kind: "project", id: "p1" }],
  ["/projects/p1/files?q=a", { kind: "project", id: "p1" }],
  ["/projects/p1/issue-new", null],
  ["/issues/i1", null],
])("画面 %s のファイルの範囲は %j", (url, range) => {
  expect(fileRange(url)).toEqual(range);
});
