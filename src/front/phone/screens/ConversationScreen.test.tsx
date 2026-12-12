import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  assistantText,
  conversationFixture,
  createMemoryNavigation,
  question,
  snapshot,
  userMessage,
} from "../phone.test-support";
import { ConversationApiError } from "../../lib/conversation/api";
import type { Event, Snapshot } from "../../lib/conversation/types";
import type { ServerMessage } from "../../../shared/ws";
import { ConversationScreen } from "./ConversationScreen";

const scrolled: Element[] = [];
beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  scrolled.length = 0;
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
});
afterEach(() => cleanup());

async function open(fixture: ReturnType<typeof conversationFixture>, tail = false) {
  await act(async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ConversationScreen
          id="c1"
          tail={tail}
          services={fixture.services}
          navigation={createMemoryNavigation("/conversations/c1")}
        />
      </SWRConfig>,
    );
  });
  await screen.findByRole("textbox", { name: "返事" });
}

const replyBox = () => screen.getByRole("textbox", { name: "返事" }) as HTMLTextAreaElement;

function receiveDeliveredReply(fixture: ReturnType<typeof conversationFixture>) {
  const store = fixture.stores.get("c1")!;
  const body = fixture.api.send.mock.lastCall![1];
  store.receiveEvent({
    type: "user_message",
    seq: store.receivedThrough() + 1,
    createdAt: fixture.clock.now(),
    payload: {
      text: body.text,
      images: [],
      origin: "developer",
      client_ids: [body.clientMessageId],
      retract: {
        sdk_uuid: "sent",
        resume_at: null,
        first: true,
        before: { run_state: "idle", stop_reason: null, resets_at: null },
      },
    },
  });
}

it("（US-028）判断待ちの会話を開くと、未読の先頭に「ここから未読」を出して、そこを画面の上端に出す", async () => {
  const fixture = conversationFixture(snapshot({ lastReadSeq: 2, runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    assistantText(2, "前の回答"),
    assistantText(3, "新しい回答"),
    question(4, ["30 分", "1 時間"]),
  ]);

  await open(fixture);

  expect(scrolled.map((element) => element.textContent)).toEqual(["ここから未読"]);
  expect(screen.getByText("ここから未読").parentElement?.textContent).toBe(
    "ここから未読AI · 1分前 · 文字を長押しで選ぶと質問・指示を書けます新しい回答",
  );
});

it("未読の先頭がツールの実行の会話を開くと、畳んだツールの行の前に「ここから未読」を出して画面の上端に出し、続く AI の発言に長押しの案内を付ける", async () => {
  const fixture = conversationFixture(snapshot({ lastReadSeq: 1, runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    {
      type: "tool_use",
      payload: { tool_use_id: "t", name: "Read", input: {}, parent_tool_use_id: null },
      seq: 2,
      createdAt: 2000,
    } as never,
    assistantText(3, "読みました"),
    question(4, ["30 分", "1 時間"]),
  ]);

  await open(fixture);

  expect({
    scrolled: scrolled.map((element) => element.textContent),
    next: screen.getByText("ここから未読").nextElementSibling?.textContent,
    hint: screen.getByText(/文字を長押し/).textContent,
  }).toEqual({
    scrolled: ["ここから未読"],
    next: "● Read()",
    hint: "AI · 1分前 · 文字を長押しで選ぶと質問・指示を書けます",
  });
});

it("未読の先頭がサブエージェントの記録の会話を開くと、その記録を含む畳んだツールの行の前に「ここから未読」を出して画面の上端に出す", async () => {
  const fixture = conversationFixture(snapshot({ lastReadSeq: 3, runState: "waiting_answer" }), [
    userMessage(1, "調べて"),
    {
      type: "tool_use",
      payload: { tool_use_id: "a1", name: "Agent", input: {}, parent_tool_use_id: null },
      seq: 2,
      createdAt: 2000,
    } as never,
    { type: "subagent_started", payload: { tool_use_id: "a1" }, seq: 3, createdAt: 3000 } as never,
    { type: "subagent_ended", payload: { tool_use_id: "a1" }, seq: 4, createdAt: 4000 } as never,
    {
      type: "tool_result",
      payload: { tool_use_id: "a1", content: "done", is_error: false, parent_tool_use_id: null },
      seq: 5,
      createdAt: 5000,
    } as never,
    assistantText(6, "調べました"),
  ]);

  await open(fixture);

  expect({
    scrolled: scrolled.map((element) => element.textContent),
    next: screen.getByText("ここから未読").nextElementSibling?.textContent,
  }).toEqual({ scrolled: ["ここから未読"], next: "● Agent()" });
});

it("既読の後にタスクの集合の記録しか無い会話を開くと、「ここから未読」を出さずに最後の自分の発言を画面の上端に出す", async () => {
  const fixture = conversationFixture(snapshot({ lastReadSeq: 2 }), [
    userMessage(1, "調べて"),
    assistantText(2, "調べました"),
    { type: "background_tasks", payload: { tasks: [] }, seq: 3, createdAt: 3000 } as Event,
  ]);

  await open(fixture);

  expect({
    scrolled: scrolled.map((element) => element.textContent),
    unread: screen.queryByText("ここから未読"),
  }).toEqual({ scrolled: ["あなた · 1分前調べて"], unread: null });
});

it("既読の後にサブエージェントの記録しか無い会話を開くと、「ここから未読」を出さずに最後の自分の発言を画面の上端に出す", async () => {
  const fixture = conversationFixture(snapshot({ lastReadSeq: 2 }), [
    userMessage(1, "調べて"),
    {
      type: "tool_use",
      payload: { tool_use_id: "a1", name: "Agent", input: {}, parent_tool_use_id: null },
      seq: 2,
      createdAt: 2000,
    } as Event,
    {
      type: "assistant_text",
      payload: { text: "サブエージェントの発言", parent_tool_use_id: "a1" },
      seq: 3,
      createdAt: 3000,
    } as Event,
  ]);

  await open(fixture);

  expect({
    scrolled: scrolled.map((element) => element.textContent),
    unread: screen.queryByText("ここから未読"),
  }).toEqual({ scrolled: ["あなた · 1分前調べて"], unread: null });
});

it("既読の後の最初の記録が空のファイルを作った差分の会話を開くと、差分の前に「ここから未読」を出して画面の上端に出す", async () => {
  const fixture = conversationFixture(snapshot({ lastReadSeq: 2 }), [
    userMessage(1, "作って"),
    assistantText(2, "作ります"),
    {
      type: "diff",
      payload: {
        tool_use_id: "w1",
        path: "/project/empty.ts",
        change: "create",
        hunks: [],
        content: "",
        truncated: false,
      },
      seq: 3,
      createdAt: 3000,
    } as Event,
  ]);

  await open(fixture);

  expect({
    scrolled: scrolled.map((element) => element.textContent),
    divider: screen.getByText("ここから未読").parentElement?.textContent,
  }).toEqual({ scrolled: ["ここから未読"], divider: "ここから未読/project/empty.ts" });
});

it("既読の後の最初の記録が選択式の質問の会話を開くと、質問の前に「ここから未読」を出して画面の上端に出す", async () => {
  const fixture = conversationFixture(snapshot({ lastReadSeq: 2, runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    assistantText(2, "前の回答"),
    question(3, ["30 分", "1 時間"]),
  ]);

  await open(fixture);

  expect({
    scrolled: scrolled.map((element) => element.textContent),
    divider: screen.getByText("ここから未読").parentElement?.textContent,
  }).toEqual({
    scrolled: ["ここから未読"],
    divider: "ここから未読Q1. 期限はどうしますか?30 分1 時間回答をまとめて送る (0 / 1 件)",
  });
});

it("既読の後にサブエージェントの記録と答えを待つ許可の確認しか無い会話を開くと、許可の確認の欄の前に「ここから未読」を出して画面の上端に出す", async () => {
  const data = snapshot({ lastReadSeq: 2, runState: "waiting_permission" });
  data.pendingPermission = { requestId: "r1", seq: 4, toolName: "Bash", summary: "rm -rf dist" };
  const fixture = conversationFixture(data, [
    userMessage(1, "片付けて"),
    {
      type: "tool_use",
      payload: { tool_use_id: "a1", name: "Agent", input: {}, parent_tool_use_id: null },
      seq: 2,
      createdAt: 2000,
    } as Event,
    {
      type: "tool_use",
      payload: { tool_use_id: "b1", name: "Bash", input: {}, parent_tool_use_id: "a1" },
      seq: 3,
      createdAt: 3000,
    } as Event,
    {
      type: "permission_request",
      payload: { request_id: "r1", tool_name: "Bash", input: {} },
      seq: 4,
      createdAt: 4000,
    } as Event,
  ]);

  await open(fixture);

  expect({
    scrolled: scrolled.map((element) => element.textContent),
    next: screen.getByText("ここから未読").parentElement?.parentElement?.nextElementSibling
      ?.textContent,
  }).toEqual({ scrolled: ["ここから未読"], next: "許可の確認: Bash(rm -rf dist)許可する拒否する" });
});

it("既読の後のサブエージェントの記録に答え済みの許可の確認がある会話を開くと、許可の確認ではなく許可の答えの前に「ここから未読」を出す", async () => {
  const fixture = conversationFixture(snapshot({ lastReadSeq: 2 }), [
    userMessage(1, "片付けて"),
    {
      type: "tool_use",
      payload: { tool_use_id: "a1", name: "Agent", input: {}, parent_tool_use_id: null },
      seq: 2,
      createdAt: 2000,
    } as Event,
    {
      type: "tool_use",
      payload: { tool_use_id: "b1", name: "Bash", input: {}, parent_tool_use_id: "a1" },
      seq: 3,
      createdAt: 3000,
    } as Event,
    {
      type: "permission_request",
      payload: { request_id: "r1", tool_name: "Bash", input: {} },
      seq: 4,
      createdAt: 4000,
    } as Event,
    {
      type: "permission_decision",
      payload: { request_id: "r1", behavior: "allow" },
      seq: 5,
      createdAt: 5000,
    } as Event,
  ]);

  await open(fixture);

  expect({
    scrolled: scrolled.map((element) => element.textContent),
    next: screen.getByText("ここから未読").nextElementSibling?.textContent,
  }).toEqual({ scrolled: ["ここから未読"], next: "● ツールの結果" });
});

it("（US-050）作業中の会話で「止める」を押すと止める要求を送り、帯の「取り消す」で再開を送る", async () => {
  const fixture = conversationFixture(snapshot({ runState: "working" }), [
    userMessage(1, "実装して"),
  ]);
  await open(fixture, true);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "止める" }));
  });
  const bar = screen.getByRole("status", { name: "取り消しの帯" });
  await act(async () => {
    fireEvent.click(within(bar).getByRole("button", { name: "取り消す" }));
  });

  expect({
    stop: fixture.api.stop.mock.calls,
    text: bar.firstChild?.textContent,
    resume: fixture.api.resume.mock.calls,
    bar: screen.queryByRole("status", { name: "取り消しの帯" }),
  }).toEqual({
    stop: [["c1"]],
    text: "AI を止めました。作業は保存され、指示待ちになります",
    resume: [["c1"]],
    bar: null,
  });
});

it.each(["chat", "thread"] as const)(
  "（US-029）%s の会話で返事を送ってから帯の「取り消す」を押すと、送った返事の取り消しを送り、戻った文が入力欄に入る",
  async (kind) => {
    const data = snapshot({ kind });
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    fixture.api.retract.mockImplementationOnce(async () => {
      data.draft = { text: "直して", images: [], updatedAt: 200_000, updatedBy: "phone-tab" };
      return { draft: data.draft };
    });
    await open(fixture);
    fireEvent.change(replyBox(), { target: { value: "直して" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "送る" }));
      receiveDeliveredReply(fixture);
    });
    const bar = screen.getByRole("status", { name: "取り消しの帯" });
    const sent = fixture.api.send.mock.calls[0]?.[1].clientMessageId;

    await act(async () => {
      fireEvent.click(within(bar).getByRole("button", { name: "取り消す" }));
    });

    expect({
      text: bar.firstChild?.textContent,
      retracted: fixture.api.retract.mock.calls,
      reply: replyBox().value,
      bar: screen.queryByRole("status", { name: "取り消しの帯" }),
    }).toEqual({
      text: "送りました",
      retracted: [["c1", sent]],
      reply: "直して",
      bar: null,
    });
  },
);

it("返事を送ったあとに書き足した文は、取り消す前に書きかけとして保存し、戻した文の前に残る", async () => {
  const data = snapshot();
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  fixture.api.retract.mockImplementationOnce(async () => {
    const text = data.draft ? `${data.draft.text}\n\n直して` : "直して";
    data.draft = { text, images: [], updatedAt: 200_000, updatedBy: "phone-tab" };
    return { draft: data.draft };
  });
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "直して" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
    receiveDeliveredReply(fixture);
  });
  fireEvent.change(replyBox(), { target: { value: "書き足す" } });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "取り消す" }));
  });
  await act(async () => fixture.clock.advance(1000));

  expect({ reply: replyBox().value, server: data.draft?.text }).toEqual({
    reply: "書き足す\n\n直して",
    server: "書き足す\n\n直して",
  });
});

it("「取り消す」を押してから取り消しの応答が届くまでは、入力欄と「足す」「送る」を使えず、応答が届くと戻った文が入力欄に入って使えるようになる", async () => {
  const data = snapshot();
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  fixture.api.send.mockImplementationOnce(async () => {
    data.draft = null;
    data.conversation.runState = "working";
    return { result: "delivered", queueItem: null };
  });
  const save = fixture.api.saveDraft.getMockImplementation()!;
  let saved = () => {};
  let respond = () => {};
  fixture.api.retract.mockImplementationOnce(
    (_id, clientMessageId) =>
      new Promise((resolve) => {
        respond = () => {
          data.draft = {
            text: "書き足す\n\n直して",
            images: [],
            updatedAt: 200_000,
            updatedBy: clientMessageId,
          };
          resolve({ draft: structuredClone(data.draft) });
        };
      }),
  );
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "直して" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
    receiveDeliveredReply(fixture);
  });
  fireEvent.change(replyBox(), { target: { value: "書き足す" } });
  fixture.api.saveDraft.mockImplementationOnce(
    (id, body) =>
      new Promise((resolve) => {
        saved = () => resolve(save(id, body));
      }),
  );
  const composer = () => ({
    reply: replyBox().value,
    disabled: (["足す", "送る"] as const).reduce(
      (all, name) => ({
        ...all,
        [name]: (screen.getByRole("button", { name }) as HTMLButtonElement).disabled,
      }),
      { 返事: replyBox().disabled },
    ),
  });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "取り消す" }));
  });
  const saving = composer();
  await act(async () => saved());
  const retracting = composer();
  await act(async () => respond());

  const locked = { 返事: true, 足す: true, 送る: true };
  expect({ saving, retracting, responded: composer() }).toEqual({
    saving: { reply: "書き足す", disabled: locked },
    retracting: { reply: "書き足す", disabled: locked },
    responded: {
      reply: "書き足す\n\n直して",
      disabled: { 返事: false, 足す: false, 送る: false },
    },
  });
});

it("まとめて選んだ画像を送り終える前に「取り消す」を押すと、まだ送り始めていない画像も送って書きかけに入れ、すべて届いてから書きかけを保存し、そのあとで取り消しを送る", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  const calls: string[] = [];
  const save = fixture.api.saveDraft.getMockImplementation()!;
  fixture.api.saveDraft.mockImplementation((id, body) => {
    calls.push(`save:${body.text}:${body.images.join(",")}`);
    return save(id, body);
  });
  fixture.api.retract.mockImplementation(async () => {
    calls.push("retract");
    return { draft: null };
  });
  const uploaded = new Map<string, () => void>();
  fixture.api.upload.mockImplementation(
    (_id, file) =>
      new Promise((resolve) => {
        uploaded.set(file.name, () => resolve({ image: { id: `img-${file.name}` } }));
      }),
  );
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "直して" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
    receiveDeliveredReply(fixture);
  });
  fireEvent.click(screen.getByRole("button", { name: "足す" }));
  await act(async () => {
    fireEvent.change(screen.getByLabelText("画像"), {
      target: {
        files: [
          new File(["x"], "a.png", { type: "image/png" }),
          new File(["y"], "b.png", { type: "image/png" }),
        ],
      },
    });
  });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "取り消す" }));
  });
  await act(async () => uploaded.get("a.png")?.());
  const first = {
    uploads: fixture.api.upload.mock.calls.map(([, file]) => file.name),
    calls: [...calls],
  };
  await act(async () => uploaded.get("b.png")?.());

  expect({ first, calls }).toEqual({
    first: { uploads: ["a.png", "b.png"], calls: ["save::img-a.png"] },
    calls: ["save::img-a.png", "save::img-a.png,img-b.png", "retract"],
  });
});

it("「取り消す」を押してから取り消しの応答が届くまでは、届いていない指示の「取り消す」を使えず、押しても指示を取り消さずに取り消し中の案内を出し、応答が届くと押して取り消せる", async () => {
  const data = snapshot();
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  fixture.api.send.mockImplementationOnce(async () => {
    data.draft = null;
    data.queue = [
      {
        id: "q1",
        text: "ほかの端末の指示",
        images: [],
        position: 1,
        stockItemId: null,
        clientId: null,
        createdAt: 0,
      },
    ];
    return { result: "delivered", queueItem: null };
  });
  let respond = () => {};
  fixture.api.retract.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        respond = () => resolve({ draft: null });
      }),
  );
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "直して" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
    receiveDeliveredReply(fixture);
  });
  const row = () =>
    within(screen.getByText("ほかの端末の指示").parentElement!).getByRole("button", {
      name: "取り消す",
    }) as HTMLButtonElement;

  await act(async () => {
    fireEvent.click(
      within(screen.getByRole("status", { name: "取り消しの帯" })).getByRole("button", {
        name: "取り消す",
      }),
    );
    fireEvent.click(row());
  });
  const waiting = {
    disabled: row().disabled,
    message: screen.queryAllByRole("alert").map((alert) => alert.textContent),
    deleted: [...fixture.api.deleteQueue.mock.calls],
  };
  await act(async () => respond());
  await act(async () => fireEvent.click(row()));

  expect({ waiting, deleted: fixture.api.deleteQueue.mock.calls }).toEqual({
    waiting: {
      disabled: true,
      message: ["送った発言を取り消しています。入力欄は、取り消しの結果が出てから使えます"],
      deleted: [],
    },
    deleted: [["c1", "q1"]],
  });
});

