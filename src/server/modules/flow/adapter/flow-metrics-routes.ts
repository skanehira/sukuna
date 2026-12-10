import { Hono } from "hono";
import { getFlowMetrics, type FlowMetricsDependencies } from "../usecase/get-flow-metrics";

export function createFlowMetricsRoutes(deps: FlowMetricsDependencies) {
  return new Hono().get("/flow-metrics", (c) => {
    const result = getFlowMetrics(deps, c.req.query());
    return result.isErr()
      ? c.json({ error: result.error }, result.error.code === "not_found" ? 404 : 400)
      : c.json(result.value);
  });
}
