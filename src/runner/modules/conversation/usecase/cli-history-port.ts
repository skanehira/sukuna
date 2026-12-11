import type { CliMessage, CliSession } from "../../../../shared/conversation/cli-session";

export type CliHistoryStart = { unixMilliseconds: number } | { unixSeconds: number };
export type CliSessionMetadata = CliSession & { cwd: string; startedAt?: CliHistoryStart };

export interface CliHistoryPort {
  list(cursor?: string): Promise<{ sessions: CliSessionMetadata[]; nextCursor: string | null }>;
  messages(session: CliSessionMetadata): Promise<CliMessage[]>;
  fork(
    session: CliSessionMetadata,
    cwd: string,
    recordFork: (sessionId: string) => void,
  ): Promise<string>;
}

export class CliHistoryNotFound extends Error {}
export class CliForkOutcomeUnknown extends Error {}
