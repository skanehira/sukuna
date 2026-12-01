import { mkdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTempHome, removeTempHome } from "../shared/db/test-helpers";
import { scanSources } from "./dev-watch";

const fixedTime = 1_700_000_000;
let home: string;
let sources: string;
let entry: string;

beforeEach(() => {
  home = createTempHome();
  sources = join(home, "src");
  mkdirSync(join(sources, "nested"), { recursive: true });
  entry = join(sources, "nested", "entry.ts");
  writeFileSync(entry, "export const value = 1;\n");
  utimesSync(entry, fixedTime, fixedTime);
});

afterEach(() => {
  removeTempHome(home);
});

it.each([
  [
    "既存のファイルを大きさの違う内容に書き換える",
    () => {
      writeFileSync(entry, "export const value = 10;\n");
      utimesSync(entry, fixedTime, fixedTime);
    },
  ],
  ["既存のファイルの更新時刻だけを変える", () => utimesSync(entry, fixedTime + 1, fixedTime + 1)],
  ["ファイルを足す", () => writeFileSync(join(sources, "added.sql"), "select 1;\n")],
  ["ファイルを消す", () => rmSync(entry)],
  ["ファイルの名前を変える", () => renameSync(entry, join(sources, "nested", "renamed.ts"))],
  [
    "同じ大きさと更新時刻の一時ファイルで置き換えて保存する",
    () => {
      const temporary = join(sources, "nested", "entry.ts.tmp");
      writeFileSync(temporary, "export const value = 2;\n");
      utimesSync(temporary, fixedTime, fixedTime);
      renameSync(temporary, entry);
    },
  ],
] as const)("%s と、前の走査と違う結果を返す", (_change, change) => {
  const before = scanSources([sources]);
  expect(scanSources([sources])).toBe(before);

  change();

  expect(scanSources([sources])).not.toBe(before);
});

it("見る拡張子でないファイルを足しても、前の走査と同じ結果を返す", () => {
  const before = scanSources([sources]);

  writeFileSync(join(sources, "nested", "notes.md"), "# notes\n");

  expect(scanSources([sources])).toBe(before);
  writeFileSync(join(sources, "nested", "notes.ts"), "export {};\n");
  expect(scanSources([sources])).not.toBe(before);
});

it("行き先の無いシンボリックリンクを足しても、走査を捨てずに前の走査と同じ結果を返す", () => {
  const before = scanSources([sources]);

  symlinkSync(join(sources, "missing.ts"), join(sources, "nested", "link.ts"));

  expect(scanSources([sources])).toBe(before);
  writeFileSync(join(sources, "nested", "added.ts"), "export {};\n");
  expect(scanSources([sources])).not.toBe(before);
});

it("見るフォルダーの 1 つが無いとき、投げずに、その周を捨てたことを表す undefined を返す", () => {
  expect(scanSources([sources])).toEqual(expect.any(String));

  expect(scanSources([sources, join(home, "missing")])).toBeUndefined();
});

it("見るフォルダーの代わりにファイルを渡すと、ENOENT でない例外をそのまま投げる", () => {
  expect(() => scanSources([entry])).toThrow(expect.objectContaining({ code: "ENOTDIR" }));
});
