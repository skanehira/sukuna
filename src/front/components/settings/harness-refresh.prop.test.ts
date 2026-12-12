import { fc } from "@fast-check/vitest";
import { expect, it } from "vite-plus/test";
import type { HarnessView } from "../../../shared/settings/harness";
import { stepHarnessRefresh, type RefreshEvent, type RefreshState } from "./harness-refresh";

const repository = "me/harness";
const commit = "a".repeat(40);
const other = "a".repeat(39) + "b";
const current = { name: "harness", commit, version: null, preparedAt: 1 };
const ready: HarnessView = { repository, status: "ready", current, error: null };
const changed = { ...ready, current: { ...current, commit: other } };
const failed: HarnessView = { ...ready, status: "failed", error: { message: "offline", at: 2 } };
const send = { type: "send", request: 1, view: ready, blocked: false } as const;
const response = { type: "response", request: 1, view: ready } as const;
const failure = { type: "failure", request: 1, message: "再試行してください" } as const;

const states = {
  idle: { kind: "idle" },
  pending: { kind: "pending", request: 1, repository, before: commit },
  verifying: { kind: "pending", request: 1, repository, before: commit, reply: ready },
  updated: { kind: "done", repository, commit, result: "updated" },
  latest: { kind: "done", repository, commit, result: "latest" },
} satisfies Record<string, RefreshState>;
type State = keyof typeof states;
type Outcome =
  | State
  | "stay"
  | "idle:read"
  | "stay:read"
  | "pending:send"
  | "verifying:read"
  | "idle:notify";

const table: [RefreshEvent, Outcome, Outcome, Outcome, Outcome][] = [
  [{ type: "open" }, "idle:read", "idle:read", "idle:read", "idle:read"],
  [{ type: "reopen" }, "idle:read", "idle:read", "idle:read", "idle:read"],
  [{ type: "close" }, "idle", "idle", "idle", "idle"],
  [{ type: "navigate" }, "idle", "idle", "idle", "idle"],
  [{ type: "history" }, "idle:read", "idle:read", "idle:read", "idle:read"],
  [send, "pending:send", "stay", "stay", "pending:send"],
  [{ ...send, blocked: true }, "stay", "stay", "stay", "stay"],
  [{ ...send, view: { ...ready, repository: null } }, "stay", "stay", "stay", "stay"],
  [response, "stay", "verifying:read", "stay", "stay"],
  [{ ...response, request: 2 }, "stay", "stay", "stay", "stay"],
  [failure, "stay", "idle:notify", "idle:notify", "stay"],
  [{ ...failure, request: 2 }, "stay", "stay", "stay", "stay"],
  [{ type: "external" }, "stay:read", "stay:read", "stay:read", "stay:read"],
  [{ type: "loaded", view: ready }, "stay", "stay", "latest", "stay"],
  [{ type: "loaded", view: changed }, "stay", "stay", "idle", "idle"],
  [{ type: "loaded", view: failed }, "stay", "stay", "idle", "idle"],
  [{ type: "loaded", view: { ...ready, repository: "/other" } }, "idle", "idle", "idle", "idle"],
  [{ type: "time" }, "stay", "stay", "stay", "stay"],
  [{ type: "resize" }, "stay", "stay", "stay", "stay"],
  [{ type: "hide" }, "stay", "stay", "stay", "stay"],
  [{ type: "delete" }, "idle", "idle", "idle", "idle"],
];

it("手動更新の全状態と出来事で、次の状態と送信・読み直し・エラー表示が表に一致する", () => {
  const visited = new Set<string>();
  const start = (name: State) => ({
    model: { name },
    real: { state: states[name] as RefreshState },
  });
  const column = { idle: 1, pending: 2, verifying: 3, updated: 4, latest: 4 } as const;
  const command = (index: number): fc.Command<{ name: State }, { state: RefreshState }> => ({
    check: () => true,
    run(model, real) {
      const row = table[index];
      const from = model.name;
      const [name, effect] = row[column[from]].split(":");
      const next = stepHarnessRefresh(real.state, row[0]);
      if (name !== "stay") model.name = name as State;
      expect(next).toEqual({
        state: states[model.name],
        ...(effect === "notify" ? { effect, message: failure.message } : effect ? { effect } : {}),
      });
      real.state = next.state;
      visited.add(`${from}:${index}`);
    },
    toString: () => JSON.stringify(table[index][0]),
  });
  const names = Object.keys(states) as State[];
  for (const name of names) {
    for (const index of table.keys()) fc.modelRun(() => start(name), [command(index)]);
  }
  expect(visited.size).toBe(names.length * table.length);
  fc.assert(
    fc.property(
      fc.constantFrom(...names),
      fc.commands(table.map((_, index) => fc.constant(command(index)))),
      (name, commands) => fc.modelRun(() => start(name), commands),
    ),
  );
});