it.each([
  {
    sheet: "スキル",
    opens: ["足す", "スキル"],
    control: () => screen.getByRole("button", { name: "/fix" }) as HTMLButtonElement,
    use: (control: HTMLButtonElement | HTMLInputElement) => fireEvent.click(control),
  },
  {
    sheet: "画像",
    opens: ["足す"],
    control: () => screen.getByLabelText("画像") as HTMLInputElement,
    use: (control: HTMLButtonElement | HTMLInputElement) =>
      fireEvent.change(control, {
        target: { files: [new File(["y"], "b.png", { type: "image/png" })] },
      }),
  },
])(
  "画像を送り終える前に「取り消す」を押すと、画像を待つあいだから、入力欄・「送る」・前から開いていたシート ($sheet) のどこからも書きかけを変えず、保存も画像の送信もせず、取り消しの応答が届くと戻った文だけが入力欄に入る",
  async ({ opens, control, use }) => {
    const data = snapshot();
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    fixture.api.commands.mockResolvedValue({
      commands: [{ name: "fix", description: "直す" }],
      loading: false,
    });
    let uploaded = () => {};
    fixture.api.upload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          uploaded = () => resolve({ image: { id: "img" } });
        }),
    );
    let respond = () => {};
    fixture.api.retract.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          respond = () => {
            data.draft = { text: "直して", images: [], updatedAt: 200_000, updatedBy: "phone-tab" };
            resolve({ draft: structuredClone(data.draft) });
          };
        }),
    );
    await open(fixture);
    fireEvent.change(replyBox(), { target: { value: "直して" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "送る" }));
      receiveDeliveredReply(fixture);
    });
    fireEvent.click(screen.getByRole("button", { name: "足す" }));
    await act(async () => {
      fireEvent.change(screen.getByLabelText("画像"), {
        target: { files: [new File(["x"], "a.png", { type: "image/png" })] },
      });
    });
    fireEvent.change(replyBox(), { target: { value: "書き足す" } });
    for (const name of opens)
      await act(async () => fireEvent.click(screen.getByRole("button", { name })));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "取り消す" }));
      fireEvent.click(screen.getByRole("button", { name: "送る" }));
    });
    const waiting = {
      返事: replyBox().disabled,
      足す: (screen.getByRole("button", { name: "足す" }) as HTMLButtonElement).disabled,
      送る: (screen.getByRole("button", { name: "送る" }) as HTMLButtonElement).disabled,
      シート: control().disabled,
    };
    await act(async () => use(control()));
    fireEvent.change(replyBox(), { target: { value: "書き換え" } });
    await act(async () => uploaded());
    const message = screen.queryAllByRole("alert").map((alert) => alert.textContent);
    await act(async () => respond());

    expect({
      waiting,
      message,
      sent: fixture.api.send.mock.calls.map(([, body]) => body.text),
      uploads: fixture.api.upload.mock.calls.length,
      saved: fixture.api.saveDraft.mock.calls.map(
        ([, body]) => `${body.text}|${body.images.join(",")}`,
      ),
      reply: replyBox().value,
    }).toEqual({
      waiting: { 返事: true, 足す: true, 送る: true, シート: true },
      message: ["送った発言を取り消しています。入力欄は、取り消しの結果が出てから使えます"],
      sent: ["直して"],
      uploads: 1,
      saved: ["書き足す|img"],
      reply: "直して",
    });
  },
);

it("返事を送ったあとに書き足した文を保存できないと、取り消しを送らずに「取り消せませんでした: 書きかけを保存できませんでした」を出し、書き足した文を入力欄に残して書けるように戻す", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "直して" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
    receiveDeliveredReply(fixture);
  });
  fireEvent.change(replyBox(), { target: { value: "書き足す" } });
  fixture.api.saveDraft.mockRejectedValueOnce(new Error("サーバーにつながりません"));

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "取り消す" }));
  });

  expect({
    retracted: fixture.api.retract.mock.calls.length,
    message: screen.getByRole("alert").textContent,
    reply: replyBox().value,
    disabled: replyBox().disabled,
  }).toEqual({
    retracted: 0,
    message: "取り消せませんでした: 書きかけを保存できませんでした",
    reply: "書き足す",
    disabled: false,
  });
});

it.each([
  { case: "AI が作業中", patch: (data: Snapshot) => (data.conversation.runState = "working") },
  {
    case: "届く前の指示が残る",
    patch: (data: Snapshot) =>
      (data.queue = [
        {
          id: "q1",
          text: "預けた指示",
          images: [],
          position: 1,
          stockItemId: null,
          clientId: null,
          createdAt: 0,
        },
      ]),
  },
  {
    case: "裏の作業を待つ",
    patch: (data: Snapshot) =>
      (data.backgroundWait = {
        tasks: [{ kind: "subagent", alive: true, startedAt: 0, lastActivityAt: null }],
      }),
  },
  { case: "issue の会話", patch: (data: Snapshot) => (data.conversation.kind = "impl") },
])("$case ときに返事を送ると、取り消しの帯を出さない", async ({ patch }) => {
  const data = snapshot();
  patch(data);
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "続けて" } });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });

  expect({
    sent: fixture.api.send.mock.calls.length,
    bar: screen.queryByRole("status", { name: "取り消しの帯" }),
  }).toEqual({ sent: 1, bar: null });
});

it("送った返事が預けられたと応答が届くと、取り消しの帯を消す", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  let queued = () => {};
  fixture.api.send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        queued = () =>
          resolve({
            result: "queued",
            queueItem: {
              id: "q1",
              text: "続けて",
              images: [],
              position: 1,
              stockItemId: null,
              clientId: null,
              createdAt: 0,
            },
          });
      }),
  );
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "続けて" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  const button = within(screen.getByRole("status", { name: "取り消しの帯" })).getByRole("button", {
    name: "取り消す",
  }) as HTMLButtonElement;
  const before = button.disabled;

  await act(async () => queued());

  expect({ before, after: screen.queryByRole("status", { name: "取り消しの帯" }) }).toEqual({
    before: true,
    after: null,
  });
});

it("返事の取り消しの帯は、送った返事の記録が届いても残り、AI の最初の記録が届くと消える", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "直して" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  await act(async () => receiveDeliveredReply(fixture));
  const shown = screen.getByRole("status", { name: "取り消しの帯" }).firstChild?.textContent;

  await act(async () => fixture.stores.get("c1")!.receiveEvent(assistantText(3, "見ます")));

  expect({ shown, after: screen.queryByRole("status", { name: "取り消しの帯" }) }).toEqual({
    shown: "送りました",
    after: null,
  });
});

it("取り消しの記録が届くと、取り消した返事を会話に出さない", async () => {
  const fixture = conversationFixture(snapshot(), [
    userMessage(1, "始めて"),
    assistantText(2, "了解しました"),
    userMessage(3, "取り消す返事"),
  ]);
  await open(fixture);
  const before = screen.queryByText("取り消す返事")?.textContent ?? null;

  await act(async () =>
    fixture.stores.get("c1")!.receiveEvent({
      type: "retracted",
      payload: { seq: 3, client_id: "reply-1" },
      seq: 4,
      createdAt: 4000,
    }),
  );

  expect({ before, after: screen.queryByText("取り消す返事") }).toEqual({
    before: "取り消す返事",
    after: null,
  });
});

it("止める要求が失敗すると、取り消しの帯を消して「AI を止められませんでした: <サーバーの文>」を出す", async () => {
  const fixture = conversationFixture(snapshot({ runState: "working" }), [
    userMessage(1, "実装して"),
  ]);
  fixture.api.stop.mockRejectedValueOnce(
    new ConversationApiError(503, "runner_unavailable", "ランナーにつながりません"),
  );
  await open(fixture, true);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "止める" }));
  });

  expect({
    bar: screen.queryByRole("status", { name: "取り消しの帯" }),
    message: screen.getByRole("alert").textContent,
  }).toEqual({ bar: null, message: "AI を止められませんでした: ランナーにつながりません" });
});

it("画面が隠れているあいだに止める要求が失敗すると、画面がまた見えたときに失敗の文を出し、そこから 3 秒で消す", async () => {
  const fixture = conversationFixture(snapshot({ runState: "working" }), [
    userMessage(1, "実装して"),
  ]);
  let fail = () => {};
  fixture.api.stop.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = () =>
          reject(new ConversationApiError(503, "runner_unavailable", "ランナーにつながりません"));
      }),
  );
  await open(fixture, true);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "止める" }));
  });
  act(() => fixture.setVisible(false));
  await act(async () => fail());
  act(() => fixture.clock.advance(3500));

  act(() => fixture.setVisible(true));
  const shown = screen.getByRole("alert").textContent;
  act(() => fixture.clock.advance(2999));
  const before = screen.getByRole("alert").textContent;
  act(() => fixture.clock.advance(1));

  expect({ shown, before, after: screen.queryByRole("alert") }).toEqual({
    shown: "AI を止められませんでした: ランナーにつながりません",
    before: "AI を止められませんでした: ランナーにつながりません",
    after: null,
  });
});

it("会話を開いたままページを離れると、読んだところを保存し、画面を外したときに同じ保存を送り直さない", async () => {
  const fixture = conversationFixture(snapshot({ lastReadSeq: 1 }), [userMessage(1, "始めて")]);
  await open(fixture);
  await act(async () => fixture.stores.get("c1")!.receiveEvent(assistantText(2, "続きです")));

  const read = vi.mocked(fixture.services.recap.read).mock.calls;

  act(() => fixture.pagehide());
  const hidden = [...read];
  cleanup();

  expect({ hidden, left: read }).toEqual({
    hidden: [
      ["c1", { readSeq: 1 }, false],
      ["c1", { readSeq: 2 }, true],
    ],
    left: [
      ["c1", { readSeq: 1 }, false],
      ["c1", { readSeq: 2 }, true],
    ],
  });
});

it("（US-057）PC で書きかけた入力は、スマホで同じ会話を開くと入力欄に残っている", async () => {
  const data = snapshot();
  data.draft = { text: "PC で書いた続き", images: [], updatedAt: 50_000, updatedBy: "pc-tab" };
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);

  await open(fixture);

  expect(screen.getByRole("textbox", { name: "返事" })).toHaveValue("PC で書いた続き");
});

it("選択肢の名前に推奨と書いてあれば推奨の印を重ねず、説明だけに書いてあれば印を付ける", async () => {
  const asked = question(2, ["各行に出す (Recommended)", "並びの最後に 1 つだけ"]) as {
    payload: { questions: { options: { label: string; description: string }[] }[] };
  };
  asked.payload.questions[0]!.options[1]!.description = "推奨";
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "決めて"),
    asked as never,
  ]);
  await open(fixture);

  expect(
    within(screen.getByRole("group", { name: "Q1" }))
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual(["各行に出す (Recommended)", "並びの最後に 1 つだけ推奨"]);
});

it("（US-057）PC で AI の質問に答えると、スマホでもその質問は回答済みになり、選んだ選択肢に印が付く", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    question(2, ["30 分", "1 時間"]),
  ]);
  await open(fixture);

  await act(async () =>
    fixture.stores.get("c1")!.receiveEvent({
      type: "answer",
      payload: {
        request_id: "q2",
        answers: { "0": { choices: ["1 時間"], text: null } },
        as_message: false,
      },
      seq: 3,
      createdAt: 3000,
    } as never),
  );

  const frame = screen.getByRole("group", { name: "Q1" });
  expect({
    answered: screen.getByText("回答済み").textContent,
    options: within(frame)
      .getAllByRole("button")
      .map((button) => ({
        label: button.textContent,
        pressed: button.getAttribute("aria-pressed"),
        disabled: (button as HTMLButtonElement).disabled,
      })),
  }).toEqual({
    answered: "回答済み",
    options: [
      { label: "30 分", pressed: "false", disabled: true },
      { label: "✓ 1 時間", pressed: "true", disabled: true },
    ],
  });
});

it("開いている会話の書きかけがほかの端末で変わったと届くと、保存していない編集が無ければ入力欄を置き換えて「別の端末で書いた内容に置き換わりました」を出す", async () => {
  const data = snapshot();
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  await open(fixture);
  data.draft = { text: "PC で書き換えた", images: [], updatedAt: 200_000, updatedBy: "pc-tab" };

  await act(async () =>
    fixture.stores.get("c1")!.receive({
      type: "changed",
      topic: "conversation:c1",
      seq: 0,
      payload: { parts: ["draft"] },
    } as never),
  );

  expect({ text: replyBox().value, notice: screen.getByRole("alert").textContent }).toEqual({
    text: "PC で書き換えた",
    notice: "別の端末で書いた内容に置き換わりました",
  });
});

it("閉じているあいだにほかの端末で書きかけが変わった会話を開き直すと、入力欄はその書きかけになり、置き換えの知らせは出さない", async () => {
  const data = snapshot();
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  await open(fixture);
  cleanup();
  data.draft = { text: "PC で書き換えた", images: [], updatedAt: 200_000, updatedBy: "pc-tab" };

  await open(fixture);

  expect({ text: replyBox().value, notice: screen.queryByRole("alert") }).toEqual({
    text: "PC で書き換えた",
    notice: null,
  });
});

it("（US-029）送信の途中に通信が切れると、書いた内容が未送信として残り、開き直してもつながってから送れる", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  fireEvent.change(screen.getByRole("textbox", { name: "返事" }), {
    target: { value: "期限は 30 分で" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  const kept = {
    text: (screen.getByRole("textbox", { name: "返事" }) as HTMLTextAreaElement).value,
    notice: screen.getAllByRole("alert").map((alert) => alert.textContent),
  };
  cleanup();
  fixture.forgetStores();

  await open(fixture);
  const restored = {
    text: (screen.getByRole("textbox", { name: "返事" }) as HTMLTextAreaElement).value,
    notice: screen.getByRole("alert").textContent,
  };
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });

  expect({
    kept,
    restored,
    sent: fixture.api.send.mock.calls.map(([, body]) => body.text),
    after: (screen.getByRole("textbox", { name: "返事" }) as HTMLTextAreaElement).value,
    stored: fixture.services.unsent.get("c1"),
  }).toEqual({
    kept: {
      text: "期限は 30 分で",
      notice: ["送れませんでした: Failed to fetch", "未送信: Failed to fetch"],
    },
    restored: { text: "期限は 30 分で", notice: "未送信: Failed to fetch" },
    sent: ["期限は 30 分で", "期限は 30 分で"],
    after: "",
    stored: null,
  });
});

it("送信に失敗した返事は、文を変えずに送り直すと同じ送信の識別子で、直してから送ると新しい識別子で送る", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "A" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  fireEvent.change(replyBox(), { target: { value: "B に直した" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });

  expect(fixture.api.send.mock.calls.map(([, body]) => [body.text, body.clientMessageId])).toEqual([
    ["A", "id-2"],
    ["A", "id-2"],
    ["B に直した", "id-3"],
  ]);
});

it("送信に失敗した返事に画像を足して送り直すと、新しい送信の識別子で送る", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "A" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  fireEvent.click(screen.getByRole("button", { name: "足す" }));
  await act(async () => {
    fireEvent.change(screen.getByLabelText("画像"), {
      target: { files: [new File(["x"], "a.png", { type: "image/png" })] },
    });
  });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });

  expect(
    fixture.api.send.mock.calls.map(([, body]) => [body.text, body.images, body.clientMessageId]),
  ).toEqual([
    ["A", [], "id-2"],
    ["A", ["img"], "id-3"],
  ]);
});

it("送信に失敗した返事から縮小の「×」で画像を外して送り直すと、残りの画像を新しい送信の識別子で送る", async () => {
  const fixture = conversationFixture(withDraft("A", ["a", "b"]), [userMessage(1, "始めて")]);
  fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "画像 1 を外す" }));
  });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });

  expect(
    fixture.api.send.mock.calls.map(([, body]) => [body.text, body.images, body.clientMessageId]),
  ).toEqual([
    ["A", ["a", "b"], "id-2"],
    ["A", ["b"], "id-3"],
  ]);
});

it("送信の応答を待つあいだに画像を足して送信が失敗すると、開き直したときに「未送信」と「画像は添え直してください」を出す", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  let fail = () => {};
  fixture.api.send.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = () => reject(new TypeError("Failed to fetch"));
      }),
  );
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "A" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  fireEvent.click(screen.getByRole("button", { name: "足す" }));
  await act(async () => {
    fireEvent.change(screen.getByLabelText("画像"), {
      target: { files: [new File(["x"], "a.png", { type: "image/png" })] },
    });
  });
  act(() => fixture.clock.advance(1000));
  await act(async () => fail());
  cleanup();
  fixture.forgetStores();

  await open(fixture);

  expect({
    text: replyBox().value,
    notice: screen.getByRole("alert").textContent,
    images: screen.queryByText("画像は添え直してください")?.textContent ?? null,
  }).toEqual({
    text: "A",
    notice: "未送信: Failed to fetch",
    images: "画像は添え直してください",
  });
});

it("送信の応答を待つあいだに書いた文は、送れた後も入力欄に残り、書きかけとして保存する", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  let deliver = () => {};
  fixture.api.send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        deliver = () => resolve({ result: "delivered", queueItem: null });
      }),
  );
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "最初" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  fireEvent.change(replyBox(), { target: { value: "最初 続きを書いている" } });

  await act(async () => deliver());

  expect({
    text: replyBox().value,
    saved: fixture.api.saveDraft.mock.calls.map(([, body]) => body.text),
  }).toEqual({ text: "最初 続きを書いている", saved: ["最初 続きを書いている"] });
});

it("送信の応答を待つあいだに書いた文は、送信が失敗した後に開き直しても、「未送信」と一緒に入力欄に残る", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  let fail = () => {};
  fixture.api.send.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = () => reject(new TypeError("Failed to fetch"));
      }),
  );
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "最初" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  fireEvent.change(replyBox(), { target: { value: "最初 続きを書いている" } });
  await act(async () => fixture.clock.advance(600));
  await act(async () => fail());
  await act(async () => fixture.clock.advance(1000));
  cleanup();
  fixture.forgetStores();

  await open(fixture);

  expect({ text: replyBox().value, notice: screen.getByRole("alert").textContent }).toEqual({
    text: "最初 続きを書いている",
    notice: "未送信: Failed to fetch",
  });
});

