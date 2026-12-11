import { err, ok } from "neverthrow";
import { expect, it } from "vite-plus/test";
import type { TimelineEntry } from "../../../../shared/progress/schema";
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
const fileOf = (journal: { at: number; ops: object[] }[]) =>
  ({
    version: 1,
    journal: journal.map((entry, index) => ({ ...entry, toolUseId: `t${index}` })),
    reports: [],
  }) as { journal: TimelineEntry[] };
const file = fileOf([
  {
    at: 1,
    ops: [
      add("tree", null, "in_progress"),
      add("a", "tree", "completed", 3),
      add("b", "tree", "in_progress", 5),
    ],
  },
]);
const progressOf = (timeline: { journal: TimelineEntry[] }) =>
  treeProgress(["impl"], {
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
      readTimelineSnapshot: (read) =>
        ok(
          read({
            timeline: () => {
              throw new Error("読まない");
            },
            timelinePlans: () => new Map([["impl", timeline.journal]]),
          }),
        ),
    },
  } satisfies ProgressDependencies).get("impl");

it("木の割合は、会話の全イベントを取得せず、計画の記録から求める", () => {
  expect(progressOf(file)).toEqual({ progress: 37.5, task: "b", startedAt: 1 });
});

it("（US-078）進行中の末端のタスクが 2 件あれば、木の中を深さ優先にたどって最初のものの題名を返す", () => {
  const timeline = fileOf([
    {
      at: 5,
      ops: [
        add("tree", null, "pending"),
        add("review", "tree", "pending"),
        add("fix", "tree", "in_progress"),
      ],
    },
    { at: 9, ops: [add("check", "review", "in_progress")] },
  ]);

  expect(progressOf(timeline)).toEqual({ progress: 0, task: "check", startedAt: 5 });
});

it("（US-078）選んだ木に進行中の末端が無ければ、ほかの木に進行中の末端があっても題名を返さない", () => {
  const timeline = fileOf([
    {
      at: 5,
      ops: [
        add("first", null, "pending"),
        add("done", "first", "completed"),
        add("next", "first", "pending"),
        add("second", null, "pending"),
        add("other", "second", "in_progress"),
      ],
    },
  ]);

  expect(progressOf(timeline)).toEqual({ progress: 50, task: null, startedAt: 5 });
});
