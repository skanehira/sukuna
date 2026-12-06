import { Hono, type Context } from "hono";
import type { Result } from "neverthrow";
import type { WorkspaceDependencies, WorkspaceError } from "../domain/ports";
import { listDirectory } from "../usecase/list-directory";
import { listFiles } from "../usecase/list-files";
import { listChanges } from "../usecase/list-changes";
import { readFile } from "../usecase/read-file";
import { readLocalImage, readWorkspaceImage, type ImageFile } from "../usecase/read-image";
import { searchContent } from "../usecase/search-content";

function response<T>(c: Context, result: Result<T, WorkspaceError>) {
  const status = { invalid_input: 400, not_found: 404, conflict: 409, internal: 500 } as const;
  if (result.isErr()) return c.json({ error: result.error }, status[result.error.code]);
  return c.json(result.value);
}

function fromApp(c: Context): boolean {
  const referer = c.req.header("referer");
  if (!referer || !URL.canParse(referer)) return false;
  return new URL(referer).origin === new URL(c.req.url).origin;
}

function imageResponse(
  c: Context,
  read: () => Promise<Result<ImageFile, WorkspaceError>>,
): Promise<Response> | Response {
  if (!fromApp(c))
    return c.json(
      { error: { code: "unauthorized", message: "この画像はアプリの画面からだけ読めます" } },
      401,
    );
  return read().then((result) => {
    if (result.isErr()) return response(c, result);
    const { bytes, type, modified } = result.value;
    const seconds = Math.floor(modified / 1000) * 1000;
    const since = Date.parse(c.req.header("if-modified-since") ?? "");
    c.header("Cache-Control", "no-cache");
    c.header("Last-Modified", new Date(seconds).toUTCString());
    if (!Number.isNaN(since) && since >= seconds) return c.body(null, 304);
    c.header("Content-Type", type);
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(new Uint8Array(bytes));
  });
}

export function createLocalImageRoutes(deps: WorkspaceDependencies): Hono {
  const app = new Hono();
  app.get("/local-images", (c) =>
    imageResponse(c, () => readLocalImage(c.req.query("path") ?? "", deps.fs)),
  );
  return app;
}

export function createWorkspaceRoutes(deps: WorkspaceDependencies): Hono {
  const app = new Hono();
  app.get("/:id/files", async (c) => {
    return response(c, await listFiles(c.req.param("id"), deps));
  });
  app.get("/:id/files/content", async (c) =>
    response(c, await readFile(c.req.param("id"), c.req.query("path") ?? "", deps)),
  );
  app.get("/:id/files/image", (c) =>
    imageResponse(c, () => readWorkspaceImage(c.req.param("id"), c.req.query("path") ?? "", deps)),
  );
  app.get("/:id/directory", async (c) =>
    response(c, await listDirectory(c.req.param("id"), c.req.query("path") ?? "", deps)),
  );
  app.get("/:id/changes", async (c) => response(c, await listChanges(c.req.param("id"), deps)));
  app.get("/:id/search", async (c) =>
    response(
      c,
      await searchContent(
        c.req.param("id"),
        { mode: c.req.query("mode") ?? "", q: c.req.query("q") ?? "" },
        deps,
      ),
    ),
  );
  return app;
}