it("送信に失敗した後に文を直して書きかけを保存しても、開き直すと「未送信」と直した文が残る", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "送れなかった" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  await act(async () => fixture.clock.advance(1000));
  fireEvent.change(replyBox(), { target: { value: "送れなかった。" } });
  await act(async () => fixture.clock.advance(600));
  cleanup();
  fixture.forgetStores();

  await open(fixture);

  expect({ text: replyBox().value, notice: screen.getByRole("alert").textContent }).toEqual({
    text: "送れなかった。",
    notice: "未送信: Failed to fetch",
  });
});

it("送れなかった返事の入力欄を空にすると「未送信」と「画像は添え直してください」が消え、端末の保存も消えて、開き直しても出ない", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  fixture.services.unsent.save("c1", {
    text: "画像を見て",
    reason: "Failed to fetch",
    editedAt: 90_000,
    images: true,
    answers: null,
  });
  await open(fixture);
  const notices = () => ({
    unsent: screen.queryByRole("alert")?.textContent ?? null,
    images: screen.queryByText("画像は添え直してください")?.textContent ?? null,
  });
  const restored = notices();

  fireEvent.change(replyBox(), { target: { value: "" } });
  const cleared = notices();
  await act(async () => fixture.clock.advance(600));
  const stored = fixture.services.unsent.get("c1");
  cleanup();
  fixture.forgetStores();
  await open(fixture);

  expect({ restored, cleared, stored, reopened: { text: replyBox().value, ...notices() } }).toEqual(
    {
      restored: { unsent: "未送信: Failed to fetch", images: "画像は添え直してください" },
      cleared: { unsent: null, images: null },
      stored: null,
      reopened: { text: "", unsent: null, images: null },
    },
  );
});

it("画像を添えて送れなかった返事は、文を消して画像だけになっても「未送信」を出したままにする", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  fireEvent.click(screen.getByRole("button", { name: "足す" }));
  await act(async () => {
    fireEvent.change(screen.getByLabelText("画像"), {
      target: { files: [new File(["x"], "a.png", { type: "image/png" })] },
    });
  });
  fireEvent.change(replyBox(), { target: { value: "これを見て" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });

  fireEvent.change(replyBox(), { target: { value: "" } });

  expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
    "送れませんでした: Failed to fetch",
    "未送信: Failed to fetch",
  ]);
});

it("画像を添えて送れなかった発言は、開き直しても送り直しに失敗しても、「未送信」と「画像は添え直してください」を出す", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  fixture.services.unsent.save("c1", {
    text: "画像を見て",
    reason: "Failed to fetch",
    editedAt: 90_000,
    images: true,
    answers: null,
  });
  fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  cleanup();
  fixture.forgetStores();
  await open(fixture);
  act(() => fixture.clock.advance(1000));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  cleanup();
  fixture.forgetStores();

  await open(fixture);

  expect({
    text: replyBox().value,
    notice: screen.getByRole("alert").textContent,
    images: screen.queryByText("画像は添え直してください")?.textContent ?? null,
  }).toEqual({
    text: "画像を見て",
    notice: "未送信: Failed to fetch",
    images: "画像は添え直してください",
  });
});

it("「画像は添え直してください」を出している会話で、つながらないあいだに文を直して書きかけの保存が失敗しても、開き直すと「画像は添え直してください」を出す", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  fixture.services.unsent.save("c1", {
    text: "画像を見て",
    reason: "Failed to fetch",
    editedAt: 90_000,
    images: true,
    answers: null,
  });
  fixture.setConnected(false);
  fixture.api.saveDraft.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "画像を見て直して" } });
  await act(async () => fixture.clock.advance(600));
  cleanup();
  fixture.forgetStores();

  await open(fixture);

  expect({
    text: replyBox().value,
    images: screen.getByText("画像は添え直してください").textContent,
    saved: fixture.api.saveDraft.mock.calls.map(([, body]) => body.text),
  }).toEqual({
    text: "画像を見て直して",
    images: "画像は添え直してください",
    saved: ["画像を見て直して"],
  });
});

it("（US-083）AI が作業中の会話を開くと、画面の下の行に作業中の表示が出る", async () => {
  const fixture = conversationFixture(snapshot({ runState: "working" }), [
    userMessage(1, "実装して"),
  ]);

  await open(fixture, true);

  expect(screen.getByRole("status", { name: "状況の行" }).textContent).toBe("· 考え中… (1分39秒)");
});

it("文章で答える欄の保存がつながらずに失敗すると、端末に残して開き直しても欄に戻り、つながったらサーバーに保存して端末に残した回答を消す", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    question(2, ["30 分", "1 時間"]),
  ]);
  fixture.api.saveAnswers.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  fireEvent.change(screen.getByRole("textbox", { name: "Q1 に文章で答える" }), {
    target: { value: "45 分にしたい" },
  });
  await act(async () => fixture.clock.advance(500));
  cleanup();
  fixture.forgetStores();
  fixture.setConnected(false);

  await open(fixture);
  const restored = (
    screen.getByRole("textbox", { name: "Q1 に文章で答える" }) as HTMLTextAreaElement
  ).value;
  await act(async () => fixture.setConnected(true));

  expect({
    restored,
    saved: fixture.api.saveAnswers.mock.calls,
    stored: fixture.services.unsent.get("c1"),
  }).toEqual({
    restored: "45 分にしたい",
    saved: [
      ["c1", 2, { "0": { choices: [], text: "45 分にしたい" } }],
      ["c1", 2, { "0": { choices: [], text: "45 分にしたい" } }],
    ],
    stored: null,
  });
});

function mixedQuestion(seq: number) {
  const event = question(seq, []);
  if (event.type !== "question") throw new Error("質問が必要です");
  return {
    ...event,
    payload: {
      ...event.payload,
      questions: [
        { ...event.payload.questions[0], header: "秘密" },
        { ...event.payload.questions[0], header: "公開" },
      ],
      secret: [0],
    },
  };
}

it("スマホで回答の保存が失敗しても、端末には同じ質問の通常の回答だけを残す", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "質問して"),
    mixedQuestion(2),
  ]);
  fixture.api.saveAnswers.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  fireEvent.change(screen.getByRole("textbox", { name: "Q1 に文章で答える" }), {
    target: { value: "架空の秘密" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Q2 に文章で答える" }), {
    target: { value: "通常の回答" },
  });
  await act(async () => fixture.clock.advance(500));

  expect(fixture.services.unsent.get("c1")?.answers?.answers).toEqual({
    "1": { choices: [], text: "通常の回答" },
  });
});

it("端末に残っていた秘密の回答を消し、通常の回答だけを復元して再送する", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "質問して"),
    mixedQuestion(2),
  ]);
  const ordinary = { "1": { choices: [], text: "通常の回答" } };
  fixture.services.unsent.keepAnswers("c1", {
    questionSeq: 2,
    answers: { ...ordinary, "0": { choices: [], text: "架空の秘密" } },
  });
  fixture.setConnected(false);
  await open(fixture);

  expect(
    (screen.getByRole("textbox", { name: "Q1 に文章で答える" }) as HTMLTextAreaElement).value,
  ).toBe("");
  expect(fixture.services.unsent.get("c1")?.answers?.answers).toEqual(ordinary);
  await act(async () => fixture.setConnected(true));
  expect(fixture.api.saveAnswers.mock.calls).toEqual([["c1", 2, ordinary]]);
});

it("秘密の回答の保存中に質問が変わってから失敗しても、前の回答を端末に書き込まない", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "質問して"),
    mixedQuestion(2),
  ]);
  let fail!: (reason: Error) => void;
  fixture.api.saveAnswers.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  await open(fixture);
  fireEvent.change(screen.getByRole("textbox", { name: "Q1 に文章で答える" }), {
    target: { value: "架空の秘密" },
  });
  await act(async () => fixture.clock.advance(500));
  await act(async () => fixture.stores.get("c1")!.receiveEvent(question(3, [])));
  await act(async () => fail(new TypeError("Failed to fetch")));

  expect(fixture.services.unsent.get("c1")).toBeNull();
});

it("回答の保存に失敗した後に次の質問が届くと、次の質問の欄に前の質問の答えを出さず、選んだ答えだけを次の質問の回答として保存する", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    question(2, ["30 分", "1 時間"]),
  ]);
  fixture.api.saveAnswers.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  fireEvent.change(screen.getByRole("textbox", { name: "Q1 に文章で答える" }), {
    target: { value: "45 分にしたい" },
  });
  await act(async () => fixture.clock.advance(500));
  await act(async () => fixture.stores.get("c1")!.receiveEvent(question(3, ["30 分", "1 時間"])));
  const next = screen.getAllByRole("group", { name: "Q1" }).at(-1)!;
  const text = (
    within(next).getByRole("textbox", { name: "Q1 に文章で答える" }) as HTMLTextAreaElement
  ).value;

  await act(async () => {
    fireEvent.click(within(next).getByRole("button", { name: "1 時間" }));
  });

  expect({ text, saved: fixture.api.saveAnswers.mock.calls }).toEqual({
    text: "",
    saved: [
      ["c1", 2, { "0": { choices: [], text: "45 分にしたい" } }],
      ["c1", 3, { "0": { choices: ["1 時間"], text: null } }],
    ],
  });
});

it("回答の保存に失敗した質問がほかの端末で答えられると、つながっても失敗した回答を保存しにいかない", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    question(2, ["30 分", "1 時間"]),
  ]);
  fixture.api.saveAnswers.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "30 分" }));
  });
  await act(async () =>
    fixture.stores.get("c1")!.receiveEvent({
      type: "answer",
      payload: {
        request_id: "q2",
        answers: { "0": { choices: ["1 時間"], text: null } },
        as_message: false,
      },
      seq: 3,
      createdAt: 3000,
    } as never),
  );

  act(() => fixture.setConnected(false));
  await act(async () => fixture.setConnected(true));

  expect({
    answered: screen.getByText("回答済み").textContent,
    saved: fixture.api.saveAnswers.mock.calls,
  }).toEqual({
    answered: "回答済み",
    saved: [["c1", 2, { "0": { choices: ["30 分"], text: null } }]],
  });
});

it("回答の保存の応答を待つあいだに書いた文は、その保存が失敗すると、書いた文も端末に残して開き直したときに戻す", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    question(2, ["30 分", "1 時間"]),
  ]);
  let fail = () => {};
  fixture.api.saveAnswers.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = () => reject(new TypeError("Failed to fetch"));
      }),
  );
  await open(fixture);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "30 分" }));
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Q1 に文章で答える" }), {
    target: { value: "移動の時間も入れて" },
  });
  await act(async () => fixture.clock.advance(500));
  await act(async () => fail());
  cleanup();
  fixture.forgetStores();
  fixture.setConnected(false);

  await open(fixture);

  expect({
    pressed: screen.getByRole("button", { name: "✓ 30 分" }).getAttribute("aria-pressed"),
    text: (screen.getByRole("textbox", { name: "Q1 に文章で答える" }) as HTMLTextAreaElement).value,
  }).toEqual({ pressed: "true", text: "移動の時間も入れて" });
});

it("文章で答える欄に書いてすぐ「回答をまとめて送る」を押すと、書いた文を含めて保存してから送り、後から保存を送らない", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    question(2, ["30 分", "1 時間"]),
  ]);
  await open(fixture);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "30 分" }));
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Q1 に文章で答える" }), {
    target: { value: "移動の時間も入れて" },
  });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /回答をまとめて送る/ }));
  });
  await act(async () => fixture.clock.advance(600));

  expect({
    saved: fixture.api.saveAnswers.mock.calls,
    sent: fixture.api.sendAnswers.mock.calls,
  }).toEqual({
    saved: [
      ["c1", 2, { "0": { choices: ["30 分"], text: null } }],
      ["c1", 2, { "0": { choices: ["30 分"], text: "移動の時間も入れて" } }],
    ],
    sent: [["c1", { questionSeq: 2, confirmUnanswered: false }]],
  });
});

function holdSaveAnswers(fixture: ReturnType<typeof conversationFixture>) {
  const original = fixture.api.saveAnswers.getMockImplementation()!;
  const held: (() => void)[] = [];
  fixture.api.saveAnswers.mockImplementationOnce(
    (...args) =>
      new Promise((resolve) => {
        held.push(() => void original(...args).then(resolve));
      }),
  );
  return () => held.splice(0).forEach((release) => release());
}

it("選択肢を押すと、回答の保存の応答を待たずに選んだ印と答えた件数を出す", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    question(2, ["30 分", "1 時間"]),
  ]);
  await open(fixture);
  const release = holdSaveAnswers(fixture);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "30 分" }));
  });
  const shown = {
    pressed: screen.getByRole("button", { name: "✓ 30 分" }).getAttribute("aria-pressed"),
    send: screen.getByRole("button", { name: /回答をまとめて送る/ }).textContent,
  };
  await act(async () => release());

  expect(shown).toEqual({ pressed: "true", send: "回答をまとめて送る (1 / 1 件)" });
});

it("文の保存の応答を待つあいだに別の問いの選択肢を押すと、応答の後に文と選択肢の両方を保存し、送るときも両方を答えにする", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "決めて"),
    {
      type: "question",
      payload: {
        request_id: "q2",
        questions: [
          {
            question: "理由は?",
            header: "理由",
            multi_select: false,
            options: [{ label: "A", description: "" }],
          },
          {
            question: "期限は?",
            header: "期限",
            multi_select: false,
            options: [{ label: "今日", description: "" }],
          },
        ],
      },
      seq: 2,
      createdAt: 2000,
    } as never,
  ]);
  await open(fixture);
  const release = holdSaveAnswers(fixture);
  fireEvent.change(screen.getByRole("textbox", { name: "Q1 に文章で答える" }), {
    target: { value: "移動の時間も入れて" },
  });
  await act(async () => fixture.clock.advance(500));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
  });
  await act(async () => release());

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /回答をまとめて送る/ }));
  });

  expect({
    saved: fixture.api.saveAnswers.mock.calls.map(([, , answers]) => answers),
    sent: fixture.api.sendAnswers.mock.calls,
  }).toEqual({
    saved: [
      { "0": { choices: [], text: "移動の時間も入れて" } },
      {
        "0": { choices: [], text: "移動の時間も入れて" },
        "1": { choices: ["今日"], text: null },
      },
    ],
    sent: [["c1", { questionSeq: 2, confirmUnanswered: false }]],
  });
});

it("選択肢の保存の応答を待つあいだに文を書いてすぐ「回答をまとめて送る」を押すと、応答を待ってから選択肢と文の両方を保存して送る", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    question(2, ["30 分", "1 時間"]),
  ]);
  await open(fixture);
  const release = holdSaveAnswers(fixture);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "30 分" }));
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Q1 に文章で答える" }), {
    target: { value: "移動の時間も入れて" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /回答をまとめて送る/ }));
  });
  const sentBeforeResponse = [...fixture.api.sendAnswers.mock.calls];

  await act(async () => release());

  expect({
    sentBeforeResponse,
    saved: fixture.api.saveAnswers.mock.calls.map(([, , answers]) => answers),
    sent: fixture.api.sendAnswers.mock.calls,
  }).toEqual({
    sentBeforeResponse: [],
    saved: [
      { "0": { choices: ["30 分"], text: null } },
      { "0": { choices: ["30 分"], text: "移動の時間も入れて" } },
    ],
    sent: [["c1", { questionSeq: 2, confirmUnanswered: false }]],
  });
});

it("「回答をまとめて送る」の前の文の保存が失敗すると、回答を送らずに失敗の理由を出し、後から保存を送り直さない", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    question(2, ["30 分", "1 時間"]),
  ]);
  fixture.api.saveAnswers.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await open(fixture);
  fireEvent.change(screen.getByRole("textbox", { name: "Q1 に文章で答える" }), {
    target: { value: "45 分にしたい" },
  });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /回答をまとめて送る/ }));
  });
  const message = screen.getByRole("alert").textContent;
  await act(async () => fixture.clock.advance(600));

  expect({
    sent: fixture.api.sendAnswers.mock.calls,
    saved: fixture.api.saveAnswers.mock.calls.length,
    message,
  }).toEqual({ sent: [], saved: 1, message: "Failed to fetch" });
});

it("端末に残した未送信より後にほかの端末で書きかけが保存されていると、開いたときに後から書いた書きかけを出し、端末の保存を消す", async () => {
  const data = snapshot();
  data.draft = { text: "PC で後から書いた", images: [], updatedAt: 90_000, updatedBy: "pc-tab" };
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  fixture.services.unsent.save("c1", {
    text: "スマホで送れなかった",
    reason: "Failed to fetch",
    editedAt: 80_000,
    images: false,
    answers: null,
  });

  await open(fixture);

  expect({
    text: (screen.getByRole("textbox", { name: "返事" }) as HTMLTextAreaElement).value,
    stored: fixture.services.unsent.get("c1"),
  }).toEqual({ text: "PC で後から書いた", stored: null });
});

it.each([
  { runState: "failed", stopReason: "error", button: "再開する" },
  { runState: "usage_limited", stopReason: "usage_limit", button: "いま再開する" },
  { runState: "stopped", stopReason: "restarted", button: "再開する" },
] as const)(
  "$runState ($stopReason) の会話の「$button」を押すと、再開を送る",
  async ({ runState, stopReason, button }) => {
    const fixture = conversationFixture(snapshot({ runState, stopReason }), [
      userMessage(1, "実装して"),
    ]);
    await open(fixture);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: button }));
    });

    expect(fixture.api.resume.mock.calls).toEqual([["c1"]]);
  },
);

it("許可の確認で「拒否する」を押すと、拒否を AI に返す", async () => {
  const data = snapshot({ runState: "waiting_permission" });
  data.pendingPermission = { requestId: "r1", seq: 2, toolName: "Bash", summary: "rm -rf dist" };
  const fixture = conversationFixture(data, [userMessage(1, "片付けて")]);
  await open(fixture);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "拒否する" }));
  });

  expect(fixture.api.permission.mock.calls).toEqual([["c1", "r1", "deny"]]);
});

