import type Database from "better-sqlite3";
import { providerSchema, type Provider } from "../../../../shared/provider";
import {
  usageWindowsSchema,
  usageWindowsKeys,
  type UsageWindowsResponse,
} from "../../../../shared/status-line";

export function readUsageProviders(db: Database.Database): Provider[] {
  const rows = db
    .prepare("SELECT DISTINCT provider FROM projects WHERE removed_at IS NULL")
    .all() as { provider: string }[];
  const active = new Set(rows.map(({ provider }) => provider));
  return providerSchema.options.filter((provider) => active.has(provider));
}

export function readUsageWindows(db: Database.Database): UsageWindowsResponse {
  const read = db.prepare("SELECT value FROM settings WHERE key = ?");
  const window = (provider: Provider) => {
    const row = read.get(usageWindowsKeys[provider]) as { value: string } | undefined;
    if (!row) return null;
    const value: unknown = JSON.parse(row.value);
    return usageWindowsSchema.safeParse(value).data ?? null;
  };
  return {
    windows: { claude: window("claude"), codex: window("codex") },
    providers: readUsageProviders(db),
  };
}
