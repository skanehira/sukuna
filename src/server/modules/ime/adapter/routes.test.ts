import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createApp } from "../../../app";
import { dictionaryCandidates } from "./dictionary";

const record1 = "last-record1_default.utf8";
const record2 = "last-record2_default.utf8";
const privateWords = "private_words_default";
const missingMessage = "日本語入力の辞書が見つかりません。Mac に anthy-unicode を入れてください";

describe("日本語入力の API", () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) {
      chmodSync(home, 0o700);
      for (const name of readdirSync(home)) chmodSync(join(home, name), 0o700);
      rmSync(home, { recursive: true, force: true });
    }
  });
  function fixture(configured: string | null = null) {
    const home = mkdtempSync(join(tmpdir(), "sukuna-ime-"));
    homes.push(home);
    const candidates = [join(home, "first", "anthy.dic"), join(home, "second", "anthy.dic")];
    const app = createApp({
      build: "test",
      ime: { dictionary: { configured, candidates }, learningDir: join(home, "data", "ime") },
    });
    const place = (path: string, bytes: string) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, bytes);
    };
    return { home, app, candidates, place };
  }
  const putLearning = (app: ReturnType<typeof fixture>["app"], body: unknown) =>
    app.request("/api/ime/learning", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  describe("辞書の配信", () => {
    it("候補の場所を決まった順に並べる", () => {
      expect(dictionaryCandidates("/Users/dev")).toEqual([
        "/Users/dev/.local/share/anthy-unicode/anthy.dic",
        "/Users/dev/.nix-profile/share/anthy-unicode/anthy.dic",
        "/opt/homebrew/share/anthy-unicode/anthy.dic",
        "/usr/local/share/anthy-unicode/anthy.dic",
        "/usr/share/anthy-unicode/anthy.dic",
      ]);
    });

    it("最初の候補が無ければ、次の候補の辞書を返す", async () => {
      const { app, candidates, place } = fixture();
      place(candidates[1], "second-dictionary");
      const response = await app.request("/api/ime/dictionary");
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(response.headers.get("Cache-Control")).toBe("no-cache");
      expect(response.headers.get("Vary")).toBe("Accept-Encoding");
      expect(await response.text()).toBe("second-dictionary");
    });

    it("SUKUNA_ANTHY_DIC のファイルを、候補より先に返す", async () => {
      const { home, app, candidates, place } = fixture();
      const configured = join(home, "configured.dic");
      place(configured, "configured-dictionary");
      place(candidates[0], "first-dictionary");
      const configuredApp = createApp({
        build: "test",
        ime: { dictionary: { configured, candidates }, learningDir: join(home, "ime") },
      });
      expect(await (await configuredApp.request("/api/ime/dictionary")).text()).toBe(
        "configured-dictionary",
      );
      expect(await (await app.request("/api/ime/dictionary")).text()).toBe("first-dictionary");
    });

    it("SUKUNA_ANTHY_DIC のファイルが無ければ、候補を探さずに辞書が無いと返す", async () => {
      const { home, candidates, place } = fixture();
      place(candidates[0], "first-dictionary");
      const app = createApp({
        build: "test",
        ime: {
          dictionary: { configured: join(home, "missing.dic"), candidates },
          learningDir: join(home, "ime"),
        },
      });
      const response = await app.request("/api/ime/dictionary");
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: { code: "ime_dictionary_missing", message: missingMessage },
      });
    });

    it("どこにも無ければ辞書が無いと返し、入れた後は再起動せずに返す", async () => {
      const { app, candidates, place } = fixture();
      const missing = await app.request("/api/ime/dictionary");
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({
        error: { code: "ime_dictionary_missing", message: missingMessage },
      });
      place(candidates[1], "installed");
      expect(await (await app.request("/api/ime/dictionary")).text()).toBe("installed");
    });

    it("見つかった辞書を読めなければ、次の候補を探さずに失敗を返す", async () => {
      const { app, candidates, place } = fixture();
      place(candidates[0], "unreadable");
      place(candidates[1], "second-dictionary");
      chmodSync(join(candidates[0], ".."), 0o000);
      const response = await app.request("/api/ime/dictionary");
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: { code: "internal", message: "日本語入力の辞書を読めませんでした" },
      });
    });

    it("gzip を受け付ける要求には、gzip で縮めて返す", async () => {
      const { app, candidates, place } = fixture();
      place(candidates[0], "dictionary-bytes");
      const response = await app.request("/api/ime/dictionary", {
        headers: { "Accept-Encoding": "gzip, deflate" },
      });
      expect(response.headers.get("Content-Encoding")).toBe("gzip");
      expect(gunzipSync(Buffer.from(await response.arrayBuffer())).toString()).toBe(
        "dictionary-bytes",
      );
    });

    it("ETag が一致する要求には、本文なしの 304 を返す", async () => {
      const { app, candidates, place } = fixture();
      place(candidates[0], "dictionary-bytes");
      const first = await app.request("/api/ime/dictionary");
      const etag = first.headers.get("ETag");
      expect(etag).toMatch(/^".+"$/);
      const again = await app.request("/api/ime/dictionary", {
        headers: { "If-None-Match": etag! },
      });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      place(candidates[0], "changed-dictionary-bytes");
      const changed = await app.request("/api/ime/dictionary", {
        headers: { "If-None-Match": etag! },
      });
      expect(changed.status).toBe(200);
      expect(await changed.text()).toBe("changed-dictionary-bytes");
    });
  });

  describe("学習の保存", () => {
    it("保存した学習が無ければ空の一覧を返す", async () => {
      const { app } = fixture();
      const response = await app.request("/api/ime/learning");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ files: [] });
    });

    it("送った学習のファイルを保存し、読み出しで返す", async () => {
      const { app } = fixture();
      const files = [
        { name: record1, content: Buffer.from("record-one").toString("base64") },
        { name: record2, content: Buffer.from("記録").toString("base64") },
      ];
      expect((await putLearning(app, { files })).status).toBe(204);
      expect(await (await app.request("/api/ime/learning")).json()).toEqual({ files });
    });

    it("私的辞書のファイルを送ると保存し、次の読み出しで返す", async () => {
      const files = [
        {
          name: privateWords,
          content: Buffer.from("すまほ #T35*1000 スマホ\n").toString("base64"),
        },
      ];
      const { app } = fixture();
      expect((await putLearning(app, { files })).status).toBe(204);
      expect(await (await app.request("/api/ime/learning")).json()).toEqual({ files });
    });

    it("本文に無い名前のファイルは、保存したものを消す", async () => {
      const { app } = fixture();
      const one = { name: record1, content: Buffer.from("one").toString("base64") };
      const two = { name: record2, content: Buffer.from("two").toString("base64") };
      await putLearning(app, { files: [one, two] });
      expect((await putLearning(app, { files: [two] })).status).toBe(204);
      expect(await (await app.request("/api/ime/learning")).json()).toEqual({ files: [two] });
    });

    it("保存が重なると、どちらも保存して、後に送った方の学習を残す", async () => {
      const { app } = fixture();
      const sent = ["first", "second"].map((text) => ({
        files: [
          { name: record1, content: Buffer.from(`${text}-one`).toString("base64") },
          { name: record2, content: Buffer.from(`${text}-two`.repeat(4096)).toString("base64") },
        ],
      }));
      const statuses = await Promise.all(
        sent.map(async (body) => (await putLearning(app, body)).status),
      );
      expect(statuses).toEqual([204, 204]);
      expect(await (await app.request("/api/ime/learning")).json()).toEqual(sent[1]);
    });

    it("保存に失敗した後も、次の保存を受け付ける", async () => {
      const { home, app } = fixture();
      const files = [{ name: record2, content: Buffer.from("x").toString("base64") }];
      mkdirSync(join(home, "data"), { recursive: true });
      writeFileSync(join(home, "data", "ime"), "");
      expect((await putLearning(app, { files })).status).toBe(500);
      rmSync(join(home, "data", "ime"));
      expect((await putLearning(app, { files })).status).toBe(204);
      expect(await (await app.request("/api/ime/learning")).json()).toEqual({ files });
    });

    it.each([
      ["許していない名前", { files: [{ name: "private_words_default.lock", content: "" }] }],
      [
        "重なる名前",
        {
          files: [
            { name: record2, content: "" },
            { name: record2, content: "" },
          ],
        },
      ],
      ["base64 でない中身", { files: [{ name: record2, content: "not base64!" }] }],
    ])("%sは保存せずに 400 を返す", async (_, body) => {
      const { app } = fixture();
      const response = await putLearning(app, body);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        "invalid_input",
      );
      expect(await (await app.request("/api/ime/learning")).json()).toEqual({ files: [] });
    });

    it.each([
      { name: "ちょうど 4MB", extra: 0, status: 204 },
      { name: "4MB を 1 バイト超える", extra: 1, status: 400 },
    ])("本文が$nameなら $status を返す", async ({ extra, status }) => {
      const { app } = fixture();
      const json = JSON.stringify({
        files: [{ name: record2, content: Buffer.from("x").toString("base64") }],
      });
      const body = json + " ".repeat(4 * 1024 * 1024 + extra - json.length);
      expect((await putLearning(app, body)).status).toBe(status);
    });

    it("学習のファイルを読めなければ 500 を返す", async () => {
      const { home, app } = fixture();
      mkdirSync(join(home, "data", "ime", record2), { recursive: true });
      const response = await app.request("/api/ime/learning");
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: { code: "internal", message: "日本語入力の学習を読み込めませんでした" },
      });
    });

    it("学習のファイルを書けなければ 500 を返す", async () => {
      const { home, app } = fixture();
      mkdirSync(join(home, "data"), { recursive: true });
      writeFileSync(join(home, "data", "ime"), "");
      const response = await putLearning(app, {
        files: [{ name: record2, content: Buffer.from("x").toString("base64") }],
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: { code: "internal", message: "日本語入力の学習を保存できませんでした" },
      });
    });
  });
});
