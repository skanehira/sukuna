import { resolve } from "node:path";
import { resolveConfig } from "vite";
import { expect, it } from "vite-plus/test";

const root = resolve(import.meta.dirname, "../..");

it("設定ファイルを使わない Vite は、開発サーバーの依存の事前変換の置き場所に書かない", async () => {
  const project = await resolveConfig(
    { root, configFile: resolve(root, "vite.config.ts") },
    "serve",
  );
  const bare = await resolveConfig({ root, configFile: false }, "serve");

  expect(project.cacheDir).not.toBe(bare.cacheDir);
});