it("画面が隠れているあいだに許可の答えの送信が失敗すると、画面がまた見えたときに失敗の文を出し、そこから 3 秒で消す", async () => {
  const data = snapshot({ runState: "waiting_permission" });
  data.pendingPermission = { requestId: "r1", seq: 2, toolName: "Bash", summary: "rm -rf dist" };
  const fixture = conversationFixture(data, [userMessage(1, "片付けて")]);
  let fail = () => {};
  fixture.api.permission.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = () => reject(new TypeError("Failed to fetch"));
      }),
  );
  await open(fixture);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "拒否する" }));
  });
  act(() => fixture.setVisible(false));
  await act(async () => fail());
  act(() => fixture.clock.advance(3500));

  act(() => fixture.setVisible(true));
  const shown = screen.getByRole("alert").textContent;
  act(() => fixture.clock.advance(2999));
  const before = screen.getByRole("alert").textContent;
  act(() => fixture.clock.advance(1));

  expect({ shown, before, after: screen.queryByRole("alert") }).toEqual({
    shown: "Failed to fetch",
    before: "Failed to fetch",
    after: null,
  });
});

it("複数選べる問いで 2 つ選び、ほかの問いに答えずに送ると、2 つを答えにして、答えていない問いがあることを認めて送る", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "決めて"),
    {
      type: "question",
      payload: {
        request_id: "q2",
        questions: [
          {
            question: "対象は?",
            header: "対象",
            multi_select: true,
            options: [
              { label: "API", description: "" },
              { label: "画面", description: "" },
            ],
          },
          {
            question: "期限は?",
            header: "期限",
            multi_select: false,
            options: [{ label: "今日", description: "" }],
          },
        ],
      },
      seq: 2,
      createdAt: 2000,
    } as never,
  ]);
  await open(fixture);

  for (const label of ["API", "画面"])
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: label }));
    });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /回答をまとめて送る/ }));
  });

  expect(fixture.api.sendAnswers.mock.calls).toEqual([
    [
      "c1",
      {
        questionSeq: 2,
        confirmUnanswered: true,
        confirmedAnswers: { "0": { choices: ["API", "画面"], text: null } },
      },
    ],
  ]);
});

const queued = (id: string, text: string, position: number): Snapshot["queue"][number] => ({
  id,
  text,
  images: [],
  position,
  stockItemId: null,
  clientId: null,
  createdAt: 0,
});

const queueRow = (text: string) => within(screen.getByText(text).parentElement!);

it("AI が作業中に書いて「送る」を押すと、AI を止めずに預ける送り方で送る", async () => {
  const fixture = conversationFixture(snapshot({ runState: "working" }), [
    userMessage(1, "実装して"),
  ]);
  await open(fixture, true);
  fireEvent.change(replyBox(), { target: { value: "BOM 付きのときも確かめて" } });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });

  expect(fixture.api.send.mock.calls.map(([, body]) => [body.text, body.mode])).toEqual([
    ["BOM 付きのときも確かめて", "send"],
  ]);
});

it("（US-029）AI が作業中に届いていない指示の行の「今すぐ送る」を押すと、本文の無い割り込みで届け、入力欄の書きかけは送らずに残す", async () => {
  const data = snapshot({ runState: "working" });
  data.queue = [queued("q1", "BOM 付きのときも確かめて", 1)];
  data.draft = { text: "書きかけ", images: [], updatedAt: 50_000, updatedBy: "pc-tab" };
  const fixture = conversationFixture(data, [userMessage(1, "文字化けを直して")]);
  fixture.api.send.mockImplementationOnce(async () => {
    data.queue = [];
    return { result: "delivered", queueItem: null };
  });
  await open(fixture, true);

  await act(async () => {
    fireEvent.click(
      queueRow("BOM 付きのときも確かめて").getByRole("button", { name: "今すぐ送る" }),
    );
  });

  expect({
    sent: fixture.api.send.mock.calls,
    reply: replyBox().value,
    row: screen.queryByText("BOM 付きのときも確かめて"),
  }).toEqual({
    sent: [["c1", { text: "", images: [], mode: "interrupt", clientMessageId: "id-2" }]],
    reply: "書きかけ",
    row: null,
  });
});

it("（US-029）AI を止めた後に届いていない指示が 2 件残っていると、どちらの行にも「2 件を今すぐ送る」を出し、後の行から押しても本文の無い割り込みを 1 回だけ送る", async () => {
  const data = snapshot({ runState: "stopped", stopReason: "user" });
  data.queue = [queued("q1", "BOM 付きのときも確かめて", 1), queued("q2", "テストも足して", 2)];
  const fixture = conversationFixture(data, [userMessage(1, "文字化けを直して")]);
  await open(fixture);
  const labels = ["BOM 付きのときも確かめて", "テストも足して"].map(
    (text) => queueRow(text).getAllByRole("button")[0].textContent,
  );

  await act(async () => {
    fireEvent.click(queueRow("テストも足して").getByRole("button", { name: "2 件を今すぐ送る" }));
  });

  expect({
    labels,
    sent: fixture.api.send.mock.calls.map(([, body]) => [body.text, body.images, body.mode]),
  }).toEqual({
    labels: ["2 件を今すぐ送る", "2 件を今すぐ送る"],
    sent: [["", [], "interrupt"]],
  });
});

it("「今すぐ送る」を押してから応答が届くまで、すべての行の「今すぐ送る」「取り消す」と入力欄の「送る」を押せない", async () => {
  const data = snapshot({ runState: "working" });
  data.queue = [queued("q1", "BOM 付きのときも確かめて", 1), queued("q2", "テストも足して", 2)];
  const fixture = conversationFixture(data, [userMessage(1, "文字化けを直して")]);
  let respond = () => {};
  fixture.api.send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        respond = () => resolve({ result: "delivered", queueItem: null });
      }),
  );
  await open(fixture, true);
  fireEvent.change(replyBox(), { target: { value: "書きかけ" } });
  const disabled = () => ({
    rows: ["BOM 付きのときも確かめて", "テストも足して"].map((text) =>
      queueRow(text)
        .getAllByRole("button")
        .map((button) => [button.textContent, (button as HTMLButtonElement).disabled]),
    ),
    send: (screen.getByRole("button", { name: "送る" }) as HTMLButtonElement).disabled,
  });

  await act(async () => {
    fireEvent.click(
      queueRow("BOM 付きのときも確かめて").getByRole("button", { name: "2 件を今すぐ送る" }),
    );
  });
  const pending = disabled();
  await act(async () => respond());

  expect({ pending, responded: disabled() }).toEqual({
    pending: {
      rows: [
        [
          ["2 件を今すぐ送る", true],
          ["取り消す", true],
        ],
        [
          ["2 件を今すぐ送る", true],
          ["取り消す", true],
        ],
      ],
      send: true,
    },
    responded: {
      rows: [
        [
          ["2 件を今すぐ送る", false],
          ["取り消す", false],
        ],
        [
          ["2 件を今すぐ送る", false],
          ["取り消す", false],
        ],
      ],
      send: false,
    },
  });
});

it("「今すぐ送る」が失敗すると、行を残して「送れませんでした: <サーバーの文>」を出し、入力欄の書きかけを未送信にせず、行の「今すぐ送る」「取り消す」と入力欄の「送る」を押せる状態に戻す", async () => {
  const data = snapshot({ runState: "working" });
  data.queue = [queued("q1", "BOM 付きのときも確かめて", 1)];
  data.draft = { text: "書きかけ", images: [], updatedAt: 50_000, updatedBy: "pc-tab" };
  const fixture = conversationFixture(data, [userMessage(1, "文字化けを直して")]);
  fixture.api.send.mockRejectedValueOnce(
    new ConversationApiError(400, "invalid_input", "入力を確認してください。"),
  );
  await open(fixture, true);

  await act(async () => {
    fireEvent.click(
      queueRow("BOM 付きのときも確かめて").getByRole("button", { name: "今すぐ送る" }),
    );
  });

  expect({
    row: queueRow("BOM 付きのときも確かめて").getAllByRole("button").length,
    alerts: screen.getAllByRole("alert").map((alert) => alert.textContent),
    reply: replyBox().value,
    unsent: fixture.services.unsent.get("c1"),
    disabled: [
      ...queueRow("BOM 付きのときも確かめて").getAllByRole("button"),
      screen.getByRole("button", { name: "送る" }),
    ].map((button) => [button.textContent, (button as HTMLButtonElement).disabled]),
  }).toEqual({
    row: 2,
    alerts: ["送れませんでした: 入力を確認してください。"],
    reply: "書きかけ",
    unsent: null,
    disabled: [
      ["今すぐ送る", false],
      ["取り消す", false],
      ["送る", false],
    ],
  });
});

it("停止の取り消しの帯が出ているときに「今すぐ送る」を押すと、帯を消す", async () => {
  const data = snapshot({ runState: "working" });
  data.queue = [queued("q1", "BOM 付きのときも確かめて", 1)];
  const fixture = conversationFixture(data, [userMessage(1, "文字化けを直して")]);
  await open(fixture, true);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "止める" }));
  });
  const shown = screen.getByRole("status", { name: "取り消しの帯" }).firstChild?.textContent;

  await act(async () => {
    fireEvent.click(
      queueRow("BOM 付きのときも確かめて").getByRole("button", { name: "今すぐ送る" }),
    );
  });

  expect({ shown, after: screen.queryByRole("status", { name: "取り消しの帯" }) }).toEqual({
    shown: "AI を止めました。作業は保存され、指示待ちになります",
    after: null,
  });
});

it.each([
  { outcome: "応答が届くと押せる", fails: false },
  { outcome: "再開に失敗しても押せる", fails: true },
])(
  "停止の帯の「取り消す」で送った再開の応答を待つあいだは「今すぐ送る」を押せず、$outcome",
  async ({ fails }) => {
    const data = snapshot({ runState: "working" });
    data.queue = [queued("q1", "BOM 付きのときも確かめて", 1)];
    const fixture = conversationFixture(data, [userMessage(1, "文字化けを直して")]);
    let respond = () => {};
    fixture.api.resume.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          respond = () => (fails ? reject(new TypeError("Failed to fetch")) : resolve({}));
        }),
    );
    await open(fixture, true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "止める" }));
    });
    const now = () =>
      queueRow("BOM 付きのときも確かめて").getByRole("button", {
        name: "今すぐ送る",
      }) as HTMLButtonElement;

    await act(async () => {
      fireEvent.click(
        within(screen.getByRole("status", { name: "取り消しの帯" })).getByRole("button", {
          name: "取り消す",
        }),
      );
    });
    const resuming = now().disabled;
    await act(async () => respond());

    expect({ resuming, resumed: now().disabled }).toEqual({ resuming: true, resumed: false });
  },
);

it("送った返事の取り消しの応答を待つあいだは「今すぐ送る」を押せず、応答が届くと押せる", async () => {
  const data = snapshot();
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  fixture.api.send.mockImplementationOnce(async () => {
    data.draft = null;
    data.queue = [queued("q1", "ほかの端末の指示", 1)];
    return { result: "delivered", queueItem: null };
  });
  let respond = () => {};
  fixture.api.retract.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        respond = () => resolve({ draft: null });
      }),
  );
  await open(fixture);
  fireEvent.change(replyBox(), { target: { value: "直して" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
    receiveDeliveredReply(fixture);
  });
  const now = () =>
    queueRow("ほかの端末の指示").getByRole("button", { name: "今すぐ送る" }) as HTMLButtonElement;

  await act(async () => {
    fireEvent.click(
      within(screen.getByRole("status", { name: "取り消しの帯" })).getByRole("button", {
        name: "取り消す",
      }),
    );
  });
  const retracting = now().disabled;
  await act(async () => respond());

  expect({ retracting, retracted: now().disabled }).toEqual({
    retracting: true,
    retracted: false,
  });
});

function textNodeOf(text: string): Text {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode())
    if (node.textContent === text) return node as Text;
  throw new Error(`文字列「${text}」がありません`);
}

function selectBetween(start: [text: string, offset: number], end: [text: string, offset: number]) {
  const range = document.createRange();
  range.setStart(textNodeOf(start[0]), start[1]);
  range.setEnd(textNodeOf(end[0]), end[1]);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

function selectText(text: string, from: number, to: number) {
  selectBetween([text, from], [text, to]);
}

it("（US-081）AI の回答の文字を選んで質問を書いてストックし、ストックのシートから送る", async () => {
  const fixture = conversationFixture(snapshot(), [
    userMessage(1, "期限を決めて"),
    assistantText(2, "期限は **30 分** です"),
  ]);
  await open(fixture);

  selectText("30 分", 0, 4);
  fireEvent.click(await screen.findByRole("button", { name: "質問" }));
  fireEvent.change(screen.getByRole("textbox", { name: "質問" }), {
    target: { value: "延ばせますか?" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "ストックする" }));
  });
  fireEvent.click(screen.getByRole("button", { name: "この会話" }));
  fireEvent.click(screen.getByRole("button", { name: "ストック (1 件)" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "全部送る" }));
  });

  expect(fixture.stockApi.add.mock.calls).toEqual([
    [
      "c1",
      {
        kind: "question",
        text: "延ばせますか?",
        quote: {
          kind: "conversation",
          mode: "char",
          text: "30 分",
          start: { seq: 2, line: 0, col: 6 },
          end: { seq: 2, line: 0, col: 10 },
        },
      },
    ],
  ]);
  expect(fixture.stockApi.send.mock.calls).toEqual([
    ["c1", { kinds: "all", clientRequestId: expect.any(String) }],
  ]);
});

it("（US-081）AI の発言の表で、1 行目の 2 列目から 2 行目の 1 列目までを選んで質問をストックすると、見えていない 3 列目と縦棒も含めて、PC と同じ行と桁の引用にする", async () => {
  const fixture = conversationFixture(snapshot(), [
    userMessage(1, "状態を教えて"),
    assistantText(
      2,
      [
        "状態は次のとおりです。",
        "",
        "| 名前 | 状態 | 備考 |",
        "| --- | --- | --- |",
        "| **在庫** | 引き当て済み | 30 分で戻す |",
        "| 予約 | 待ち | なし |",
      ].join("\n"),
    ),
  ]);
  await open(fixture);
  selectBetween(["引き当て済み", 2], ["予約", 1]);

  fireEvent.click(await screen.findByRole("button", { name: "質問" }));
  fireEvent.change(screen.getByRole("textbox", { name: "質問" }), {
    target: { value: "戻すのは誰?" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "ストックする" }));
  });

  expect(fixture.stockApi.add.mock.calls).toEqual([
    [
      "c1",
      {
        kind: "question",
        text: "戻すのは誰?",
        quote: {
          kind: "conversation",
          mode: "char",
          text: "当て済み | 30 分で戻す |\n| 予",
          start: { seq: 2, line: 4, col: 13 },
          end: { seq: 2, line: 5, col: 3 },
        },
      },
    ],
  ]);
});

it("AI の発言の文字を選んだあとに開発者の発言を選び直すと、選んだ範囲の帯と「質問」「指示」を消す", async () => {
  const fixture = conversationFixture(snapshot(), [
    userMessage(1, "期限を決めて"),
    assistantText(2, "期限は **30 分** です"),
  ]);
  await open(fixture);
  selectText("30 分", 0, 4);
  expect((await screen.findByText(/^選んだ範囲/)).textContent).toBe("選んだ範囲: 30 分");

  selectText("期限を決めて", 0, 6);

  await waitFor(() =>
    expect({
      selected: document.getSelection()!.toString(),
      band: screen.queryByText(/^選んだ範囲/)?.textContent ?? null,
    }).toEqual({ selected: "期限を決めて", band: null }),
  );
});

it("ストックのシートで「質問だけ」を押すと、質問のストックだけを送る", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  await fixture.stockApi.add("c1", {
    kind: "question",
    text: "延ばせますか?",
    quote: { kind: "terminal", mode: "line", text: "" },
  });
  await open(fixture);
  fireEvent.click(screen.getByRole("button", { name: "この会話" }));
  fireEvent.click(await screen.findByRole("button", { name: "ストック (1 件)" }));

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "質問だけ" }));
  });

  expect(fixture.stockApi.send.mock.calls).toEqual([
    ["c1", { kinds: "questions", clientRequestId: expect.any(String) }],
  ]);
});

it("残りの無い会話を締めくくると、確かめずに閉じて一覧へ戻り、「会話を閉じました。検索から開き直せます」を出す", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  const navigation = createMemoryNavigation("/conversations/c1");
  await act(async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ConversationScreen
          id="c1"
          tail={false}
          services={fixture.services}
          navigation={navigation}
        />
      </SWRConfig>,
    );
  });

  fireEvent.click(await screen.findByRole("button", { name: "この会話" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "会話を締めくくる" }));
  });

  expect(fixture.lifecycle.close.mock.calls).toEqual([["c1", false]]);
  expect(vi.mocked(fixture.services.flash).mock.calls).toEqual([
    ["会話を閉じました。検索から開き直せます"],
  ]);
  expect(navigation.current()).toBe("/");
});

it("会話を締めくくるときに残りを確かめられないと、「この会話」のシートを閉じて失敗の文を出し、会話に留まる", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  fixture.lifecycle.closingSummary.mockRejectedValueOnce(new Error("サーバーにつながりません"));
  await open(fixture);

  fireEvent.click(screen.getByRole("button", { name: "この会話" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "会話を締めくくる" }));
  });

  expect({
    sheets: screen.queryAllByRole("dialog").length,
    message: screen.getByRole("alert").textContent,
  }).toEqual({ sheets: 0, message: "サーバーにつながりません" });
});

it("作業中で残りのある会話を締めくくると、残りを並べたシートを出し、「AI を止めて、この会話を閉じる」で止めて閉じる", async () => {
  const fixture = conversationFixture(snapshot({ runState: "working" }), [
    userMessage(1, "始めて"),
  ]);
  fixture.lifecycle.closingSummary.mockResolvedValue({
    runState: "working",
    remaining: {
      uncommitted: { ok: true, items: ["src/a.ts", "src/b.ts"], more: 1 },
      unpushed: { ok: true, count: 2, upstream: false },
      stock: { questions: 1, instructions: 2 },
      runningThreads: [{ id: "t1", title: "期限の質問", runState: "working" }],
    },
    git: true,
  });
  await open(fixture);

  fireEvent.click(screen.getByRole("button", { name: "この会話" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "会話を締めくくる" }));
  });
  const sheet = screen.getByRole("dialog", { name: "会話を閉じますか?" });
  expect(
    within(within(sheet).getByRole("list", { name: "残っているもの" }))
      .getAllByRole("listitem")
      .map((row) => row.textContent),
  ).toEqual([
    "AI の作業作業中です。閉じると止めます",
    "未コミットの変更3 件 (src/a.ts ほか 2 件)",
    "未 push のコミット2 件 (上流のブランチなし)",
    "未送信のストック質問 1 件、指示 2 件",
    "動いているスレッド1 件 (期限の質問)。閉じると止めます",
  ]);
  await act(async () => {
    fireEvent.click(within(sheet).getByRole("button", { name: "AI を止めて、この会話を閉じる" }));
  });

  expect(fixture.lifecycle.close.mock.calls).toEqual([["c1", true]]);
});

