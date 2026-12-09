import { describe, expect, it } from "vite-plus/test";
import type { AnthyRuntime, LearningFile } from "./anthy-wasm";
import { fakeAnthy } from "./anthy.test-support";
import { createImeEngine } from "./engine";

type Call = { method: string; url: string; body?: string; keepalive?: boolean };
const encoder = new TextEncoder();
const base64 = (text: string) => btoa(String.fromCharCode(...encoder.encode(text)));

function setup({
  dictionary = () => new Response(new Uint8Array([1, 2, 3])),
  learning = () =>
    Response.json({ files: [{ name: "last-record2_default.utf8", content: base64("old") }] }),
  save = () => new Response(null, { status: 204 }),
  broken = false,
}: {
  dictionary?: () => Response;
  learning?: () => Response;
  save?: () => Response | Promise<Response>;
  broken?: boolean;
} = {}) {
  const calls: Call[] = [];
  const notices: [string, string][] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const loads: { dictionary: Uint8Array; learning: readonly LearningFile[] }[] = [];
  const anthy = fakeAnthy({ かんじ: ["漢字", "感じ"] });
  let record = "old";
  let recordName = "last-record2_default.utf8";
  const runtime: AnthyRuntime = {
    port: anthy.port,
    learningFiles: () => [
      { name: recordName, content: encoder.encode(record) },
      ...(anthy.registered.length > 0
        ? [
            {
              name: "private_words_default",
              content: encoder.encode(
                anthy.registered.map((pair) => `${pair.join(" ")}\n`).join(""),
              ),
            },
          ]
        : []),
    ],
  };
  const engine = createImeEngine({
    request: async (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      const method = init?.method ?? "GET";
      calls.push({
        method,
        url,
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
        ...(init?.keepalive ? { keepalive: true } : {}),
      });
      if (url === "/api/ime/dictionary") return dictionary();
      if (method === "GET") return learning();
      return save();
    },
    load: async (dictionaryBytes, learningFiles) => {
      if (broken) throw new Error("both async and sync fetching of the wasm failed");
      loads.push({ dictionary: dictionaryBytes, learning: learningFiles });
      return runtime;
    },
    notify: (message, kind) => notices.push([message, kind]),
    schedule: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const fire = async () => {
    const pending = timers.filter(({ cancelled }) => !cancelled);
    timers.length = 0;
    for (const timer of pending) timer.fn();
    await settle();
  };
  const convert = (reading = "かんじ") => engine.port()!.createContext().convert(reading);
  return {
    engine,
    calls,
    notices,
    timers,
    loads,
    settle,
    fire,
    convert,
    setRecord: (text: string, name = "last-record2_default.utf8") => {
      record = text;
      recordName = name;
    },
  };
}
const puts = (calls: Call[]) => calls.filter(({ method }) => method === "PUT");

describe("部品の読み込み", () => {
  it("オンにすると辞書と学習を取って読み込み、読み込むまでは部品を返さない", async () => {
    const { engine, loads, settle } = setup();
    engine.toggle();
    expect(engine.enabled()).toBe(true);
    expect(engine.port()).toBeNull();
    await settle();
    expect(engine.port()).not.toBeNull();
    expect(
      loads.map(({ dictionary, learning }) => ({
        dictionary: [...dictionary],
        learning: learning.map(({ name, content }) => ({
          name,
          content: new TextDecoder().decode(content),
        })),
      })),
    ).toEqual([
      {
        dictionary: [1, 2, 3],
        learning: [{ name: "last-record2_default.utf8", content: "old" }],
      },
    ]);
  });

  it("読み込みのあいだにもう一度オンにしても、読み込みは 1 度だけ行う", async () => {
    const { engine, calls, settle } = setup();
    engine.toggle();
    engine.toggle();
    engine.toggle();
    await settle();
    expect(calls.filter(({ url }) => url === "/api/ime/dictionary")).toHaveLength(1);
  });

  it("辞書が無ければ応答の文をエラーのお知らせに出してオフに戻し、次にオンにしたときに読み込み直す", async () => {
    let missing = true;
    const message = "日本語入力の辞書が見つかりません。Mac に anthy-unicode を入れてください";
    const { engine, notices, settle } = setup({
      dictionary: () =>
        missing
          ? Response.json({ error: { code: "ime_dictionary_missing", message } }, { status: 404 })
          : new Response(new Uint8Array([9])),
    });
    engine.toggle();
    await settle();
    expect(engine.enabled()).toBe(false);
    expect(notices).toEqual([[message, "error"]]);
    missing = false;
    engine.toggle();
    await settle();
    expect(engine.enabled()).toBe(true);
    expect(engine.port()).not.toBeNull();
  });

  it.each([
    {
      name: "辞書の応答が文を持たない",
      options: { dictionary: () => new Response("", { status: 502 }) },
    },
    { name: "WASM を読めない", options: { broken: true } },
  ])("$name ときは、決まった文をエラーのお知らせに出してオフに戻す", async ({ options }) => {
    const { engine, notices, settle } = setup(options);
    engine.toggle();
    await settle();
    expect(notices).toEqual([["日本語入力を準備できませんでした", "error"]]);
    expect(engine.enabled()).toBe(false);
  });

  it("学習を読めなければお知らせを出し、学習なしで続けて、このタブでは学習を保存しない", async () => {
    const { engine, notices, loads, calls, settle, fire, convert, setRecord } = setup({
      learning: () => new Response("", { status: 500 }),
    });
    engine.toggle();
    await settle();
    expect(notices).toEqual([
      ["日本語入力の学習を読み込めませんでした。この画面では学習を保存しません", "error"],
    ]);
    expect(loads[0].learning).toEqual([]);
    setRecord("new");
    convert();
    await fire();
    engine.pagehide();
    expect(puts(calls)).toEqual([]);
  });
});

describe("学習の保存", () => {
  it("変換の 2 秒後に、変わった学習を送る。2 秒のあいだの変換は同じ送信にまとめ、待ち直さない", async () => {
    const { engine, calls, timers, settle, fire, convert, setRecord } = setup();
    engine.toggle();
    await settle();
    setRecord("first");
    convert();
    convert();
    expect(timers.map(({ ms }) => ms)).toEqual([2000]);
    setRecord("second");
    await fire();
    expect(puts(calls)).toEqual([
      {
        method: "PUT",
        url: "/api/ime/learning",
        body: JSON.stringify({
          files: [{ name: "last-record2_default.utf8", content: base64("second") }],
        }),
      },
    ]);
  });

  it("私的辞書に登録すると、2 秒後に私的辞書を含む学習を送る", async () => {
    const { engine, calls, timers, settle, fire } = setup();
    engine.toggle();
    await settle();
    engine.port()!.registerWord("すまほ", "スマホ");
    expect(timers.map(({ ms }) => ms)).toEqual([2000]);
    await fire();
    expect(puts(calls)).toEqual([
      {
        method: "PUT",
        url: "/api/ime/learning",
        body: JSON.stringify({
          files: [
            { name: "last-record2_default.utf8", content: base64("old") },
            { name: "private_words_default", content: base64("すまほ スマホ\n") },
          ],
        }),
      },
    ]);
  });

  it("学習が前に保存した中身と同じなら送らない", async () => {
    const { engine, calls, settle, fire, convert } = setup();
    engine.toggle();
    await settle();
    convert();
    await fire();
    expect(puts(calls)).toEqual([]);
  });

  it("送っているあいだの変化は、送り終えてから次の保存の予約にする", async () => {
    let finish: (response: Response) => void = () => {};
    const { engine, calls, timers, settle, fire, convert, setRecord } = setup({
      save: () => new Promise((resolve) => (finish = resolve)),
    });
    engine.toggle();
    await settle();
    setRecord("first");
    convert();
    await fire();
    setRecord("second");
    convert();
    expect(timers).toEqual([]);
    finish(new Response(null, { status: 204 }));
    await settle();
    expect(timers.map(({ ms }) => ms)).toEqual([2000]);
    await fire();
    expect(puts(calls)).toHaveLength(2);
  });

  it("送るのに失敗したら、続けて失敗するあいだは 1 度だけお知らせを出し、次の変化のときに送り直す", async () => {
    const { engine, calls, notices, settle, fire, convert, setRecord } = setup({
      save: () => new Response("", { status: 500 }),
    });
    engine.toggle();
    await settle();
    setRecord("first");
    convert();
    await fire();
    convert();
    await fire();
    expect(puts(calls)).toHaveLength(2);
    expect(notices).toEqual([["日本語入力の学習を保存できませんでした", "error"]]);
    expect(engine.enabled()).toBe(true);
    expect(engine.port()).not.toBeNull();
  });

  it("保存に成功した後にまた失敗したら、もう一度お知らせを出す", async () => {
    const statuses = [500, 204, 500];
    const { engine, notices, settle, fire, convert, setRecord } = setup({
      save: () => new Response(null, { status: statuses.shift() }),
    });
    engine.toggle();
    await settle();
    for (const record of ["first", "second", "third"]) {
      setRecord(record);
      convert();
      await fire();
    }
    expect(notices).toEqual([
      ["日本語入力の学習を保存できませんでした", "error"],
      ["日本語入力の学習を保存できませんでした", "error"],
    ]);
  });

  it("変換の後の保存を送り終えてから確定すると、確定の 2 秒後に変わった学習を送る", async () => {
    const { engine, calls, timers, settle, fire, setRecord } = setup();
    engine.toggle();
    await settle();
    const context = engine.port()!.createContext();
    setRecord("converted");
    context.convert("かんじ");
    await fire();
    setRecord("committed");
    context.commit([1]);
    expect(timers.map(({ ms }) => ms)).toEqual([2000]);
    await fire();
    expect(puts(calls).map(({ body }) => body)).toEqual(
      ["converted", "committed"].map((record) =>
        JSON.stringify({ files: [{ name: "last-record2_default.utf8", content: base64(record) }] }),
      ),
    );
  });

  it.each([
    { name: "ちょうど 64KiB", bytes: 49104, sent: true },
    { name: "64KiB を超える", bytes: 49105, sent: false },
  ])(
    "タブを閉じるときは、送っていない変化を keepalive で送る。本文が$name ときは送る=$sent",
    async ({ bytes, sent }) => {
      const record = "x".repeat(bytes);
      const name = "last-record2_default.utf8pad";
      const body = JSON.stringify({ files: [{ name, content: base64(record) }] });
      const { engine, calls, settle, convert, setRecord } = setup();
      engine.toggle();
      await settle();
      setRecord(record, name);
      convert();
      engine.pagehide();
      expect(puts(calls)).toEqual(
        sent ? [{ method: "PUT", url: "/api/ime/learning", body, keepalive: true }] : [],
      );
      expect(new TextEncoder().encode(body).length).toBe(sent ? 64 * 1024 : 64 * 1024 + 4);
    },
  );
});
