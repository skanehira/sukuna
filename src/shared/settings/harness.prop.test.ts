import { fc, it } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { harnessSource, readHarnessRepository } from "./harness";

const owner = fc.stringMatching(/^[A-Za-z0-9-]{1,20}$/);
const repo = fc.stringMatching(/^[A-Za-z0-9._-]{1,20}$/);
const space = fc.stringMatching(/^[ \t\n]{0,3}$/);

it.prop([owner, repo, space, space])(
  "前後に空白のある owner/repo は、空白を除いて保存し GitHub の URL から取得する",
  (name, repository, before, after) => {
    const value = `${name}/${repository}`;
    expect(readHarnessRepository(`${before}${value}${after}`)).toEqual({ ok: true, value });
    expect(harnessSource(value, "/home/me")).toBe(`https://github.com/${value}.git`);
  },
);