it("スレッドの会話で「閉じるだけ」を押すと、スレッドを閉じて元の会話へ戻り、「スレッドを閉じました。元の箇所の印から開けます」を出す", async () => {
  const fixture = conversationFixture(snapshot({ id: "t1", kind: "thread" }), [
    userMessage(1, "期限は延ばせますか?"),
  ]);
  const navigation = createMemoryNavigation("/conversations/c1?thread=t1");
  await act(async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ConversationScreen
          id="t1"
          tail={false}
          parent="c1"
          services={fixture.services}
          navigation={navigation}
        />
      </SWRConfig>,
    );
  });

  fireEvent.click(await screen.findByRole("button", { name: "この会話" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "閉じるだけ" }));
  });

  expect(fixture.stockApi.close.mock.calls).toEqual([["t1"]]);
  expect(vi.mocked(fixture.services.flash).mock.calls).toEqual([
    ["スレッドを閉じました。元の箇所の印から開けます"],
  ]);
  expect(navigation.current()).toBe("/conversations/c1");
});

it("スレッドの会話で「確定事項の案を求める」を押すと、そのスレッドの確定事項の案を求め、シートを閉じる", async () => {
  const fixture = conversationFixture(snapshot({ id: "t1", kind: "thread" }), [
    userMessage(1, "期限は延ばせますか?"),
  ]);
  const navigation = createMemoryNavigation("/conversations/c1?thread=t1");
  await act(async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ConversationScreen
          id="t1"
          tail={false}
          parent="c1"
          services={fixture.services}
          navigation={navigation}
        />
      </SWRConfig>,
    );
  });

  fireEvent.click(await screen.findByRole("button", { name: "この会話" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "確定事項の案を求める" }));
  });

  expect({
    proposals: fixture.stockApi.propose.mock.calls,
    sheets: screen.queryAllByRole("dialog").length,
  }).toEqual({ proposals: [["t1"]], sheets: 0 });
});

it("会話を開いているあいだにスレッドの変化が届くと、スレッドを読み直して「この会話」のシートのスレッドの件数を変える", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "期限を決めて")]);
  const receivers = new Map<string, (message?: ServerMessage) => void>();
  fixture.services.stock.watch = (id, receive) => {
    receivers.set(id, receive);
    return () => {};
  };
  await open(fixture);
  fireEvent.click(screen.getByRole("button", { name: "この会話" }));
  expect(screen.getByRole("button", { name: "スレッド (0 件)" })).toBeTruthy();
  fixture.stockApi.threads.mockResolvedValue([
    {
      id: "t1",
      title: "期限の質問",
      stockId: "stock-1",
      quote: { kind: "terminal", mode: "line", text: "期限" },
      runState: "working",
      closedAt: null,
      lastActivityAt: null,
    },
  ]);

  await act(async () => {
    receivers.get("c1")!({
      topic: "conversation:c1",
      seq: 1,
      type: "changed",
      payload: { parts: ["threads"] },
    });
  });

  expect(await screen.findByRole("button", { name: "スレッド (1 件)" })).toBeTruthy();
});

it("答えていない質問とストックがある会話を開くと、上の帯に「判断すること 1 · ストック 1」を出す", async () => {
  const fixture = conversationFixture(snapshot({ runState: "waiting_answer" }), [
    userMessage(1, "期限を決めて"),
    question(2, ["30 分", "1 時間"]),
  ]);
  vi.mocked(fixture.services.recap.recent).mockResolvedValue({
    questions: [{ id: "q2", seq: 2, kind: "choice", text: "期限はどうしますか?" }],
    pendingPermission: null,
    draft: { exists: false },
    counts: { stock: 1, threads: 0, activeThreads: 0, queue: 0 },
    lastReadSeq: 0,
    lastPosition: null,
  });
  await fixture.stockApi.add("c1", {
    kind: "question",
    text: "延ばせますか?",
    quote: { kind: "terminal", mode: "line", text: "期限" },
  });

  await open(fixture);

  expect((await screen.findByRole("button", { name: /^判断すること/ })).textContent).toBe(
    "判断すること 1 · ストック 1",
  );
});

it("AI が質問を渡すツールを呼ぶと、ツールの行ではなく渡した質問の文が AI の発言と同じ見た目で並び、断られた呼び出しはツールの行で出て、帯で選んだ質問へ移る", async () => {
  const ask = (seq: number, id: string, texts: string[]) =>
    ({
      type: "tool_use",
      payload: {
        tool_use_id: id,
        name: "mcp__sukuna__ask_developer",
        input: { questions: texts.map((text) => ({ text })) },
        parent_tool_use_id: null,
      },
      seq,
      createdAt: seq * 1000,
    }) as Event;
  const result = (seq: number, id: string, isError: boolean) =>
    ({
      type: "tool_result",
      payload: { tool_use_id: id, is_error: isError, content: "", truncated: false, bytes: 0 },
      seq,
      createdAt: seq * 1000,
    }) as Event;
  const fixture = conversationFixture(snapshot({ lastReadSeq: 6 }), [
    userMessage(1, "直して"),
    ask(2, "ask", ["コミットしてよいですか?", "push してよいですか?"]),
    result(3, "ask", false),
    assistantText(4, "確認をお願いします。"),
    ask(5, "refused", ["断られた問い"]),
    result(6, "refused", true),
  ]);
  vi.mocked(fixture.services.recap.recent).mockResolvedValue({
    questions: [
      { id: "c1:2:0", seq: 2, kind: "text", text: "コミットしてよいですか?" },
      { id: "c1:2:1", seq: 2, kind: "text", text: "push してよいですか?" },
    ],
    pendingPermission: null,
    draft: { exists: false },
    counts: { stock: 0, threads: 0, activeThreads: 0, queue: 0 },
    lastReadSeq: 6,
    lastPosition: null,
  });

  await open(fixture);
  fireEvent.click(await screen.findByRole("button", { name: "判断すること 2" }));
  fireEvent.click(screen.getByRole("button", { name: "push してよいですか?" }));

  const asked = document.getElementById("event-2");
  expect({
    asked: asked?.textContent,
    tools: screen
      .getAllByRole("button")
      .flatMap((button) => (button.textContent?.startsWith("●") ? [button.textContent] : [])),
    scrolled: scrolled.at(-1)?.textContent,
  }).toEqual({
    asked: "AI · 1分前コミットしてよいですか?push してよいですか?",
    tools: ["● ask_developer()"],
    scrolled: "push してよいですか?",
  });
});

it("確定事項の案が届いたスレッドで「案をストックに入れて終える」を押すと、案の文でスレッドを終えて元の会話へ戻る", async () => {
  const fixture = conversationFixture(snapshot({ id: "t1", kind: "thread" }), [
    {
      type: "user_message",
      payload: { text: "このスレッドで確定した事項を", images: [], origin: "finish_proposal" },
      seq: 1,
      createdAt: 1000,
    } as Event,
    assistantText(2, "期限は 30 分に統一します"),
    {
      type: "turn_end",
      payload: {
        subtype: "success",
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
        cost_usd: 0,
        duration_ms: 0,
        permission_denials: 0,
      },
      seq: 3,
      createdAt: 3000,
    } as Event,
  ]);
  const navigation = createMemoryNavigation("/conversations/c1?thread=t1");
  await act(async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ConversationScreen
          id="t1"
          tail={false}
          parent="c1"
          services={fixture.services}
          navigation={navigation}
        />
      </SWRConfig>,
    );
  });

  fireEvent.click(await screen.findByRole("button", { name: "この会話" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "案をストックに入れて終える" }));
  });

  expect(fixture.stockApi.finish.mock.calls).toEqual([["t1", "期限は 30 分に統一します"]]);
  expect(navigation.current()).toBe("/conversations/c1");
});

const firstInstructionHint =
  "指示を書いて送ると、AI が作業を始めます。入力欄の左の + で、画像とスキルを添えられます。";

it("開発者が始めた会話で最初の指示の取り消しが届くと、本文に最初の指示を促す案内を出し、入力欄を「最初の指示を書く」に替える", async () => {
  const fixture = conversationFixture(snapshot({ kind: "chat" }), [userMessage(1, "在庫を調べて")]);
  await open(fixture);
  const before = {
    placeholder: replyBox().placeholder,
    hint: screen.queryByText(firstInstructionHint) !== null,
  };

  await act(async () =>
    fixture.stores.get("c1")!.receiveEvent({
      type: "retracted",
      payload: { seq: 1, client_id: "first" },
      seq: 2,
      createdAt: 2000,
    }),
  );

  expect({
    before,
    after: {
      placeholder: replyBox().placeholder,
      hint: screen.getByText(firstInstructionHint).tagName,
    },
  }).toEqual({
    before: { placeholder: "返事を書く", hint: false },
    after: { placeholder: "最初の指示を書く", hint: "P" },
  });
});

it("発言の無い issue の会話を開くと、最初の指示を促す案内を出さず、入力欄は「返事を書く」のままにする", async () => {
  const fixture = conversationFixture(snapshot({ kind: "impl", issueId: "i1" }));

  await open(fixture);

  expect({
    placeholder: replyBox().placeholder,
    hint: screen.queryByText(firstInstructionHint),
  }).toEqual({ placeholder: "返事を書く", hint: null });
});

it("題名が空の会話を開くと、上の帯に「(題名なし)」を出す", async () => {
  const fixture = conversationFixture(snapshot({ title: "" }), [userMessage(1, "")]);

  await open(fixture);

  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("(題名なし)");
});

async function openSkills() {
  fireEvent.click(screen.getByRole("button", { name: "足す" }));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "スキル" })));
}

const skillSheetText = () =>
  [...screen.getByRole("dialog", { name: "スキル" }).children]
    .slice(1)
    .map((element) => element.textContent);

it("スキルの一覧が読み込み中と返るあいだは、シートに「スキルを読み込んでいます…」を出して 1 秒ごとに問い合わせ直し、届いた一覧を出す", async () => {
  const fixture = conversationFixture(snapshot({ kind: "chat" }));
  fixture.api.commands
    .mockResolvedValueOnce({ commands: [], loading: true })
    .mockResolvedValueOnce({ commands: [], loading: true })
    .mockResolvedValueOnce({ commands: [{ name: "fix", description: "直す" }], loading: false });
  await open(fixture);
  await openSkills();
  const loading = skillSheetText();

  await act(async () => fixture.clock.advance(1000));
  await act(async () => fixture.clock.advance(1000));

  expect({
    loading,
    loaded: skillSheetText(),
    asked: fixture.api.commands.mock.calls.length,
  }).toEqual({
    loading: ["スキルを読み込んでいます…"],
    loaded: ["/fix"],
    asked: 3,
  });
});

it("スキルのシートは、内部用のコマンド (`__` で始まる名前と workflow-launch-exec) を除き、名前の順に並べる", async () => {
  const fixture = conversationFixture(snapshot({ kind: "chat" }));
  fixture.api.commands.mockResolvedValue({
    commands: [
      { name: "zeta", description: "" },
      { name: "__remote-workflow", description: "" },
      { name: "workflow-launch-exec", description: "" },
      { name: "alpha", description: "" },
    ],
    loading: false,
  });
  await open(fixture);

  await openSkills();

  expect(skillSheetText()).toEqual(["/alpha", "/zeta"]);
});

it("スキルの一覧が 30 秒たっても読み込み中のままだと、シートに「スキルの一覧を読み込めませんでした: 30 秒たっても届きませんでした」を出す", async () => {
  const fixture = conversationFixture(snapshot({ kind: "chat" }));
  fixture.api.commands.mockResolvedValue({ commands: [], loading: true });
  await open(fixture);
  await openSkills();
  for (let second = 0; second < 29; second++) await act(async () => fixture.clock.advance(1000));
  const at29 = skillSheetText();

  await act(async () => fixture.clock.advance(1000));

  expect({ at29, at30: skillSheetText() }).toEqual({
    at29: ["スキルを読み込んでいます…"],
    at30: ["スキルの一覧を読み込めませんでした: 30 秒たっても届きませんでした"],
  });
});

it("スキルの一覧を読み込めないと、シートにサーバーのメッセージを出す", async () => {
  const fixture = conversationFixture(snapshot({ kind: "chat" }));
  fixture.api.commands.mockRejectedValue(
    new ConversationApiError(
      500,
      "commands_failed",
      "スキルの一覧を読み込めませんでした: 設定を読めません",
    ),
  );
  await open(fixture);

  await openSkills();

  expect(skillSheetText()).toEqual(["スキルの一覧を読み込めませんでした: 設定を読めません"]);
});

function sentImages(seq: number, text: string, ids: string[]): Event {
  return {
    type: "user_message",
    payload: {
      text,
      images: ids.map((id) => ({ path: `images/c1/${id}.png`, media_type: "image/png" })),
      origin: "developer",
    },
    seq,
    createdAt: seq * 1000,
  } as Event;
}

function toolUse(seq: number, command: string): Event {
  return {
    type: "tool_use",
    payload: {
      tool_use_id: `t${seq}`,
      name: "Bash",
      input: { command },
      parent_tool_use_id: null,
    },
    seq,
    createdAt: seq * 1000,
  } as Event;
}

function toolResult(seq: number, ids: string[], omitted?: number): Event {
  return {
    type: "tool_result",
    payload: {
      tool_use_id: `t${seq - 1}`,
      content: "",
      is_error: false,
      truncated: false,
      bytes: 0,
      images: ids.map((id) => ({ id, media_type: "image/png" })),
      ...(omitted ? { omitted_images: omitted } : {}),
    },
    seq,
    createdAt: seq * 1000,
  } as Event;
}

const stripOf = (element: Element | null | undefined) =>
  element?.getAttribute("aria-label") === "画像の並び"
    ? [...element.querySelectorAll("button")].map((button) => ({
        src: button.querySelector("img")?.getAttribute("src") ?? null,
        number: button.querySelector("[data-image-number]")?.textContent ?? null,
      }))
    : null;

it("（US-081）送った画像は、吹き出しに「画像 k / n」を出さずに、吹き出しのすぐ下に番号を付けて並べる", async () => {
  const fixture = conversationFixture(snapshot(), [sentImages(1, "この画面を見て", ["A", "B"])]);

  await open(fixture);

  const bubble = screen.getByText("この画面を見て");
  expect({ bubble: bubble.textContent, strip: stripOf(bubble.nextElementSibling) }).toEqual({
    bubble: "この画面を見て",
    strip: [
      { src: "/api/conversations/c1/images/A", number: "1" },
      { src: "/api/conversations/c1/images/B", number: "2" },
    ],
  });
});

it("本文が空で画像だけを送った発言は、吹き出しを出さずに、話し手の下に画像の並びだけを出す", async () => {
  const fixture = conversationFixture(snapshot(), [sentImages(1, "", ["A"])]);

  await open(fixture);

  const speaker = screen.getByText(/^あなた · /);
  expect({
    next: stripOf(speaker.nextElementSibling),
    after: speaker.nextElementSibling?.nextElementSibling ?? null,
  }).toEqual({ next: [{ src: "/api/conversations/c1/images/A", number: "1" }], after: null });
});

it("（US-081）ツールの結果の画像は、畳んだツールの行を開かなくても、その行のすぐ下に、まとめた結果の画像を続けて 1 から番号を付けて並べ、保存できなかった画像の件数を出す", async () => {
  const fixture = conversationFixture(snapshot(), [
    userMessage(1, "撮って"),
    toolUse(2, "npx playwright screenshot"),
    toolResult(3, ["a", "b"], 1),
    toolUse(4, "npx playwright screenshot"),
    toolResult(5, ["c"], 1),
  ]);

  await open(fixture);

  const row = screen.getByRole("button", { name: /^● Bash/ });
  expect({
    expanded: row.getAttribute("aria-expanded"),
    strip: stripOf(row.nextElementSibling),
    omitted: row.nextElementSibling?.nextElementSibling?.textContent,
  }).toEqual({
    expanded: "false",
    strip: [
      { src: "/api/conversations/c1/images/a", number: "1" },
      { src: "/api/conversations/c1/images/b", number: "2" },
      { src: "/api/conversations/c1/images/c", number: "3" },
    ],
    omitted: "画像 2 件は保存できなかったため表示できません",
  });
});

it("差分をはさんだツールの結果の画像は、畳んだ行ごとに別の並びにする", async () => {
  const fixture = conversationFixture(snapshot(), [
    toolUse(1, "npx playwright screenshot"),
    toolResult(2, ["a"]),
    {
      type: "diff",
      payload: { path: "a.ts", hunks: [], content: "x" },
      seq: 3,
      createdAt: 3000,
    } as never,
    toolUse(4, "npx playwright screenshot"),
    toolResult(5, ["b"]),
  ]);

  await open(fixture);

  expect(
    screen
      .getAllByRole("button", { name: /^● Bash/ })
      .map((row) => stripOf(row.nextElementSibling)),
  ).toEqual([
    [{ src: "/api/conversations/c1/images/a", number: "1" }],
    [{ src: "/api/conversations/c1/images/b", number: "1" }],
  ]);
});

it("（US-081）AI の発言の Markdown の画像は、「[画像: <代わりの文>]」の行のすぐ下に、番号を付けずに並べ、相対パスは会話の作業ディレクトリから読む", async () => {
  const fixture = conversationFixture(snapshot(), [
    assistantText(1, "予約の画面です\n![予約の画面](docs/shot.png)\n以上です"),
  ]);

  await open(fixture);

  const line = screen.getByText("[画像: 予約の画面]").parentElement!;
  expect({
    line: line.textContent,
    strip: stripOf(line.nextElementSibling),
    after: line.nextElementSibling?.nextElementSibling?.textContent,
  }).toEqual({
    line: "[画像: 予約の画面] ",
    strip: [{ src: "/api/conversations/c1/files/image?path=docs%2Fshot.png", number: null }],
    after: "以上です",
  });
});

function withDraft(text: string, images: string[]): Snapshot {
  return {
    ...snapshot(),
    draft: { text, images, updatedAt: 1, updatedBy: "pc" },
  };
}

