import {
  workspaceSchema,
  workspacesSchema,
  containsSchema,
  type WorkspaceTarget,
} from "../../../shared/api/workspaces";
import { createConversationRequest, ConversationApiError } from "../conversation/api";
import { createInboxApi } from "../inbox-store";

const scopedPaths = new Set([
  "/api/projects",
  "/api/inbox",
  "/api/usage",
  "/api/notifications",
  "/api/search",
]);
export function scopedRequest(request: typeof fetch, id: string): typeof fetch {
  return (input, init) => {
    if (
      typeof input === "string" &&
      (init?.method ?? "GET") === "GET" &&
      scopedPaths.has(input.split("?")[0]!)
    ) {
      return request(
        input + (input.includes("?") ? "&" : "?") + "workspaceId=" + encodeURIComponent(id),
        init,
      );
    }
    return request(input, init);
  };
}
export function createWorkspaceApi(
  fetcher: typeof fetch,
  openedFromHome?: (id: string) => boolean,
) {
  const request = createConversationRequest(fetcher);
  return {
    async list() {
      return workspacesSchema.parse(await request("/workspaces")).workspaces;
    },
    async create(name: string) {
      return workspaceSchema.parse(await request("/workspaces", "POST", { name }));
    },
    async contains(id: string, kind: WorkspaceTarget["kind"], target: string) {
      const path =
        "/workspaces/" +
        encodeURIComponent(id) +
        "/contains?" +
        new URLSearchParams({ kind, target });
      try {
        return containsSchema.parse(await request(path)).included;
      } catch (error) {
        if (error instanceof ConversationApiError && error.status === 400) return false;
        throw error;
      }
    },
    async homeTerminal(id: string, workspaceId: string) {
      if (openedFromHome?.(id)) {
        const response = await fetcher("/api/terminals/" + encodeURIComponent(id), {
          method: "HEAD",
          cache: "no-store",
        });
        if (response.status === 404) return false;
        if (response.status !== 204) throw new Error("ターミナルを確認できませんでした。");
        return true;
      }
      const tree = await createInboxApi(scopedRequest(fetcher, workspaceId)).projects();
      return tree.homeTerminals.some((terminal) => terminal.id === id);
    },
  };
}
