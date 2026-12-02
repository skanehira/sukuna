import { describe, expect, it } from "vite-plus/test";
import { ScriptedGit } from "../../../../test/scripted-git";
import { createDesignGit } from "./git-cli";
import diffs from "./design-git-diffs.json";

const readDiff = async (stdout: string) => {
  const git = new ScriptedGit([{ match: /diff --patch-with-raw/, stdout }]);
  const files = await createDesignGit(git).diff("/repo", "base", "head");
  return { files, args: git.calls[0]!.args };
};

describe("設計の差分の git のアダプタ", () => {
  it("利用者の diff の設定に左右されない差分を、基準から先頭まで頼む", async () => {
    const { args } = await readDiff("");
    expect(args).toEqual([
      "-c",
      "diff.suppressBlankEmpty=false",
      "diff",
      "--patch-with-raw",
      "-z",
      "--find-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-relative",
      "--submodule=short",
      "--no-indent-heuristic",
      "--output-indicator-new=+",
      "--output-indicator-old=-",
      "--output-indicator-context= ",
      "base",
      "head",
      "--",
    ]);
  });

  it("コミットが無く git が失敗すると差分を返さない", async () => {
    const git = new ScriptedGit([
      { match: /diff --patch-with-raw/, stderr: "fatal: bad object head", exitCode: 128 },
    ]);
    expect(await createDesignGit(git).diff("/repo", "base", "head")).toBeNull();
  });

  it("改行を含む改名とバイナリを1件ずつ返す", async () => {
    expect((await readDiff(diffs.renameAndBinary)).files).toEqual([
      { path: "binary.bin", status: "added", binary: true, hunks: [] },
      { path: "設計\nの改名.md", status: "renamed", binary: false, hunks: [] },
    ]);
  });

  it("diffの設定にかかわらず空の共通行と元の行番号を返す", async () => {
    expect((await readDiff(diffs.blankContext)).files?.[0]?.hunks[0]?.lines).toEqual([
      { kind: "ctx", oldNo: 1, newNo: 1, text: "first" },
      { kind: "ctx", oldNo: 2, newNo: 2, text: "" },
      { kind: "del", oldNo: 3, newNo: null, text: "old" },
      { kind: "add", oldNo: null, newNo: 3, text: "new" },
      { kind: "ctx", oldNo: 4, newNo: 4, text: "" },
      { kind: "ctx", oldNo: 5, newNo: 5, text: "last" },
    ]);
  });

  it("Gitが引用しないUnicodeの区切り記号を含むパスをそのまま返す", async () => {
    expect((await readDiff(diffs.unicodeSeparator)).files).toEqual([
      {
        path: "設計 資料.md",
        status: "added",
        binary: false,
        hunks: [
          {
            oldStart: 0,
            newStart: 1,
            oldLines: 0,
            newLines: 1,
            lines: [{ kind: "add", oldNo: null, newNo: 1, text: "sample" }],
          },
        ],
      },
    ]);
  });

  it("ファイルの種類の変更を1ファイルにまとめ、削除と追加の両方を返す", async () => {
    expect((await readDiff(diffs.typeChange)).files).toEqual([
      expect.objectContaining({
        path: "design.md",
        status: "modified",
        binary: false,
        hunks: [
          {
            oldStart: 1,
            oldLines: 3,
            newStart: 0,
            newLines: 0,
            lines: [
              { kind: "del", oldNo: 1, newNo: null, text: "first" },
              { kind: "del", oldNo: 2, newNo: null, text: "old" },
              { kind: "del", oldNo: 3, newNo: null, text: "last" },
            ],
          },
          {
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: 1,
            lines: [{ kind: "add", oldNo: null, newNo: 1, text: "target.md" }],
          },
        ],
      }),
    ]);
  });

  it("設計のブランチの先頭は完全な参照名で読み、無ければ null を返す", async () => {
    const git = new ScriptedGit([
      {
        match: /^rev-parse --verify --end-of-options refs\/heads\/design\^\{commit\}$/,
        stdout: `${"a".repeat(40)}\n`,
      },
      { match: /^rev-parse/, stderr: "fatal: Needed a single revision", exitCode: 128 },
    ]);
    const port = createDesignGit(git);
    expect([await port.head("/repo", "design"), await port.head("/repo", "gone")]).toEqual([
      "a".repeat(40),
      null,
    ]);
  });
});
