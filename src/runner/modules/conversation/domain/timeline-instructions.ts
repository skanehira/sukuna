import type { Provider } from "../../../../shared/provider";

export function timelineInstructions(provider: Provider): string {
  const prefix = provider === "codex" ? "mcp__sukuna_timeline__" : "mcp__sukuna__";
  return `複数の手順がある作業の計画と進み具合は、${prefix}timeline_tasks に書いてください。次の手順へ進むときや作業を終えるときに更新してください。現在の計画は ${prefix}timeline_read で読めます。`;
}
