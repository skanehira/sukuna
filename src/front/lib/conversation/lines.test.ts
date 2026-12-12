import { describe, expect, it } from "vite-plus/test";
import { eventLines, type ResultSource } from "./lines";
import type { Event } from "./types";

const event = (seq: number, value: Omit<Event, "seq" | "createdAt">): Event =>
  ({ ...value, seq, createdAt: 0 }) as Event;
describe("会話の行", () => {
  it("APIエラーの複数行の詳細を一つの停止行に表示する", () => {
    expect(
      eventLines(
        event(4, {
          type: "stopped",
          payload: {
            reason: "api_error",
            detail: "Model unavailable\r\nHTTP 503\nrequest_id=req_test",
          },
        }),
        "c1",
        "/project",
      ),
    ).toEqual([
      {
        kind: "separator",
        text: "止まっています: Model unavailable HTTP 503 request_id=req_test",
        seq: 4,
      },
    ]);
  });

  it.each([
    { from: "claude", to: "codex", label: "Codex" },
    { from: "codex", to: "claude", label: "Claude Code" },
  ] as const)("送り先を $to に切り替えたことを区切りで伝える", ({ from, to, label }) => {
    expect(
      eventLines(
        { type: "provider_changed", payload: { from, to }, seq: 4, createdAt: 1 },
        "c1",
        "/project",
      ),
    ).toEqual([{ kind: "separator", text: `プロバイダーを ${label} に切り替えました`, seq: 4 }]);
  });
  it("AI の発言の本文の行だけに Markdown の印を付け、開発者の発言とツールの行には付けない", () => {
    const marked = (value: Event) =>
      eventLines(value, "c1", "/project").map((line) => line.markdown === true);
    expect(
      marked(
        event(1, {
          type: "assistant_text",
          payload: { text: "**一**\n二", parent_tool_use_id: null },
        }),
      ),
    ).toEqual([false, true, true]);
    expect(
      marked(
        event(2, {
          type: "user_message",
          payload: { text: "**指示**", origin: "developer", images: [] },
        }),
      ),
    ).toEqual([false, false]);
    expect(
      marked(
        event(3, {
          type: "tool_use",
          payload: {
            tool_use_id: "t",
            name: "Bash",
            input: { command: "ls" },
            parent_tool_use_id: null,
          },
        }),
      ),
    ).toEqual([false]);
  });
  it.each(["edit"] as const)("%sの差分の本文を追加行として表示する", (change) => {
    const diff: Event = {
      seq: 4,
      createdAt: 0,
      type: "diff",
      payload: {
        tool_use_id: "tool",
        path: "new.ts",
        change,
        content: "1行目\n2行目\n",
        hunks: [
          {
            old_start: 10,
            old_lines: 0,
            new_start: 10,
            new_lines: 2,
            lines: ["+1行目", "+2行目"],
          },
        ],
        truncated: false,
      },
    };
    expect(eventLines(diff, "c1", "/project")).toEqual([
      { kind: "add", text: "10 +1行目", seq: 4, seqLine: 0 },
      { kind: "add", text: "11 +2行目", seq: 4, seqLine: 1 },
    ]);
  });
  it.each([""])("新規ファイルの空本文と末尾改行を余分な行として数えない (%j)", (content) => {
    const diff: Event = {
      seq: 4,
      createdAt: 0,
      type: "diff",
      payload: {
        tool_use_id: "tool",
        path: "new.ts",
        change: "create",
        content,
        hunks: [],
        truncated: true,
      },
    };
    expect(eventLines(diff, "c1", "/project")).toEqual([]);
  });
  it("（US-047）画像 2 件の発言は、札と本文の行の後に、送った画像の行を貼った順に並べ、画像の API で開く", () => {
    expect(
      eventLines(
        event(1, {
          type: "user_message",
          payload: {
            text: "指示\n次の行",
            images: [
              { path: "images/c1/01J0000000000000000000000A.png", media_type: "image/png" },
              { path: "images/c1/01J0000000000000000000000B.gif", media_type: "image/gif" },
            ],
            origin: "developer",
          },
        }),
        "c1",
        "/project",
      ),
    ).toEqual([
      { kind: "speaker", text: "あなた", seq: 1 },
      { kind: "text", text: "指示", seq: 1, seqLine: 0 },
      { kind: "text", text: "次の行", seq: 1, seqLine: 1 },
      {
        kind: "image",
        text: "画像 1 / 2",
        seq: 1,
        image: {
          url: "/api/conversations/c1/images/01J0000000000000000000000A",
          alt: "画像 1 / 2",
        },
      },
      {
        kind: "image",
        text: "画像 2 / 2",
        seq: 1,
        image: {
          url: "/api/conversations/c1/images/01J0000000000000000000000B",
          alt: "画像 2 / 2",
        },
      },
    ]);
  });
  it("（US-047）本文が空の発言は、札の次を画像の行にする", () => {
    expect(
      eventLines(
        event(1, {
          type: "user_message",
          payload: {
            text: "",
            images: [{ path: "images/c1/01J0000000000000000000000A.png", media_type: "image/png" }],
            origin: "developer",
          },
        }),
        "c1",
        "/project",
      ),
    ).toEqual([
      { kind: "speaker", text: "あなた", seq: 1 },
      {
        kind: "image",
        text: "画像 1 / 1",
        seq: 1,
        image: {
          url: "/api/conversations/c1/images/01J0000000000000000000000A",
          alt: "画像 1 / 1",
        },
      },
    ]);
  });
  it.each([
    [
      "Read",
      { file_path: "/project/src/a.ts" },
      null,
      "/conversations/c1/file?path=src%2Fa.ts&line=1",
    ],
    ["mcp__sukuna__issue_get", { number: 42 }, null, "/issues/42"],
    ["mcp__sukuna__issue_create", {}, '{"issue":{"id":"issue-id","number":43}}', "/issues/43"],
    ["mcp__sukuna__issue_list", {}, null, null],
  ])("%s の行は対象を開く先を決める", (name, input, result, target) => {
    const lines = eventLines(
      event(2, {
        type: "tool_use",
        payload: { tool_use_id: "tool-1", name, input, parent_tool_use_id: null },
      }),
      "c1",
      "/project",
      result,
    );
    expect(lines.map((line) => line.target?.url ?? null)).toEqual([target]);
  });
  it.each([
    { change: "edit", count: 25 },
    { change: "edit", count: 26 },
  ] as const)("$change の差分が $count 行なら25行を超えたときだけ畳む", ({ change, count }) => {
    const diff = event(3, {
      type: "diff",
      payload: {
        tool_use_id: "tool-1",
        path: "a.ts",
        change,
        content: Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n") + "\n",
        hunks: [
          {
            old_start: 1,
            old_lines: 0,
            new_start: 1,
            new_lines: count,
            lines: Array.from({ length: count }, (_, i) => `+line ${i + 1}`),
          },
        ],
        truncated: false,
      },
    });
    const lines = eventLines(diff, "c1", "/project");
    expect(lines.map((line) => line.text)).toEqual(
      count === 25
        ? Array.from({ length: count }, (_, i) => `${i + 1} +line ${i + 1}`)
        : [
            ...Array.from({ length: 10 }, (_, i) => `${i + 1} +line ${i + 1}`),
            "残り 16 行 (Enter か zo で開く)",
          ],
    );
    expect(eventLines(diff, "c1", "/project", null, true).length).toBe(count);
  });
  const result = (
    seq: number,
    payload: Partial<Extract<Event, { type: "tool_result" }>["payload"]>,
  ): Event =>
    event(seq, {
      type: "tool_result",
      payload: {
        tool_use_id: "t",
        is_error: false,
        content: "",
        truncated: false,
        bytes: 0,
        ...payload,
      },
    });
  const bash = event(3, {
    type: "tool_use",
    payload: {
      tool_use_id: "t",
      name: "Bash",
      input: { command: "vp test --run\nvp check" },
      parent_tool_use_id: null,
    },
  }) as Extract<Event, { type: "tool_use" }>;
  it.each([
    { name: "空", payload: {}, text: "  ⎿  (出力なし)" },
    { name: "空白だけの行", payload: { content: "\n  \n\t\n" }, text: "  ⎿  (出力なし)" },
    // cross-product: src/front/lib/conversation/lines.ts:134 が失敗の前置きとツール名と対象を同じ式で並べる
    { name: "失敗した空", payload: { is_error: true }, text: "  ⎿  失敗 (出力なし)" },
    {
      name: "切り詰められた空白だけの行",
      payload: { content: " \n \n", truncated: true },
      text: "  ⎿  (出力なし)  出力の一部は保存されていません",
    },
    {
      name: "1 枚も保存できなかった画像",
      payload: { omitted_images: 2 },
      text: "  ⎿  (出力なし)  画像 2 件は保存できなかったため表示できません",
    },
    {
      name: "空で実行の行に続かない",
      payload: {},
      source: { use: bash, follows: false },
      text: "  ⎿  (出力なし・Bash(vp test --run))",
    },
    // cross-product: src/front/lib/conversation/lines.ts:134 が失敗の前置きとツール名と対象を同じ式で並べる
    {
      name: "失敗した空で実行の行に続かない",
      payload: { is_error: true },
      source: { use: bash, follows: false },
      text: "  ⎿  失敗 (出力なし・Bash(vp test --run))",
    },
    {
      name: "空で実行の行に続く",
      payload: {},
      source: { use: bash, follows: true },
      text: "  ⎿  (出力なし)",
    },
    {
      name: "空で対応する実行の記録が無い",
      payload: {},
      source: { follows: false },
      text: "  ⎿  (出力なし)",
    },
    {
      name: "切り詰められた空白だけの行で実行の行に続かない",
      payload: { content: " \n \n", truncated: true },
      source: { use: bash, follows: false },
      text: "  ⎿  (出力なし・Bash(vp test --run))  出力の一部は保存されていません",
    },
  ])(
    "表示する本文も画像も無い結果が $name なら、開閉しない 1 行だけを出す",
    ({ payload, source, text }) => {
      expect(eventLines(result(4, payload), "c1", "/project", null, true, source)).toEqual([
        { kind: "tool", text, seq: 4 },
      ]);
    },
  );
  it.each([
    { name: "本文の行", payload: { content: "一\n\n二\n三\n" }, source: undefined, count: "3 行" },
    {
      name: "本文と画像",
      payload: { content: "撮った", images: [{ id: "a", media_type: "image/png" }] },
      source: undefined,
      count: "1 行・画像 1 件",
    },
    {
      name: "画像だけ",
      payload: { content: "\n", images: [{ id: "a", media_type: "image/png" }] },
      source: undefined,
      count: "画像 1 件",
    },
    {
      name: "失敗",
      payload: { content: "一\n二", is_error: true },
      source: undefined,
      count: "2 行・失敗",
    },
    {
      name: "実行の行に続かない",
      payload: { content: "一" },
      source: { use: bash, follows: false },
      count: "1 行・Bash(vp test --run)",
    },
    {
      name: "実行の行に続く",
      payload: { content: "一" },
      source: { use: bash, follows: true },
      count: "1 行",
    },
    {
      name: "対応する実行の記録が無い",
      payload: { content: "一" },
      source: { follows: false },
      count: "1 行",
    },
  ])("結果が $name のとき、要約に「$count」を出す", ({ payload, source, count }) => {
    const lines = (open: boolean) =>
      eventLines(result(4, payload), "c1", "/project", null, open, source);
    expect(lines(false)).toEqual([
      { kind: "tool", text: `  ▸ 結果を表示 (${count})`, seq: 4, id: "result:4" },
    ]);
    expect(lines(true)[0]).toEqual({
      kind: "tool",
      text: `  ▾ 結果を隠す (${count})`,
      seq: 4,
      id: "result:4",
    });
  });
  it("（US-014）開いた結果は空白だけの行を詰め、本文の字下げと保存した本文の行番号を保つ", () => {
    expect(
      eventLines(
        result(4, { content: "\n  RUN 会話のテスト\n\n    ✓ 会話を開く\n   \n1 passed\n" }),
        "c1",
        "/project",
        null,
        true,
      ),
    ).toEqual([
      { kind: "tool", text: "  ▾ 結果を隠す (3 行)", seq: 4, id: "result:4" },
      { kind: "tool", text: "  ⎿    RUN 会話のテスト", seq: 4, seqLine: 1 },
      { kind: "tool", text: "         ✓ 会話を開く", seq: 4, seqLine: 3 },
      { kind: "tool", text: "     1 passed", seq: 4, seqLine: 5 },
    ]);
  });
  it("CRLF で区切られた結果を開くと、行末の CR を出さずに行を分ける", () => {
    expect(
      eventLines(result(4, { content: "一\r\n二\r\n三\r\n\r\n" }), "c1", "/project", null, true),
    ).toEqual([
      { kind: "tool", text: "  ▾ 結果を隠す (3 行)", seq: 4, id: "result:4" },
      { kind: "tool", text: "  ⎿  一", seq: 4, seqLine: 0 },
      { kind: "tool", text: "     二", seq: 4, seqLine: 1 },
      { kind: "tool", text: "     三", seq: 4, seqLine: 2 },
    ]);
  });
  it("切り詰められた結果を開くと、本文の後に保存されていない旨を出す", () => {
    expect(
      eventLines(result(4, { content: "一\n二", truncated: true }), "c1", "/project", null, true),
    ).toEqual([
      { kind: "tool", text: "  ▾ 結果を隠す (2 行)", seq: 4, id: "result:4" },
      { kind: "tool", text: "  ⎿  一", seq: 4, seqLine: 0 },
      { kind: "tool", text: "     二", seq: 4, seqLine: 1 },
      { kind: "tool", text: "     出力の一部は保存されていません", seq: 4 },
    ]);
  });
  it("（US-014）Agent と Task の結果の本文は、「⎿」と字下げを付けずに Markdown の行で出し、中の空行を残し、ほかのツールと実行の記録が無い結果は記号のまま空白の行を詰めて出す", () => {
    const launched = (name: string) =>
      event(3, {
        type: "tool_use",
        payload: {
          tool_use_id: "t",
          name,
          input: { description: "調べる", prompt: "調べて" },
          parent_tool_use_id: null,
        },
      }) as Extract<Event, { type: "tool_use" }>;
    const opened = (source: ResultSource) =>
      eventLines(
        result(4, { content: "\n## 報告\n\n    字下げ\n- 項目\n  \n", truncated: true }),
        "c1",
        "/project",
        null,
        true,
        source,
      );
    const summary = { kind: "tool", text: "  ▾ 結果を隠す (3 行)", seq: 4, id: "result:4" };
    const truncation = { kind: "tool", text: "     出力の一部は保存されていません", seq: 4 };
    const report = [
      summary,
      { kind: "text", text: "## 報告", seq: 4, seqLine: 1, markdown: true },
      { kind: "text", text: "", seq: 4, seqLine: 2, markdown: true },
      { kind: "text", text: "    字下げ", seq: 4, seqLine: 3, markdown: true },
      { kind: "text", text: "- 項目", seq: 4, seqLine: 4, markdown: true },
      truncation,
    ];
    const plain = [
      summary,
      { kind: "tool", text: "  ⎿  ## 報告", seq: 4, seqLine: 1 },
      { kind: "tool", text: "         字下げ", seq: 4, seqLine: 3 },
      { kind: "tool", text: "     - 項目", seq: 4, seqLine: 4 },
      truncation,
    ];

    expect({
      agent: opened({ use: launched("Agent"), follows: true }),
      task: opened({ use: launched("Task"), follows: true }),
      bash: opened({ use: bash, follows: true }),
      unknown: opened({ follows: true }),
    }).toEqual({ agent: report, task: report, bash: plain, unknown: plain });
  });
  it.each([
    {
      name: "文と保存できた画像と保存できなかった画像",
      content: "Took a screenshot.",
      images: ["01J0000000000000000000000A", "01J0000000000000000000000B"],
      omitted: 1,
      expected: [
        { kind: "tool", text: "  ▾ 結果を隠す (1 行・画像 2 件)", seq: 5, id: "result:5" },
        { kind: "tool", text: "  ⎿  Took a screenshot.", seq: 5, seqLine: 0 },
        {
          kind: "image",
          text: "     画像 1 / 2",
          seq: 5,
          image: {
            url: "/api/conversations/c1/images/01J0000000000000000000000A",
            alt: "画像 1 / 2",
          },
        },
        {
          kind: "image",
          text: "     画像 2 / 2",
          seq: 5,
          image: {
            url: "/api/conversations/c1/images/01J0000000000000000000000B",
            alt: "画像 2 / 2",
          },
        },
        { kind: "tool", text: "     画像 1 件は保存できなかったため表示できません", seq: 5 },
      ],
    },
    {
      name: "文が無く保存できた画像",
      content: "",
      images: ["01J0000000000000000000000A"],
      omitted: 0,
      expected: [
        { kind: "tool", text: "  ▾ 結果を隠す (画像 1 件)", seq: 5, id: "result:5" },
        {
          kind: "image",
          text: "  ⎿  画像 1 / 1",
          seq: 5,
          image: {
            url: "/api/conversations/c1/images/01J0000000000000000000000A",
            alt: "画像 1 / 1",
          },
        },
      ],
    },
  ])(
    "画像を含む結果が $name のとき、開くと本文の後に画像の行を並べる",
    ({ content, images, omitted, expected }) => {
      const value = result(5, {
        content,
        ...(images.length ? { images: images.map((id) => ({ id, media_type: "image/png" })) } : {}),
        ...(omitted ? { omitted_images: omitted } : {}),
      });
      expect(eventLines(value, "c1", "/project", null, true)).toEqual(expected);
      expect(eventLines(value, "c1", "/project")).toEqual([
        { ...expected[0], text: expected[0].text.replace("▾ 結果を隠す", "▸ 結果を表示") },
      ]);
    },
  );
  it.each([
    { issues: [12], text: "issue #12 を作ったので、この会話を閉じました。続きを送ると再開します" },
    {
      issues: [12, 13],
      text: "issue #12、#13 を作ったので、この会話を閉じました。続きを送ると再開します",
    },
  ])("（US-084）issue $issues を作って自動で閉じた記録は、区切りの行で出す", ({ issues, text }) => {
    expect(
      eventLines(event(9, { type: "auto_closed", payload: { issues } }), "c1", "/project"),
    ).toEqual([{ kind: "separator", text, seq: 9 }]);
  });
  it("US-073: 質問の書き直しを頼んだ文は、開発者の発言として出さずに区切りの行で出す", () => {
    const request = event(9, {
      type: "user_message",
      payload: {
        text: "次の質問は…\n\n- 表の書式",
        images: [],
        origin: "question_rewrite",
        question_ids: ["q1"],
      },
    });
    expect(eventLines(request, "c1", "/project")).toEqual([
      { kind: "separator", text: "質問の書き直しを頼みました", seq: 9 },
    ]);
  });
});
