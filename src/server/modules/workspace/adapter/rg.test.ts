import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { expect, it } from "vite-plus/test";
import { createRg } from "./rg";

it("rg の一覧にないパスだけを調べて Git が無視しないリンクを補う", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sukuna-rg-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd });
    writeFileSync(join(cwd, ".gitignore"), "ignored-link\n");
    writeFileSync(join(cwd, "listed.txt"), "file\n");
    writeFileSync(join(cwd, "replaced.txt"), "old file\n");
    symlinkSync("listed.txt", join(cwd, "ignored-link"));
    execFileSync("git", ["add", "-f", "--", "listed.txt", "replaced.txt", "ignored-link"], { cwd });
    unlinkSync(join(cwd, "replaced.txt"));
    symlinkSync("missing.txt", join(cwd, "replaced.txt"));
    symlinkSync("listed.txt", join(cwd, "untracked-link"));
    const inspected: string[] = [];
    const search = createRg(undefined, undefined, undefined, (path) => {
      inspected.push(relative(cwd, path));
      return lstat(path);
    });

    const result = await search.files(cwd);

    expect(result._unsafeUnwrap()).toEqual([
      ".gitignore",
      "listed.txt",
      "replaced.txt",
      "untracked-link",
    ]);
    expect(inspected.sort()).toEqual(["ignored-link", "replaced.txt", "untracked-link"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

const early = { path: "src/z.ts", line: 2, col: 0, text: "hit before deadline" };
const earlier = { path: "src/a.ts", line: 3, col: 0, text: "hit collected first" };
const late = { path: "src/c.ts", line: 1, col: 0, text: "hit after deadline" };
function rgLine(match: typeof early): string {
  return `${JSON.stringify({ type: "match", data: { path: { text: match.path }, lines: { text: `${match.text}\n` }, line_number: match.line, submatches: [{ start: 0 }] } })}\n`;
}

it.each([
  {
    name: "9999msでは後続の結果も採用する",
    elapsed: 9_999,
    before: [rgLine(early), rgLine(earlier)],
    after: rgLine(late),
    matches: [earlier, late, early],
    timedOut: false,
  },
  {
    name: "10000msでは期限前の結果を残し後着を除く",
    elapsed: 10_000,
    before: [rgLine(early), rgLine(earlier)],
    after: rgLine(late),
    matches: [earlier, early],
    timedOut: true,
  },
  {
    name: "最初の結果が期限後なら空の結果になる",
    elapsed: 10_000,
    before: [],
    after: rgLine(late),
    matches: [],
    timedOut: true,
  },
  {
    name: "期限前に未完だった行を後着のchunkで完成させない",
    elapsed: 10_000,
    before: [rgLine(early), rgLine(earlier).slice(0, 30)],
    after: rgLine(earlier).slice(30) + rgLine(late),
    matches: [early],
    timedOut: true,
  },
])("rgの検索は $name", async ({ elapsed, before, after, matches, timedOut }) => {
  const lifecycle: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      lifecycle.push("kill");
    },
  });
  let deadline = Infinity;
  let expire = () => {};
  const search = createRg(
    {
      schedule(callback, milliseconds) {
        deadline = milliseconds;
        expire = callback;
        return () => {
          lifecycle.push("cancel");
        };
      },
    },
    {},
    () => child,
  );

  const pending = search.content("/workspace", "hit");
  for (const chunk of before) child.stdout.emit("data", chunk);
  if (elapsed >= deadline) expire();
  child.stdout.emit("data", after);
  child.emit("close", timedOut ? null : 0);
  const result = await pending;

  expect({ result: result._unsafeUnwrap(), lifecycle }).toEqual({
    result: { matches, truncated: false, timedOut },
    lifecycle: timedOut ? ["kill", "cancel"] : ["cancel"],
  });
});
