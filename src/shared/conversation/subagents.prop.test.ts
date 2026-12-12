import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import type { ConversationEvent } from "../events";
import { collectSubagents, type RecordedEvent } from "./subagents";

const ids = ["a", "b", "c"];
const parent = fc.option(fc.constantFrom(...ids), { nil: null });
const event: fc.Arbitrary<ConversationEvent> = fc.oneof(
  fc.record({ text: fc.string(), parent }).map(({ text, parent }): ConversationEvent => ({
    type: "assistant_text",
    payload: { text, parent_tool_use_id: parent },
  })),
  fc
    .record({ id: fc.constantFrom(...ids, "r1", "r2"), parent, launch: fc.boolean() })
    .map(({ id, parent, launch }): ConversationEvent => ({
      type: "tool_use",
      payload: {
        tool_use_id: id,
        name: launch ? "Agent" : "Read",
        input: {},
        parent_tool_use_id: parent,
      },
    })),
  fc
    .record({
      id: fc.constantFrom(...ids, "r1", "r2"),
      parent: fc.option(fc.constantFrom(...ids), { nil: undefined }),
      error: fc.boolean(),
    })
    .map(({ id, parent, error }): ConversationEvent => ({
      type: "tool_result",
      payload: {
        tool_use_id: id,
        is_error: error,
        content: "",
        truncated: false,
        bytes: 0,
        ...(parent ? { parent_tool_use_id: parent } : {}),
      },
    })),
  fc
    .record({ agent: parent, background: fc.boolean() })
    .map(({ agent, background }): ConversationEvent => ({
      type: "subagent_started",
      payload: {
        task_id: agent ?? "x",
        run_id: null,
        agent_tool_use_id: agent,
        tool_use_id: agent,
        background,
        description: "",
        subagent_type: null,
        prompt: null,
        prompt_truncated: false,
      },
    })),
  fc
    .record({ agent: parent, status: fc.constantFrom("completed", "failed", "stopped") })
    .map(({ agent, status }): ConversationEvent => ({
      type: "subagent_ended",
      payload: {
        task_id: agent ?? "x",
        run_id: null,
        agent_tool_use_id: agent,
        status,
        summary: "",
        truncated: false,
        usage: null,
      },
    })),
  fc.constantFrom<ConversationEvent>(
    { type: "stopped", payload: { reason: "user" } },
    { type: "user_message", payload: { text: "", images: [], origin: "interrupt" } },
  ),
);
const logs = fc
  .array(event, { maxLength: 30 })
  .map((events): RecordedEvent[] =>
    events.map((e, index) => ({ ...e, seq: index + 1, createdAt: index })),
  );

test.prop([logs])(
  "parent_tool_use_id を持つ記録は、ちょうど 1 体のサブエージェントに属する",
  (events) => {
    const agents = collectSubagents(events);
    const placed = agents.flatMap((agent) =>
      agent.runs.flatMap((run) => run.records.map((record) => ({ agent: agent.id, record }))),
    );
    for (const record of events) {
      const parentId =
        "parent_tool_use_id" in record.payload ? record.payload.parent_tool_use_id : undefined;
      if (typeof parentId !== "string") continue;
      expect(placed.filter((entry) => entry.record === record).map((entry) => entry.agent)).toEqual(
        [parentId],
      );
    }
  },
);

test.prop([logs])(
  "一覧のサブエージェントは 1 体 1 行で、親は自分より前に並び、字下げは親より 1 段深い",
  (events) => {
    const agents = collectSubagents(events);
    expect(new Set(agents.map((agent) => agent.id)).size).toBe(agents.length);
    agents.forEach((agent, index) => {
      const parentAt = agents.findIndex((other) => other.id === agent.parent);
      if (agent.parent === null) expect(agent.depth).toBe(0);
      else {
        expect(parentAt).toBeLessThan(index);
        expect(agent.depth).toBe(agents[parentAt].depth + 1);
      }
    });
  },
);

const preamble = fc.array(fc.constantFrom("", "  ", " A=", "export _2=3", "  ROOT_1=/work  "));

test.prop([preamble, fc.constantFrom("1A=B", "A =B", "export key=1", "差分を読む")])(
  "依頼の先頭に空行や設定行を何行足しても最初の作業行が作業名になる",
  (lines, name) => {
    const prompt = [...lines, `  ${name}  `, "後の作業"].join("\n");
    const agents = collectSubagents([
      {
        seq: 1,
        createdAt: 0,
        type: "tool_use",
        payload: { tool_use_id: "a", name: "Agent", input: { prompt }, parent_tool_use_id: null },
      },
      {
        seq: 2,
        createdAt: 1,
        type: "assistant_text",
        payload: { text: "調べます", parent_tool_use_id: "a" },
      },
    ]);
    expect(agents.map((agent) => agent.description)).toEqual([name]);
  },
);
