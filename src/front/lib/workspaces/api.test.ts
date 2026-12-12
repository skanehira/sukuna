import { it, expect, vi } from "vite-plus/test";
import { createWorkspaceApi, scopedRequest } from "./api";
it("PC の横断 GET だけに workspaceId を足して元の検索条件と書き込みを保つ", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({}));
  const request = scopedRequest(fetcher, "a");
  const urls = [
    "/api/inbox?closed=all",
    "/api/projects",
    "/api/notifications",
    "/api/usage",
    "/api/search?q=x",
    "/api/usage/windows",
    "/api/projects/p",
  ];
  for (const url of urls) await request(url);
  await request("/api/projects", { method: "POST" });
  expect(fetcher.mock.calls.map((args) => args[0])).toEqual([
    "/api/inbox?closed=all&workspaceId=a",
    "/api/projects?workspaceId=a",
    "/api/notifications?workspaceId=a",
    "/api/usage?workspaceId=a",
    "/api/search?q=x&workspaceId=a",
    "/api/usage/windows",
    "/api/projects/p",
    "/api/projects",
  ]);
});

it("壊れた URL の所属確認で 400 が返ったら表示せず、通信障害だけを再試行する", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ error: { code: "invalid_input", message: "形式違反" } }, { status: 400 }),
    )
    .mockRejectedValueOnce(new Error("通信失敗"));
  const api = createWorkspaceApi(fetcher);
  expect(await api.contains("workspace", "conversation", "c1")).toBe(false);
  await expect(api.contains("workspace", "conversation", "c1")).rejects.toThrow("通信失敗");
});

it("プロジェクトから先に開いた共有シェルは、ホームからも開いた記録と端末の存在を確かめて戻す", async () => {
  const fetcher = vi.fn<typeof fetch>(async (path, init) => {
    if (init?.method === "HEAD")
      return new Response(null, { status: path === "/api/terminals/shared" ? 204 : 404 });
    return Response.json({ projects: [], urgent: [], homeTerminals: [] });
  });
  const api = createWorkspaceApi(fetcher, (id) => id === "shared" || id === "discarded");
  expect([
    await api.homeTerminal("shared", "B"),
    await api.homeTerminal("discarded", "B"),
    await api.homeTerminal("other", "B"),
  ]).toEqual([true, false, false]);
});
