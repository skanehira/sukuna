import { describe, expect, it } from "vite-plus/test";
import type { PublicStatusLine, UsageWindows } from "../../../shared/status-line";
import { formatStatusLine } from "./format";

const now = Date.parse("2026-12-01T09:00:00+09:00");
const sevenDayReset = Date.parse("2026-12-06T16:00:00+09:00");
const fiveHourReset = Date.parse("2026-12-01T18:00:00+09:00");
const conversation: PublicStatusLine = {
  model: "Opus 5.5",
  effort: "high",
  thinking: true,
  fast: false,
  apiDurationMs: 397_000,
  costUsd: 3.57,
  contextPercent: 15.2,
  sessionId: "a02857f8-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
};
const windows: UsageWindows = {
  fiveHour: null,
  sevenDay: { percent: 78, resetsAt: sevenDayReset },
  observedAt: now,
};
const format = (
  overrides: Partial<PublicStatusLine> | null,
  usage: UsageWindows | null = windows,
  at = now,
) =>
  formatStatusLine({
    conversation: overrides === null ? null : { ...conversation, ...overrides },
    windows: { claude: usage, codex: null },
    providers: ["claude"],
    conversationProvider: overrides === null ? undefined : "claude",
    now: at,
    timeZone: "Asia/Tokyo",
  });

