import { err, ok } from "neverthrow";
import { expect, it } from "vite-plus/test";
import type { TimelineFile } from "../../../../shared/progress/schema";
import type { ProgressDependencies } from "../domain/progress-port";
import { treeProgress } from "./conversation-progress";

const add = (id: string, parent: string | null, status: string, weight = 1) => ({
  op: "add",
  id,
  ...(parent === null ? {} : { parent }),
  title: id,
  status,
  weight,
});
const file = {
  version: 1,
  journal: [
    {
      at: 1,
      toolUseId: "t1",
      ops: [
        add("tree", null, "in_progress"),
        add("a", "tree", "completed", 3),
        add("b", "tree", "in_progress", 5),
      ],
    },
  ],
  reports: [],
} as unknown as TimelineFile;

it("木の割合は、会話のイベントを読まずに、タイムラインのファイルだけから求める", async () => {
  const deps: ProgressDependencies = {
    repository: {
      findConversation: () =>
        ok({
          id: "impl",
          kind: "impl",
          sessionId: "s",
          cwd: "/p",
          runState: "working",
          stage: null,
          stageChangedAt: null,
        }),
      findIssue: () => ok(null),
      listIssueConversations: () => ok([]),
      conversationEvents: () => err({ code: "internal", message: "読まない" }),
      issueEvents: () => ok([]),
    },
    timeline: { read: async () => ({ file, readError: null }) },
  };

  expect(await treeProgress("impl", deps)).toBe(37.5);
});
