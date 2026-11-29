import { err, ok } from "neverthrow";
import { expect, it, vi } from "vite-plus/test";
import type { DecisionFileStore, RecapError } from "../../../../shared/recap/ports";
import { copyLegacyDecisionFiles } from "./copy-legacy-decision-files";

it("写しに失敗した会話は失敗を知らせて飛ばし、後の会話を写す", async () => {
  const error: RecapError = { code: "internal", message: "写せませんでした" };
  const copyLegacy = vi.fn<DecisionFileStore["copyLegacy"]>((target) =>
    target.conversationId === "a" ? err(error) : ok(true),
  );
  const failure = vi.fn<(id: string, error: RecapError) => void>();
  await copyLegacyDecisionFiles({
    repository: {
      copyTargets: () => [
        { id: "a", path: "/project-a" },
        { id: "b", path: "/project-b" },
      ],
    },
    files: { copyLegacy },
    failure,
    next: () => Promise.resolve(),
    signal: new AbortController().signal,
  });
  expect(copyLegacy.mock.calls).toEqual([
    [{ conversationId: "a", projectPath: "/project-a" }],
    [{ conversationId: "b", projectPath: "/project-b" }],
  ]);
  expect(failure.mock.calls).toEqual([["a", error]]);
});