describe("ステータスラインの文字列", () => {
  it("会話の全要素を、Claude Code と同じ順と書式で ` | ` で区切って並べる", () => {
    expect(format({})).toBe(
      "6m37s | $3.57 | ctx:15% | 7d:78% →12/6 16:00 | Opus 5.5, high, think | sid:a02857f8",
    );
  });

  it("会話が無ければ、利用枠の要素だけを出す", () => {
    expect(format(null)).toBe("7d:78% →12/6 16:00");
  });

  it("利用枠も会話も無ければ、空の文字列になる", () => {
    expect(format(null, null)).toBe("");
  });

  it.each([
    {
      name: "番が終わっていない会話は、経過時間・料金・コンテキストを区切りごと出さない",
      values: { apiDurationMs: null, costUsd: null, contextPercent: null, effort: null },
      usage: windows,
      expected: "7d:78% →12/6 16:00 | Opus 5.5, think | sid:a02857f8",
    },
    {
      name: "利用枠が無ければ、利用枠の要素を区切りごと出さない",
      values: {},
      usage: null,
      expected: "6m37s | $3.57 | ctx:15% | Opus 5.5, high, think | sid:a02857f8",
    },
    {
      name: "モデルの 4 項目がどれも無ければ、モデルの要素を区切りごと出さない",
      values: { model: null, effort: null, thinking: false, fast: null },
      usage: windows,
      expected: "6m37s | $3.57 | ctx:15% | 7d:78% →12/6 16:00 | sid:a02857f8",
    },
    {
      name: "セッションの識別子がまだ無ければ、セッションの要素を出さない",
      values: { sessionId: null },
      usage: windows,
      expected: "6m37s | $3.57 | ctx:15% | 7d:78% →12/6 16:00 | Opus 5.5, high, think",
    },
  ])("$name", ({ values, usage, expected }) => {
    expect(format(values, usage)).toBe(expected);
  });

  it.each([
    { apiDurationMs: 59_999, expected: "59s" },
    { apiDurationMs: 60_000, expected: "1m00s" },
    { apiDurationMs: 3_599_999, expected: "59m59s" },
    { apiDurationMs: 3_600_000, expected: "1h00m" },
    { apiDurationMs: 3_900_000, expected: "1h05m" },
  ])("経過時間 $apiDurationMs ミリ秒は $expected と書く", ({ apiDurationMs, expected }) => {
    expect(format({ apiDurationMs }, null).split(" | ")[0]).toBe(expected);
  });

  it.each([
    { costUsd: 0, expected: "<$0.01" },
    { costUsd: 0.01, expected: "$0.01" },
    { costUsd: 3.567, expected: "$3.57" },
  ])("料金 $costUsd ドルは $expected と書く", ({ costUsd, expected }) => {
    expect(format({ costUsd }, null).split(" | ")[1]).toBe(expected);
  });

  it.each([
    { contextPercent: 0, expected: "ctx:0%" },
    { contextPercent: 15.99, expected: "ctx:15%" },
    { contextPercent: 103.4, expected: "ctx:103%" },
  ])("コンテキストの使用率 $contextPercent は $expected と書く", ({ contextPercent, expected }) => {
    expect(format({ contextPercent }, null).split(" | ")[2]).toBe(expected);
  });

  it.each([
    {
      name: "2 つの窓は 5h を先に置き、`, ` で区切る",
      usage: {
        fiveHour: { percent: 36.9, resetsAt: fiveHourReset },
        sevenDay: { percent: 0, resetsAt: sevenDayReset },
      },
      at: now,
      expected: "5h:36% →12/1 18:00, 7d:0% →12/6 16:00",
    },
    {
      name: "戻る時刻が分からない窓は ` →` 以降を出さない",
      usage: { fiveHour: null, sevenDay: { percent: 78, resetsAt: null } },
      at: now,
      expected: "7d:78%",
    },
    {
      name: "戻る時刻を過ぎた窓は、使用率を出したまま ` →` 以降だけを消す",
      usage: {
        fiveHour: { percent: 36, resetsAt: fiveHourReset },
        sevenDay: { percent: 78, resetsAt: sevenDayReset },
      },
      at: fiveHourReset,
      expected: "5h:36%, 7d:78% →12/6 16:00",
    },
    {
      name: "戻る時刻の 1 ミリ秒前は、まだ時刻を出す",
      usage: { fiveHour: { percent: 36, resetsAt: fiveHourReset }, sevenDay: null },
      at: fiveHourReset - 1,
      expected: "5h:36% →12/1 18:00",
    },
    {
      name: "時と分は 2 桁、月と日は 0 を付けずに書く",
      usage: {
        fiveHour: { percent: 5, resetsAt: Date.parse("2027-01-02T03:04:00+09:00") },
        sevenDay: null,
      },
      at: now,
      expected: "5h:5% →1/2 03:04",
    },
  ])("$name", ({ usage, at, expected }) => {
    expect(format(null, { ...usage, observedAt: now }, at)).toBe(expected);
  });

  it("戻る時刻は、指定した地域の時刻で書く", () => {
    expect(
      formatStatusLine({
        conversation: null,
        windows: { claude: windows, codex: null },
        providers: ["claude"],
        now,
        timeZone: "UTC",
      }),
    ).toBe("7d:78% →12/6 07:00");
  });

  it.each([
    {
      name: "表示名の ` (` 以降を落とす",
      values: { model: "Opus 5.5 (1M context)" },
      expected: "Opus 5.5, high, think",
    },
    {
      name: "fast mode なら fast を足し、無効の思考は落とす",
      values: { thinking: false, fast: true },
      expected: "Opus 5.5, high, fast",
    },
  ])("モデルの要素は、$name", ({ values, expected }) => {
    expect(format({ ...values, sessionId: null }, null).split(" | ")[3]).toBe(expected);
  });
});

it("一覧では利用枠を Claude Code、Codex の順に名前付きで出す", () => {
  expect(
    formatStatusLine({
      conversation: null,
      windows: {
        claude: windows,
        codex: { ...windows, sevenDay: { percent: 12, resetsAt: null } },
      },
      providers: ["claude", "codex"],
      now,
      timeZone: "Asia/Tokyo",
    }),
  ).toBe("claude 7d:78% →12/6 16:00 | codex 7d:12%");
});

it.each([
  { view: "一覧", conversationProvider: undefined, expected: "7d:78% →12/6 16:00" },
  {
    view: "登録から外れた Codex の会話",
    conversationProvider: "codex" as const,
    expected: "codex 7d:12%",
  },
])("$view では対象のプロバイダーの利用枠だけを出す", ({ conversationProvider, expected }) => {
  expect(
    formatStatusLine({
      conversation: null,
      conversationProvider,
      windows: {
        claude: windows,
        codex: { ...windows, sevenDay: { percent: 12, resetsAt: null } },
      },
      providers: ["claude"],
      now,
      timeZone: "Asia/Tokyo",
    }),
  ).toBe(expected);
});
