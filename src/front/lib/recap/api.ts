import type { RecapResponse } from "../../../shared/recap/api";
import { ConversationApiError } from "../conversation/api";
import type { ReadBody } from "./read-tracking";
export type RecapApi = {
  recent(id: string): Promise<RecapResponse>;
  read(id: string, body: ReadBody, keepalive: boolean): Promise<void>;
  dismiss(id: string, questionId: string): Promise<void>;
};
export function createRecapApi(fetcher: typeof fetch): RecapApi {
  async function request<T>(
    id: string,
    suffix: string,
    method = "GET",
    body?: unknown,
    keepalive = false,
  ): Promise<T> {
    const response = await fetcher(`/api/conversations/${encodeURIComponent(id)}/${suffix}`, {
      method,
      keepalive,
      ...(body === undefined
        ? {}
        : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const value = (await response.json()) as { error: { code: string; message: string } };
      throw new ConversationApiError(response.status, value.error.code, value.error.message);
    }
    return response.status === 204 ? (undefined as T) : (response.json() as Promise<T>);
  }
  return {
    recent: (id) => request(id, "recap"),
    read: (id, body, keepalive) => request(id, "read", "POST", body, keepalive),
    dismiss: (id, questionId) =>
      request(id, `questions/${encodeURIComponent(questionId)}/dismiss`, "POST"),
  };
}
