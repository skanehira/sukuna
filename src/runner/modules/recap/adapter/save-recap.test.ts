import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createDecisionFileStore } from "../../../../shared/recap/decision-file-store";
import { pendingRecapFiles } from "./pending-recap-files";
import type { RecapRepository } from "../domain/repository";
import { saveRecap } from "../usecase/save-recap";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sukuna-save-recap-"));
  for (const directory of ["data", "state", "project"]) mkdirSync(join(root, directory));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("保存の直前に会話が削除されていれば、ファイルも SQLite も書かず、一時保存した差分を消す", () => {
  const pending = pendingRecapFiles(join(root, "state"));
  const record = {
    endSeq: 3,
    turnHash: "a".repeat(64),
    token: "550e8400-e29b-41d4-a716-446655440000",
    summary: {
      title: "削除後",
      decisions: [{ seq: 1, kind: "decision" as const, text: "削除後の決定", reason: null }],
      changes: [],
      questions: [],
      answered: [],
    },
    replacement: { before: null, after: "b".repeat(64) },
  };
  pending.write("c", record);
  const save = vi.fn<RecapRepository["save"]>();
  saveRecap(
    {
      repository: { save },
      files: createDecisionFileStore({ directory: join(root, "data"), exists: () => false }),
      pending,
      clock: { now: () => 0 },
      id: () => "q",
      failure: () => {},
      autoClosed: () => {},
    },
    {
      id: "c",
      path: join(root, "project"),
      cwd: join(root, "project"),
      title: "会話",
      reflectedSeq: 0,
      failedAt: null,
    },
    { startSeq: 1, endSeq: 3, events: [] },
    record,
  );
  expect({
    pending: pending.read("c"),
    saved: save.mock.calls.length,
    data: readdirSync(join(root, "data")),
  }).toEqual({ pending: undefined, saved: 0, data: [] });
});