const thumbnails = () =>
  [...(screen.queryByRole("list", { name: "添えた画像" })?.querySelectorAll("li") ?? [])].map(
    (item) =>
      item.querySelector("img")?.getAttribute("src") ??
      item.querySelector("[data-thumbnail-state]")?.textContent ??
      null,
  );

it("（US-081）入力欄に添えた画像は入力欄の上に番号付きの縮小で並び、縮小の「×」で外すと、残りの番号を振り直して、その画像を除いた書きかけをすぐに保存する", async () => {
  const fixture = conversationFixture(withDraft("見て", ["a", "b"]), [userMessage(1, "始めて")]);
  await open(fixture);
  const numbers = () =>
    [
      ...screen.getByRole("list", { name: "添えた画像" }).querySelectorAll("[data-image-number]"),
    ].map((number) => number.textContent);
  const before = { thumbnails: thumbnails(), numbers: numbers() };

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "画像 1 を外す" }));
  });

  expect({
    before,
    after: { thumbnails: thumbnails(), numbers: numbers() },
    saved: fixture.api.saveDraft.mock.calls.map(([, body]) => [body.text, body.images]),
  }).toEqual({
    before: {
      thumbnails: ["/api/conversations/c1/images/a", "/api/conversations/c1/images/b"],
      numbers: ["1", "2"],
    },
    after: { thumbnails: ["/api/conversations/c1/images/b"], numbers: ["1"] },
    saved: [["見て", ["b"]]],
  });
});

it("入力欄の縮小を押すと、入力欄の画像を縮小の番号の順に画像のビューアに出し、押した画像から始める", async () => {
  const fixture = conversationFixture(withDraft("", ["a", "b"]), [userMessage(1, "始めて")]);
  const navigation = createMemoryNavigation("/conversations/c1");
  await act(async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ConversationScreen
          id="c1"
          tail={false}
          services={fixture.services}
          navigation={navigation}
        />
      </SWRConfig>,
    );
  });

  fireEvent.click(await screen.findByRole("button", { name: "添えた画像 2" }));

  expect(navigation.viewer()).toEqual({
    images: [
      { url: "/api/conversations/c1/images/a", alt: "画像 1 / 2" },
      { url: "/api/conversations/c1/images/b", alt: "画像 2 / 2" },
    ],
    index: 1,
  });
});

async function openTracked(fixture: ReturnType<typeof conversationFixture>) {
  const navigation = createMemoryNavigation("/conversations/c1");
  await act(async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <ConversationScreen
          id="c1"
          tail={false}
          services={fixture.services}
          navigation={navigation}
        />
      </SWRConfig>,
    );
  });
  await screen.findByRole("textbox", { name: "返事" });
  return navigation;
}

it("送った発言の画像を押すと、その発言の画像を画像のビューアに出し、押した画像から始める", async () => {
  const fixture = conversationFixture(snapshot(), [sentImages(1, "見て", ["A", "B"])]);
  const navigation = await openTracked(fixture);

  fireEvent.click(screen.getByRole("button", { name: "画像 2 / 2" }));

  expect(navigation.viewer()).toEqual({
    images: [
      { url: "/api/conversations/c1/images/A", alt: "画像 1 / 2" },
      { url: "/api/conversations/c1/images/B", alt: "画像 2 / 2" },
    ],
    index: 1,
  });
});

it("AI の発言の Markdown の画像を押すと、画像のビューアに出す", async () => {
  const fixture = conversationFixture(snapshot(), [
    assistantText(1, "予約の画面です\n![予約の画面](docs/shot.png)"),
  ]);
  const navigation = await openTracked(fixture);

  fireEvent.click(screen.getByRole("button", { name: "予約の画面" }));

  expect(navigation.viewer()).toEqual({
    images: [{ url: "/api/conversations/c1/files/image?path=docs%2Fshot.png", alt: "予約の画面" }],
    index: 0,
  });
});

it("AI が書いている途中の文の Markdown の画像を押すと、画像のビューアに出す", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "撮って")]);
  const navigation = await openTracked(fixture);
  act(() =>
    fixture.stores.get("c1")!.receive({
      topic: "conversation:c1",
      seq: 0,
      type: "delta",
      payload: { text: "撮りました\n![撮った画面](docs/shot.png)" },
    }),
  );

  fireEvent.click(screen.getByRole("button", { name: "撮った画面" }));

  expect(navigation.viewer()).toEqual({
    images: [{ url: "/api/conversations/c1/files/image?path=docs%2Fshot.png", alt: "撮った画面" }],
    index: 0,
  });
});

it("選んだ画像を上げ終えるまでは縮小の並びの末尾に「読み込み中」の枠を出し、上げ終えると縮小に替わり、上げられなかった画像の枠は消えてメッセージに理由を出す", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  const pending = new Map<string, { done: () => void; fail: () => void }>();
  fixture.api.upload.mockImplementation(
    (_id, file) =>
      new Promise((resolve, reject) => {
        pending.set(file.name, {
          done: () => resolve({ image: { id: file.name.replace(".png", "") } }),
          fail: () => reject(new Error("画像が大きすぎます")),
        });
      }),
  );
  await open(fixture);
  fireEvent.click(screen.getByRole("button", { name: "足す" }));
  await act(async () => {
    fireEvent.change(screen.getByLabelText("画像"), {
      target: {
        files: [
          new File(["x"], "a.png", { type: "image/png" }),
          new File(["y"], "b.png", { type: "image/png" }),
        ],
      },
    });
  });
  const uploading = thumbnails();
  await act(async () => pending.get("a.png")!.done());
  const half = thumbnails();

  await act(async () => pending.get("b.png")!.fail());

  expect({
    uploading,
    half,
    done: thumbnails(),
    message: screen.getByRole("alert").textContent,
  }).toEqual({
    uploading: ["読み込み中", "読み込み中"],
    half: ["/api/conversations/c1/images/a", "読み込み中"],
    done: ["/api/conversations/c1/images/a"],
    message: "画像が大きすぎます",
  });
});

it("縮小を読み込めない画像は「見つかりません」の枠を出し、「×」で外せる", async () => {
  const fixture = conversationFixture(withDraft("", ["gone"]), [userMessage(1, "始めて")]);
  await open(fixture);
  fireEvent.error(screen.getByRole("list", { name: "添えた画像" }).querySelector("img")!);
  const missing = thumbnails();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "画像 1 を外す" }));
  });

  expect({ missing, removed: thumbnails() }).toEqual({ missing: ["見つかりません"], removed: [] });
});

it("送った返事の「取り消す」を押してから取り消しの応答が届くまでは、縮小の「×」を押せない", async () => {
  const data = withDraft("直して", ["a"]);
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  let respond = () => {};
  fixture.api.retract.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        respond = () => resolve({ draft: structuredClone(data.draft) });
      }),
  );
  fixture.api.send.mockImplementationOnce(async () => ({
    result: "delivered",
    queueItem: null,
  }));
  await open(fixture);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
    receiveDeliveredReply(fixture);
  });

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "取り消す" }));
  });
  const waiting = (screen.getByRole("button", { name: "画像 1 を外す" }) as HTMLButtonElement)
    .disabled;
  await act(async () => respond());

  expect({
    waiting,
    after: (screen.getByRole("button", { name: "画像 1 を外す" }) as HTMLButtonElement).disabled,
  }).toEqual({ waiting: true, after: false });
});

it("送れなかった画像だけの返事の画像を「×」で外して入力欄を空にすると、「未送信」が消える", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  await open(fixture);
  fireEvent.click(screen.getByRole("button", { name: "足す" }));
  await act(async () => {
    fireEvent.change(screen.getByLabelText("画像"), {
      target: { files: [new File(["x"], "a.png", { type: "image/png" })] },
    });
  });
  act(() => fixture.setConnected(false));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  const failed = screen.queryByText(/^未送信/)?.textContent ?? null;
  act(() => fixture.setConnected(true));

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "画像 1 を外す" }));
  });

  expect({ failed, after: screen.queryByText(/^未送信/)?.textContent ?? null }).toEqual({
    failed: "未送信: サーバーにつながりません",
    after: null,
  });
});

it("「読み込み中」の枠があるときに「送る」を押すと、上げ終えた画像だけを送り、上げている途中の画像は送る応答を待つあいだに上げ終えると、送った文と画像を除いて縮小で入力欄に残る", async () => {
  const data = withDraft("見て", ["a"]);
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  let uploaded = () => {};
  fixture.api.upload.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        uploaded = () => resolve({ image: { id: "b" } });
      }),
  );
  let delivered = () => {};
  fixture.api.send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        delivered = () => {
          data.draft = null;
          resolve({ result: "delivered", queueItem: null });
        };
      }),
  );
  await open(fixture);
  fireEvent.click(screen.getByRole("button", { name: "足す" }));
  await act(async () => {
    fireEvent.change(screen.getByLabelText("画像"), {
      target: { files: [new File(["x"], "b.png", { type: "image/png" })] },
    });
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });

  await act(async () => uploaded());
  await act(async () => delivered());

  expect({
    sent: fixture.api.send.mock.calls.map(([, body]) => [body.text, body.images]),
    reply: replyBox().value,
    thumbnails: thumbnails(),
  }).toEqual({
    sent: [["見て", ["a"]]],
    reply: "",
    thumbnails: ["/api/conversations/c1/images/b"],
  });
});

it("古いプロバイダーへの送信を断られて開き直しても、保存した添付を送り直せる", async () => {
  const data = withDraft("画像を見て", ["a", "b"]);
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  fixture.api.send.mockImplementationOnce(async () => {
    data.conversation = { ...data.conversation, provider: "codex", providerRevision: 2 };
    throw new ConversationApiError(
      409,
      "conflict",
      "プロバイダーが変更されました。送り先を確認して、もう一度送ってください。",
    );
  });
  await open(fixture);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "送る" })));
  cleanup();
  fixture.forgetStores();
  await open(fixture);
  expect(screen.getByRole("alert").textContent).toContain("プロバイダーが変更されました");
  expect(thumbnails()).toEqual([
    "/api/conversations/c1/images/a",
    "/api/conversations/c1/images/b",
  ]);
  await act(async () => fireEvent.change(replyBox(), { target: { value: "画像を確認して" } }));
  await act(async () => fixture.clock.advance(1000));
  expect(fixture.api.saveDraft.mock.lastCall?.[1].images).toEqual(["a", "b"]);
});

function switchOnNextSend(fixture: ReturnType<typeof conversationFixture>, data: Snapshot) {
  fixture.api.send.mockImplementationOnce(async () => {
    data.conversation = { ...data.conversation, provider: "codex", providerRevision: 2 };
    throw new ConversationApiError(
      409,
      "conflict",
      "プロバイダーが変更されました。送り先を確認して、もう一度送ってください。",
    );
  });
}

it.each(["先発だけ成功", "後発だけ成功"] as const)(
  "競合後の下書き保存が逆順に届いても最後の編集を開き直せる（%s）",
  async (outcome) => {
    const data = withDraft("変更前", ["a"]);
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    switchOnNextSend(fixture, data);
    let finishOldSave!: () => void;
    fixture.api.saveDraft.mockImplementationOnce(async (_id, body) => {
      const saved = {
        text: body.text,
        images: body.images,
        updatedAt: body.editedAt,
        updatedBy: body.clientId,
      };
      if (outcome === "先発だけ成功") data.draft = saved;
      return new Promise((resolve, reject) => {
        finishOldSave = () =>
          outcome === "先発だけ成功"
            ? resolve({ draft: saved, applied: true })
            : reject(new TypeError("Failed to fetch"));
      });
    });
    if (outcome === "先発だけ成功")
      fixture.api.saveDraft.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await open(fixture);
    await act(async () => fireEvent.change(replyBox(), { target: { value: "競合時の編集" } }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "送る" })));
    await act(async () => fireEvent.change(replyBox(), { target: { value: "競合の後に追記" } }));
    await act(async () => fixture.clock.advance(500));
    const backup = fixture.services.unsent.get("c1");
    expect(backup?.text).toBe("競合の後に追記");
    expect(backup?.images).toBe(outcome === "先発だけ成功");
    await act(async () => finishOldSave());
    expect(fixture.services.unsent.get("c1")).toEqual(backup);

    cleanup();
    fixture.forgetStores();
    await open(fixture);
    expect(replyBox().value).toBe("競合の後に追記");
    expect(thumbnails()).toEqual(
      outcome === "後発だけ成功" ? ["/api/conversations/c1/images/a"] : [],
    );
  },
);

it.each(["入力を消去", "新しい送り先に送信"] as const)(
  "%sして空になった入力欄に、遅れた下書きの保存失敗で古い文が戻らない",
  async (action) => {
    const data = withDraft("変更前", []);
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    switchOnNextSend(fixture, data);
    let failSave!: (error: Error) => void;
    fixture.api.saveDraft.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failSave = reject;
        }),
    );
    await open(fixture);
    await act(async () => fireEvent.change(replyBox(), { target: { value: "古い書きかけ" } }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "送る" })));
    expect(fixture.services.unsent.get("c1")?.text).toBe("古い書きかけ");
    if (action === "入力を消去") {
      await act(async () => fireEvent.change(replyBox(), { target: { value: "" } }));
      await act(async () => fixture.clock.advance(500));
    } else {
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "送る" })));
    }
    expect(fixture.services.unsent.get("c1")).toBeNull();
    await act(async () => failSave(new TypeError("Failed to fetch")));
    cleanup();
    fixture.forgetStores();
    await open(fixture);
    expect(replyBox().value).toBe("");
    expect(fixture.services.unsent.get("c1")).toBeNull();
  },
);

it.each(["確定", "未確定", "別端末が保存"] as const)(
  "プロバイダー変更後に下書き保存の応答が途切れて開き直すと、保存が%sの添付を識別する",
  async (outcome) => {
    const data = withDraft("変更前", ["a", "b"]);
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    fixture.api.send.mockImplementationOnce(async () => {
      data.conversation = { ...data.conversation, provider: "codex", providerRevision: 2 };
      throw new ConversationApiError(
        409,
        "conflict",
        "プロバイダーが変更されました。送り先を確認して、もう一度送ってください。",
      );
    });
    let rejectSave!: (error: Error) => void;
    fixture.api.saveDraft.mockImplementationOnce(async (_id, body) => {
      if (outcome === "確定") {
        data.draft = {
          text: body.text,
          images: body.images,
          updatedAt: body.editedAt,
          updatedBy: body.clientId,
        };
      }
      return new Promise((_resolve, reject) => {
        rejectSave = reject;
      });
    });
    await open(fixture);
    await act(async () => fireEvent.change(replyBox(), { target: { value: "添付を確認して" } }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "送る" })));
    const save = fixture.api.saveDraft.mock.lastCall?.[1];
    expect(save?.images).toEqual(["a", "b"]);
    await act(async () => fixture.clock.advance(100));
    if (outcome === "別端末が保存") {
      data.draft = {
        text: "別の端末の編集",
        images: ["c"],
        updatedAt: save!.editedAt + 1,
        updatedBy: "another-device",
      };
    }
    await act(async () => rejectSave(new TypeError("Failed to fetch")));
    cleanup();
    fixture.forgetStores();
    await open(fixture);
    expect({ text: replyBox().value, images: thumbnails() }).toEqual(
      outcome === "別端末が保存"
        ? { text: "別の端末の編集", images: ["/api/conversations/c1/images/c"] }
        : {
            text: "添付を確認して",
            images:
              outcome === "確定"
                ? ["/api/conversations/c1/images/a", "/api/conversations/c1/images/b"]
                : [],
          },
    );
    if (outcome !== "別端末が保存")
      expect(screen.getByRole("alert").textContent).toContain("プロバイダーが変更されました");
  },
);

it.each(["初回履歴", "再接続の再送", "ライブ通知"] as const)(
  "%sで切り替えの記録だけを受け取っても、送り先を更新して入力中の文を保つ",
  async (source) => {
    const data = withDraft("保存した書きかけ", []);
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    const boundary = {
      type: "provider_changed",
      seq: 2,
      createdAt: 2,
      payload: { from: "claude", to: "codex" },
    } as const;
    const switchProvider = () => {
      data.conversation = {
        ...data.conversation,
        provider: "codex",
        providerRevision: 2,
        lastSeq: 2,
      };
    };
    if (source === "初回履歴") {
      fixture.api.events.mockImplementationOnce(async () => {
        switchProvider();
        return { events: [userMessage(1, "始めて"), boundary], lastSeq: 2, hasMore: false };
      });
    }
    await open(fixture);
    if (source !== "初回履歴") {
      await act(async () => fireEvent.change(replyBox(), { target: { value: "入力中の文" } }));
      const store = fixture.stores.get("c1")!;
      if (source === "再接続の再送") store.expectReplay();
      switchProvider();
      await act(async () =>
        store.receive({
          topic: "conversation:c1",
          type: "event",
          seq: boundary.seq,
          payload: { ...boundary, conversation_id: "c1", created_at: 2, sdk_uuid: null },
        }),
      );
    }
    expect(screen.getByText("プロバイダーを Codex に切り替えました")).toBeVisible();
    expect(screen.getByText("Codex", { exact: true })).toBeVisible();
    expect(replyBox().value).toBe(source === "初回履歴" ? "保存した書きかけ" : "入力中の文");
  },
);

it("古い会話の取得が切り替え後に届いても送り先と入力中の文を保つ", async () => {
  const data = snapshot();
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  await open(fixture);
  const store = fixture.stores.get("c1")!;
  let returnOld!: () => void;
  const old = structuredClone(data);
  fixture.api.get.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        returnOld = () => resolve(old);
      }),
  );
  const earlier = store.refresh();
  await act(async () => fireEvent.change(replyBox(), { target: { value: "入力中の文" } }));
  data.conversation = { ...data.conversation, provider: "codex", providerRevision: 2, lastSeq: 2 };
  await act(async () =>
    store.receive({
      topic: "conversation:c1",
      type: "event",
      seq: 2,
      payload: {
        type: "provider_changed",
        payload: { from: "claude", to: "codex" },
        seq: 2,
        created_at: 2,
        conversation_id: "c1",
        sdk_uuid: null,
      },
    }),
  );
  expect(screen.getByText("Codex", { exact: true })).toBeVisible();
  await act(async () => {
    returnOld();
    await earlier;
  });
  expect(screen.getByText("Codex", { exact: true })).toBeVisible();
  expect(replyBox().value).toBe("入力中の文");
});

