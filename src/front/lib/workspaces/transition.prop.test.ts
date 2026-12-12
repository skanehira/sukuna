import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { transition, type TabEvent, type TabState } from "./transition";

const events: TabEvent[] = [
  { type: "open" },
  { type: "switch" },
  { type: "close" },
  { type: "navigate" },
  { type: "history" },
  { type: "request" },
  { type: "response", request: 1, selected: true },
  { type: "response", request: 1, selected: false },
  { type: "failure", request: 1 },
  { type: "failure", request: 0 },
  { type: "response", request: 0, selected: true },
  { type: "changed", membership: true },
  { type: "changed", membership: false },
  { type: "resize" },
  { type: "hide" },
  { type: "removed" },
];
const phases = ["unselected", "checking", "visible"] as const;
const checking = new Set(["open", "switch", "navigate", "history", "request", "removed"]);
type Model = { phase: TabState["phase"]; version: number; failed: boolean };
type Real = { state: TabState };
function command(event: TabEvent): fc.Command<Model, Real> {
  return {
    check: () => true,
    toString: () => JSON.stringify(event),
    run(model, real) {
      const next = transition(real.state, event);
      let effect = "none";
      if (checking.has(event.type) || (event.type === "changed" && event.membership)) {
        model.phase = "checking";
        model.version++;
        model.failed = false;
        effect = "verify";
      } else if (event.type === "close") {
        model.phase = "unselected";
        model.version++;
        model.failed = false;
        effect = "detach";
      } else if (
        "request" in event &&
        model.phase === "checking" &&
        event.request === model.version
      ) {
        model.phase = event.type === "response" && event.selected ? "visible" : "unselected";
        model.failed = event.type === "failure";
        effect = model.failed ? "retry" : model.phase === "visible" ? "show" : "choose";
      }
      expect(next).toEqual({
        state: { phase: model.phase, request: model.version, failed: model.failed },
        effect,
      });
      real.state = next.state;
    },
  };
}
test.prop([fc.commands(events.map((event) => fc.constant(command(event))))])(
  "タブの全状態から各操作と続く出来事を適用し、最新の確認だけを表示する",
  (commands) => {
    for (const phase of phases)
      for (const event of events) {
        fc.modelRun(
          () => ({
            model: { phase, version: 1, failed: false },
            real: { state: { phase, request: 1, failed: false } },
          }),
          [command(event), ...commands],
        );
      }
  },
);
