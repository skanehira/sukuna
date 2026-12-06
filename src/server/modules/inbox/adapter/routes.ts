import { Hono } from "hono";
import type { InboxDependencies } from "../domain/ports";
import { buildInbox } from "../usecase/build-inbox";
import { buildTree } from "../usecase/build-tree";
export function createInboxRoutes(deps: InboxDependencies) {
  const app = new Hono();
  app.onError((_error, c) =>
    c.json(
      { error: { code: "internal", message: "一覧を取得できませんでした。読み直してください。" } },
      500,
    ),
  );
  app.get("/inbox", async (c) => {
    const projectId = c.req.query("project");
    const snapshot = deps.repository.load(projectId);
    if (snapshot.isErr()) return c.json({ error: snapshot.error }, 500);
    if (projectId !== undefined && !snapshot.value.projects.some((p) => p.id === projectId))
      return c.json(
        {
          error: {
            code: "not_found",
            message: "プロジェクトが見つかりません。読み直してください。",
          },
        },
        404,
      );
    return c.json(
      await buildInbox(snapshot.value, deps, {
        ...(projectId === undefined ? {} : { projectId }),
        allClosed: c.req.query("closed") === "all",
      }),
    );
  });
  app.get("/projects", (c) => {
    const snapshot = deps.repository.load();
    if (snapshot.isErr()) return c.json({ error: snapshot.error }, 500);
    return c.json(buildTree(snapshot.value, deps));
  });
  return app;
}