it.each(["旧受付の手動再送", "旧受付のHTTPだけが遅着", "切り替え後の初受付"] as const)(
  "受付記録と切り替えの順でスマホの取り消しを決める: %s",
  async (scenario) => {
    const data = snapshot();
    data.conversation.providerRevision = 0;
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    await open(fixture);
    const store = fixture.stores.get("c1")!;
    const send = () => fireEvent.click(screen.getByRole("button", { name: "送る" }));
    const bar = () => screen.queryByRole("status", { name: "取り消しの帯" });
    const record = (seq: number, id: string) =>
      store.receiveEvent({
        type: "user_message",
        seq,
        createdAt: fixture.clock.now(),
        payload: {
          text: "確認して",
          origin: "developer",
          images: [],
          client_ids: [id],
          retract: {
            sdk_uuid: "sent",
            resume_at: null,
            first: true,
            before: { run_state: "idle", stop_reason: null, resets_at: null },
          },
        },
      });
    fixture.api.send.mockImplementationOnce(async (_id, body) => {
      if (scenario === "切り替え後の初受付") throw new TypeError("Failed to fetch");
      record(2, body.clientMessageId);
      if (scenario === "旧受付の手動再送") throw new TypeError("Failed to fetch");
      await pending;
      return { result: "delivered", queueItem: null, deliveredSeq: 2 };
    });
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    await act(async () => {
      fireEvent.change(replyBox(), { target: { value: "確認して" } });
      send();
    });
    const revision = scenario === "切り替え後の初受付" ? 2 : 4;
    await act(async () => {
      data.conversation = {
        ...data.conversation,
        provider: "codex",
        providerRevision: revision,
        lastSeq: revision,
      };
      if (revision === 4) store.receiveEvent(assistantText(3, "確認しました"));
      store.receiveEvent({
        type: "provider_changed",
        seq: revision,
        createdAt: fixture.clock.now(),
        payload: { from: "claude", to: "codex" },
      });
      await store.refresh();
    });
    expect(bar()).toBeNull();
    expect(screen.getByText("Codex", { exact: true })).toBeVisible();
    if (scenario === "旧受付のHTTPだけが遅着") await act(async () => complete());
    else {
      fixture.api.send.mockResolvedValueOnce({
        result: "delivered",
        queueItem: null,
        deliveredSeq: scenario === "切り替え後の初受付" ? 3 : 2,
        retractable: true,
      });
      await act(async () => send());
      const [first, again] = fixture.api.send.mock.calls.map(([, body]) => body);
      expect([first.expectedProviderRevision, again.expectedProviderRevision]).toEqual([
        0,
        revision,
      ]);
      expect(again.clientMessageId).toBe(first.clientMessageId);
      if (scenario === "切り替え後の初受付") {
        expect(within(bar()!).getByRole("button", { name: "取り消す" })).toBeEnabled();
        await act(async () => record(3, again.clientMessageId));
      }
    }
    if (scenario === "切り替え後の初受付") {
      expect(bar()).toHaveTextContent("送りました");
      await act(async () =>
        fireEvent.click(within(bar()!).getByRole("button", { name: "取り消す" })),
      );
      expect(fixture.api.retract).toHaveBeenCalledExactlyOnceWith(
        "c1",
        fixture.api.send.mock.lastCall![1].clientMessageId,
        3,
      );
    } else {
      const current = bar();
      if (current) {
        fixture.api.retract.mockRejectedValueOnce(
          new ConversationApiError(409, "conflict", "変更前の発言です"),
        );
        await act(async () =>
          fireEvent.click(within(current).getByRole("button", { name: "取り消す" })),
        );
      }
      expect({
        bar: current?.firstChild?.textContent,
        retracts: fixture.api.retract.mock.calls,
      }).toEqual({
        bar: undefined,
        retracts: [],
      });
    }
  },
);

it.each(["AIの応答", "プロバイダーの切り替え"] as const)(
  "%sが返事の記録より先に届くと、スマホの取り消しを確定しない",
  async (barrier) => {
    const data = snapshot();
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    let finish!: () => void;
    fixture.api.send.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ result: "delivered", queueItem: null, deliveredSeq: 2 });
        }),
    );
    await open(fixture);
    const store = fixture.stores.get("c1")!;
    const bar = () => screen.queryByRole("status", { name: "取り消しの帯" });
    await act(async () => {
      fireEvent.change(replyBox(), { target: { value: "確認して" } });
      fireEvent.click(screen.getByRole("button", { name: "送る" }));
    });
    expect(within(bar()!).getByRole("button", { name: "取り消す" })).toBeDisabled();

    await act(async () => {
      if (barrier === "AIの応答") store.receiveEvent(assistantText(3, "見ます"));
      else {
        data.conversation = { ...data.conversation, provider: "codex", providerRevision: 3 };
        store.receiveEvent({
          type: "provider_changed",
          seq: 3,
          createdAt: fixture.clock.now(),
          payload: { from: "claude", to: "codex" },
        });
      }
      finish();
    });
    expect(bar()).toBeNull();

    await act(async () => receiveDeliveredReply(fixture));
    expect(bar()).toBeNull();
    expect(fixture.api.retract).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "通常の返事はHTTPの受付後すぐ取り消せる（受付番号あり %s）",
  async (header) => {
    const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
    fixture.api.send.mockResolvedValueOnce({
      result: "delivered",
      queueItem: null,
      ...(header ? { deliveredSeq: 2, retractable: true } : {}),
    });
    await open(fixture);
    await act(async () => {
      fireEvent.change(replyBox(), { target: { value: "確認して" } });
      fireEvent.click(screen.getByRole("button", { name: "送る" }));
    });
    const button = screen.getByRole("button", { name: "取り消す" });
    const disabledOnReceipt = button.hasAttribute("disabled");
    await act(async () => fireEvent.click(button));
    expect({ disabledOnReceipt, retracts: fixture.api.retract.mock.calls }).toEqual({
      disabledOnReceipt: false,
      retracts: [
        header
          ? ["c1", fixture.api.send.mock.lastCall![1].clientMessageId, 2]
          : ["c1", fixture.api.send.mock.lastCall![1].clientMessageId],
      ],
    });
  },
);

it.each([
  { eventFirst: true, oldFirst: true },
  { eventFirst: false, oldFirst: true },
  { eventFirst: false, oldFirst: false },
])(
  "10分を過ぎた再送では新しい受付を取り消せる（新しい記録がHTTPより先 $eventFirst、旧履歴が先着 $oldFirst）",
  async ({ eventFirst, oldFirst }) => {
    const data = snapshot({ providerRevision: 0 });
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    const serverOffset = oldFirst ? 6_000 : -6_000;
    const oldAcceptedAt = fixture.clock.now() + serverOffset;
    const record = (seq: number, id: string): Event => ({
      type: "user_message",
      seq,
      createdAt: seq === 2 ? oldAcceptedAt : fixture.clock.now() + serverOffset,
      payload: {
        origin: "developer",
        text: "確認して",
        images: [],
        client_ids: [id],
        retract: {
          sdk_uuid: "turn-" + seq,
          resume_at: null,
          first: true,
          before: { run_state: "idle", stop_reason: null, resets_at: null },
        },
      },
    });
    await open(fixture);
    const store = fixture.stores.get("c1")!;
    const send = () => fireEvent.click(screen.getByRole("button", { name: "送る" }));
    fixture.api.send.mockImplementationOnce(async (_id, input) => {
      if (oldFirst) store.receiveEvent(record(2, input.clientMessageId));
      throw new TypeError("Failed to fetch");
    });
    await act(async () => {
      fireEvent.change(replyBox(), { target: { value: "確認して" } });
      send();
    });
    await act(async () => {
      fixture.clock.advance(600001);
      data.conversation = {
        ...data.conversation,
        provider: "codex",
        providerRevision: 4,
        lastSeq: 4,
      };
      store.receiveEvent(assistantText(3, "見ます"));
      store.receiveEvent({
        type: "provider_changed",
        seq: 4,
        createdAt: fixture.clock.now(),
        payload: { from: "claude", to: "codex" },
      });
      await store.refresh();
    });
    fixture.api.send.mockImplementationOnce(async (_id, input) => {
      await Promise.resolve();
      if (eventFirst) store.receiveEvent(record(5, input.clientMessageId));
      return {
        result: "delivered",
        queueItem: null,
        ...(eventFirst
          ? { deliveredSeq: 5, retractable: true }
          : { responseDate: Math.floor((fixture.clock.now() + serverOffset) / 1000) * 1000 }),
      };
    });
    await act(async () => send());
    const [first, second] = fixture.api.send.mock.calls.map(([, input]) => input);
    expect([
      first.expectedProviderRevision,
      second.expectedProviderRevision,
      second.clientMessageId,
    ]).toEqual([0, 4, first.clientMessageId]);
    if (!oldFirst) await act(async () => store.receiveEvent(record(2, first.clientMessageId)));
    if (!eventFirst) {
      expect(screen.getByRole("button", { name: "取り消す" })).toBeDisabled();
      await act(async () => store.receiveEvent(record(5, second.clientMessageId)));
    }
    const button = screen.getByRole("button", { name: "取り消す" });
    expect(button).toBeEnabled();
    await act(async () => fireEvent.click(button));
    expect(fixture.api.retract).toHaveBeenCalledExactlyOnceWith("c1", second.clientMessageId, 5);
  },
);

it("取り消し期限を過ぎたHTTPの受付は、発言の通知が後から届いても帯を出さない", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  fixture.api.send.mockResolvedValueOnce({
    result: "delivered",
    queueItem: null,
    deliveredSeq: 2,
    retractable: false,
  });
  await open(fixture);
  await act(async () => {
    fireEvent.change(replyBox(), { target: { value: "確認して" } });
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  const bar = () => screen.queryByRole("status", { name: "取り消しの帯" });
  expect(bar()).toBeNull();
  await act(async () => receiveDeliveredReply(fixture));
  expect(bar()).toBeNull();
  expect(fixture.api.retract).not.toHaveBeenCalled();
});

it.each([
  { condition: "履歴が先着", elapsed: 1000, recordFirst: true, open: true },
  { condition: "履歴が遅着", elapsed: 1000, recordFirst: false, open: true },
  {
    condition: "秒単位のDateだけでは期限切れと分からない",
    elapsed: 4600,
    clockOffset: 900,
    recordFirst: false,
    open: true,
  },
  { condition: "期限切れの履歴が遅着", elapsed: 5001, recordFirst: false, open: false },
  { condition: "Dateなしで観測から5秒経過", elapsed: 5001, recordFirst: true, open: false },
  {
    condition: "Dateの取得後に期限を過ぎて履歴が遅着",
    elapsed: 1000,
    lateBy: 4001,
    recordFirst: false,
    open: false,
  },
  {
    condition: "元の受付から5秒で終了",
    elapsed: 4000,
    recordFirst: true,
    expires: true,
    open: false,
  },
  { condition: "切り替えが先着", elapsed: 1000, recordFirst: true, switched: true, open: false },
] as const)("スマホで送信応答を失ってから受付番号なしで再送する: $condition", async (scenario) => {
  const data = snapshot({ providerRevision: 0 });
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  await open(fixture);
  const store = fixture.stores.get("c1")!;
  const send = () => fireEvent.click(screen.getByRole("button", { name: "送る" }));
  let record = () => {};
  fixture.api.send.mockImplementationOnce(async (_id, input) => {
    const clientId = input.clientMessageId;
    const acceptedAt =
      fixture.clock.now() + (scenario.clockOffset ?? (scenario.elapsed > 5000 ? 6000 : 0));
    record = () =>
      store.receiveEvent({
        type: "user_message",
        seq: 2,
        createdAt: acceptedAt,
        payload: {
          text: input.text,
          origin: "developer",
          images: [],
          client_ids: [clientId],
          client_receipts: [{ client_id: clientId, result: "delivered", received_at: acceptedAt }],
          retract: {
            sdk_uuid: "received",
            resume_at: null,
            first: true,
            before: { run_state: "idle", stop_reason: null, resets_at: null },
          },
        },
      });
    if (scenario.recordFirst) record();
    throw new TypeError("Failed to fetch");
  });
  await act(async () => {
    fireEvent.change(replyBox(), { target: { value: "確認して" } });
    send();
  });
  fixture.api.send.mockImplementationOnce(async () => ({
    result: "delivered",
    queueItem: null,
    ...("clockOffset" in scenario
      ? {
          responseDate:
            Math.floor((fixture.clock.now() + (scenario.clockOffset ?? 0)) / 1000) * 1000,
        }
      : "lateBy" in scenario
        ? { responseDate: fixture.clock.now() }
        : !scenario.recordFirst && !scenario.open
          ? { responseDate: fixture.clock.now() + 6000 }
          : {}),
  }));
  await act(async () => {
    fixture.clock.advance(scenario.elapsed);
    if ("switched" in scenario) {
      data.conversation = {
        ...data.conversation,
        provider: "codex",
        providerRevision: 3,
        lastSeq: 3,
      };
      store.receiveEvent({
        type: "provider_changed",
        seq: 3,
        createdAt: fixture.clock.now(),
        payload: { from: "claude", to: "codex" },
      });
      await store.refresh();
    }
    send();
  });
  const ids = fixture.api.send.mock.calls.map(([, input]) => input.clientMessageId);
  expect(ids).toEqual([ids[0], ids[0]]);
  const { lateBy } = scenario;
  if (lateBy !== undefined) await act(async () => fixture.clock.advance(lateBy));
  if (!scenario.recordFirst) await act(async () => record());
  if ("expires" in scenario) {
    expect(screen.getByRole("button", { name: "取り消す" })).toBeEnabled();
    await act(async () => fixture.clock.advance(1000));
    expect(screen.queryByRole("status", { name: "取り消しの帯" })).toBeNull();
  }
  const button = screen.queryByRole("button", { name: "取り消す" });
  const enabled = button !== null && !button.hasAttribute("disabled");
  if (button) await act(async () => fireEvent.click(button));
  expect({ enabled, undone: fixture.api.retract.mock.calls }).toEqual({
    enabled: scenario.open,
    undone: scenario.open ? [["c1", ids[0], 2]] : [],
  });
});

it.each([
  { runState: "idle", header: false },
  { runState: "working", header: false },
  { runState: "working", header: true },
] as const)(
  "元の発言を再送して取り消す（状態 $runState、受付番号あり $header）",
  async ({ runState, header }) => {
    const data = snapshot({ providerRevision: 0 });
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    await open(fixture);
    const store = fixture.stores.get("c1")!;
    const send = () => fireEvent.click(screen.getByRole("button", { name: "送る" }));
    fixture.api.send.mockImplementationOnce(async (_id, input) => {
      const acceptedAt = fixture.clock.now();
      store.receiveEvent({
        type: "user_message",
        seq: 2,
        createdAt: acceptedAt,
        payload: {
          text: input.text,
          origin: "developer",
          images: [],
          client_ids: [input.clientMessageId],
          client_receipts: [
            { client_id: input.clientMessageId, result: "delivered", received_at: acceptedAt },
          ],
          retract: {
            sdk_uuid: "received",
            resume_at: null,
            first: true,
            before: { run_state: "idle", stop_reason: null, resets_at: null },
          },
        },
      });
      throw new TypeError("Failed to fetch");
    });
    await act(async () => {
      fireEvent.change(replyBox(), { target: { value: "確認して" } });
      send();
    });
    expect(replyBox()).toHaveValue("確認して");
    await act(async () => {
      fixture.clock.advance(1000);
      data.conversation = { ...data.conversation, runState, lastSeq: 2 };
      store.receive({
        type: "state",
        topic: "conversation:c1",
        seq: 2,
        payload: { run_state: runState, stop_reason: null, resets_at: null },
      });
    });
    expect(store.snapshot().data?.conversation).toMatchObject({ runState, lastSeq: 2 });
    fixture.api.send.mockResolvedValueOnce({
      result: "delivered",
      queueItem: null,
      ...(header ? { deliveredSeq: 2, retractable: true } : {}),
    });
    await act(async () => send());
    const ids = fixture.api.send.mock.calls.map(([, input]) => input.clientMessageId);
    expect(ids).toEqual([ids[0], ids[0]]);
    const button = screen.queryByRole("button", { name: "取り消す" });
    if (button) await act(async () => fireEvent.click(button));
    expect({
      enabled: !!button && !button.hasAttribute("disabled"),
      retracts: fixture.api.retract.mock.calls,
    }).toEqual({ enabled: true, retracts: [["c1", ids[0], 2]] });
  },
);

it.each([-6_000, 0, 6_000])(
  "ブラウザーとの時刻差が %dms でも番号を返さない初受付をスマホで取り消す",
  async (offset) => {
    const data = snapshot({ providerRevision: 0 });
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    await open(fixture);
    const store = fixture.stores.get("c1")!;
    fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await act(async () => {
      fireEvent.change(replyBox(), { target: { value: "確認して" } });
      fireEvent.click(screen.getByRole("button", { name: "送る" }));
    });
    fixture.api.send.mockImplementationOnce(async (_id, input) => {
      const acceptedAt = fixture.clock.now() - offset;
      store.receiveEvent({
        type: "user_message",
        seq: 2,
        createdAt: acceptedAt,
        payload: {
          text: input.text,
          origin: "developer",
          images: [],
          client_ids: [input.clientMessageId],
          client_receipts: [
            { client_id: input.clientMessageId, result: "delivered", received_at: acceptedAt },
          ],
          retract: {
            sdk_uuid: "received",
            resume_at: null,
            first: true,
            before: { run_state: "idle", stop_reason: null, resets_at: null },
          },
        },
      });
      return { result: "delivered", queueItem: null };
    });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "送る" })));
    const ids = fixture.api.send.mock.calls.map(([, input]) => input.clientMessageId);
    expect(ids).toEqual([ids[0], ids[0]]);
    const button = screen.queryByRole("button", { name: "取り消す" });
    if (button) await act(async () => fireEvent.click(button));
    expect({
      enabled: !!button && !button.hasAttribute("disabled"),
      retracts: fixture.api.retract.mock.calls,
    }).toEqual({ enabled: true, retracts: [["c1", ids[0], 2]] });
  },
);

