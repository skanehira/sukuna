import { z } from "zod";
import { taskOpSchema } from "../../../../shared/progress/schema";
import { replayTimeline } from "../../../../shared/progress/timeline-replay";
import { formatTimelinePlan } from "../../../../shared/progress/timeline-format";
import type { ConversationStore } from "../domain/conversation-store";
import { timelineTaskGuidance } from "../domain/timeline-instructions";
import type { AppToolRegistry } from "../usecase/app-tool-registry";

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const field = (kib: number) =>
  z.string().refine((value) => bytes(value) <= kib * 1024, {
    error: `${kib} KiB 以内で指定してください。`,
  });
const requiredOperationFields = taskOpSchema.extend({
  id: field(1),
  parent: field(1).optional(),
  title: field(1).optional(),
  description: field(16).optional(),
  note: field(16).optional(),
  done: z.tuple([z.number(), z.number()]).optional(),
});
const writeInput = { ops: z.array(requiredOperationFields).min(1).max(100) };
const writeSchema = z.strictObject(writeInput);
const readSchema = z.strictObject({});
export const timelineToolNames = ["timeline_tasks", "timeline_read"] as const;
export const isTimelineTool = (name: string) => timelineToolNames.some((value) => name === value);
const accepted = (text: string) => ({ text, isError: false });
const rejected = (text: string) => ({ text, isError: true });

export function registerTimelineTools(registry: AppToolRegistry, store: ConversationStore): void {
  registry.register({
    name: "timeline_tasks",
    description: `この会話の計画にタスクを足す (add)、変更する (update)、消す (remove)。\n${timelineTaskGuidance}`,
    input: writeInput,
    alwaysLoad: true,
    autoAllow: true,
    async handler(value) {
      if (bytes(JSON.stringify(value) ?? "") > 128 * 1024)
        return rejected("計画の操作は全体で 128 KiB 以内で指定してください。");
      const parsed = writeSchema.safeParse(value);
      if (!parsed.success)
        return rejected(parsed.error.issues.map((issue) => issue.message).join("\n"));
      return accepted("計画の操作を受け付けました");
    },
  });
  registry.register({
    name: "timeline_read",
    description: "この会話に保存した計画の木と進み具合を読む。",
    input: {},
    alwaysLoad: true,
    autoAllow: true,
    async handler(value, context) {
      if (!readSchema.safeParse(value).success)
        return rejected("空のオブジェクトを指定してください。");
      try {
        const journal = store.readTimelineSnapshot((reader) =>
          reader.timelinePlan(context.conversationId),
        );
        return accepted(formatTimelinePlan(replayTimeline({ journal }), 16 * 1024));
      } catch {
        return rejected("タイムラインを読み込めませんでした。");
      }
    },
  });
}
