import { describe, expect, it } from "vite-plus/test";
import { lastTurn, type TurnEvent } from "./turn-origin";

type Step =
  | { message: string }
  | { tasks: (string | { id: string; counted: string })[] }
  | "reply"
  | "end"
  | "subagent"
  | "subagent_started"
  | "subagent_tool_use"
  | "subagent_diff";

function record(steps: Step[]): TurnEvent[] {
  return steps.map((step, index) => {
    const seq = index + 1;
    if (step === "end") return { seq, type: "turn_end", payload: { subtype: "success" } };
    if (step === "reply")
      return { seq, type: "assistant_text", payload: { text: "答え", parent_tool_use_id: null } };
    if (step === "subagent")
      return { seq, type: "subagent_ended", payload: { task_id: "sub", status: "completed" } };
    if (step === "subagent_started")
      return { seq, type: "subagent_started", payload: { task_id: "sub", background: true } };
    if (step === "subagent_tool_use")
      return { seq, type: "tool_use", payload: { name: "Bash", parent_tool_use_id: "agent" } };
    if (step === "subagent_diff")
      return { seq, type: "diff", payload: { path: "a.ts", parent_tool_use_id: "agent" } };
    if ("message" in step)
      return { seq, type: "user_message", payload: { text: "指示", origin: step.message } };
    return {
      seq,
      type: "background_tasks",
      payload: {
        tasks: step.tasks.map((task) =>
          typeof task === "string"
            ? { task_id: task, task_type: "local_agent", parent_task_id: null, counted: "alive" }
            : {
                task_id: task.id,
                task_type: "local_bash",
                parent_task_id: task.counted === "child" ? "impl" : null,
                counted: task.counted,
              },
        ),
      },
    };
  });
}