it.each(["送信成功", "送信失敗"] as const)(
  "遅れた再送の%sから後で押した停止の帯を保つ",
  async (result) => {
    const data = snapshot({ providerRevision: 0 });
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    await open(fixture);
    const store = fixture.stores.get("c1")!;
    fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await act(async () => {
      fireEvent.change(replyBox(), { target: { value: "確認して" } });
      fireEvent.click(screen.getByRole("button", { name: "送る" }));
    });
    let finish!: () => void;
    fixture.api.send.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = () => {
            if (result === "送信成功") resolve({ result: "delivered", queueItem: null });
            else reject(new TypeError("Failed to fetch"));
          };
        }),
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "送る" })));
    expect(screen.getByRole("button", { name: "取り消す" })).toBeDisabled();
    await act(async () => {
      data.conversation = { ...data.conversation, runState: "working", lastSeq: 2 };
      await store.refresh();
      fireEvent.click(screen.getByRole("button", { name: "止める" }));
    });
    expect(fixture.api.stop).toHaveBeenCalledExactlyOnceWith("c1");
    await act(async () => {
      finish();
      receiveDeliveredReply(fixture);
    });
    expect(screen.getByRole("status", { name: "取り消しの帯" })).toHaveTextContent(
      "AI を止めました",
    );
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "取り消す" })));
    expect(fixture.api.resume).toHaveBeenCalledExactlyOnceWith("c1");
    expect(fixture.api.retract).not.toHaveBeenCalled();
    if (result === "送信失敗") {
      expect(replyBox()).toHaveValue("確認して");
      expect(screen.getByText("未送信: Failed to fetch")).toBeVisible();
    }
  },
);

it("作業中に新しく送った指示が預けられると取り消しの帯を出さない", async () => {
  const data = snapshot({ runState: "working", lastSeq: 2 });
  const fixture = conversationFixture(data, [
    userMessage(1, "始めて"),
    assistantText(2, "作業中です"),
  ]);
  let finish!: () => void;
  fixture.api.send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => {
          const item = queued("next", "次も確認して", 1);
          data.queue = [item];
          resolve({ result: "queued", queueItem: item });
        };
      }),
  );
  await open(fixture);
  await act(async () => {
    fireEvent.change(replyBox(), { target: { value: "次も確認して" } });
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  const bar = () => screen.queryByRole("status", { name: "取り消しの帯" });
  expect(bar()).toBeNull();
  await act(async () => finish());
  expect(screen.getByText("次も確認して")).toBeVisible();
  expect(bar()).toBeNull();
  expect(fixture.api.retract).not.toHaveBeenCalled();
});

it.each([
  { date: true, delay: 0, wait: 10_000 },
  { date: true, delay: 4_700, wait: 10_000 },
  { date: true, delay: 6_200, wait: 10_000 },
  { date: false, delay: 0, wait: 10_000 },
  { date: false, delay: 0, wait: 1_000 },
])(
  "スマホで長い通信後の初受付を取り消す（前回から $wait ms、Dateあり $date、通信に $delay ms）",
  async ({ date, delay, wait }) => {
    const serverOffset = 600;
    const data = snapshot({ providerRevision: 0 });
    const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
    await open(fixture);
    const store = fixture.stores.get("c1")!;
    const send = () => fireEvent.click(screen.getByRole("button", { name: "送る" }));
    fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await act(async () => {
      fireEvent.change(replyBox(), { target: { value: "確認して" } });
      send();
    });
    let finish!: () => void;
    fixture.api.send.mockImplementationOnce(
      async (_id, input) =>
        new Promise((resolve) => {
          finish = () => {
            const acceptedAt = fixture.clock.now() + serverOffset;
            store.receiveEvent({
              type: "user_message",
              seq: 2,
              createdAt: acceptedAt,
              payload: {
                origin: "developer",
                text: input.text,
                images: [],
                client_ids: [input.clientMessageId],
                client_receipts: [
                  {
                    client_id: input.clientMessageId,
                    result: "delivered",
                    received_at: acceptedAt,
                  },
                ],
                retract: {
                  sdk_uuid: "received",
                  resume_at: null,
                  first: true,
                  before: { run_state: "idle", stop_reason: null, resets_at: null },
                },
              },
            });
            resolve({
              result: "delivered",
              queueItem: null,
              ...(date ? { responseDate: Math.floor(acceptedAt / 1_000) * 1_000 } : {}),
            });
          };
        }),
    );
    await act(async () => {
      fixture.clock.advance(wait);
      send();
    });
    await act(async () => {
      fixture.clock.advance(delay);
      finish();
    });
    const ids = fixture.api.send.mock.calls.map(([, input]) => input.clientMessageId);
    expect(ids).toEqual([ids[0], ids[0]]);
    if (delay) await act(async () => fixture.clock.advance(1000));
    const button = screen.queryByRole("button", { name: "取り消す" });
    if (button) await act(async () => fireEvent.click(button));
    expect({
      enabled: !!button && !button.hasAttribute("disabled"),
      retracts: fixture.api.retract.mock.calls,
    }).toEqual({ enabled: true, retracts: [["c1", ids[0], 2]] });
  },
);

it.each([
  { laterSend: false, hidden: false },
  { laterSend: true, hidden: false },
  { laterSend: true, hidden: true },
])(
  "遅れて届いた停止の失敗理由を表示する（後から指示を預ける $laterSend、画面を隠す $hidden）",
  async ({ laterSend, hidden }) => {
    const data = snapshot({ runState: "working", lastSeq: 2 });
    const fixture = conversationFixture(data, [
      userMessage(1, "始めて"),
      assistantText(2, "作業中です"),
    ]);
    const item = queued("next", "次も確認して", 1);
    fixture.api.send.mockImplementationOnce(async () => {
      data.queue = [item];
      return { result: "queued", queueItem: item };
    });
    let fail!: () => void;
    fixture.api.stop.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = () =>
            reject(new ConversationApiError(503, "runner_unavailable", "ランナーにつながりません"));
        }),
    );
    await open(fixture);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "止める" })));
    expect(fixture.api.stop).toHaveBeenCalledExactlyOnceWith("c1");
    if (laterSend) {
      await act(async () => {
        fireEvent.change(replyBox(), { target: { value: "次も確認して" } });
        fireEvent.click(screen.getByRole("button", { name: "送る" }));
      });
      expect(screen.getByText("次も確認して")).toBeVisible();
    }
    if (hidden) await act(async () => fixture.setVisible(false));
    await act(async () => fail());
    if (hidden) {
      expect(screen.queryByRole("alert")).toBeNull();
      await act(async () => fixture.clock.advance(3_000));
      await act(async () => fixture.setVisible(true));
    }
    expect(fixture.stores.get("c1")!.snapshot().data?.conversation.runState).toBe("working");
    expect(screen.queryByRole("status", { name: "取り消しの帯" })).toBeNull();
    expect(screen.queryByRole("alert")?.textContent).toBe(
      "AI を止められませんでした: ランナーにつながりません",
    );
  },
);

it.each(["resume", "retract", "sendNow"] as const)(
  "遅れて届いた %s の失敗理由を新しい帯の上に表示する",
  async (operation) => {
    const data = snapshot({ runState: operation === "retract" ? "idle" : "working", lastSeq: 2 });
    const fixture = conversationFixture(data, [
      userMessage(1, "始めて"),
      assistantText(2, "作業中です"),
    ]);
    const bar = () => screen.queryByRole("status", { name: "取り消しの帯" });
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const write = (value: string) => fireEvent.change(replyBox(), { target: { value } });
    const error = new ConversationApiError(503, "runner_unavailable", "ランナーにつながりません");
    let fail!: () => void;
    const delayed = <T,>(): Promise<T> =>
      new Promise((_, reject) => {
        fail = () => reject(error);
      });
    if (operation === "resume") fixture.api.resume.mockImplementationOnce(() => delayed());
    if (operation === "retract") fixture.api.retract.mockImplementationOnce(() => delayed());
    if (operation === "sendNow") {
      data.queue = [queued("before", "先の指示", 1)];
      fixture.api.send.mockImplementationOnce(() => delayed());
    }
    await open(fixture);
    const store = fixture.stores.get("c1")!;
    if (operation === "resume") {
      await act(async () => click("止める"));
      await act(async () => {
        data.conversation = { ...data.conversation, runState: "stopped", stopReason: "user" };
        await store.refresh();
        click("取り消す");
      });
      expect(fixture.api.resume).toHaveBeenCalledExactlyOnceWith("c1");
      await act(async () => {
        write("次も確認して");
        click("送る");
      });
      expect(bar()).toHaveTextContent("送りました");
    } else if (operation === "retract") {
      await act(async () => {
        write("いまの指示");
        click("送る");
      });
      await act(async () => {
        data.conversation = { ...data.conversation, runState: "working" };
        await store.refresh();
        click("取り消す");
      });
      expect(fixture.api.retract).toHaveBeenCalledTimes(1);
      await act(async () => click("止める"));
      expect(bar()).toHaveTextContent("AI を止めました");
    } else {
      await act(async () => click("今すぐ送る"));
      expect(fixture.api.send).toHaveBeenCalledTimes(1);
      await act(async () => click("止める"));
      expect(bar()).toHaveTextContent("AI を止めました");
    }
    await act(async () => fixture.clock.advance(1_000));
    await act(async () => fail());
    const expectedBar = operation === "resume" ? "送りました" : "AI を止めました";
    expect(bar()).toHaveTextContent(expectedBar);
    expect(within(bar()!).getByRole("button", { name: "取り消す" })).toBeEnabled();
    const feedback = {
      resume: "再開できませんでした",
      retract: "取り消せませんでした",
      sendNow: "送れませんでした",
    }[operation];
    expect(screen.queryByRole("alert")?.textContent).toBe(feedback + ": ランナーにつながりません");
    await act(async () => fixture.clock.advance(3_999));
    expect(bar()).toHaveTextContent(expectedBar);
    await act(async () => fixture.clock.advance(1));
    expect(bar()).toBeNull();
  },
);

it("Dateのない遅着は正しい発言番号を送り、期限切れの拒否が来ても返事と書きかけを保つ", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "始めて")]);
  await open(fixture);
  const store = fixture.stores.get("c1")!;
  const acceptedAt = fixture.clock.now();
  fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await act(async () => {
    fireEvent.change(replyBox(), { target: { value: "確認して" } });
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  fixture.api.retract.mockRejectedValueOnce(
    new ConversationApiError(409, "conflict", "取り消せる時間を過ぎました"),
  );
  await act(async () => {
    fixture.clock.advance(6000);
    fireEvent.click(screen.getByRole("button", { name: "送る" }));
  });
  const id = fixture.api.send.mock.lastCall![1].clientMessageId;
  await act(async () =>
    store.receiveEvent({
      type: "user_message",
      seq: 2,
      createdAt: acceptedAt,
      payload: {
        origin: "developer",
        text: "確認して",
        images: [],
        client_ids: [id],
        retract: {
          sdk_uuid: "received",
          resume_at: null,
          first: true,
          before: { run_state: "idle", stop_reason: null, resets_at: null },
        },
      },
    }),
  );
  fireEvent.change(replyBox(), { target: { value: "書きかけを残す" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "取り消す" })));
  expect(fixture.api.retract).toHaveBeenCalledExactlyOnceWith("c1", id, 2);
  expect(screen.getByText("取り消せませんでした: 取り消せる時間を過ぎました")).toBeVisible();
  expect(screen.getByText("確認して")).toBeVisible();
  expect(replyBox()).toHaveValue("書きかけを残す");
});

it.each([
  { barrier: "assistant", date: false },
  { barrier: "provider", date: false },
  { barrier: "nonretractable", date: false },
  { barrier: "assistant", date: true },
  { barrier: "provider", date: true },
  { barrier: "nonretractable", date: true },
  { barrier: "snapshot", date: false },
  { barrier: "assistant", date: false, laterStop: true },
  { barrier: "assistant", date: false, timesOut: true },
  { barrier: "nonretractable", date: false, acceptedSeq: 2 },
] as const)("旧履歴の次に新しい受付が届くスマホの再送: %j", async (scenario) => {
  const { barrier, date } = scenario;
  const expected = !(
    "laterStop" in scenario ||
    "timesOut" in scenario ||
    "acceptedSeq" in scenario
  );
  const data = snapshot({ providerRevision: 0 });
  const fixture = conversationFixture(data, [userMessage(1, "始めて")]);
  await open(fixture);
  const store = fixture.stores.get("c1")!;
  const send = () => fireEvent.click(screen.getByRole("button", { name: "送る" }));
  const start = fixture.clock.now();
  fixture.api.send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await act(async () => {
    fireEvent.change(replyBox(), { target: { value: "確認して" } });
    send();
  });
  await act(async () => {
    fixture.clock.advance(600_001);
    if (barrier === "provider") {
      data.conversation = {
        ...data.conversation,
        provider: "codex",
        providerRevision: 4,
        lastSeq: 4,
      };
      await store.refresh();
    } else if (barrier === "snapshot") {
      data.conversation.lastSeq = 5;
      await store.refresh();
    }
  });
  fixture.api.send.mockResolvedValueOnce({
    result: "delivered",
    queueItem: null,
    ...(date ? { responseDate: Math.floor(fixture.clock.now() / 1_000) * 1_000 } : {}),
    ...("acceptedSeq" in scenario ? { deliveredSeq: scenario.acceptedSeq } : {}),
  });
  await act(async () => send());
  const ids = fixture.api.send.mock.calls.map(([, input]) => input.clientMessageId);
  expect(ids).toEqual([ids[0], ids[0]]);
  const record = (seq: number, acceptedAt: number) =>
    store.receiveEvent({
      type: "user_message",
      seq,
      createdAt: acceptedAt,
      payload: {
        origin: "developer",
        text: "確認して",
        images: [],
        client_ids: [ids[0]],
        client_receipts: [{ client_id: ids[0], result: "delivered", received_at: acceptedAt }],
        ...(seq === 2 && barrier === "nonretractable"
          ? {}
          : {
              retract: {
                sdk_uuid: "received",
                resume_at: null,
                first: true,
                before: { run_state: "idle", stop_reason: null, resets_at: null },
              },
            }),
      },
    });
  await act(async () => {
    if ("timesOut" in scenario) fixture.clock.advance(4000);
    record(2, start);
    store.receiveEvent(
      barrier === "nonretractable" || barrier === "snapshot"
        ? { seq: 3, createdAt: start + 1, type: "resumed", payload: { by: "developer" } }
        : assistantText(3, "初回への返事"),
    );
    if (barrier === "provider") {
      store.receiveEvent({
        seq: 4,
        createdAt: fixture.clock.now() - 1,
        type: "provider_changed",
        payload: { from: "claude", to: "codex" },
      });
    } else
      store.receiveEvent({
        seq: 4,
        createdAt: fixture.clock.now() - 1,
        type: "resumed",
        payload: { by: "developer" },
      });
  });
  const oldButton = screen.queryByRole("button", { name: "取り消す" });
  expect(oldButton && !oldButton.hasAttribute("disabled")).toBeFalsy();
  if ("laterStop" in scenario) {
    await act(async () => {
      data.conversation = { ...data.conversation, runState: "working" };
      await store.refresh();
      fireEvent.click(screen.getByRole("button", { name: "止める" }));
    });
    expect(fixture.api.stop).toHaveBeenCalledExactlyOnceWith("c1");
  }
  if ("timesOut" in scenario) await act(async () => fixture.clock.advance(1000));
  await act(async () => record(5, fixture.clock.now()));
  if ("laterStop" in scenario)
    expect(screen.getByRole("status", { name: "取り消しの帯" })).toHaveTextContent(
      "AI を止めました",
    );
  const button = screen.queryByRole("button", { name: "取り消す" });
  if (button) await act(async () => fireEvent.click(button));
  expect({
    enabled: !!button && !button.hasAttribute("disabled"),
    retracts: fixture.api.retract.mock.calls,
  }).toEqual({
    enabled: expected || "laterStop" in scenario,
    retracts: expected ? [["c1", ids[0], 5]] : [],
  });
  if ("laterStop" in scenario) expect(fixture.api.resume).toHaveBeenCalledExactlyOnceWith("c1");
});

it("（US-014）書きかけは末尾まで読み、終了タグで閉じ、開いた後は追記と確定でも表と引用位置を保つ", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "結果")]);
  await open(fixture);
  const store = fixture.stores.get("c1")!;
  const add = (text: string) =>
    act(() =>
      store.receive({ topic: "conversation:c1", seq: 0, type: "delta", payload: { text } }),
    );
  const first = "<details>\n<summary>  結果表 </summary>\n|列|値|\n|---|---|\n|名前|在庫|";
  add(first);
  expect(screen.getByText("|名前|在庫|")).toBeVisible();
  add("\n</details>");
  const header = screen.getByRole("button", { name: "結果表" });
  expect(screen.queryByRole("table")).toBeNull();
  fireEvent.click(header);
  add("\n次の文");
  expect(screen.getByRole("cell", { name: "在庫" })).toBeVisible();
  await act(async () => store.receiveEvent(assistantText(2, first + "\n</details>\n次の文")));
  expect(screen.getByRole("table").parentElement).toHaveClass("overflow-x-auto");
  expect(screen.getByText("結果表")).toHaveAttribute("data-col", "11");
  expect(screen.getByRole("cell", { name: "在庫" }).closest("tr")).toHaveAttribute(
    "data-quote-line",
    "4",
  );
  fireEvent.click(screen.getByRole("button", { name: "結果表" }));
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.getByText("次の文")).toBeVisible();
});

it("再接続で失った追記を補って確定しても開いた節を保ち、次の書きかけは初期値で出す", async () => {
  const fixture = conversationFixture(snapshot(), [userMessage(1, "依頼")]);
  await open(fixture);
  const store = fixture.stores.get("c1")!;
  const delta = (text: string) =>
    store.receive({ topic: "conversation:c1", seq: 1, type: "delta", payload: { text } });
  const first = "<details>\n回答\n</details>\n";
  act(() => delta(first));
  await act(async () => store.connection(false));
  await act(async () => store.connection(true));
  act(() => delta("続き"));
  fireEvent.click(screen.getByRole("button", { name: "詳細" }));
  await act(async () => {
    store.receiveEvent(assistantText(2, first + "補った文と続き"));
    delta(first.replace("回答", "別の発言"));
  });
  expect(
    screen.getAllByRole("button", { name: "詳細" }).map((el) => el.getAttribute("aria-expanded")),
  ).toEqual(["true", "false"]);
  expect(screen.getByText("回答")).toBeVisible();
  expect(screen.getByText("補った文と続き")).toBeVisible();
});
