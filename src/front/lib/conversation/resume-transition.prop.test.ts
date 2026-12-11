import { fc } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import { initialResume, stepResume, type ResumeEvent } from "./resume-transition";
import { stepCliImport, type CliImportEvent, type CliImportState } from "./import-cli-transition";

it("検索の状態と出来事の全組で、現在の読み取りだけを反映する", () => {
  const modes = ["closed", "projects", "conversations"] as const;
  const events: ResumeEvent[] = [
    { kind: "open", project: false },
    { kind: "open", project: true },
    { kind: "reopen" },
    { kind: "close" },
    { kind: "navigate" },
    { kind: "history" },
    { kind: "chooseProject", project: true },
    { kind: "chooseProject", project: false },
    { kind: "request", slot: "preview", id: 2 },
    { kind: "response", slot: "preview", id: 1 },
    { kind: "response", slot: "preview", id: 2 },
    { kind: "failure", slot: "preview", id: 2 },
    { kind: "update" },
    { kind: "time" },
    { kind: "resize" },
    { kind: "hide" },
    { kind: "delete" },
  ];
  const expected = {
    closed: [
      "projects:listProjects",
      "conversations:listConversations",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
      "closed:",
    ],
    projects: [
      "projects:",
      "projects:",
      "projects:",
      "closed:abort,restore",
      "closed:abort",
      "closed:abort",
      "conversations:abort,listConversations",
      "projects:abort,listProjects",
      "projects:loading",
      "projects:",
      "projects:accept",
      "projects:showFailure",
      "projects:",
      "projects:",
      "projects:",
      "projects:",
      "projects:",
    ],
    conversations: [
      "conversations:",
      "conversations:",
      "conversations:",
      "closed:abort,restore",
      "closed:abort",
      "closed:abort",
      "conversations:abort,listConversations",
      "projects:abort,listProjects",
      "conversations:loading",
      "conversations:",
      "conversations:accept",
      "conversations:showFailure",
      "conversations:",
      "conversations:",
      "conversations:",
      "conversations:",
      "conversations:",
    ],
  } as const;
  const visited = new Set<string>();
  const command = (
    index: number,
  ): fc.Command<
    { mode: (typeof modes)[number]; request: number | undefined },
    { state: typeof initialResume }
  > => ({
    check: () => true,
    run(model, real) {
      const event = events[index]!;
      const adjusted =
        "id" in event && event.kind !== "request"
          ? { ...event, id: index === 9 ? (model.request ?? 0) + 1 : (model.request ?? 0) }
          : event;
      const expectedStep =
        model.request === undefined && (index === 10 || index === 11)
          ? `${model.mode}:`
          : expected[model.mode][index]!;
      const current = model.mode;
      const result = stepResume(real.state, adjusted);
      expect(`${result.state.mode}:${result.effects.join(",")}`).toBe(expectedStep);
      visited.add(`${current}:${index}`);
      model.mode = result.state.mode;
      if (result.effects.includes("loading")) model.request = 2;
      else if (
        result.effects.includes("abort") ||
        result.effects.includes("accept") ||
        result.effects.includes("showFailure")
      )
        model.request = undefined;
      real.state = result.state;
    },
    toString: () => JSON.stringify(events[index]),
  });
  const start = (mode: (typeof modes)[number]) => ({
    model: { mode, request: 2 as number | undefined },
    real: { state: { mode, requests: { preview: 2 } } },
  });
  for (const mode of modes)
    for (const index of events.keys()) fc.modelRun(() => start(mode), [command(index)]);
  expect(visited.size).toBe(modes.length * events.length);
  fc.assert(
    fc.property(
      fc.commands(events.map((_event, index) => fc.constant(command(index)))),
      (commands) => {
        fc.modelRun(() => start("conversations"), commands);
      },
    ),
  );
});

it("CLI 引き継ぎの各状態と出来事を照合し、閉じた後の応答は通知だけにする", () => {
  const states = ["idle", "workspace", "pending", "detached"] as const;
  const events: CliImportEvent[] = [
    "open",
    "reopen",
    "close",
    "backdrop",
    "navigate",
    "history",
    "send",
    "success",
    "workspaceRequired",
    "failure",
    "update",
    "time",
    "resize",
    "hide",
    "delete",
  ];
  const table: Record<CliImportState, string[]> = {
    idle: [
      "pending:send",
      "idle:",
      "idle:close",
      "idle:close",
      "idle:",
      "idle:",
      "idle:",
      "idle:",
      "idle:",
      "idle:",
      "idle:",
      "idle:",
      "idle:",
      "idle:",
      "idle:",
    ],
    workspace: [
      "workspace:",
      "workspace:",
      "idle:back",
      "idle:close",
      "idle:",
      "idle:",
      "pending:send",
      "workspace:",
      "workspace:",
      "workspace:",
      "workspace:",
      "workspace:",
      "workspace:",
      "workspace:",
      "workspace:",
    ],
    pending: [
      "pending:",
      "pending:",
      "detached:close",
      "detached:close",
      "detached:",
      "detached:",
      "pending:",
      "idle:navigate",
      "workspace:chooseWorkspace",
      "idle:showFailure",
      "pending:",
      "pending:",
      "pending:",
      "pending:",
      "pending:",
    ],
    detached: [
      "detached:",
      "detached:",
      "detached:",
      "detached:",
      "detached:",
      "detached:",
      "detached:",
      "idle:notifySuccess",
      "idle:notifyFailure",
      "idle:notifyFailure",
      "detached:",
      "detached:",
      "detached:",
      "detached:",
      "detached:",
    ],
  };
  const visited = new Set<string>();
  const command = (
    event: CliImportEvent,
  ): fc.Command<{ state: CliImportState }, { state: CliImportState }> => ({
    check: () => true,
    run(model, real) {
      const from = model.state;
      const expected = table[from][events.indexOf(event)]!;
      const next = stepCliImport(real.state, event);
      expect(`${next.state}:${next.effect ?? ""}`).toBe(expected);
      model.state = expected.split(":")[0] as CliImportState;
      real.state = next.state;
      visited.add(`${from}:${event}`);
    },
    toString: () => event,
  });
  const start = (state: CliImportState) => ({ model: { state }, real: { state } });
  for (const state of states)
    for (const event of events) fc.modelRun(() => start(state), [command(event)]);
  expect(visited.size).toBe(states.length * events.length);
  fc.assert(
    fc.property(fc.commands(events.map((event) => fc.constant(command(event)))), (commands) => {
      fc.modelRun(() => start("idle"), commands);
    }),
  );
});