describe("最後の番が開発者の発言で始まったか", () => {
  it.each(["developer", "stock", "queued", "interrupt", "answer_text"])(
    "由来が %s の指示で始まった番は、開発者の番になる",
    (origin) => {
      expect(lastTurn(record([{ message: origin }, "reply", "end"]))).toEqual({
        startSeq: 1,
        origin: "developer",
      });
    },
  );

  it("開発者の発言に当たらない由来の指示で始まった番は、自動フローの番になる", () => {
    expect(lastTurn(record([{ message: "resume" }, "reply", "end"]))).toEqual({
      startSeq: 1,
      origin: "flow",
    });
  });

  it("自動フローの番が起動したタスクの終わりで SDK が始めた番は、あいだに開発者が話しかけても自動フローの番になる", () => {
    const events = record([
      { message: "flow" },
      { tasks: ["impl"] },
      "end",
      { message: "developer" },
      "reply",
      "end",
      "subagent",
      { tasks: [] },
      "subagent",
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 10, origin: "flow" });
  });

  it("番の終わりのあとに届いたサブエージェントの始まりと出力は、SDK が始めた番の始まりに数えない", () => {
    const events = record([
      { message: "flow" },
      { tasks: ["impl"] },
      "end",
      { message: "developer" },
      "reply",
      "end",
      "subagent_started",
      "subagent_tool_use",
      "subagent_diff",
      { tasks: [] },
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 11, origin: "flow" });
  });

  it("開発者の発言で始まった番が起動したタスクの終わりで SDK が始めた番は、あいだに自動フローの指示があっても開発者の番になる", () => {
    const events = record([
      { message: "developer" },
      { tasks: ["research"] },
      "end",
      { message: "flow" },
      "end",
      { tasks: [] },
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 7, origin: "developer" });
  });

  it("自動フローの番と開発者の番の両方が起動したタスクの終わりで SDK が始めた番は、開発者の番になる", () => {
    const events = record([
      { message: "flow" },
      { tasks: ["impl"] },
      "end",
      { message: "developer" },
      { tasks: ["impl", "research"] },
      "end",
      { tasks: [] },
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 8, origin: "developer" });
  });

  it("親のあるタスクは、起動した番を決めるタスクに数えない", () => {
    const events = record([
      { message: "flow" },
      { tasks: ["impl"] },
      "end",
      { message: "developer" },
      { tasks: ["impl", { id: "build", counted: "child" }] },
      "end",
      { tasks: [] },
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 8, origin: "flow" });
  });

  it("親が先に外れて親の無いタスクに変わったタスクは、親のあるタスクとして集合に入った番を起動した番にする", () => {
    const events = record([
      { message: "flow" },
      { tasks: ["impl", { id: "build", counted: "child" }] },
      "end",
      { message: "developer" },
      "reply",
      "end",
      { tasks: [{ id: "build", counted: "alive" }] },
      "reply",
      "end",
      { tasks: [] },
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 11, origin: "flow" });
  });

  it("親が集合に入り直して親のあるタスクに戻ったタスクは、外れたタスクに数えない", () => {
    const events = record([
      { message: "developer" },
      { tasks: ["impl", { id: "build", counted: "child" }] },
      "end",
      { tasks: [{ id: "build", counted: "alive" }] },
      "reply",
      "end",
      { message: "flow" },
      { tasks: ["impl", { id: "build", counted: "child" }] },
      "end",
      { tasks: ["impl"] },
      { tasks: [] },
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 12, origin: "flow" });
  });

  it.each(["ambient", "stopped"])(
    "%s から生きているタスクに戻ったタスクは、戻った番で集合に入り直したものとする",
    (counted) => {
      const events = record([
        { message: "flow" },
        { tasks: [{ id: "x", counted }] },
        "end",
        { message: "developer" },
        "reply",
        "end",
        { tasks: [{ id: "x", counted: "alive" }] },
        "reply",
        "end",
        { tasks: [] },
        "reply",
        "end",
      ]);

      expect(lastTurn(events)).toEqual({ startSeq: 11, origin: "developer" });
    },
  );

  it("反応しなくなっただけのタスクは、外れたタスクに数えない", () => {
    const events = record([
      { message: "developer" },
      { tasks: ["research"] },
      "end",
      { message: "flow" },
      { tasks: [{ id: "research", counted: "unresponsive" }] },
      "end",
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 7, origin: "flow" });
  });

  it("直前の番の始まりより前と、この番の始まりより後に外れたタスクは、起動した番を決めるタスクに数えない", () => {
    const events = record([
      { message: "developer" },
      { tasks: ["early", "late"] },
      "end",
      { tasks: ["late"] },
      "reply",
      "end",
      { message: "flow" },
      { tasks: ["late", "impl"] },
      "end",
      { tasks: ["late"] },
      "reply",
      { tasks: [] },
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 11, origin: "flow" });
  });

  it("いちど外れて開発者の番で入り直したタスクの終わりで SDK が始めた番は、入り直した番に合わせて開発者の番になる", () => {
    const events = record([
      { message: "flow" },
      { tasks: ["review"] },
      { tasks: [] },
      "end",
      { message: "developer" },
      { tasks: ["review"] },
      "end",
      { tasks: [] },
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 9, origin: "developer" });
  });

  it("SDK が始めた番が起動したタスクの終わりで SDK が始めた番は、さかのぼって最初に起動した番に合わせる", () => {
    const events = record([
      { message: "flow" },
      { tasks: ["impl"] },
      "end",
      { message: "developer" },
      "end",
      { tasks: [] },
      "reply",
      { tasks: ["review"] },
      "end",
      { tasks: [] },
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 11, origin: "flow" });
  });

  it("終わったタスクが見つからない SDK が始めた番は、直前の指示の由来で決める", () => {
    const events = record([
      { message: "flow" },
      "end",
      { message: "developer" },
      "end",
      "reply",
      "end",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 5, origin: "developer" });
  });

  it("番の終わりがまだ届いていない SDK が始めた番も、最後の番として扱う", () => {
    const events = record([
      { message: "flow" },
      { tasks: ["impl"] },
      "end",
      { message: "developer" },
      "end",
      { tasks: [] },
      "reply",
    ]);

    expect(lastTurn(events)).toEqual({ startSeq: 7, origin: "flow" });
  });
});
