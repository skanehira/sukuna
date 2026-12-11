import { z } from "zod";
import { eventSchema } from "../../../shared/events";
import {
  cliSessionHistorySchema,
  cliSessionListSchema,
  openedCliSessionSchema,
  type CliMessage,
  type OpenCliSession,
} from "../../../shared/conversation/cli-session";
import type { Provider } from "../../../shared/provider";
import { createLifecycleApi } from "../lifecycle/api";
import { createWorktreeApi } from "../worktree-api";
import { createConversationRequest } from "./api";
import type { Event } from "./types";

export type ResumePreview = { id?: string; cwd: string; events: Event[] };
const projectList = z.object({ projects: z.array(z.object({ id: z.string(), name: z.string() })) });
const detail = z.object({
  conversation: z.object({ cwd: z.string(), lastSeq: z.number().int().nonnegative() }),
});
const page = z.object({
  events: z.array(
    eventSchema.and(z.object({ seq: z.number().int().positive(), createdAt: z.number() })),
  ),
  hasMore: z.boolean(),
});

const conversations = (id: string) => `/conversations/${encodeURIComponent(id)}`;
const sessions = (projectId: string, source: Provider) =>
  `/projects/${encodeURIComponent(projectId)}/cli-sessions/${source}`;
const history = (projectId: string, source: Provider, id: string) =>
  `${sessions(projectId, source)}/${encodeURIComponent(id)}`;

function cliEvents(messages: CliMessage[]): Event[] {
  return messages.map(({ role, text }, index) => ({
    seq: index + 1,
    createdAt: 0,
    ...(role === "user"
      ? { type: "user_message", payload: { text, origin: "developer", images: [] } }
      : { type: "assistant_text", payload: { text, parent_tool_use_id: null } }),
  }));
}

export function createResumeApi(fetcher: typeof fetch) {
  const request = createConversationRequest(fetcher);
  const read = <T>(path: string, schema: z.ZodType<T>, signal: AbortSignal) =>
    request(
      path,
      "GET",
      undefined,
      async (response) => schema.parse(await response.json()),
      signal,
    );
  return {
    projects: async (signal: AbortSignal) =>
      (await read("/projects", projectList, signal)).projects,
    listSukuna: createLifecycleApi(fetcher).projectConversations,
    listCli: (project: string, provider: Provider, cursor: string | null, signal: AbortSignal) =>
      read(
        sessions(project, provider) +
          (cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`),
        cliSessionListSchema,
        signal,
      ),
    workspaces: createWorktreeApi(fetcher).list,
    async previewSukuna(id: string, signal: AbortSignal): Promise<ResumePreview> {
      const url = conversations(id);
      const { conversation } = await read(url, detail, signal);
      const events: Event[] = [];
      let after = 0;
      while (after < conversation.lastSeq) {
        signal.throwIfAborted();
        const pageData = await read(`${url}/events?after=${after}&limit=2000`, page, signal);
        signal.throwIfAborted();
        events.push(...pageData.events.filter(({ seq }) => seq <= conversation.lastSeq));
        const next = pageData.events.at(-1)?.seq;
        if (!pageData.hasMore || !next || next <= after) break;
        after = next;
      }
      return { id, cwd: conversation.cwd, events };
    },
    async previewCli(
      project: string,
      provider: Provider,
      id: string,
      signal: AbortSignal,
    ): Promise<ResumePreview> {
      const { messages } = await read(
        history(project, provider, id),
        cliSessionHistorySchema,
        signal,
      );
      return { cwd: "", events: cliEvents(messages) };
    },
    openCli: (project: string, provider: Provider, id: string, input: OpenCliSession) =>
      request(history(project, provider, id) + "/open", "POST", input, async (response) =>
        openedCliSessionSchema.parse(await response.json()),
      ),
  };
}
export type ResumeApi = ReturnType<typeof createResumeApi>;
