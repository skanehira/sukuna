import type { ConversationApi, MessageResult } from "./types";
import {
  conversationCommandsSchema,
  conversationDirectorySchema,
  deliveredMessageSequenceHeader,
  deliveredMessageRetractableHeader,
} from "../../../shared/conversation/api";
import { filesResponseSchema } from "../../../shared/files";

export class ConversationApiError extends Error {
  status: number;
  code: string;
  details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export function createConversationRequest(fetcher: typeof fetch) {
  return async function request<T>(
    path: string,
    method = "GET",
    body?: unknown,
    read?: (response: Response) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await fetcher(`/api${path}`, {
      method,
      ...(signal && { signal }),
      ...(body === undefined
        ? {}
        : body instanceof File
          ? { headers: { "Content-Type": body.type }, body }
          : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const value = (await response.json().catch(() => ({
        error: {
          code: response.status === 404 ? "not_found" : "network_error",
          message:
            response.status === 404
              ? "開いた対象が見つかりません。一覧から選び直してください。"
              : "取得できませんでした。再読み込みしてください。",
        },
      }))) as { error: { code: string; message: string; details?: unknown } };
      throw new ConversationApiError(
        response.status,
        value.error.code,
        value.error.message,
        value.error.details,
      );
    }
    if (read) return read(response);
    return response.status === 204 ? (undefined as T) : (response.json() as Promise<T>);
  };
}

export function createConversationApi(fetcher: typeof fetch): ConversationApi {
  const request = createConversationRequest(fetcher);
  const path = (id: string) => `/conversations/${encodeURIComponent(id)}`;
  return {
    get: (id) => request(path(id)),
    events: (id, after) => request(`${path(id)}/events?after=${after}&limit=2000`),
    projects: async () =>
      (await request<{ projects: Awaited<ReturnType<ConversationApi["projects"]>> }>("/projects"))
        .projects,
    start: (projectId, worktree) =>
      request("/conversations", "POST", {
        projectId,
        workspace: { kind: worktree ? "new_worktree" : "project" },
      }),
    switchProvider: (id, provider, expectedRevision) =>
      request(`${path(id)}/provider`, "PUT", { provider, expectedRevision }),
    send: (id, body) =>
      request(`${path(id)}/messages`, "POST", body, async (response) => {
        const result: MessageResult = await response.json();
        if (result.result !== "delivered") return result;
        const seq = Number(response.headers.get(deliveredMessageSequenceHeader));
        const retractable = response.headers.get(deliveredMessageRetractableHeader);
        const date = Date.parse(response.headers.get("Date") ?? "");
        return {
          ...result,
          ...(Number.isSafeInteger(seq) && seq > 0 ? { deliveredSeq: seq } : {}),
          ...(retractable === null ? {} : { retractable: retractable === "true" }),
          ...(Number.isFinite(date) ? { responseDate: date } : {}),
        };
      }),
    retract: (id, clientMessageId, seq) =>
      request(
        `${path(id)}/messages/${encodeURIComponent(clientMessageId)}/retract${seq === undefined ? "" : `?seq=${seq}`}`,
        "POST",
      ),
    saveDraft: (id, body) => request(`${path(id)}/draft`, "PUT", body),
    saveAnswers: (id, questionSeq, answers) =>
      request(`${path(id)}/answers`, "PUT", { questionSeq, answers }),
    sendAnswers: (id, body) => request(`${path(id)}/answers/send`, "POST", body),
    permission: (id, requestId, decision) =>
      request(`${path(id)}/permissions/${encodeURIComponent(requestId)}`, "POST", { decision }),
    stop: (id) => request(`${path(id)}/stop`, "POST"),
    resume: (id) => request(`${path(id)}/resume`, "POST"),
    editQueue: (id, item, body) =>
      request(`${path(id)}/queue/${encodeURIComponent(item)}`, "PATCH", body),
    deleteQueue: (id, item) => request(`${path(id)}/queue/${encodeURIComponent(item)}`, "DELETE"),
    sendStock: (id, input) => request(`${path(id)}/stock/send`, "POST", input),
    upload: (id, file) => request(`${path(id)}/images`, "POST", file),
    commands: async (id) =>
      conversationCommandsSchema.parse(await request<unknown>(`${path(id)}/commands`)),
    files: async (id) => {
      const { files, truncated } = filesResponseSchema.parse(
        await request<unknown>(`${path(id)}/files`),
      );
      return { files, truncated };
    },
    directory: async (id, directory) =>
      conversationDirectorySchema.parse(
        await request<unknown>(`${path(id)}/directory?path=${encodeURIComponent(directory)}`),
      ),
  };
}
