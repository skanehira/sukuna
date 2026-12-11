import { expect, it } from "vite-plus/test";
import { ConversationApiError, createConversationApi } from "./api";

it("会話APIがJSONでない404を返しても、画面へ見つからないことを返す", async () => {
  const api = createConversationApi(async () => new Response("404 Not Found", { status: 404 }));
  await expect(api.get("missing")).rejects.toEqual(
    new ConversationApiError(
      404,
      "not_found",
      "開いた対象が見つかりません。一覧から選び直してください。",
    ),
  );
});

it("回答の送信では確認した質問の番号と回答内容を送る", async () => {
  const requests: { path: string; method: string | undefined; body: unknown }[] = [];
  const api = createConversationApi(async (path, init) => {
    if (typeof path !== "string" || typeof init?.body !== "string")
      throw new Error("回答の送信に JSON のリクエスト本文がありません。");
    requests.push({ path, method: init.method, body: JSON.parse(init.body) });
    return Response.json({ result: "answered" }, { status: 202 });
  });

  const confirmedAnswers = { "0": { choices: ["A"], text: null } };
  expect(
    await api.sendAnswers("c1", { questionSeq: 9, confirmUnanswered: true, confirmedAnswers }),
  ).toEqual({ result: "answered" });
  expect(requests).toEqual([
    {
      path: "/api/conversations/c1/answers/send",
      method: "POST",
      body: { questionSeq: 9, confirmUnanswered: true, confirmedAnswers },
    },
  ]);
});

it.each([
  { worktree: true, kind: "new_worktree" },
  { worktree: false, kind: "project" },
])(
  "会話を始めるときは、worktree を作るか ($worktree) を作業場所の種類 $kind にして送る",
  async ({ worktree, kind }) => {
    const requests: { path: string; method: string | undefined; body: unknown }[] = [];
    const conversation = { id: "c1" };
    const api = createConversationApi(async (path, init) => {
      if (typeof path !== "string" || typeof init?.body !== "string")
        throw new Error("会話を始める要求に JSON のリクエスト本文がありません。");
      requests.push({ path, method: init.method, body: JSON.parse(init.body) });
      return Response.json({ conversation }, { status: 201 });
    });

    expect(await api.start("p1", worktree)).toEqual({ conversation });
    expect(requests).toEqual([
      {
        path: "/api/conversations",
        method: "POST",
        body: { projectId: "p1", workspace: { kind } },
      },
    ]);
  },
);

it("ディレクトリの中身は、探すディレクトリを path のクエリに入れて問い合わせ、応答の項目をそのまま返す", async () => {
  const paths: string[] = [];
  const listing = {
    entries: [{ name: "shop web", directory: true }],
    truncated: false,
    status: "listed",
  };
  const api = createConversationApi(async (path) => {
    if (typeof path !== "string") throw new Error("問い合わせ先が文字列ではありません。");
    paths.push(path);
    return Response.json(listing);
  });
  expect({ listing: await api.directory("c1", "~/src/my dir/"), paths }).toEqual({
    listing,
    paths: ["/api/conversations/c1/directory?path=~%2Fsrc%2Fmy%20dir%2F"],
  });
});

it.each([
  ["17", { deliveredSeq: 17 }],
  [null, {}],
] as const)("公開送信の受付番号ヘッダーを読み取る（%s）", async (header, receipt) => {
  const body = { result: "delivered", queueItem: null };
  const api = createConversationApi(async () =>
    Response.json(body, {
      status: 202,
      headers: header === null ? undefined : { "X-Sukuna-Message-Seq": header },
    }),
  );
  expect(
    await api.send("c1", { text: "確かめて", images: [], mode: "send", clientMessageId: "c" }),
  ).toEqual({ ...body, ...receipt });
});

it("取り消し可否と受付番号をHTTPの応答と取り消し要求で使う", async () => {
  const paths: string[] = [];
  const api = createConversationApi(async (path) => {
    if (typeof path !== "string") throw new Error("取り消しのURLが文字列ではありません。");
    paths.push(path);
    if (path.includes("/retract")) return Response.json({ draft: null });
    return Response.json(
      { result: "delivered", queueItem: null },
      {
        status: 202,
        headers: { "X-Sukuna-Message-Seq": "17", "X-Sukuna-Message-Retractable": "false" },
      },
    );
  });
  expect(
    await api.send("c1", { text: "確認して", images: [], mode: "send", clientMessageId: "tab" }),
  ).toEqual({ result: "delivered", queueItem: null, deliveredSeq: 17, retractable: false });
  await api.retract("c1", "tab", 17);
  await api.retract("c1", "tab");
  expect(paths.slice(1)).toEqual([
    "/api/conversations/c1/messages/tab/retract?seq=17",
    "/api/conversations/c1/messages/tab/retract",
  ]);
});

it.each([
  { date: "Mon, 01 Jan 2024 00:00:00 GMT", timing: { responseDate: 1704067200000 } },
  { date: null, timing: {} },
  { date: "unknown", timing: {} },
])(
  "番号のない受付でもHTTP Dateが読めるときだけサーバー側の時刻を渡す（$date）",
  async ({ date, timing }) => {
    const body = { result: "delivered", queueItem: null };
    const api = createConversationApi(async () =>
      Response.json(body, {
        status: 202,
        headers: date === null ? undefined : { Date: date },
      }),
    );
    expect(
      await api.send("c1", { text: "確かめて", images: [], mode: "send", clientMessageId: "c" }),
    ).toEqual({ ...body, ...timing });
  },
);
