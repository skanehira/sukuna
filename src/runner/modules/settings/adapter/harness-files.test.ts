import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { sameRealPath } from "./harness-files";

let root: string;
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("init のプラグインのパスと渡した版のパスは、シンボリックリンクをたどった実体のパスで比べる", () => {
  root = mkdtempSync(join(tmpdir(), "sukuna-real-path-"));
  const version = join(root, "versions", "abc");
  const other = join(root, "versions", "def");
  mkdirSync(version, { recursive: true });
  mkdirSync(other);
  symlinkSync(join(root, "versions"), join(root, "link"));

  expect(sameRealPath(join(root, "link", "abc"), version)).toBe(true);
  expect(sameRealPath(other, version)).toBe(false);
});
