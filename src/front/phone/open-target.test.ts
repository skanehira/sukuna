import { expect, it } from "vite-plus/test";
import { openTarget } from "./open-target";

it.each([
  { kind: "conversation", reason: "thread", url: "/conversations/c1", sheet: "threads" },
  { kind: "conversation", reason: "working", url: "/conversations/c1?tail=1", sheet: null },
  { kind: "conversation", reason: "question", url: "/conversations/c1", sheet: null },
  { kind: "issue", reason: "design_review", url: "/issues/c1/design", sheet: null },
  { kind: "issue", reason: "merge_confirm", url: "/issues/c1/diff", sheet: null },
  { kind: "issue", reason: "thread", url: "/issues/c1/conversation", sheet: "threads" },
  { kind: "issue", reason: "working", url: "/issues/c1?tail=1", sheet: null },
  { kind: "issue", reason: "question", url: "/issues/c1", sheet: null },
] as const)("$kind の行 (理由 $reason) を押すと $url を開く", ({ kind, reason, url, sheet }) => {
  expect(openTarget({ kind, id: "c1", reason })).toEqual({ url, sheet });
});
