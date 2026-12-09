import { describe, expect, it } from "vite-plus/test";
import {
  harnessSource,
  harnessVersionText,
  harnessView,
  readHarnessRepository,
  type HarnessState,
  type HarnessView,
} from "./harness";

describe("ハーネスのリポジトリの値", () => {
  it.each([
    ["https の URL", "https://example.com/me/harness.git", "https://example.com/me/harness.git"],
    ["ssh の URL", "ssh://git@example.com/me/harness.git", "ssh://git@example.com/me/harness.git"],
    ["scp の形の URL", "git@github.com:me/harness.git", "git@github.com:me/harness.git"],
    ["~/ で始まる絶対パス", "~/dev/harness", "/home/me/dev/harness"],
  ])("%s は書いたまま保存し、取得に使う場所へ直す", (_label, value, source) => {
    expect(readHarnessRepository(value)).toEqual({ ok: true, value });
    expect(harnessSource(value, "/home/me")).toBe(source);
  });

  it("null は設定を外す", () => {
    expect(readHarnessRepository(null)).toEqual({ ok: true, value: null });
  });

  it.each([
    ["repo に / を含む", "me/harness/extra"],
    ["repo に使えない文字を含む", "me/har ness"],
    ["~ だけで始まるパス", "~harness"],
    ["https の後ろが空", "https://"],
    ["git@ にパスが無い", "git@github.com:"],
    ["http の URL", "http://example.com/harness.git"],
  ])("%s は保存しない", (_label, value) => {
    expect(readHarnessRepository(value)).toEqual({ ok: false });
  });

  it("500 字までは保存し、501 字は保存しない", () => {
    const path = (length: number) => `/${"あ".repeat(length - 1)}`;
    expect(readHarnessRepository(path(500))).toEqual({ ok: true, value: path(500) });
    expect(readHarnessRepository(path(501))).toEqual({ ok: false });
  });
});

describe("GET /api/settings の harness", () => {
  const state: HarnessState = {
    repository: "skanehira/harness",
    status: "failed",
    current: {
      name: "harness",
      version: "0.1.0",
      commit: "40c3e04f0d6a2b1c9e8f7a6b5c4d3e2f1a0b9c8d",
      path: "/state/harness/versions/40c3e04f0d6a2b1c9e8f7a6b5c4d3e2f1a0b9c8d",
      preparedAt: 1_000,
    },
    error: { message: "接続できません", at: 2_000 },
  };

  it("取得の状態から path を除いて写す", () => {
    expect(harnessView("skanehira/harness", state)).toEqual({
      repository: "skanehira/harness",
      status: "failed",
      current: {
        name: "harness",
        version: "0.1.0",
        commit: "40c3e04f0d6a2b1c9e8f7a6b5c4d3e2f1a0b9c8d",
        preparedAt: 1_000,
      },
      error: { message: "接続できません", at: 2_000 },
    });
  });

  it("取得の状態が別のリポジトリのものなら preparing にする", () => {
    expect(harnessView("skanehira/harness", { ...state, repository: "me/other" })).toEqual({
      repository: "skanehira/harness",
      status: "preparing",
      current: null,
      error: null,
    });
  });
});

describe("ハーネスの版の行", () => {
  const current = {
    name: "harness",
    version: "0.1.0",
    commit: "40c3e04f0d6a2b1c9e8f7a6b5c4d3e2f1a0b9c8d",
    preparedAt: 1_000,
  };
  const error = { message: "接続できません", at: 2_000 };
  const view = (patch: Partial<HarnessView>): HarnessView => ({
    repository: "skanehira/harness",
    status: "ready",
    current: null,
    error: null,
    ...patch,
  });
  const formatTime = (at: number) => `時刻${at}`;

  it.each([
    ["版の無い取得中", view({ status: "preparing" }), "取得中"],
    [
      "version の無い版",
      view({ current: { ...current, version: null } }),
      "版なし (40c3e04、時刻1000 から使用)",
    ],
    ["版の無い失敗", view({ status: "failed", error }), "取得に失敗: 接続できません (時刻2000)"],
    [
      "版のある失敗",
      view({ status: "failed", current, error }),
      "0.1.0 (40c3e04)  取得に失敗: 接続できません (時刻2000)",
    ],
  ])("%s の値", (_label, value, text) => {
    expect(harnessVersionText(value, formatTime)).toBe(text);
  });
});
