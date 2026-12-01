import { describe, expect, it } from "vite-plus/test";
import { subagentEvent } from "./event-mapping";

const started = (prompt: string | null) =>
  ({
    kind: "subagent_started",
    uuid: "u1",
    taskId: "a1",
    runId: "r1",
    toolUseId: "send",
    background: true,
    description: "期限を調べる",
    subagentType: "Explore",
    prompt,
  }) as const;
const ended = (summary: string) =>
  ({
    kind: "subagent_ended",
    uuid: "u2",
    taskId: "a1",
    runId: "r1",
    status: "failed",
    summary,
    usage: { totalTokens: 1200, toolUses: 3, durationMs: 4500 },
  }) as const;

describe("サブエージェントの記録の写し", () => {
  it("始まりは、起動の tool_use_id と SDK の項目を写し、sdk_uuid に :subagent_started を付ける", () => {
    expect(subagentEvent(started("調べて"), "agent")).toEqual({
      type: "subagent_started",
      sdkUuid: "u1:subagent_started",
      payload: {
        task_id: "a1",
        run_id: "r1",
        agent_tool_use_id: "agent",
        tool_use_id: "send",
        background: true,
        description: "期限を調べる",
        subagent_type: "Explore",
        prompt: "調べて",
        prompt_truncated: false,
      },
    });
  });
  it("終わりは、状況・報告・使った量を写し、sdk_uuid に :subagent_ended を付ける", () => {
    expect(subagentEvent(ended("読めません"), "agent")).toEqual({
      type: "subagent_ended",
      sdkUuid: "u2:subagent_ended",
      payload: {
        task_id: "a1",
        run_id: "r1",
        agent_tool_use_id: "agent",
        status: "failed",
        summary: "読めません",
        truncated: false,
        usage: { total_tokens: 1200, tool_uses: 3, duration_ms: 4500 },
      },
    });
  });
  it.each([
    { bytes: 16 * 1024, truncated: false },
    { bytes: 16 * 1024 + 1, truncated: true },
  ])("依頼の文が $bytes バイトなら、切ったかは $truncated", ({ bytes, truncated }) => {
    const event = subagentEvent(started("a".repeat(bytes)), null);
    expect(
      event.type === "subagent_started"
        ? { length: event.payload.prompt?.length, truncated: event.payload.prompt_truncated }
        : null,
    ).toEqual({ length: 16 * 1024, truncated });
  });
  it.each([
    { bytes: 65536, truncated: false },
    { bytes: 65537, truncated: true },
  ])("報告の文が $bytes バイトなら、切ったかは $truncated", ({ bytes, truncated }) => {
    const event = subagentEvent(ended("a".repeat(bytes)), null);
    expect(
      event.type === "subagent_ended"
        ? { length: event.payload.summary.length, truncated: event.payload.truncated }
        : null,
    ).toEqual({ length: 65536, truncated });
  });
});
