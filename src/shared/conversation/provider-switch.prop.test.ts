import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { runStateSchema } from "../events";
import { providerSwitchBlocked } from "./provider-switch";

test.prop([
  fc.record({
    kind: fc.constantFrom("chat", "thread", "triage", "design", "impl"),
    closedAt: fc.option(fc.integer({ min: 0 }), { nil: null }),
    projectRemoved: fc.boolean(),
    runState: fc.constantFrom(...runStateSchema.options),
    backgroundTasks: fc.integer({ min: 0, max: 2 }),
    liveWork: fc.boolean(),
    queued: fc.boolean(),
  }),
])("会話の種類、開閉と登録、AI の作業、未配達の指示の順に切り替え可否を決める", (snapshot) => {
  const reasonByState = {
    idle: null,
    working: "AI の作業や回答待ちが終わると切り替えられます。",
    waiting_answer: "AI の作業や回答待ちが終わると切り替えられます。",
    waiting_permission: "AI の作業や回答待ちが終わると切り替えられます。",
    stopped: null,
    failed: null,
    usage_limited: null,
  };
  const reasons = [
    snapshot.kind === "chat" ? null : "この会話ではプロバイダーを切り替えられません。",
    snapshot.projectRemoved ? "プロジェクトの登録が解除されています。" : null,
    snapshot.closedAt === null ? null : "開いている会話で切り替えられます。",
    snapshot.liveWork || snapshot.backgroundTasks !== 0 ? reasonByState.working : null,
    reasonByState[snapshot.runState],
    snapshot.queued ? "届く前の指示を送るか取り消すと切り替えられます。" : null,
  ];
  expect(providerSwitchBlocked(snapshot)).toBe(reasons.find((reason) => reason !== null) ?? null);
});
