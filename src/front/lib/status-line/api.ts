import { usageWindowsResponseSchema, type UsageWindows } from "../../../shared/status-line";

export function createUsageWindowsApi(fetcher: typeof fetch) {
  return async (): Promise<UsageWindows | null> => {
    const response = await fetcher("/api/usage/windows");
    if (!response.ok) throw new Error("利用枠を読み込めませんでした。");
    return usageWindowsResponseSchema.parse(await response.json()).windows;
  };
}
