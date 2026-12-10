import { err, ok, type Result } from "neverthrow";
import {
  flowMetricsQuerySchema,
  type FlowMetricsResponse,
} from "../../../../shared/api/flow-metrics";
import { flowMetricsRows, reworkWindowDays, type FlowMetricsRecords } from "../domain/flow-metrics";

const day = 86_400_000;
const defaultDays = 30;
const maxDays = 366;

export type FlowMetricsDependencies = {
  now(): number;
  projectExists(id: string): boolean;
  read(range: { from: number; to: number; projectId: string | undefined }): FlowMetricsRecords;
};
export type FlowMetricsError = { code: "invalid_input" | "not_found"; message: string };

const invalid = (message: string) => err({ code: "invalid_input" as const, message });

export function getFlowMetrics(
  deps: FlowMetricsDependencies,
  query: Record<string, string>,
): Result<FlowMetricsResponse, FlowMetricsError> {
  const parsed = flowMetricsQuerySchema.safeParse(query);
  if (!parsed.success)
    return parsed.error.issues.some(({ path }) => path[0] === "group")
      ? invalid("group には version か commit を指定してください。")
      : invalid("from と to には Unix ミリ秒の整数を指定してください。");
  const now = deps.now();
  const to = parsed.data.to ?? now;
  const from = parsed.data.from ?? to - defaultDays * day;
  if (from >= to) return invalid("from には to より前の時刻を指定してください。");
  if (to - from > maxDays * day) return invalid(`期間は ${maxDays} 日以内で指定してください。`);
  const projectId = parsed.data.project;
  if (projectId !== undefined && !deps.projectExists(projectId))
    return err({
      code: "not_found",
      message: "プロジェクトが見つかりません。project にはプロジェクトの ID を指定してください。",
    });
  const group = parsed.data.group;
  return ok({
    from,
    to,
    now,
    group,
    reworkWindowDays,
    rows: flowMetricsRows(deps.read({ from, to, projectId }), { from, to, now, group }),
  });
}
