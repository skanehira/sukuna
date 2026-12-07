import { expect, test, vi } from "vite-plus/test";
import { createFilesApi } from "./api";

test("プロジェクトの範囲の API は、/api/projects/:id の下を読む", async () => {
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ files: ["README.md"], truncated: false, changed: [] }),
  );

  const listed = await createFilesApi(fetcher, "projects").list("p1");

  expect({ listed, urls: fetcher.mock.calls.map(([url]) => url) }).toEqual({
    listed: { files: ["README.md"], truncated: false, changed: [] },
    urls: ["/api/projects/p1/files"],
  });
});
