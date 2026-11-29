import type { Result } from "neverthrow";
import type { DecisionItem } from "./decision-file";
export type RecapError = {
  code: "invalid_input" | "not_found" | "conflict" | "internal" | "runner_unavailable";
  message: string;
};
export type DecisionSnapshot = {
  path: string;
  exists: boolean;
  hash: string | null;
  content: string;
  items: DecisionItem[];
  legacy: boolean;
};
export type DecisionFileTarget = { conversationId: string; projectPath: string };
export interface DecisionFileStore {
  read(
    target: DecisionFileTarget,
    options: { copy: boolean },
  ): Result<DecisionSnapshot, RecapError>;
  update(
    target: DecisionFileTarget,
    title: string,
    transform: (
      content: string,
      currentHash: string | null,
    ) => string | { content: string; prepare(): void; cancel(): void },
    baseHash?: string | null,
  ): Result<DecisionSnapshot, RecapError>;
  copyLegacy(target: DecisionFileTarget): Result<boolean, RecapError>;
  remove(conversationId: string): Result<void, RecapError>;
}

export interface DecisionFileLock {
  run<T>(
    root: string,
    relativePath: string,
    operation: () => Result<T, RecapError>,
  ): Result<T, RecapError>;
}
