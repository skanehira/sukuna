import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { findDictionary, type DictionaryLookup } from "./dictionary";
import { createLearningStore, learningFileNames } from "./learning-store";

export type ImeDependencies = { dictionary: DictionaryLookup; learningDir: string };

const maxLearningBytes = 4 * 1024 * 1024;
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const learningSchema = z.strictObject({
  files: z
    .array(z.strictObject({ name: z.enum(learningFileNames), content: z.string().regex(base64) }))
    .refine((files) => new Set(files.map(({ name }) => name)).size === files.length),
});
const invalidLearning = {
  error: { code: "invalid_input", message: "日本語入力の学習の形が正しくありません" },
};
const compress = promisify(gzip);

export function createImeRoutes(deps: ImeDependencies) {
  const app = new Hono();
  const learning = createLearningStore(deps.learningDir);
  app.get("/ime/dictionary", async (c) => {
    const search = await findDictionary(deps.dictionary);
    if (search.kind === "missing")
      return c.json(
        {
          error: {
            code: "ime_dictionary_missing",
            message: "日本語入力の辞書が見つかりません。Mac に anthy-unicode を入れてください",
          },
        },
        404,
      );
    const unreadable = c.json(
      { error: { code: "internal", message: "日本語入力の辞書を読めませんでした" } },
      500,
    );
    if (search.kind === "unreadable") return unreadable;
    const etag = `"${search.file.size.toString(16)}-${Math.trunc(search.file.modified).toString(16)}"`;
    const headers = {
      ETag: etag,
      "Cache-Control": "no-cache",
      Vary: "Accept-Encoding",
    };
    if (c.req.header("If-None-Match") === etag) return c.body(null, 304, headers);
    let bytes: Buffer;
    try {
      bytes = await readFile(search.file.path);
    } catch {
      return unreadable;
    }
    const gzipped = /\bgzip\b/.test(c.req.header("Accept-Encoding") ?? "");
    const body = gzipped ? await compress(bytes) : bytes;
    return c.body(new Uint8Array(body), 200, {
      ...headers,
      "Content-Type": "application/octet-stream",
      ...(gzipped ? { "Content-Encoding": "gzip" } : {}),
    });
  });
  app.get("/ime/learning", async (c) => {
    try {
      const files = await learning.read();
      return c.json(
        {
          files: files.map(({ name, content }) => ({ name, content: content.toString("base64") })),
        },
        200,
        { "Cache-Control": "no-store" },
      );
    } catch {
      return c.json(
        { error: { code: "internal", message: "日本語入力の学習を読み込めませんでした" } },
        500,
      );
    }
  });
  app.put(
    "/ime/learning",
    bodyLimit({ maxSize: maxLearningBytes, onError: (c) => c.json(invalidLearning, 400) }),
    async (c) => {
      const parsed = learningSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json(invalidLearning, 400);
      try {
        await learning.write(
          parsed.data.files.map(({ name, content }) => ({
            name,
            content: Buffer.from(content, "base64"),
          })),
        );
        return c.body(null, 204);
      } catch {
        return c.json(
          { error: { code: "internal", message: "日本語入力の学習を保存できませんでした" } },
          500,
        );
      }
    },
  );
  return app;
}
