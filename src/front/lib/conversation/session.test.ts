import { keymapFields } from "../../components/settings/keymap-fields";
import { helpLines } from "../../buffer/help-lines";
import { conversationActionHelp } from "./keymap";
import { staleProviderMessage } from "../../../shared/conversation/provider-switch";
import { ChangeSet } from "@codemirror/state";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { ConversationMessage } from "../../../shared/conversation/api";
import type { BufferHandle } from "../../buffer/Buffer";
import { BufferController, type PromptSpec } from "../../buffer/controller";
import type { LineInfo } from "../../buffer/line";
import { menuRun } from "../../buffer/menu";
import { Realtime, type RealtimeSocket } from "../realtime";
import { unlocatedConsultationNotice } from "../../../shared/progress/draft";
import { ConversationApiError } from "./api";
import { ConversationSession } from "./session";
import type { ConversationApi, DraftContent, DraftRequest, Event, Snapshot } from "./types";

const event = (seq: number): Event => ({
  seq,
  createdAt: seq,
  type: "assistant_text",
  payload: { text: `発言${seq}`, parent_tool_use_id: null },
});
function fixture(
  view: "conversation" | "stock-thread" = "conversation",
  now = () => 0,
  { bind = true }: { bind?: boolean } = {},
) {
  const data: Snapshot = {
    conversation: {
      id: "c1",
      projectId: "p1",
      projectName: "project",
      title: "会話",
      kind: "chat",
      issueId: null,
      provider: "claude",
      parentConversationId: null,
      cwd: "/project",
      worktree: null,
      runState: "idle",
      stopReason: null,
      resetsAt: null,
      lastSeq: 1,
      lastReadSeq: 0,
      lastPosition: null,
      closedAt: null,
    },
    draft: null,
    queue: [],
    pendingAnswers: null,
    pendingPermission: null,
    backgroundWait: null,
  };
  const events = [event(1)];
  const afters: number[] = [];
  const api: ConversationApi = {
    get: async () => structuredClone(data),
    events: async (_id, after) => {
      afters.push(after);
      return {
        events: events.filter((event) => event.seq > after),
        lastSeq: data.conversation.lastSeq,
        hasMore: false,
      };
    },
    projects: async () => [],
    start: async () => ({ conversation: data.conversation }),
    switchProvider: async (_id, provider, revision) => ({
      provider,
      providerRevision: revision + 1,
    }),
    send: async () => {
      data.draft = null;
      return { result: "delivered", queueItem: null };
    },
    retract: async () => ({ draft: null }),
    saveDraft: async (_id, body) => {
      data.draft =
        body.text || body.images.length
          ? {
              text: body.text,
              images: body.images,
              updatedAt: body.editedAt,
              updatedBy: body.clientId,
            }
          : null;
      return { draft: data.draft, applied: true };
    },
    saveAnswers: async () => ({ pendingAnswers: null }),
    sendAnswers: async () => {},
    permission: async () => {},
    stop: async () => {},
    resume: async () => {},
    editQueue: async () => {},
    deleteQueue: async () => {},
    sendStock: async () => {},
    upload: async () => ({ image: { id: "img" } }),
    commands: async () => ({ commands: [], loading: false }),
    files: async () => ({ files: [], truncated: false }),
    directory: async () => ({ entries: [], truncated: false, status: "listed" }),
  };
  let committed: LineInfo[] = [];
  let nextId = 0;
  const tail: Record<string, LineInfo[]> = {};
  const handle: BufferHandle = {
    append: (lines, clear = []) => {
      committed.push(...lines);
      clear.forEach((part) => {
        tail[part] = [];
      });
    },
    replace: (from, to, lines) => {
      committed.splice(from, to - from, ...lines);
    },
    replaceAll: (lines) => {
      committed = [...lines];
    },
    setTail: (part, lines) => {
      tail[part] = lines;
    },
    jumpTo: () => {},
    setDisplay: () => {},
    pushJump: () => {},
    findSeq: () => null,
  };
  const controller = new BufferController();
  const session = new ConversationSession(
    "c1",
    api,
    controller,
    { clientId: "tab", id: () => `message-${++nextId}`, now, schedule: () => () => {} },
    { view },
  );
  if (bind) session.bind(handle);
  return {
    data,
    events,
    afters,
    api,
    session,
    controller,
    lines: () => [...committed, ...Object.values(tail).flat()],
    shown: () => [...committed, ...Object.values(tail).flat()].map((line) => line.text),
  };
}
const openGroups = async (f: { lines(): LineInfo[] }) => {
  for (const line of f.lines().filter((line) => line.id?.startsWith("tools:")))
    if (line.text.startsWith("▸")) await line.open!();
};

class Socket implements RealtimeSocket {
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  send() {}
  close() {}
  event(value: Event) {
    this.onmessage?.({
      data: JSON.stringify({
        topic: "conversation:c1",
        seq: value.seq,
        type: "event",
        payload: { ...value, conversation_id: "c1", created_at: value.createdAt, sdk_uuid: null },
      }),
    });
  }
}

it.each(["gap", "reconnect", "resync"])(
  "実RealtimeとSessionは%sで欠けたseqを読み直し、1,2,3の順に一度ずつ出す",
  async (path) => {
    const f = fixture();
    await f.session.load();
    const sockets: Socket[] = [];
    const loads: Promise<unknown>[] = [];
    const reload = () => {
      loads.push(f.session.load());
    };
    const realtime = new Realtime({
      connect: () => {
        const socket = new Socket();
        sockets.push(socket);
        return socket;
      },
      setTimeout: () => () => {},
      unavailable: () => {},
      reload,
      gap: reload,
      message: (message) => f.session.receive(message),
    });
    realtime.subscribe("conversation:c1", 1);
    realtime.start();
    sockets[0].onopen?.();
    await Promise.all(loads.splice(0));
    f.events.push(event(2), event(3));
    f.data.conversation.lastSeq = 3;
    if (path === "reconnect") {
      realtime.stop();
      realtime.start();
      sockets.at(-1)!.onopen?.();
    }
    if (path === "resync")
      sockets[0].onmessage?.({
        data: JSON.stringify({
          topic: "conversation:c1",
          seq: 3,
          type: "resync",
          payload: { last_seq: 3 },
        }),
      });
    sockets.at(-1)!.event(event(3));
    await Promise.all(loads);
    expect(f.afters.at(-1)).toBe(1);
    expect(f.shown()).toEqual(["AI", "発言1", "AI", "発言2", "AI", "発言3"]);
    sockets.at(-1)!.event(event(3));
    expect(f.shown()).toEqual(["AI", "発言1", "AI", "発言2", "AI", "発言3"]);
    realtime.stop();
  },
);

describe("（US-084）自動で閉じた記録", () => {
  const autoClosed = (seq: number): Event => ({
    seq,
    createdAt: seq,
    type: "auto_closed",
    payload: { issues: [12] },
  });
  async function sendAfter(f: ReturnType<typeof fixture>, record: () => void) {
    await f.session.load();
    const disconnect = f.session.connect();
    record();
    const controller = f.session.controller;
    controller.openPrompt(controller.options.prompt!()!);
    controller.setPromptDraft("続きをお願いします");
    controller.snapshot().prompt!.change!("続きをお願いします");
    await controller.submitPrompt(controller.promptText());
    disconnect();
    return controller.snapshot().notice;
  }

  it("開いている会話に届くと、閉じた会話として扱い、送ったときに再開を知らせる", async () => {
    const f = fixture();
    const notice = await sendAfter(f, () => f.session.receiveEvent(autoClosed(2)));
    expect(notice).toEqual({ message: "会話を再開し、一覧に戻しました", kind: "info" });
  });

  it("開き直した会話の履歴にあるだけなら、閉じた会話として扱わない", async () => {
    const f = fixture();
    f.events.push(autoClosed(2));
    f.data.conversation.lastSeq = 2;
    const notice = await sendAfter(f, () => {});
    expect(notice).toBeNull();
  });
});

it("初回のページ取得中に後続seqが届いても、取得した前の記録を先に出す", async () => {
  const f = fixture();
  let pageReady = () => {};
  const started = new Promise<void>((resolve) => {
    pageReady = resolve;
  });
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.api.events = async (_id, after) => {
    if (after === 0) {
      pageReady();
      await pending;
      return { events: [event(1)], lastSeq: 3, hasMore: true };
    }
    return { events: [event(2), event(3)], lastSeq: 3, hasMore: false };
  };
  const loading = f.session.load();
  await started;
  f.session.receiveEvent(event(3));
  release();
  await loading;
  expect(f.shown()).toEqual(["AI", "発言1", "AI", "発言2", "AI", "発言3"]);
});

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("会話の詳細が届く前に履歴を取り始め、そろったら発言を表示する", async () => {
  const f = fixture();
  const detail = deferred();
  f.api.get = async () => {
    await detail.promise;
    return f.data;
  };

  const loading = f.session.load();
  const requested = [...f.afters];
  detail.resolve();
  await loading;

  expect(requested).toEqual([0]);
  expect(f.shown()).toEqual(["AI", "発言1"]);
});

it("最初の履歴を取った直後に発言が保存されたら、詳細にある番号まで取得してから開く", async () => {
  const f = fixture();
  f.data.conversation.lastSeq = 2;
  f.api.events = async (_id, after) => ({
    events: after === 0 ? [event(1)] : [event(2)].filter((record) => record.seq > after),
    lastSeq: 2,
    hasMore: false,
  });

  await f.session.load();

  expect(f.shown()).toEqual(["AI", "発言1", "AI", "発言2"]);
});

it("ファイルを読んでいる間に別タブで保存した指示を、相談の入力欄に残す", async () => {
  const f = fixture();
  await f.session.load();
  f.data.draft = { text: "別タブで残した指示", images: [], updatedAt: 10, updatedBy: "other" };

  await f.session.consultTimeline({ id: "csv", title: "注文 CSV" }, () => true);

  expect(f.session.controller.promptText()).toBe(
    "別タブで残した指示\n\nタイムラインのタスク csv「注文 CSV」について: ",
  );
});

it("画像を外す操作を持たない差し戻しの入力欄には、書きかけの画像の縮小を並べない", async () => {
  const f = fixture();
  f.data.draft = { text: "直して", images: ["img-a"], updatedAt: 10, updatedBy: "other" };
  await f.session.load();
  f.session.openDesignRejection(
    "設計",
    async () => {},
    () => {},
  );
  f.data.draft = { ...f.data.draft, images: ["img-a", "img-b"], updatedAt: 20 };
  await f.session.refresh();
  const prompt = f.session.controller.snapshot().prompt;
  expect({ label: prompt?.label, images: prompt?.images, pasted: prompt?.pastedImages }).toEqual({
    label: "差し戻し",
    images: 2,
    pasted: undefined,
  });
});

it("相談のために下書きを取得している間に右を閉じたら、入力欄を開かない", async () => {
  const f = fixture();
  await f.session.load();
  const gate = deferred();
  const get = f.api.get;
  f.api.get = async (id) => {
    await gate.promise;
    return get(id);
  };
  let visible = true;
  const opening = f.session.consultTimeline({ id: "csv", title: "注文 CSV" }, () => visible);
  visible = false;
  gate.resolve();
  await opening;

  expect(f.session.controller.snapshot().prompt).toBeNull();
  expect(f.data.draft).toBeNull();
});

it.each(
  ["send", "interrupt", "queue-edit", "queue-only"].flatMap((mode) =>
    [false, true].flatMap((delayedGet) =>
      ["edited", "saved", "image-saved", "late-save"].map((change) => ({
        mode,
        delayedGet,
        change,
      })),
    ),
  ),
)(
  "$mode : 古いGET=$delayedGet / $change の未送信本文と画像、最新の会話状態を保つ",
  async ({ mode, delayedGet, change }) => {
    const f = fixture();
    f.data.draft = { text: "送る本文", images: ["img-one"], updatedAt: 10, updatedBy: "other" };
    f.data.queue = [
      {
        id: "q1",
        text: "送る本文",
        images: ["img-one"],
        position: 1,
        stockItemId: null,
        clientId: null,
        createdAt: 0,
      },
    ];
    const controller = f.session.controller;
    controller.registerWindow("main", {
      focus() {},
      lines: () => [{ kind: "queued", text: "送る本文", id: "queue:q1" }],
      position: () => ({ line: 0, column: 0, topLine: 0 }),
      place() {},
      view: "conversation",
      name: "会話",
      posKey: "c1",
      url: "/conversations/c1",
      scrollCursor() {},
    });
    const oldGet = deferred();
    const sent = deferred();
    const saved = deferred();
    let gets = 0;
    f.api.get = async () => {
      const data = structuredClone(f.data);
      if (++gets === 2 && delayedGet) await oldGet.promise;
      return data;
    };
    const sends: Parameters<ConversationApi["send"]>[1][] = [];
    const edits: Parameters<ConversationApi["editQueue"]>[2][] = [];
    f.api.send = async (_id, body) => {
      sends.push(body);
      if (body.text || body.images.length) f.data.draft = null;
      await sent.promise;
      f.data.conversation.runState = "working";
      f.data.queue = [];
      return { result: "delivered", queueItem: null };
    };
    f.api.editQueue = async (_id, _queueId, body) => {
      edits.push(body);
      await sent.promise;
      f.data.conversation.runState = "working";
      f.data.queue = [];
    };
    const save = f.api.saveDraft;
    let saves = 0;
    f.api.saveDraft = async (id, body) => {
      const result = await save(id, body);
      if (++saves === 1 && change === "late-save") await saved.promise;
      return result;
    };
    await f.session.load();
    const disconnect = f.session.connect();
    if (mode === "queue-edit") await controller.run("item.edit");
    else if (mode !== "queue-only") controller.openPrompt(controller.options.prompt!()!);
    const sending =
      mode === "queue-only"
        ? controller.run("conversation.queue.send")
        : controller.submitPrompt(controller.promptText(), mode === "interrupt");
    const refreshing = delayedGet ? f.session.refresh() : Promise.resolve();
    if (mode === "queue-only") controller.openPrompt(controller.options.prompt!()!);
    const text = change === "image-saved" ? "送る本文" : "送る本文に追記";
    if (change !== "image-saved") {
      controller.setPromptDraft(text);
      controller.snapshot().prompt!.change!(text);
    }
    controller.snapshot().prompt!.paste!([new File(["image"], "image.png", { type: "image/png" })]);
    await Promise.resolve();
    await Promise.resolve();
    const saving = change === "edited" ? Promise.resolve() : f.session.saveDraft();
    if (change !== "late-save") await saving;
    sent.resolve();
    await sending;
    await Promise.resolve();
    await Promise.resolve();
    oldGet.resolve();
    await refreshing;
    saved.resolve();
    await saving;
    expect({ text: controller.promptText(), images: controller.snapshot().prompt?.images }).toEqual(
      { text, images: 2 },
    );
    expect(f.session.snapshot().data).toEqual(f.data);
    await f.session.saveDraft();
    expect(f.data.draft).toEqual(
      mode === "queue-edit"
        ? { text: "送る本文", images: ["img-one"], updatedAt: 10, updatedBy: "other" }
        : {
            text,
            images: ["img-one", "img"],
            updatedAt: 10 + (change === "image-saved" ? 1 : 2),
            updatedBy: "tab",
          },
    );
    expect(sends).toEqual(
      mode === "queue-edit"
        ? []
        : [
            {
              text: mode === "queue-only" ? "" : "送る本文",
              images: mode === "queue-only" ? [] : ["img-one"],
              mode: mode === "interrupt" ? "interrupt" : "send",
              clientMessageId: "message-1",
            },
          ],
    );
    expect(edits).toEqual([]);
    disconnect();
  },
);

it.each(["refresh", "load"] as const)(
  "%s中の保存完了後は、古い空の下書きだけを除き会話とキューを更新する",
  async (read) => {
    const f = fixture();
    await f.session.load();
    const disconnect = f.session.connect();
    const controller = f.session.controller;
    controller.openPrompt(controller.options.prompt!()!);
    controller.setPromptDraft("保存する本文");
    controller.snapshot().prompt!.change!("保存する本文");
    const gate = deferred();
    const incoming = structuredClone(f.data);
    incoming.conversation.runState = "working";
    incoming.queue = [
      {
        id: "q2",
        text: "別タブの指示",
        images: [],
        position: 1,
        stockItemId: null,
        clientId: null,
        createdAt: 0,
      },
    ];
    f.api.get = async () => {
      await gate.promise;
      return incoming;
    };
    const reading = f.session[read]();
    await f.session.saveDraft();
    gate.resolve();
    await reading;
    expect(controller.promptText()).toBe("保存する本文");
    expect(f.session.snapshot().data).toEqual(incoming);
    disconnect();
  },
);

it("同時に始めたGETが順に届くときは、後の別タブ更新も入力欄へ反映する", async () => {
  const f = fixture();
  await f.session.load();
  const disconnect = f.session.connect();
  const controller = f.session.controller;
  controller.openPrompt(controller.options.prompt!()!);
  const first = deferred();
  const second = deferred();
  const changes = [first, second].map((gate, index) => ({
    gate,
    data: {
      ...structuredClone(f.data),
      draft: {
        text: `別タブの本文${index + 1}`,
        images: [`img${index + 1}`],
        updatedAt: (index + 1) * 10,
        updatedBy: "other",
      },
    },
  }));
  let next = 0;
  f.api.get = async () => {
    const { gate, data } = changes[next++];
    await gate.promise;
    return data;
  };
  const readingFirst = f.session.refresh();
  const readingSecond = f.session.refresh();
  first.resolve();
  await readingFirst;
  expect(controller.promptText()).toBe("別タブの本文1");
  second.resolve();
  await readingSecond;
  expect({ text: controller.promptText(), images: controller.snapshot().prompt?.images }).toEqual({
    text: "別タブの本文2",
    images: 1,
  });
  disconnect();
});

it("新しいGETが先に完了した後に届く古い下書き・会話・キューを適用しない", async () => {
  const f = fixture();
  f.data.draft = { text: "最初の本文", images: [], updatedAt: 10, updatedBy: "other" };
  await f.session.load();
  const disconnect = f.session.connect();
  const controller = f.session.controller;
  controller.openPrompt(controller.options.prompt!()!);
  const old = structuredClone(f.data);
  old.draft = null;
  const gate = deferred();
  f.api.get = async () => {
    await gate.promise;
    return old;
  };
  const reading = f.session.refresh();
  f.data.draft = { text: "別タブの新版", images: ["new-img"], updatedAt: 20, updatedBy: "other" };
  f.data.conversation.runState = "working";
  f.data.queue = [
    {
      id: "q2",
      text: "別タブの指示",
      images: [],
      position: 1,
      stockItemId: null,
      clientId: null,
      createdAt: 0,
    },
  ];
  f.api.get = async () => structuredClone(f.data);
  await f.session.refresh();
  gate.resolve();
  await reading;
  expect({ text: controller.promptText(), images: controller.snapshot().prompt?.images }).toEqual({
    text: "別タブの新版",
    images: 1,
  });
  expect(f.session.snapshot().data).toEqual(f.data);
  f.data.draft = null;
  await f.session.refresh();
  expect({ text: controller.promptText(), images: controller.snapshot().prompt?.images }).toEqual({
    text: "",
    images: 0,
  });
  expect(controller.snapshot().notice?.message).toBe("別の端末で書いた内容に置き換わりました");
  disconnect();
});

it("送信待ちに本文を消して保存し、新しく開いた入力も旧送信の完了で消さない", async () => {
  const f = fixture();
  await f.session.load();
  const disconnect = f.session.connect();
  let finish = () => {};
  f.api.send = async () => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { result: "delivered", queueItem: null };
  };
  const saved: DraftRequest[] = [];
  f.api.saveDraft = async (_id, body) => {
    saved.push(body);
    f.data.draft =
      body.text || body.images.length
        ? {
            text: body.text,
            images: body.images,
            updatedAt: body.editedAt,
            updatedBy: body.clientId,
          }
        : null;
    return { draft: f.data.draft, applied: true };
  };
  const controller = f.session.controller;
  const open = (text: string) => {
    controller.openPrompt(controller.options.prompt!()!);
    controller.setPromptDraft(text);
    controller.snapshot().prompt!.change!(text);
  };
  open("送る本文");
  const sending = controller.submitPrompt("送る本文");
  controller.setPromptDraft("");
  controller.snapshot().prompt!.change!("");
  await f.session.saveDraft();
  controller.closePrompt();
  await Promise.resolve();
  open("新しい本文");
  finish();
  await sending;
  await f.session.saveDraft();
  expect(saved.map(({ text, images }) => ({ text, images }))).toEqual([
    { text: "", images: [] },
    { text: "新しい本文", images: [] },
  ]);
  expect({ prompt: controller.snapshot().prompt?.label, text: controller.promptText() }).toEqual({
    prompt: "指示",
    text: "新しい本文",
  });
  disconnect();
});

it("送信前の保存結果が遅れて返っても、次の入力を保存できる", async () => {
  const f = fixture();
  await f.session.load();
  const disconnect = f.session.connect();
  const controller = f.session.controller;
  const saved: DraftRequest[] = [];
  let finish = () => {};
  f.api.saveDraft = async (_id, body) => {
    saved.push(body);
    if (saved.length === 1)
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    return {
      draft: {
        text: body.text,
        images: body.images,
        updatedAt: body.editedAt,
        updatedBy: body.clientId,
      },
      applied: true,
    };
  };
  const open = (text: string) => {
    controller.openPrompt(controller.options.prompt!()!);
    controller.setPromptDraft(text);
    controller.snapshot().prompt!.change!(text);
  };
  open("送る本文");
  const saving = f.session.saveDraft();
  await controller.submitPrompt("送る本文");
  finish();
  await saving;
  open("次の本文");
  await f.session.saveDraft();
  expect(saved).toEqual([
    { text: "送る本文", images: [], clientId: "tab", editedAt: 1 },
    { text: "次の本文", images: [], clientId: "tab", editedAt: 1 },
  ]);
  disconnect();
});

it.each(
  ["send", "interrupt"].flatMap((mode) =>
    [false, true].map((delayedGet) => ({ mode, delayedGet })),
  ),
)(
  "$mode / 古いGET=$delayedGet : 失敗後は同じIDで再送し、送った版は復活せず次の指示に新しいIDを使う",
  async ({ mode, delayedGet }) => {
    const f = fixture();
    f.data.draft = { text: "送る本文", images: ["img"], updatedAt: 10, updatedBy: "other" };
    await f.session.load();
    const disconnect = f.session.connect();
    const controller = f.session.controller;
    const ids: string[] = [];
    f.api.send = async (_id, body) => {
      ids.push(body.clientMessageId);
      if (ids.length === 1) throw new Error("一時的な失敗");
      f.data.draft = null;
      return { result: "delivered", queueItem: null };
    };
    controller.openPrompt(controller.options.prompt!()!);
    const old = structuredClone(f.data);
    const gate = deferred();
    f.api.get = async () => {
      await gate.promise;
      return old;
    };
    const reading = delayedGet ? f.session.refresh() : Promise.resolve();
    expect(await controller.submitPrompt("送る本文", mode === "interrupt")).toBe(false);
    f.api.get = async () => structuredClone(f.data);
    expect(await controller.submitPrompt("送る本文", mode === "interrupt")).toBe(true);
    await Promise.resolve();
    gate.resolve();
    await reading;
    controller.openPrompt(controller.options.prompt!()!);
    expect({ text: controller.promptText(), images: controller.snapshot().prompt?.images }).toEqual(
      { text: "", images: 0 },
    );
    controller.setPromptDraft("次の本文");
    controller.snapshot().prompt!.change!("次の本文");
    await controller.submitPrompt("次の本文");
    expect(ids).toEqual(["message-1", "message-1", "message-2"]);
    disconnect();
  },
);

it("旧欄の送信成功が、新しい欄で失敗した送信の再送IDを消さない", async () => {
  const f = fixture();
  await f.session.load();
  const disconnect = f.session.connect();
  const controller = f.session.controller;
  let finish = () => {};
  const ids: string[] = [];
  f.api.send = async (_id, body) => {
    ids.push(body.clientMessageId);
    if (ids.length === 1)
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    else if (ids.length === 2) throw new Error("一時的な失敗");
    return { result: "delivered", queueItem: null };
  };
  const open = (text: string) => {
    controller.openPrompt(controller.options.prompt!()!);
    controller.setPromptDraft(text);
    controller.snapshot().prompt!.change!(text);
  };
  open("最初の本文");
  const old = controller.submitPrompt("最初の本文");
  controller.closePrompt();
  await Promise.resolve();
  open("新しい本文");
  expect(await controller.submitPrompt("新しい本文")).toBe(false);
  finish();
  await old;
  expect(await controller.submitPrompt("新しい本文")).toBe(true);
  expect(ids).toEqual(["message-1", "message-2", "message-2"]);
  disconnect();
});

it("欠番回復後もツールの行先、質問の回答と展開済みの差分を保つ", async () => {
  const f = fixture();
  f.events.splice(0, 1, {
    seq: 1,
    createdAt: 1,
    type: "tool_use",
    payload: {
      tool_use_id: "tool",
      name: "mcp__sukuna__issue_create",
      input: {},
      parent_tool_use_id: null,
    },
  });
  await f.session.load();
  const result: Event = {
    seq: 2,
    createdAt: 2,
    type: "tool_result",
    payload: {
      tool_use_id: "tool",
      content: '{"issue":{"number":42}}',
      is_error: false,
      truncated: false,
      bytes: 23,
    },
  };
  const question: Event = {
    seq: 3,
    createdAt: 3,
    type: "question",
    payload: {
      request_id: "q",
      questions: [
        {
          question: "続ける?",
          header: "続行",
          multi_select: false,
          options: [{ label: "はい", description: "続ける" }],
        },
      ],
    },
  };
  const diff: Event = {
    seq: 4,
    createdAt: 4,
    type: "diff",
    payload: {
      tool_use_id: "tool",
      change: "create",
      path: "new.ts",
      hunks: [],
      content: Array.from({ length: 26 }, (_, index) => `line${index + 1}`).join("\n"),
      truncated: false,
    },
  };
  f.events.push(result, question, diff);
  f.session.receiveEvent(diff);
  await f.session.load();
  onTestFinished(f.session.connect());
  await f.session.controller.run("conversation.diff.4", {
    view: "conversation",
    window: "main",
    line: 0,
  });
  const answer: Event = {
    seq: 5,
    createdAt: 5,
    type: "answer",
    payload: {
      request_id: "q",
      as_message: false,
      answers: { "0": { choices: ["はい"], text: null } },
    },
  };
  f.events.push(answer, event(6));
  f.session.receiveEvent(event(6));
  await f.session.load();
  await openGroups(f);
  expect(f.lines().filter((line) => line.target)).toEqual([
    { kind: "tool", text: "● issue_create()", seq: 1, seqLine: 0, target: { url: "/issues/42" } },
  ]);
  expect(f.shown()).toEqual([
    "AI",
    "▾ ツールの実行を隠す (1 件)",
    "● issue_create()",
    "  ▸ 結果を表示 (1 行)",
    ...Array.from({ length: 26 }, (_, index) => `${index + 1} +line${index + 1}`),
    "Q1. 続ける?",
    "はい",
    "あなた",
    "Q1: はい",
    "AI",
    "発言6",
  ]);
});

async function answeringFixture(
  questions: Extract<Event, { type: "question" }>["payload"]["questions"] = [
    { question: "どちらですか", header: "確認", options: [], multi_select: false },
  ],
  view: "conversation" | "stock-thread" = "conversation",
) {
  const f = fixture(view);
  f.data.conversation.lastSeq = 2;
  f.data.conversation.runState = "waiting_answer";
  f.events.push({
    seq: 2,
    createdAt: 2,
    type: "question",
    payload: {
      request_id: "q",
      questions,
    },
  });
  await f.session.load();
  const close = f.session.connect();
  const controller = f.session.controller;
  const window = view === "conversation" ? "main" : "right";
  const unregister = controller.registerWindow(window, {
    focus() {},
    lines: f.lines,
    position: () => ({ line: 0, column: 0, topLine: 0 }),
    place() {},
    view,
    name: "会話",
    posKey: "c1",
    url: "/conversations/c1",
    scrollCursor() {},
  });
  controller.focus(window);
  const disconnect = () => {
    close();
    unregister();
  };
  const context = { view, window, line: 0 };
  const openAnswer = () => controller.run("conversation.answer.0", context);
  return { f, controller, disconnect, openAnswer, context };
}

it("別の指示を受け付けても回答を残し、ツール実行が届いたら過去の質問として表示する", async () => {
  const { f, disconnect } = await answeringFixture();
  const instruction: Event = {
    seq: 3,
    createdAt: 3,
    type: "user_message",
    payload: { text: "別の指示", images: [], origin: "developer", client_ids: [], queued_ids: [] },
  };
  const tool: Event = {
    seq: 4,
    createdAt: 4,
    type: "tool_use",
    payload: {
      tool_use_id: "read",
      name: "Read",
      input: { file_path: "notes.txt" },
      parent_tool_use_id: null,
    },
  };
  f.data.pendingAnswers = { questionSeq: 2, answers: { "0": { choices: [], text: "こちらです" } } };
  await f.session.refresh();

  try {
    f.session.receiveEvent(instruction);
    expect(f.shown()).toEqual([
      "AI",
      "発言1",
      "あなた",
      "別の指示",
      "Q1. どちらですか",
      "Q1 に文章で答える",
      "→ あなたの回答 (まだ送っていない): こちらです",
      "回答をまとめて送る (1 / 1 件)  1 通にまとめて AI に届く",
    ]);
    f.session.receiveEvent(tool);
    await openGroups(f);
    expect(f.shown()).toEqual([
      "AI",
      "発言1",
      "Q1. どちらですか",
      "あなた",
      "別の指示",
      "AI",
      "▾ ツールの実行を隠す (1 件)",
      "● Read(notes.txt)",
    ]);
  } finally {
    disconnect();
  }
});

it("質問が差し替わったときは前の入力欄から保存せず、新しく開いた入力欄からだけ回答を保存する", async () => {
  const { f, controller, disconnect, openAnswer } = await answeringFixture();
  const saves: NonNullable<Snapshot["pendingAnswers"]>[] = [];
  f.api.saveAnswers = async (_id, questionSeq, answers) => {
    const pendingAnswers = { questionSeq, answers };
    saves.push(pendingAnswers);
    return { pendingAnswers };
  };

  try {
    await openAnswer();
    controller.setPromptDraft("最初の質問への答え");
    f.session.receiveEvent({
      seq: 3,
      createdAt: 3,
      type: "user_message",
      payload: {
        text: "別の指示",
        images: [],
        origin: "developer",
        client_ids: [],
        queued_ids: [],
      },
    });
    f.session.receiveEvent({
      seq: 4,
      createdAt: 4,
      type: "question",
      payload: {
        request_id: "new-question",
        questions: [
          { question: "新しい質問です", header: "新しい確認", options: [], multi_select: false },
        ],
      },
    });

    const oldSubmission = await controller.submitPrompt(controller.promptText());
    controller.closePrompt();
    await openAnswer();
    controller.setPromptDraft("新しい質問への答え");
    await controller.submitPrompt(controller.promptText());
    expect(saves).toEqual([
      { questionSeq: 4, answers: { "0": { choices: [], text: "新しい質問への答え" } } },
    ]);
    expect(oldSubmission).toBe(false);
  } finally {
    disconnect();
  }
});

const firstQuestion = {
  question: "最初の質問",
  header: "最初の確認",
  options: [
    { label: "方式A", description: "方式Aを使う" },
    { label: "方式B", description: "方式Bを使う" },
  ],
  multi_select: false,
};
const anotherQuestion = { ...firstQuestion, question: "新しい質問", header: "新しい確認" };
const answerContext = { view: "conversation", window: "main", line: 0 };
const nextInstruction: Event = {
  seq: 3,
  createdAt: 3,
  type: "user_message",
  payload: { text: "別の指示", images: [], origin: "developer", client_ids: [], queued_ids: [] },
};
const confirmYes = { key: "y", isComposing: false, ctrlKey: false, altKey: false, metaKey: false };

it("前の質問の送信確認で y を押しても、別端末の新しい回答を送らない", async () => {
  const { f, controller, disconnect } = await answeringFixture([firstQuestion, anotherQuestion]);
  const sends: unknown[][] = [];
  f.api.sendAnswers = async (...args) => {
    sends.push(args);
  };
  f.data.pendingAnswers = { questionSeq: 2, answers: { "0": { choices: ["方式A"], text: null } } };
  await f.session.refresh();

  try {
    await controller.run("conversation.answers.send", answerContext);
    expect(controller.snapshot().confirmation?.text).toBe(
      "答えていない質問が 1 件あります。このまま送りますか?",
    );
    f.session.receiveEvent(nextInstruction);
    f.session.receiveEvent({
      seq: 4,
      createdAt: 4,
      type: "question",
      payload: { request_id: "new-q", questions: [anotherQuestion] },
    });
    f.data.pendingAnswers = {
      questionSeq: 4,
      answers: { "0": { choices: ["方式B"], text: null } },
    };
    await f.session.refresh();

    controller.answer(confirmYes);
    await controller.run("conversation.answers.send", answerContext);
    expect(sends).toEqual([["c1", { confirmUnanswered: false, questionSeq: 4 }]]);
  } finally {
    disconnect();
  }
});

it("前の送信確認を n で閉じたあと、割り当て済みの操作で新しい質問に回答する", async () => {
  const { f, controller, disconnect } = await answeringFixture([firstQuestion, anotherQuestion]);
  const sends: unknown[][] = [];
  f.api.sendAnswers = async (...args) => {
    sends.push(args);
  };
  f.data.pendingAnswers = { questionSeq: 2, answers: { "0": { choices: ["方式A"], text: null } } };
  await f.session.refresh();

  try {
    await controller.run("conversation.answers.send", answerContext);
    expect(controller.answer({ ...confirmYes, key: "n" })).toBe(true);
    f.session.receiveEvent(nextInstruction);
    f.session.receiveEvent({
      seq: 4,
      createdAt: 4,
      type: "question",
      payload: { request_id: "new-q", questions: [anotherQuestion] },
    });
    f.data.pendingAnswers = {
      questionSeq: 4,
      answers: { "0": { choices: ["方式B"], text: null } },
    };
    await f.session.refresh();
    await controller.run("conversation.answers.confirm", answerContext);
    expect({ sends, confirmation: controller.snapshot().confirmation }).toEqual({
      sends: [["c1", { confirmUnanswered: false, questionSeq: 4 }]],
      confirmation: null,
    });
  } finally {
    disconnect();
  }
});

it("右のスレッドは未回答の確認を表示し、y を押してからその質問へ送る", async () => {
  const { f, controller, disconnect, context } = await answeringFixture(
    [firstQuestion, anotherQuestion],
    "stock-thread",
  );
  const sends: unknown[][] = [];
  f.api.sendAnswers = async (...args) => {
    sends.push(args);
  };
  f.data.pendingAnswers = { questionSeq: 2, answers: { "0": { choices: ["方式A"], text: null } } };
  await f.session.refresh();

  try {
    await controller.run("conversation.answers.send", context);
    expect({ sends, confirmation: controller.snapshot().confirmation?.context }).toEqual({
      sends: [],
      confirmation: context,
    });
    expect(controller.answer(confirmYes)).toBe(true);
    expect(sends).toEqual([
      [
        "c1",
        {
          confirmUnanswered: true,
          questionSeq: 2,
          confirmedAnswers: f.data.pendingAnswers?.answers,
        },
      ],
    ]);
  } finally {
    disconnect();
  }
});

it("右のスレッドで確認中に回答を受信しても、y は確認を開いた時点の内容にだけ同意する", async () => {
  const { f, controller, disconnect, context } = await answeringFixture(
    [firstQuestion, anotherQuestion, firstQuestion],
    "stock-thread",
  );
  const first = {
    questionSeq: 2,
    answers: { "0": { choices: ["方式A"], text: null }, "1": { choices: ["方式B"], text: null } },
  };
  const latest = { questionSeq: 2, answers: { "0": { choices: ["方式B"], text: null } } };
  f.data.pendingAnswers = first;
  await f.session.refresh();

  const sends: Parameters<ConversationApi["sendAnswers"]>[] = [];
  const rejected = deferred();
  f.api.sendAnswers = async (...args) => {
    sends.push(args);
    if (sends.length !== 1) return;
    await rejected.promise;
    throw new ConversationApiError(
      409,
      "answers_changed",
      "回答が変わりました。内容を確認してからもう一度送ってください。",
    );
  };

  try {
    await controller.run("conversation.answers.send", context);
    expect(controller.snapshot().confirmation?.text).toBe(
      "答えていない質問が 1 件あります。このまま送りますか?",
    );
    f.data.pendingAnswers = latest;
    await f.session.refresh();
    expect(controller.answer(confirmYes)).toBe(true);
    expect(sends).toEqual([
      ["c1", { questionSeq: 2, confirmUnanswered: true, confirmedAnswers: first.answers }],
    ]);

    rejected.resolve();
    await expect
      .poll(() => controller.snapshot().notice)
      .toEqual({
        kind: "error",
        message: "回答が変わりました。内容を確認してからもう一度送ってください。",
      });
    await controller.run("conversation.answers.send", context);
    expect(controller.snapshot().confirmation?.text).toBe(
      "答えていない質問が 2 件あります。このまま送りますか?",
    );
    expect(controller.answer(confirmYes)).toBe(true);
    expect(sends[1]).toEqual([
      "c1",
      { questionSeq: 2, confirmUnanswered: true, confirmedAnswers: latest.answers },
    ]);
  } finally {
    rejected.resolve();
    disconnect();
  }
});

it.each([false, true])(
  "質問の画面を閉じるとき別操作の確認の有無 %s に応じて自分の確認だけ取り消す",
  async (otherConfirmation) => {
    const { f, controller, disconnect, context } = await answeringFixture(
      [firstQuestion, anotherQuestion],
      "stock-thread",
    );
    const sends: unknown[][] = [];
    f.api.sendAnswers = async (...args) => {
      sends.push(args);
    };
    f.data.pendingAnswers = {
      questionSeq: 2,
      answers: { "0": { choices: ["方式A"], text: null } },
    };
    await f.session.refresh();

    await controller.run("conversation.answers.send", context);
    expect(controller.snapshot().confirmation?.text).toBe(
      "答えていない質問が 1 件あります。このまま送りますか?",
    );
    let confirmed = false;
    if (otherConfirmation)
      controller.confirm("別の操作を続けますか?", answerContext, () => {
        confirmed = true;
      });
    disconnect();
    expect(controller.answer(confirmYes)).toBe(otherConfirmation);
    expect({ confirmed, sends }).toEqual({ confirmed: otherConfirmation, sends: [] });
  },
);

it.each([false, true])(
  "右のスレッドで開き直し=%s のとき、遅い未回答エラーの後も別操作の確認と正しい回答の送り直しを保つ",
  async (reopen) => {
    const { f, controller, disconnect, context } = await answeringFixture(
      [firstQuestion, anotherQuestion],
      "stock-thread",
    );
    const allAnswered = {
      questionSeq: 2,
      answers: { "0": { choices: ["方式A"], text: null }, "1": { choices: ["方式B"], text: null } },
    };
    const partial = { questionSeq: 2, answers: { "0": { choices: ["方式A"], text: null } } };
    f.data.pendingAnswers = allAnswered;
    await f.session.refresh();
    const arrived = deferred();
    const fail = deferred();
    const sends: Parameters<ConversationApi["sendAnswers"]>[] = [];
    f.api.sendAnswers = async (...args) => {
      sends.push(args);
      if (sends.length !== 1) return;
      arrived.resolve();
      await fail.promise;
      throw new ConversationApiError(
        409,
        "unanswered_questions",
        "答えていない質問があります。確認してから送ってください。",
      );
    };

    const original = controller.run("conversation.answers.send", context);
    await arrived.promise;
    f.data.pendingAnswers = partial;
    let close = disconnect;
    if (reopen) {
      disconnect();
      close = f.session.connect();
      await f.session.refresh();
    }
    let otherAccepted = 0;
    let gets = 0;
    const get = f.api.get;
    f.api.get = async (id) => {
      gets++;
      return get(id);
    };

    try {
      controller.confirm("本体の操作を続けますか?", answerContext, () => {
        otherAccepted++;
      });
      fail.resolve();
      await original;

      expect({
        confirmation: controller.snapshot().confirmation?.text,
        pendingAnswers: f.session.snapshot().data?.pendingAnswers,
        gets,
      }).toEqual({
        confirmation: "本体の操作を続けますか?",
        pendingAnswers: partial,
        gets: reopen ? 0 : 1,
      });
      if (!reopen)
        expect(controller.snapshot().notice).toEqual({
          kind: "error",
          message: "回答が変わりました。内容を確認してからもう一度送ってください。",
        });
      expect(controller.answer(confirmYes)).toBe(true);
      expect({ otherAccepted, sends }).toEqual({
        otherAccepted: 1,
        sends: [["c1", { confirmUnanswered: false, questionSeq: 2 }]],
      });

      await controller.run("conversation.answers.send", context);
      expect(controller.snapshot().confirmation?.text).toBe(
        "答えていない質問が 1 件あります。このまま送りますか?",
      );
      expect(controller.answer(confirmYes)).toBe(true);
      expect(sends).toEqual([
        ["c1", { confirmUnanswered: false, questionSeq: 2 }],
        [
          "c1",
          {
            confirmUnanswered: true,
            questionSeq: 2,
            confirmedAnswers: f.data.pendingAnswers?.answers,
          },
        ],
      ]);
    } finally {
      fail.resolve();
      close();
    }
  },
);

it.each([
  { name: "右スレッドを閉じた後は別画面の完了通知を保つ", leave: true },
  { name: "右スレッドを表示中なら再読込の失敗を通知する", leave: false },
])("回答の再読込に失敗したとき、$name", async ({ leave }) => {
  const { f, controller, disconnect, context } = await answeringFixture(
    [firstQuestion],
    "stock-thread",
  );
  f.data.pendingAnswers = { questionSeq: 2, answers: { "0": { choices: ["方式A"], text: null } } };
  await f.session.refresh();
  f.api.sendAnswers = async () => {
    throw new ConversationApiError(
      409,
      "unanswered_questions",
      "答えていない質問があります。確認してから送ってください。",
    );
  };

  const getStarted = deferred();
  const failRead = deferred();
  f.api.get = async () => {
    getStarted.resolve();
    await failRead.promise;
    throw new Error("会話の読み込みに失敗しました");
  };

  const submit = controller.run("conversation.answers.send", context);
  await getStarted.promise;
  if (leave) {
    disconnect();
    controller.notify("別の画面の操作が完了しました");
  }
  try {
    failRead.resolve();
    await submit;
    expect(controller.snapshot().notice).toEqual(
      leave
        ? { kind: "info", message: "別の画面の操作が完了しました" }
        : { kind: "error", message: "会話の読み込みに失敗しました" },
    );
  } finally {
    if (!leave) disconnect();
  }
});

it("次の番が出力なしで終わった場合、前の質問の送信確認で回答を送れる", async () => {
  const { f, controller, disconnect } = await answeringFixture([firstQuestion, anotherQuestion]);
  const sends: unknown[][] = [];
  f.api.sendAnswers = async (...args) => {
    sends.push(args);
  };
  f.data.pendingAnswers = { questionSeq: 2, answers: { "0": { choices: ["方式A"], text: null } } };
  await f.session.refresh();

  try {
    await controller.run("conversation.answers.send", answerContext);
    f.session.receiveEvent(nextInstruction);
    f.session.receiveEvent({
      seq: 4,
      createdAt: 4,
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
    });
    expect(controller.answer(confirmYes)).toBe(true);
    expect(sends).toEqual([
      [
        "c1",
        {
          confirmUnanswered: true,
          questionSeq: 2,
          confirmedAnswers: f.data.pendingAnswers?.answers,
        },
      ],
    ]);
  } finally {
    disconnect();
  }
});

it("履歴では未送信のまま片づけた選択肢を表示だけにし、送信した回答には送信済みの操作を出す", async () => {
  const { f, disconnect } = await answeringFixture([firstQuestion]);
  f.data.pendingAnswers = { questionSeq: 2, answers: { "0": { choices: ["方式A"], text: null } } };
  await f.session.refresh();

  try {
    f.session.receiveEvent(nextInstruction);
    f.session.receiveEvent({
      seq: 4,
      createdAt: 4,
      type: "question",
      payload: { request_id: "new-q", questions: [anotherQuestion] },
    });
    f.session.receiveEvent({
      seq: 5,
      createdAt: 5,
      type: "answer",
      payload: {
        request_id: "new-q",
        as_message: false,
        answers: { "0": { choices: ["方式B"], text: "続けてください" } },
      },
    });
    expect(
      f
        .lines()
        .filter((line) => line.seq === 2 || line.seq === 4)
        .map(({ kind, text, action }) => ({ kind, text, action })),
    ).toEqual([
      { kind: "ask", text: "Q1. 最初の質問", action: undefined },
      { kind: "text", text: "方式A", action: undefined },
      { kind: "text", text: "方式B", action: undefined },
      { kind: "ask", text: "Q1. 新しい質問", action: undefined },
      { kind: "menu", text: "方式A", action: "conversation.answered" },
      { kind: "menu", text: "方式B", action: "conversation.answered" },
      { kind: "text", text: "→ あなたの回答: 続けてください", action: undefined },
    ]);
  } finally {
    disconnect();
  }
});

it("選択式の質問のメニューの行は、問いごとのボタンの並びと、回答をまとめて送るボタンの並びに分かれる", async () => {
  const { f, disconnect } = await answeringFixture([firstQuestion, anotherQuestion]);
  try {
    const lines = f.lines();
    const runs: string[][] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const run = menuRun(lines, index);
      if (run?.start === index) runs.push(lines.slice(run.start, run.end).map(({ text }) => text));
    }

    expect(runs).toEqual([
      ["方式A", "方式B", "Q1 に文章で答える"],
      ["方式A", "方式B", "Q2 に文章で答える"],
      ["回答をまとめて送る (0 / 2 件)  答えていない質問が 2 件ある"],
    ]);
  } finally {
    disconnect();
  }
});

it("改行を含む質問文と回答は 1 行ずつに分けて表示し、選択肢の行をずらさない", async () => {
  const { f, disconnect } = await answeringFixture([
    { ...firstQuestion, question: "どれにしますか?\n\n今の状況\nいっぽう" },
  ]);
  f.data.pendingAnswers = {
    questionSeq: 2,
    answers: { "0": { choices: [], text: "一行目\n二行目" } },
  };
  await f.session.refresh();

  try {
    expect(
      f
        .lines()
        .filter((line) => line.seq === 2)
        .map(({ kind, text, action, seqLine }) => ({ kind, text, action, seqLine })),
    ).toEqual([
      { kind: "ask", text: "Q1. どれにしますか?", action: undefined, seqLine: 0 },
      { kind: "text", text: "", action: undefined, seqLine: 1 },
      { kind: "text", text: "今の状況", action: undefined, seqLine: 2 },
      { kind: "text", text: "いっぽう", action: undefined, seqLine: 3 },
      {
        kind: "menu",
        text: "方式A",
        action: "conversation.choice.0.0",
        seqLine: 4,
      },
      {
        kind: "menu",
        text: "方式B",
        action: "conversation.choice.0.1",
        seqLine: 5,
      },
      { kind: "menu", text: "Q1 に文章で答える", action: "conversation.answer.0", seqLine: 6 },
      {
        kind: "text",
        text: "→ あなたの回答 (まだ送っていない): 一行目",
        action: undefined,
        seqLine: 7,
      },
      { kind: "text", text: "二行目", action: undefined, seqLine: 8 },
      {
        kind: "menu",
        text: "回答をまとめて送る (1 / 1 件)  1 通にまとめて AI に届く",
        action: "conversation.answers.send",
        seqLine: 9,
      },
    ]);
  } finally {
    disconnect();
  }
});

it("（US-016）質問の文の行にだけ Markdown の印を付け、選択肢・メニュー・送る前の回答の行には付けない", async () => {
  const { f, disconnect } = await answeringFixture([
    { ...firstQuestion, question: "どれにしますか?\n```ts\nconst a = 1;" },
    { ...anotherQuestion, question: "**次の問い**" },
  ]);
  f.data.pendingAnswers = { questionSeq: 2, answers: { "0": { choices: [], text: "**回答**" } } };
  await f.session.refresh();
  const question = (kind: "ask" | "text", text: string, seqLine: number) => ({
    kind,
    text,
    seq: 2,
    seqLine,
    markdown: true,
  });
  const choice = (index: number, choice: number, text: string, seqLine: number) => ({
    kind: "menu",
    text,
    cols: [text],
    action: `conversation.choice.${index}.${choice}`,
    menuTarget: `["c1",2,"q","conversation.choice.${index}.${choice}"]`,
    done: false,
    group: `question:${index}`,
    seq: 2,
    seqLine,
  });

  try {
    expect(f.lines().filter((line) => line.seq === 2)).toEqual([
      question("ask", "Q1. どれにしますか?", 0),
      question("text", "```ts", 1),
      question("text", "const a = 1;", 2),
      choice(0, 0, "方式A", 3),
      choice(0, 1, "方式B", 4),
      {
        kind: "menu",
        text: "Q1 に文章で答える",
        action: "conversation.answer.0",
        menuTarget: '["c1",2,"q","conversation.answer.0"]',
        group: "question:0",
        seq: 2,
        seqLine: 5,
      },
      {
        kind: "text",
        text: "→ あなたの回答 (まだ送っていない): **回答**",
        noQuote: true,
        seq: 2,
        seqLine: 6,
      },
      question("ask", "Q2. **次の問い**", 7),
      choice(1, 0, "方式A", 8),
      choice(1, 1, "方式B", 9),
      {
        kind: "menu",
        text: "Q2 に文章で答える",
        action: "conversation.answer.1",
        menuTarget: '["c1",2,"q","conversation.answer.1"]',
        group: "question:1",
        seq: 2,
        seqLine: 10,
      },
      {
        kind: "menu",
        text: "回答をまとめて送る (1 / 2 件)  答えていない質問が 1 件ある",
        cols: ["回答をまとめて送る (1 / 2 件)", "答えていない質問が 1 件ある"],
        action: "conversation.answers.send",
        menuTarget: '["c1",2,"q","conversation.answers.send"]',
        group: "send",
        seq: 2,
        main: true,
        seqLine: 11,
      },
    ]);
  } finally {
    disconnect();
  }
});

it.each([
  ["Q1: 最初の質問", "Q2. 新しい質問"],
  ["Q1. 最初の質問", "Q2：新しい質問"],
  ["Q1 最初の質問", "q2) 新しい質問"],
])("AI が質問文の先頭に書いた Q 番号 (%s) は外し、番号を重ねて出さない", async (first, second) => {
  const { f, disconnect } = await answeringFixture([
    { ...firstQuestion, question: first },
    { ...anotherQuestion, question: second },
  ]);
  try {
    expect(
      f
        .lines()
        .filter((line) => line.kind === "ask")
        .map(({ text }) => text),
    ).toEqual(["Q1. 最初の質問", "Q2. 新しい質問"]);
  } finally {
    disconnect();
  }
});

it.each(["Q&A の形式にしますか?", "QR コードを出しますか?", "Q3K のモデルにしますか?"])(
  "Q 番号ではない先頭の Q (%s) は残す",
  async (question) => {
    const { f, disconnect } = await answeringFixture([{ ...firstQuestion, question }]);
    try {
      expect(f.lines().find((line) => line.kind === "ask")?.text).toBe(`Q1. ${question}`);
    } finally {
      disconnect();
    }
  },
);

it("改行を含む許可の確認は 1 行ずつに分けて表示し、許可と拒否の行をずらさない", async () => {
  const f = fixture();
  f.data.pendingPermission = {
    requestId: "p",
    seq: 2,
    toolName: "Bash",
    summary: "cat <<EOF\nabc\nEOF",
  };
  await f.session.load();

  expect(
    f
      .lines()
      .filter((line) => line.seq === 2)
      .map(({ kind, text, action, seqLine }) => ({ kind, text, action, seqLine })),
  ).toEqual([
    { kind: "ask", text: "許可の確認: Bash(cat <<EOF", action: undefined, seqLine: 0 },
    { kind: "text", text: "abc", action: undefined, seqLine: 1 },
    { kind: "text", text: "EOF)", action: undefined, seqLine: 2 },
    { kind: "menu", text: "許可する", action: "conversation.permission.allow", seqLine: 3 },
    { kind: "menu", text: "拒否する", action: "conversation.permission.deny", seqLine: 4 },
  ]);
});

it("（US-024）許可の確認で許可すると、許可を送り、メッセージを出さない", async () => {
  const f = fixture();
  const decisions: unknown[][] = [];
  f.api.permission = async (...args) => {
    decisions.push(args);
  };
  f.data.pendingPermission = { requestId: "p", seq: 2, toolName: "Bash", summary: "pwd" };
  await f.session.load();
  const disconnect = f.session.connect();
  try {
    await f.controller.run("conversation.permission.allow", {
      view: "conversation",
      window: "main",
      line: 0,
    });
    expect({ decisions, notice: f.controller.snapshot().notice }).toEqual({
      decisions: [["c1", "p", "allow"]],
      notice: null,
    });
  } finally {
    disconnect();
  }
});

it("別の端末から届いた指示の下書きは回答欄に反映せず、次の指示入力で使う", async () => {
  const { f, controller, disconnect, openAnswer } = await answeringFixture();
  const answers: unknown[] = [];
  f.api.saveAnswers = async (_id, seq, value) => {
    answers.push({ seq, value });
    return { pendingAnswers: null };
  };
  try {
    await openAnswer();
    controller.setPromptDraft("この質問への答え");
    f.data.draft = {
      text: "別端末の指示",
      images: ["other-image"],
      updatedAt: 10,
      updatedBy: "other",
    };
    await f.session.refresh();
    expect({ text: controller.promptText(), images: controller.snapshot().prompt?.images }).toEqual(
      {
        text: "この質問への答え",
        images: undefined,
      },
    );
    await controller.submitPrompt(controller.promptText());
    expect(answers).toEqual([
      { seq: 2, value: { "0": { choices: [], text: "この質問への答え" } } },
    ]);
    controller.openPrompt(controller.options.prompt!()!);
    expect({ text: controller.promptText(), images: controller.snapshot().prompt?.images }).toEqual(
      {
        text: "別端末の指示",
        images: 1,
      },
    );
  } finally {
    disconnect();
  }
});

it("指示の保存応答が遅れて他端末の下書きを返しても、後から開いた回答欄を変更しない", async () => {
  const { f, controller, disconnect, openAnswer } = await answeringFixture();
  const gate = deferred();
  try {
    f.api.saveDraft = async () => {
      await gate.promise;
      return {
        draft: { text: "別端末の指示", images: [], updatedAt: 10, updatedBy: "other" },
        applied: false,
      };
    };
    controller.openPrompt(controller.options.prompt!()!);
    controller.setPromptDraft("保存を待つ指示");
    controller.snapshot().prompt!.change!("保存を待つ指示");
    const saving = f.session.saveDraft();
    controller.update({ active: "main" });
    await openAnswer();
    expect(controller.snapshot().prompt?.label).toBe("Q1 への回答");
    controller.setPromptDraft("保存中に書いた回答");
    gate.resolve();
    expect(await saving).toBe(true);
    expect(controller.promptText()).toBe("保存中に書いた回答");
  } finally {
    gate.resolve();
    disconnect();
  }
});

it("確定事項の編集欄は同じスレッドの共有下書きを受け取っても編集中の文章を保つ", async () => {
  const f = fixture();
  f.data.draft = { text: "先に用意した確定事項", images: [], updatedAt: 1, updatedBy: "other" };
  await f.session.load();
  const disconnect = f.session.connect();
  const controller = f.session.controller;
  try {
    f.session.proposeFinish("AIの案", async () => {});
    f.data.draft = {
      text: "別端末の返信",
      images: ["other-image"],
      updatedAt: 10,
      updatedBy: "other",
    };
    await f.session.refresh();
    expect({ text: controller.promptText(), images: controller.snapshot().prompt?.images }).toEqual(
      {
        text: "先に用意した確定事項",
        images: undefined,
      },
    );
  } finally {
    disconnect();
  }
});

const toolUse = (seq: number, id: string, name: string, input: unknown): Event => ({
  seq,
  createdAt: seq,
  type: "tool_use",
  payload: { tool_use_id: id, name, input, parent_tool_use_id: null },
});
const toolResult = (seq: number, id: string, content: string): Event => ({
  seq,
  createdAt: seq,
  type: "tool_result",
  payload: { tool_use_id: id, is_error: false, content, truncated: false, bytes: 0 },
});
const instruction = (seq: number, text: string): Event => ({
  seq,
  createdAt: seq,
  type: "user_message",
  payload: { text, images: [], origin: "developer" },
});
it("画面を出す前の履歴でも、同じ呼び出しIDの結果を最初のツールに結び付けて表示する", async () => {
  const f = fixture("conversation", undefined, { bind: false });
  f.events.splice(
    0,
    f.events.length,
    instruction(1, "調べて"),
    toolUse(2, "tool", "mcp__sukuna__issue_create", {}),
    toolUse(3, "tool", "Read", { file_path: "/project/a.ts" }),
    toolResult(4, "tool", '{"number":42}'),
  );
  f.data.conversation.lastSeq = 4;

  await f.session.load();

  const summary = f.session.bodyLines().find((line) => line.id === "tools:2");
  expect(summary?.seqs).toEqual([2, 3, 4]);
  await summary?.open?.();
  expect(f.session.bodyLines().find((line) => line.text === "● issue_create()")?.target).toEqual({
    url: "/issues/42",
  });
});

it("画面のない会話を並行して読み直しても、先に終わった取得から本文を読める", async () => {
  const f = fixture("conversation", undefined, { bind: false });
  const firstPage = deferred();
  let reads = 0;
  const events = [
    toolUse(1, "read", "Read", { file_path: "/project/a.ts" }),
    toolResult(2, "read", "結果"),
  ];
  f.data.conversation.lastSeq = 2;
  f.api.events = async () => {
    if (++reads === 1) await firstPage.promise;
    return { events, lastSeq: 2, hasMore: false };
  };

  const first = f.session.load();
  await f.session.load();
  const lines = f.session.bodyLines().map((line) => line.text);
  firstPage.resolve();
  await first;

  expect(lines).toEqual(["AI", "▸ ツールの実行を表示 (1 件)"]);
});

async function resultFixture(events: Event[]) {
  const f = fixture();
  f.events.splice(0, f.events.length, ...events);
  f.data.conversation.lastSeq = events.at(-1)!.seq;
  await f.session.load();
  const toggle = async (index = 0) => {
    const summaries = f.lines().filter((line) => line.id?.startsWith("result:"));
    await summaries[index].open!();
  };
  return { ...f, toggle };
}

it("（US-014）ツールの実行の間に AI の発言か区切りが入ると別の要約に分かれ、要約には実行の件数と失敗の件数が出て、許可の答えでは分かれない", async () => {
  const f = await resultFixture([
    instruction(1, "消して"),
    toolUse(2, "rm", "Bash", { command: "rm a.txt" }),
    {
      seq: 3,
      createdAt: 3,
      type: "permission_decision",
      payload: { request_id: "r", behavior: "allow" },
    },
    {
      ...toolResult(4, "rm", "denied"),
      payload: { ...toolResult(4, "rm", "denied").payload, is_error: true },
    } as Event,
    toolUse(5, "read", "Read", { file_path: "/project/src/a.ts" }),
    toolResult(6, "read", "a"),
    event(7),
    toolUse(8, "ls", "Bash", { command: "ls" }),
    { seq: 9, createdAt: 9, type: "resumed", payload: {} } as Event,
    toolResult(10, "ls", "b"),
    {
      seq: 11,
      createdAt: 11,
      type: "diff",
      payload: {
        tool_use_id: "edit",
        path: "a.ts",
        change: "edit",
        hunks: [{ old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines: ["-a", "+b"] }],
        truncated: false,
      },
    },
  ]);
  expect(f.shown()).toEqual([
    "あなた",
    "消して",
    "AI",
    "▸ ツールの実行を表示 (2 件・失敗 1 件)",
    "AI",
    "発言7",
    "▸ ツールの実行を表示 (1 件)",
    "再開しました",
    "AI",
    "▸ ツールの実行を表示 (1 件)",
  ]);
  await f.lines().find((line) => line.id?.startsWith("tools:"))!.open!();
  expect(f.shown().slice(2, 11)).toEqual([
    "AI",
    "▾ ツールの実行を隠す (2 件・失敗 1 件)",
    "● Bash(rm a.txt)",
    "許可しました",
    "AI",
    "  ▸ 結果を表示 (1 行・失敗・Bash(rm a.txt))",
    "● Read(src/a.ts)",
    "  ▸ 結果を表示 (1 行)",
    "AI",
  ]);
  expect(f.session.bodyLines().map((line) => line.text)).toEqual(f.shown());
});

it("未読の区切りが結果と差分の間に入ると、差分だけのまとまりは件数の代わりに「続き」と出し、区切りのあとに「AI」の札を置く", async () => {
  const f = fixture();
  const events = [
    instruction(1, "直して"),
    toolUse(2, "edit", "Edit", { file_path: "/project/a.ts" }),
    toolResult(3, "edit", "ok"),
    {
      seq: 4,
      createdAt: 4,
      type: "diff",
      payload: {
        tool_use_id: "edit",
        path: "a.ts",
        change: "edit",
        hunks: [{ old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines: ["-a", "+b"] }],
        truncated: false,
      },
    } as Event,
  ];
  f.events.splice(0, f.events.length, ...events);
  f.data.conversation.lastSeq = 4;
  f.session.unreadSeq = 4;
  await f.session.load();
  expect(f.shown()).toEqual([
    "あなた",
    "直して",
    "AI",
    "▸ ツールの実行を表示 (1 件)",
    "ここから未読",
    "AI",
    "▸ ツールの実行を表示 (続き)",
  ]);
});

it("許可の答えから始まるまとまりでも、区切りのあとの要約の行の前に「AI」の札を置く", async () => {
  const f = fixture();
  f.events.splice(
    0,
    f.events.length,
    instruction(1, "消して"),
    toolUse(2, "rm", "Bash", { command: "rm a.txt" }),
    {
      seq: 3,
      createdAt: 3,
      type: "permission_decision",
      payload: { request_id: "r", behavior: "allow" },
    },
  );
  f.data.conversation.lastSeq = 3;
  f.session.unreadSeq = 3;
  await f.session.load();
  expect(f.shown()).toEqual([
    "あなた",
    "消して",
    "AI",
    "▸ ツールの実行を表示 (1 件)",
    "ここから未読",
    "AI",
    "▸ ツールの実行を表示 (続き)",
  ]);
});

it("畳んだまとまりと結果の中の行を、印を探す行として画面の外へ渡す", async () => {
  const f = await resultFixture([
    instruction(1, "調べて"),
    toolUse(2, "ls", "Bash", { command: "ls" }),
    toolResult(3, "ls", "a.ts"),
  ]);
  expect(f.shown()).toEqual(["あなた", "調べて", "AI", "▸ ツールの実行を表示 (1 件)"]);
  expect(f.session.controller.unfoldedLines("conversation").map((line) => line.text)).toEqual([
    "あなた",
    "調べて",
    "▸ ツールの実行を表示 (1 件)",
    "● Bash(ls)",
    "  ▸ 結果を表示 (1 行)",
    "  ⎿  a.ts",
  ]);
});

const askDeveloper = (seq: number, id: string, texts: string[]) =>
  toolUse(seq, id, "mcp__sukuna__ask_developer", { questions: texts.map((text) => ({ text })) });
it("（US-014）AI が質問を渡すツールを呼ぶと、ツールの実行の行ではなく、渡した質問の文が AI の発言と同じ見た目で並ぶ。ツールが断った呼び出しは、ふつうのツールの実行の行で出る", async () => {
  const f = await resultFixture([
    instruction(1, "直して"),
    toolUse(2, "ls", "Bash", { command: "ls" }),
    toolResult(3, "ls", "a"),
  ]);
  f.session.receiveEvent(
    askDeveloper(4, "ask", ["コミットしてよいですか?", "Q1. 表の書式は?\n- A: Markdown"]),
  );
  expect(f.shown().slice(2)).toEqual(["AI", "▸ ツールの実行を表示 (2 件)"]);

  f.session.receiveEvent(
    toolResult(5, "ask", "開発者に渡しました。答えは、この会話への発言で届きます"),
  );
  f.session.receiveEvent(askDeveloper(6, "refused", ["断られた問い"]));
  f.session.receiveEvent({
    ...toolResult(7, "refused", "断りました"),
    payload: { ...toolResult(7, "refused", "断りました").payload, is_error: true },
  } as Event);

  expect(
    f.session
      .bodyLines()
      .slice(2)
      .map(({ text, seq, markdown }) => ({ text, seq, markdown })),
  ).toEqual([
    { text: "AI", seq: undefined, markdown: undefined },
    { text: "▸ ツールの実行を表示 (1 件)", seq: 2, markdown: undefined },
    { text: "コミットしてよいですか?", seq: 4, markdown: true },
    { text: "", seq: 4, markdown: undefined },
    { text: "Q1. 表の書式は?", seq: 4, markdown: true },
    { text: "- A: Markdown", seq: 4, markdown: true },
    { text: "▸ ツールの実行を表示 (1 件・失敗 1 件)", seq: 6, markdown: undefined },
  ]);
  expect(f.session.bodyLines().map((line) => line.text)).toEqual(f.shown());
});

it("（US-014）作業中にツールが届くと、末尾のまとまりの件数が増え、開閉の状態は変わらない", async () => {
  const f = await resultFixture([
    instruction(1, "調べて"),
    toolUse(2, "ls", "Bash", { command: "ls" }),
    toolResult(3, "ls", "a"),
  ]);
  f.session.receiveEvent(toolUse(4, "pwd", "Bash", { command: "pwd" }));
  expect(f.shown().slice(2)).toEqual(["AI", "▸ ツールの実行を表示 (2 件)"]);
  await openGroups(f);
  f.session.receiveEvent(toolResult(5, "pwd", "/project"));
  f.session.receiveEvent(toolUse(6, "date", "Bash", { command: "date" }));
  expect(f.shown().slice(2)).toEqual([
    "AI",
    "▾ ツールの実行を隠す (3 件)",
    "● Bash(ls)",
    "  ▸ 結果を表示 (1 行)",
    "● Bash(pwd)",
    "  ▸ 結果を表示 (1 行)",
    "● Bash(date)",
  ]);
  expect(f.session.bodyLines().map((line) => line.text)).toEqual(f.shown());
});

it("（US-014）開発者の発言の直後に AI がツールを実行すると、「AI」の札の下にツールが並び、結果の要約の行で開閉するたびに、その結果だけが開閉する", async () => {
  const f = await resultFixture([
    instruction(1, "テストを実行して"),
    toolUse(2, "bash", "Bash", { command: "vp test --run" }),
    toolResult(3, "bash", "RUN 会話のテスト\n\n  ✓ 会話を開く\n1 passed"),
    toolUse(4, "issue", "mcp__sukuna__issue_get", { number: 42 }),
    toolResult(5, "issue", '{"number":42}'),
  ]);
  await openGroups(f);
  const collapsed = [
    "あなた",
    "テストを実行して",
    "AI",
    "▾ ツールの実行を隠す (2 件)",
    "● Bash(vp test --run)",
    "  ▸ 結果を表示 (3 行)",
    "● issue_get()",
    "  ▸ 結果を表示 (1 行)",
  ];
  expect(f.shown()).toEqual(collapsed);
  await f.toggle(0);
  expect(f.shown()).toEqual([
    ...collapsed.slice(0, 5),
    "  ▾ 結果を隠す (3 行)",
    "  ⎿  RUN 会話のテスト",
    "       ✓ 会話を開く",
    "     1 passed",
    ...collapsed.slice(6),
  ]);
  expect(f.session.bodyLines().map((line) => line.text)).toEqual(f.shown());
  await f.toggle(0);
  expect(f.shown()).toEqual(collapsed);
  expect(f.lines().find((line) => line.text === "● issue_get()")?.target).toEqual({
    url: "/issues/42",
  });
});

it("2 つのツールが同時に動き、結果が対応する実行の行に続かないとき、要約にツール名と対象を付け、対応する実行の記録が無い結果には付けない", async () => {
  const f = await resultFixture([
    instruction(1, "調べて"),
    toolUse(2, "read", "Read", { file_path: "/project/src/a.ts" }),
    toolUse(3, "bash", "Bash", { command: "ls" }),
    toolResult(4, "read", "a"),
    toolResult(5, "bash", "b"),
    toolResult(6, "missing", "c"),
  ]);
  await openGroups(f);
  expect(f.shown().slice(2)).toEqual([
    "AI",
    "▾ ツールの実行を隠す (3 件)",
    "● Read(src/a.ts)",
    "● Bash(ls)",
    "  ▸ 結果を表示 (1 行・Read(src/a.ts))",
    "  ▸ 結果を表示 (1 行・Bash(ls))",
    "  ▸ 結果を表示 (1 行)",
  ]);
  await f.toggle(0);
  expect(f.shown().slice(2)).toEqual([
    "AI",
    "▾ ツールの実行を隠す (3 件)",
    "● Read(src/a.ts)",
    "● Bash(ls)",
    "  ▾ 結果を隠す (1 行・Read(src/a.ts))",
    "  ⎿  a",
    "  ▸ 結果を表示 (1 行・Bash(ls))",
    "  ▸ 結果を表示 (1 行)",
  ]);
});

it("（US-014）複数のツールが同時に動くと、実行の行に続かない結果の行に、出力の無い結果も含めて、どのツールの結果かが表示される", async () => {
  const f = await resultFixture([
    instruction(1, "片付けて"),
    toolUse(2, "status", "Bash", { command: "git status --short" }),
    toolUse(3, "rm", "Bash", { command: "rm -f tmp/cache.json" }),
    toolUse(4, "mkdir", "Bash", { command: "mkdir -p tmp/out" }),
    toolResult(5, "status", " M a.ts\n?? b.ts"),
    toolResult(6, "rm", ""),
    {
      seq: 7,
      createdAt: 7,
      type: "tool_result",
      payload: { tool_use_id: "mkdir", is_error: true, content: "", truncated: false, bytes: 0 },
    },
  ]);
  await openGroups(f);
  expect(f.shown().slice(2)).toEqual([
    "AI",
    "▾ ツールの実行を隠す (3 件・失敗 1 件)",
    "● Bash(git status --short)",
    "● Bash(rm -f tmp/cache.json)",
    "● Bash(mkdir -p tmp/out)",
    "  ▸ 結果を表示 (2 行・Bash(git status --short))",
    "  ⎿  (出力なし・Bash(rm -f tmp/cache.json))",
    "  ⎿  失敗 (出力なし・Bash(mkdir -p tmp/out))",
  ]);
});

it("許可の答えの行が実行と結果の間に入ると、結果の要約にツール名と対象を付け、その前に「AI」の札を出す", async () => {
  const f = await resultFixture([
    instruction(1, "消して"),
    toolUse(2, "bash", "Bash", { command: "rm a.txt" }),
    {
      seq: 3,
      createdAt: 3,
      type: "permission_decision",
      payload: { request_id: "r", behavior: "allow" },
    },
    toolResult(4, "bash", "removed"),
  ]);
  await openGroups(f);
  expect(f.shown().slice(2)).toEqual([
    "AI",
    "▾ ツールの実行を隠す (1 件)",
    "● Bash(rm a.txt)",
    "許可しました",
    "AI",
    "  ▸ 結果を表示 (1 行・Bash(rm a.txt))",
  ]);
  expect(f.session.bodyLines().map((line) => line.text)).toEqual(f.shown());
});

it("ツールの実行と結果のあいだに行を出さない記録が挟まっても、結果の要約にツール名と対象を付けない", async () => {
  const f = await resultFixture([
    instruction(1, "調べて"),
    toolUse(2, "bash", "Bash", { command: "ls" }),
    {
      seq: 3,
      createdAt: 3,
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
    },
    toolResult(4, "bash", "a"),
  ]);
  await openGroups(f);
  expect(f.shown().slice(2)).toEqual([
    "AI",
    "▾ ツールの実行を隠す (1 件)",
    "● Bash(ls)",
    "  ▸ 結果を表示 (1 行)",
  ]);
});

it("結果を開いたあと、配信のつなぎ直しで読み直しても開いたまま残り、同じ行で畳める", async () => {
  const f = await resultFixture([
    instruction(1, "調べて"),
    toolUse(2, "bash", "Bash", { command: "ls" }),
    toolResult(3, "bash", "a"),
  ]);
  await openGroups(f);
  await f.toggle();
  f.session.connection(false);
  f.session.connection(true);
  f.events.push(event(4));
  f.data.conversation.lastSeq = 4;
  await f.session.load();
  expect(f.shown().slice(2)).toEqual([
    "AI",
    "▾ ツールの実行を隠す (1 件)",
    "● Bash(ls)",
    "  ▾ 結果を隠す (1 行)",
    "  ⎿  a",
    "AI",
    "発言4",
  ]);
  await f.toggle();
  expect(f.shown().slice(5)).toEqual(["  ▸ 結果を表示 (1 行)", "AI", "発言4"]);
});

it.each([
  {
    state: "開いた",
    open: true,
    tools: [
      "▾ ツールの実行を隠す (1 件)",
      "● Bash(ls)",
      "Q1. どちらですか",
      "▾ ツールの実行を隠す (1 件)",
      "  ▸ 結果を表示 (1 行)",
    ],
  },
  {
    state: "畳んだ",
    open: false,
    tools: ["▸ ツールの実行を表示 (1 件)", "Q1. どちらですか", "▸ ツールの実行を表示 (1 件)"],
  },
])(
  "答えていない質問を$stateまとまりの途中へ移すと、質問の後ろに分かれたツールの実行も元のまとまりの開閉のまま並ぶ",
  async ({ open, tools }) => {
    const f = await resultFixture([
      instruction(1, "調べて"),
      toolUse(2, "ls", "Bash", { command: "ls" }),
      {
        seq: 3,
        createdAt: 3,
        type: "question",
        payload: {
          request_id: "q",
          questions: [
            { question: "どちらですか", header: "確認", options: [], multi_select: false },
          ],
        },
      },
      {
        seq: 4,
        createdAt: 4,
        type: "permission_request",
        payload: { request_id: "p", tool_name: "Bash", input: { command: "rm a.txt" } },
      },
      toolResult(5, "ls", "a"),
    ]);
    if (open) await openGroups(f);
    f.session.receiveEvent(instruction(6, "別の指示"));
    f.session.receiveEvent(event(7));
    expect(f.shown()).toEqual([
      "あなた",
      "調べて",
      "AI",
      ...tools,
      "あなた",
      "別の指示",
      "AI",
      "発言7",
    ]);
    expect(f.session.bodyLines().map((line) => line.text)).toEqual(f.shown());
  },
);

it("会話を表示しているあいだに畳み直しを求められても、出ている行と開閉の状態を変えず、要約の行で畳める", async () => {
  const f = await resultFixture([
    instruction(1, "調べて"),
    toolUse(2, "bash", "Bash", { command: "ls" }),
    toolResult(3, "bash", "a"),
  ]);
  await openGroups(f);
  await f.toggle();
  const opened = f.shown();
  f.session.collapseResults();
  expect(f.shown()).toEqual(opened);
  expect(f.session.bodyLines().map((line) => line.text)).toEqual(opened);
  await f.toggle();
  expect(f.shown()).toEqual([
    "あなた",
    "調べて",
    "AI",
    "▾ ツールの実行を隠す (1 件)",
    "● Bash(ls)",
    "  ▸ 結果を表示 (1 行)",
  ]);
});

describe("届く前の指示を入力欄で直す", () => {
  const queued = (id: string, text: string, position: number): Snapshot["queue"][number] => ({
    id,
    text,
    images: [],
    position,
    stockItemId: null,
    clientId: null,
    createdAt: position,
  });
  async function editing({ working = true, draft = "書きかけ" } = {}) {
    const f = fixture();
    f.data.conversation.runState = working ? "working" : "idle";
    f.data.queue = [
      queued("q1", "BOM 付きのときも確かめて", 1),
      queued("q2", "終わったらテストの件数を教えて", 2),
    ];
    const edits: [string, DraftContent][] = [];
    const sends: ConversationMessage[] = [];
    f.api.editQueue = async (_id, itemId, body) => {
      edits.push([itemId, body]);
      const item = f.data.queue.find((value) => value.id === itemId);
      if (!item) throw new ConversationApiError(404, "not_found", "預かった指示が見つかりません");
      Object.assign(item, body);
      return { queueItem: structuredClone(item) };
    };
    f.api.send = async (_id, body) => {
      sends.push(body);
      return { result: "delivered", queueItem: null };
    };
    await f.session.load();
    const disconnect = f.session.connect();
    const controller = f.session.controller;
    controller.openPrompt(controller.options.prompt!()!);
    const prompt = () => controller.snapshot().prompt!;
    const type = (text: string) => {
      controller.setPromptDraft(text);
      prompt().change!(text);
    };
    if (draft) type(draft);
    const up = () => prompt().prev!(controller.promptText());
    const down = () => prompt().next!(controller.promptText());
    return { f, controller, edits, sends, disconnect, prompt, type, up, down };
  }
  const chrome = (spec: PromptSpec | null) => ({
    label: spec?.label,
    verb: spec?.verb,
    escHint: spec?.escHint,
    interruptVerb: spec?.interruptVerb,
    prevHint: spec?.prevHint,
    prev: typeof spec?.prev,
  });

  it.each([
    {
      name: "作業中の書きかけ",
      working: true,
      ups: 0,
      expected: {
        label: "指示",
        verb: "送る",
        escHint: undefined,
        interruptVerb: "AI を止めてすぐ送る",
        prevHint: "届く前の指示を直す",
        prev: "function",
      },
    },
    {
      name: "作業中のいちばん新しい指示",
      working: true,
      ups: 1,
      expected: {
        label: "預けた指示を直す (2 / 2 件目)",
        verb: "直す",
        escHint: "閉じる (直した内容は残る)",
        interruptVerb: "AI を止めて届く前の指示をすぐ送る",
        prevHint: "前の指示へ",
        prev: "function",
      },
    },
    {
      name: "作業中でないいちばん古い指示",
      working: false,
      ups: 2,
      expected: {
        label: "預けた指示を直す (1 / 2 件目)",
        verb: "直す",
        escHint: "閉じる (直した内容は残る)",
        interruptVerb: "届く前の指示をすぐ送る",
        prevHint: undefined,
        prev: "undefined",
      },
    },
  ])(
    "$name では、欄の名前・動詞・ヒントをその項目に合わせる",
    async ({ working, ups, expected }) => {
      const e = await editing({ working });
      for (let i = 0; i < ups; i++) await e.up();
      expect(chrome(e.prompt())).toEqual(expected);
      e.disconnect();
    },
  );

  it("届く前の指示が無いと、↑ で呼び出せず、ヒントも出さない", async () => {
    const f = fixture();
    await f.session.load();
    const disconnect = f.session.connect();
    const controller = f.session.controller;
    controller.openPrompt(controller.options.prompt!()!);
    expect(chrome(controller.snapshot().prompt)).toEqual({
      label: "指示",
      verb: "送る",
      escHint: undefined,
      interruptVerb: undefined,
      prevHint: undefined,
      prev: "undefined",
    });
    disconnect();
  });

  it("直しているあいだ、入力欄の内容を書きかけとして保存しない", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    await e.f.session.saveDraft();
    expect(e.f.data.draft).toEqual({
      text: "書きかけ",
      images: [],
      updatedAt: 1,
      updatedBy: "tab",
    });
    e.disconnect();
  });

  it("Normal の Enter で直した内容を保存して閉じ、次に開くと書きかけが出る", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    await e.controller.submitPrompt(e.controller.promptText());
    e.controller.openPrompt(e.controller.options.prompt!()!);
    expect({
      edits: e.edits,
      notice: e.controller.snapshot().notice,
      label: e.prompt().label,
      text: e.controller.promptText(),
      sends: e.sends,
      queued: e.f.shown().filter((line) => line.startsWith("届く前の指示: ")),
    }).toEqual({
      edits: [["q2", { text: "件数と所要時間を教えて", images: [] }]],
      notice: null,
      label: "指示",
      text: "書きかけ",
      sends: [],
      queued: ["届く前の指示: BOM 付きのときも確かめて", "届く前の指示: 件数と所要時間を教えて"],
    });
    e.disconnect();
  });

  it("Esc で直した内容を保存して閉じ、次に開くと書きかけが出る", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    e.controller.closePrompt(e.controller.promptText());
    await Promise.resolve();
    e.controller.openPrompt(e.controller.options.prompt!()!);
    expect({ edits: e.edits, label: e.prompt().label, text: e.controller.promptText() }).toEqual({
      edits: [["q2", { text: "件数と所要時間を教えて", images: [] }]],
      label: "指示",
      text: "書きかけ",
    });
    e.disconnect();
  });

  it.each([
    { name: "作業中", working: true },
    { name: "作業中でない", working: false },
  ])(
    "$name に直して Ctrl+Enter を押すと、保存してから届く前の指示をすぐに送り、メッセージは出さない",
    async ({ working }) => {
      const e = await editing({ working });
      await e.up();
      e.type("件数と所要時間を教えて");
      const closed = await e.controller.submitPrompt(e.controller.promptText(), true);
      expect({
        closed,
        prompt: e.controller.snapshot().prompt,
        edits: e.edits,
        sends: e.sends,
        notice: e.controller.snapshot().notice,
      }).toEqual({
        closed: true,
        prompt: null,
        edits: [["q2", { text: "件数と所要時間を教えて", images: [] }]],
        sends: [{ text: "", images: [], mode: "interrupt", clientMessageId: "message-1" }],
        notice: null,
      });
      e.disconnect();
    },
  );

  it("届けるのに失敗すると、直している指示に留まって未送信を出し、もう一度 Ctrl+Enter で送れる", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    const send = e.f.api.send;
    e.f.api.send = async () => {
      throw new ConversationApiError(503, "runner_unavailable", "ランナーにつながりません");
    };
    await e.controller.submitPrompt(e.controller.promptText(), true);
    const failed = {
      label: e.prompt().label,
      unsent: e.prompt().unsent,
      text: e.controller.promptText(),
    };
    e.f.api.send = send;
    await e.controller.submitPrompt(e.controller.promptText(), true);
    expect({ failed, edits: e.edits.length, sends: e.sends }).toEqual({
      failed: {
        label: "預けた指示を直す (2 / 2 件目)",
        unsent: "ランナーにつながりません",
        text: "件数と所要時間を教えて",
      },
      edits: 1,
      sends: [{ text: "", images: [], mode: "interrupt", clientMessageId: "message-1" }],
    });
    e.disconnect();
  });

  it("保存に失敗すると、移らずに今の指示に留まり、理由を出す", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    e.f.api.editQueue = async () => {
      throw new ConversationApiError(500, "internal", "保存できませんでした");
    };
    await expect(e.down()).rejects.toThrow("保存できませんでした");
    expect({ label: e.prompt().label, text: e.controller.promptText() }).toEqual({
      label: "預けた指示を直す (2 / 2 件目)",
      text: "件数と所要時間を教えて",
    });
    e.disconnect();
  });

  it("本文を空にして保存しようとすると、保存せずに留まり、取り消し方を案内する", async () => {
    const e = await editing();
    await e.up();
    e.type("");
    await e.controller.submitPrompt("");
    expect({
      edits: e.edits,
      label: e.prompt().label,
      notice: e.controller.snapshot().notice,
    }).toEqual({
      edits: [],
      label: "預けた指示を直す (2 / 2 件目)",
      notice: {
        message: "内容が空です。取り消すときは、届く前の指示の行で dd を押してください",
        kind: "error",
      },
    });
    e.disconnect();
  });

  it("書きかけを保存できないときは移らず、理由を出す", async () => {
    const e = await editing();
    e.f.session.connection(false);
    await expect(e.up()).rejects.toThrow("サーバーにつながりません");
    expect({ label: e.prompt().label, text: e.controller.promptText() }).toEqual({
      label: "指示",
      text: "書きかけ",
    });
    e.disconnect();
  });

  it("直しているあいだに貼った画像は直している指示に付き、:images clear も指示の画像に効く", async () => {
    const e = await editing();
    await e.up();
    e.prompt().paste!([new File(["image"], "image.png", { type: "image/png" })]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const pasted = e.prompt().images;
    await e.controller.submitPrompt(e.controller.promptText());
    e.controller.openPrompt(e.controller.options.prompt!()!);
    await e.up();
    await e.controller.command("images clear");
    expect({
      pasted,
      cleared: e.prompt().images,
      edits: e.edits,
      draft: e.f.data.draft?.images,
    }).toEqual({
      pasted: 1,
      cleared: 0,
      edits: [["q2", { text: "終わったらテストの件数を教えて", images: ["img"] }]],
      draft: [],
    });
    e.disconnect();
  });

  it("別のタブで届く前の指示が増えると、件数を数え直す", async () => {
    const e = await editing();
    await e.up();
    e.f.data.queue.push(queued("q3", "別のタブの指示", 3));
    await e.f.session.refresh();
    expect(e.prompt().label).toBe("預けた指示を直す (2 / 3 件目)");
    e.disconnect();
  });

  it("書きかけに戻るときは、脇に置いているあいだに別のタブが書いた書きかけを出す", async () => {
    const e = await editing();
    await e.up();
    e.f.data.draft = { text: "別のタブの書きかけ", images: [], updatedAt: 50, updatedBy: "other" };
    await e.down();
    expect({
      label: e.prompt().label,
      text: e.controller.promptText(),
      notice: e.controller.snapshot().notice,
    }).toEqual({
      label: "指示",
      text: "別のタブの書きかけ",
      notice: { message: "別の端末で書いた内容に置き換わりました", kind: "info" },
    });
    e.disconnect();
  });

  it.each([
    {
      name: "変えていない指示が消えた",
      change: false,
      delivered: false,
      draft: null,
      text: "書きかけ",
      notice: "この指示は、もう届く前の指示にありません",
    },
    {
      name: "直した指示が届いていた",
      change: true,
      delivered: true,
      draft: null,
      text: "書きかけ\n\n件数と所要時間を教えて",
      notice: "この指示はもう届いていました。直した内容を書きかけの後ろに足しました",
    },
    {
      name: "直した指示が取り消され、書きかけに元の本文が見つからない",
      change: true,
      delivered: false,
      draft: "別の書きかけ",
      text: "別の書きかけ\n\n件数と所要時間を教えて",
      notice: "この指示は取り消されました。直した内容を書きかけに戻しました",
    },
  ])("$name ときは、書きかけに戻る", async ({ change, delivered, draft, text, notice }) => {
    const e = await editing();
    await e.up();
    if (change) e.type("件数と所要時間を教えて");
    e.f.data.queue = e.f.data.queue.filter((item) => item.id !== "q2");
    if (draft !== null)
      e.f.data.draft = { text: draft, images: [], updatedAt: 50, updatedBy: "other" };
    if (delivered)
      e.f.session.receiveEvent({
        seq: 2,
        createdAt: 2,
        type: "user_message",
        payload: {
          text: "BOM 付きのときも確かめて\n\n終わったらテストの件数を教えて",
          images: [],
          origin: "developer",
          queued_ids: ["q1", "q2"],
        },
      });
    await e.f.session.refresh();
    expect({
      label: e.prompt().label,
      text: e.controller.promptText(),
      notice: e.controller.snapshot().notice,
    }).toEqual({ label: "指示", text, notice: { message: notice, kind: "info" } });
    e.disconnect();
  });

  it("書きかけが空で届く前の指示があると、Ctrl+Enter で届く前の指示だけをすぐに送ったと知らせる", async () => {
    const e = await editing({ draft: "" });
    await e.controller.submitPrompt("", true);
    expect(e.controller.snapshot().notice).toBeNull();
    e.disconnect();
  });

  it("保存の応答を待つあいだに書き足した内容と画像は、入力欄に残り、次の Enter で保存する", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    const gate = deferred();
    const editQueue = e.f.api.editQueue;
    e.f.api.editQueue = async (...args) => {
      await gate.promise;
      return editQueue(...args);
    };
    const first = e.controller.submitPrompt(e.controller.promptText());
    await Promise.resolve();
    e.type("件数と所要時間とメモリを教えて");
    e.prompt().paste!([new File(["image"], "image.png", { type: "image/png" })]);
    gate.resolve();
    await first;
    const during = {
      label: e.prompt().label,
      text: e.controller.promptText(),
      images: e.prompt().images,
    };
    await e.controller.submitPrompt(e.controller.promptText());
    expect({ during, edits: e.edits, prompt: e.controller.snapshot().prompt }).toEqual({
      during: {
        label: "預けた指示を直す (2 / 2 件目)",
        text: "件数と所要時間とメモリを教えて",
        images: 1,
      },
      edits: [
        ["q2", { text: "件数と所要時間を教えて", images: [] }],
        ["q2", { text: "件数と所要時間とメモリを教えて", images: ["img"] }],
      ],
      prompt: null,
    });
    e.disconnect();
  });

  it("Esc で閉じたときに保存できなければ、直した内容のまま入力欄を開き直す", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    e.f.api.editQueue = async () => {
      throw new ConversationApiError(500, "internal", "保存できませんでした");
    };
    e.controller.closePrompt(e.controller.promptText());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect({
      label: e.prompt().label,
      text: e.controller.promptText(),
      notice: e.controller.snapshot().notice,
    }).toEqual({
      label: "預けた指示を直す (2 / 2 件目)",
      text: "件数と所要時間を教えて",
      notice: { message: "保存できませんでした", kind: "error" },
    });
    e.disconnect();
  });

  describe("Esc で閉じたあとの保存が失敗し、入力欄を開き直せないとき", () => {
    type Editing = Awaited<ReturnType<typeof editing>>;
    const edited = "BOM 付きと CRLF のときも確かめて";
    const openFirstFromDraft = async (e: Editing) => {
      e.controller.openPrompt(e.controller.options.prompt!()!);
      await e.up();
      await e.up();
    };
    async function closeAndFail(e: Editing, during: (e: Editing) => void | Promise<void>) {
      await e.up();
      await e.up();
      e.type(edited);
      const saving = deferred();
      e.f.api.editQueue = async () => {
        await saving.promise;
        throw new ConversationApiError(500, "internal", "保存できませんでした");
      };
      e.controller.closePrompt(e.controller.promptText());
      await during(e);
      saving.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const reconnect = (e: Editing) => {
      e.disconnect = e.f.session.connect();
    };

    it.each([
      {
        name: "別の指示を直していた",
        during: async (e: Editing) => {
          e.controller.openPrompt(e.controller.options.prompt!()!);
          await e.up();
        },
        reopen: (e: Editing) => e.up(),
      },
      {
        name: "会話の画面を離れていた",
        during: (e: Editing) => e.disconnect(),
        reopen: async (e: Editing) => {
          reconnect(e);
          await openFirstFromDraft(e);
        },
      },
      {
        name: "差し戻しの欄を開いていた",
        during: (e: Editing) =>
          e.f.session.openDesignRejection(
            "設計",
            async () => {},
            () => {},
          ),
        reopen: async (e: Editing) => {
          e.controller.closePrompt(e.controller.promptText());
          showQueueLine(e.controller, "q1");
          await e.controller.run("item.edit");
        },
      },
    ])("$name ときは、同じ指示を次に開くと直した内容が出る", async ({ during, reopen }) => {
      const e = await editing();
      await closeAndFail(e, during);
      await reopen(e);
      expect({ label: e.prompt().label, text: e.controller.promptText() }).toEqual({
        label: "預けた指示を直す (1 / 2 件目)",
        text: edited,
      });
      e.disconnect();
    });

    it("残した指示が列から消えると、書きかけの元の本文を直した内容に置き換える", async () => {
      const e = await editing();
      await closeAndFail(e, (e) => e.disconnect());
      e.f.data.queue = e.f.data.queue.filter((item) => item.id !== "q1");
      e.f.data.draft = {
        text: "書きかけ\n\nBOM 付きのときも確かめて",
        images: [],
        updatedAt: 50,
        updatedBy: "other",
      };
      reconnect(e);
      await e.f.session.refresh();
      e.controller.openPrompt(e.controller.options.prompt!()!);
      expect({ label: e.prompt().label, text: e.controller.promptText() }).toEqual({
        label: "指示",
        text: `書きかけ\n\n${edited}`,
      });
      e.disconnect();
    });
  });

  it("書きかけの保存に失敗すると、↑ で移らない", async () => {
    const e = await editing();
    e.f.api.saveDraft = async () => {
      throw new ConversationApiError(500, "internal", "書きかけを保存できませんでした");
    };
    await e.up();
    expect({
      label: e.prompt().label,
      text: e.controller.promptText(),
      notice: e.controller.snapshot().notice,
    }).toEqual({
      label: "指示",
      text: "書きかけ",
      notice: { message: "書きかけを保存できませんでした", kind: "error" },
    });
    e.disconnect();
  });

  it("取り消しの復帰を待っているあいだは、↑ で指示を呼び出さない", async () => {
    const e = await editing({ draft: "" });
    e.controller.closePrompt("");
    e.f.api.deleteQueue = async (_id, itemId) => {
      const item = e.f.data.queue.find((value) => value.id === itemId)!;
      e.f.data.queue = e.f.data.queue.filter((value) => value.id !== itemId);
      e.f.data.draft = { text: item.text, images: [], updatedAt: 5, updatedBy: "tab" };
    };
    const gate = deferred();
    e.f.api.send = async () => {
      await gate.promise;
      return { result: "delivered", queueItem: null };
    };
    e.controller.registerWindow("main", {
      focus() {},
      lines: () => [{ kind: "queued", text: "届く前の指示: BOM", id: "queue:q1" }],
      position: () => ({ line: 0, column: 0, topLine: 0 }),
      place() {},
      view: "conversation",
      name: "会話",
      posKey: "c1",
      url: "/conversations/c1",
      scrollCursor() {},
    });
    e.controller.focus("main");
    await e.controller.run("item.delete");
    const undoing = e.controller.run("item.undo");
    await new Promise((resolve) => setTimeout(resolve, 0));
    e.controller.openPrompt(e.controller.options.prompt!()!);
    await expect(e.up()).rejects.toThrow(
      "預けた指示を戻しています。対象の編集や送信は、復帰の結果が出てから行ってください。",
    );
    expect(e.prompt().label).toBe("指示");
    gate.resolve();
    await undoing;
    e.disconnect();
  });

  it("直している指示に画像を貼って dd したとき、取り消しの途中に読み直しが届いても、u で預け直して画像だけを書きかけに残す", async () => {
    const e = await editing();
    await e.up();
    e.prompt().paste!([new File(["image"], "image.png", { type: "image/png" })]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    e.f.api.deleteQueue = async (_id, itemId) => {
      e.f.data.queue = e.f.data.queue.filter((value) => value.id !== itemId);
      e.f.data.draft = {
        text: "書きかけ\n\n終わったらテストの件数を教えて",
        images: [],
        updatedAt: 50,
        updatedBy: "tab",
      };
      await e.f.session.refresh();
    };
    e.controller.registerWindow("main", {
      focus() {},
      lines: () => [{ kind: "queued", text: "届く前の指示: 終わったら", id: "queue:q2" }],
      position: () => ({ line: 0, column: 0, topLine: 0 }),
      place() {},
      view: "conversation",
      name: "会話",
      posKey: "c1",
      url: "/conversations/c1",
      scrollCursor() {},
    });
    e.controller.focus("main");
    await e.controller.run("item.delete");
    await e.controller.run("item.undo");
    expect({
      sent: e.sends.map(({ text, images, restoreDraft }) => ({
        text,
        images,
        draft: {
          text: restoreDraft?.replacement?.text,
          images: restoreDraft?.replacement?.images,
        },
      })),
      prompt: { text: e.controller.promptText(), images: e.prompt().images },
    }).toEqual({
      sent: [
        {
          text: "終わったらテストの件数を教えて",
          images: [],
          draft: { text: "書きかけ", images: ["img"] },
        },
      ],
      prompt: { text: "書きかけ", images: 1 },
    });
    e.disconnect();
  });

  it("直している指示を dd で取り消したあとに書きかけを読めず失敗しても、入力欄は書きかけに戻る", async () => {
    const e = await editing();
    await e.up();
    e.f.api.deleteQueue = async (_id, itemId) => {
      e.f.data.queue = e.f.data.queue.filter((value) => value.id !== itemId);
      e.f.api.get = async () => {
        throw new ConversationApiError(500, "internal", "会話を読み込めませんでした");
      };
    };
    e.controller.registerWindow("main", {
      focus() {},
      lines: () => [{ kind: "queued", text: "届く前の指示: 終わったら", id: "queue:q2" }],
      position: () => ({ line: 0, column: 0, topLine: 0 }),
      place() {},
      view: "conversation",
      name: "会話",
      posKey: "c1",
      url: "/conversations/c1",
      scrollCursor() {},
    });
    e.controller.focus("main");
    const result = await e.controller.run("item.delete").then(
      () => "done",
      (error: unknown) => String(error),
    );
    expect({
      result,
      label: e.prompt().label,
      text: e.controller.promptText(),
      notice: e.controller.snapshot().notice,
    }).toEqual({
      result: "done",
      label: "指示",
      text: "書きかけ",
      notice: { message: "会話を読み込めませんでした", kind: "error" },
    });
    e.disconnect();
  });

  it("直している指示を dd で取り消している途中に入力欄を閉じても、直した内容を書きかけに戻す", async () => {
    const e = await editing();
    await e.up();
    e.type("終わったらテストの件数と所要時間を教えて");
    const gate = deferred();
    e.f.api.deleteQueue = async (_id, itemId) => {
      const item = e.f.data.queue.find((value) => value.id === itemId)!;
      e.f.data.queue = e.f.data.queue.filter((value) => value.id !== itemId);
      e.f.data.draft = {
        text: `書きかけ\n\n${item.text}`,
        images: [...item.images],
        updatedAt: 50,
        updatedBy: "tab",
      };
      await gate.promise;
    };
    e.controller.registerWindow("main", {
      focus() {},
      lines: () => [{ kind: "queued", text: "届く前の指示: 終わったら", id: "queue:q2" }],
      position: () => ({ line: 0, column: 0, topLine: 0 }),
      place() {},
      view: "conversation",
      name: "会話",
      posKey: "c1",
      url: "/conversations/c1",
      scrollCursor() {},
    });
    e.controller.focus("main");
    const deleting = e.controller.run("item.delete");
    await new Promise((resolve) => setTimeout(resolve, 0));
    e.controller.closePrompt(e.controller.promptText());
    await new Promise((resolve) => setTimeout(resolve, 0));
    gate.resolve();
    await deleting;
    e.controller.openPrompt(e.controller.options.prompt!()!);
    expect({
      text: e.controller.promptText(),
      notice: e.controller.snapshot().notice,
    }).toEqual({
      text: "書きかけ\n\n終わったらテストの件数と所要時間を教えて",
      notice: {
        message: "この指示は取り消されました。直した内容を書きかけに戻しました",
        kind: "info",
      },
    });
    e.disconnect();
  });

  it.each([
    {
      save: "閉じたあと、上がっている途中の画像",
      sent: { text: "終わったらテストの件数を教えて", images: ["img"] },
    },
    {
      save: "Enter で送った保存の応答",
      sent: { text: "終わったらテストの件数と所要時間を教えて", images: [] },
    },
  ])(
    "$save を待つあいだに dd を押すと、直した内容を保存してから取り消し、u で直した指示を預け直す",
    async ({ save, sent }) => {
      const e = await editing();
      await e.up();
      const gate = deferred();
      const upload = e.f.api.upload;
      e.f.api.upload = async (...args) => {
        await gate.promise;
        return upload(...args);
      };
      const edit = e.f.api.editQueue;
      e.f.api.editQueue = async (...args) => {
        const result = await edit(...args);
        await gate.promise;
        return result;
      };
      if (save.startsWith("閉じた")) {
        e.prompt().paste!([new File(["image"], "image.png", { type: "image/png" })]);
        e.controller.closePrompt(e.controller.promptText());
      } else {
        e.type("終わったらテストの件数と所要時間を教えて");
        void e.controller.submitPrompt(e.controller.promptText());
      }
      e.f.api.deleteQueue = async (_id, itemId) => {
        const item = e.f.data.queue.find((value) => value.id === itemId)!;
        e.f.data.queue = e.f.data.queue.filter((value) => value.id !== itemId);
        e.f.data.draft = {
          text: `書きかけ\n\n${item.text}`,
          images: [...item.images],
          updatedAt: 50,
          updatedBy: "tab",
        };
      };
      e.controller.registerWindow("main", {
        focus() {},
        lines: () => [{ kind: "queued", text: "届く前の指示: 終わったら", id: "queue:q2" }],
        position: () => ({ line: 0, column: 0, topLine: 0 }),
        place() {},
        view: "conversation",
        name: "会話",
        posKey: "c1",
        url: "/conversations/c1",
        scrollCursor() {},
      });
      e.controller.focus("main");
      const deleting = e.controller.run("item.delete");
      await new Promise((resolve) => setTimeout(resolve, 0));
      gate.resolve();
      await deleting;
      await e.controller.run("item.undo");
      e.controller.openPrompt(e.controller.options.prompt!()!);
      expect({
        sent: e.sends.map(({ text, images, restoreDraft }) => ({
          text,
          images,
          draft: {
            text: restoreDraft?.replacement?.text,
            images: restoreDraft?.replacement?.images,
          },
        })),
        prompt: { text: e.controller.promptText(), images: e.prompt().images },
      }).toEqual({
        sent: [{ ...sent, draft: { text: "書きかけ", images: [] } }],
        prompt: { text: "書きかけ", images: 0 },
      });
      e.disconnect();
    },
  );

  it("直した指示が取り消されたときは、元の本文の画像を直した指示の画像に置き換える", async () => {
    const e = await editing();
    e.f.data.queue[1].images = ["old-image"];
    await e.f.session.refresh();
    await e.up();
    e.prompt().paste!([new File(["image"], "image.png", { type: "image/png" })]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    e.f.data.queue = e.f.data.queue.filter((item) => item.id !== "q2");
    e.f.data.draft = {
      text: "書きかけ\n\n終わったらテストの件数を教えて",
      images: ["draft-image", "old-image"],
      updatedAt: 50,
      updatedBy: "other",
    };
    await e.f.session.refresh();
    await e.f.session.saveDraft();
    expect(e.f.data.draft).toEqual({
      text: "書きかけ\n\n終わったらテストの件数を教えて",
      images: ["draft-image", "old-image", "img"],
      updatedAt: 51,
      updatedBy: "tab",
    });
    e.disconnect();
  });

  it("ストックの指示と一緒に送る入力欄では、↑ で届く前の指示を呼び出さない", async () => {
    const e = await editing();
    e.controller.closePrompt(e.controller.promptText());
    e.f.session.openReviewPrompt(["s1"]);
    expect({ prev: typeof e.prompt().prev, prevHint: e.prompt().prevHint }).toEqual({
      prev: "undefined",
      prevHint: undefined,
    });
    e.disconnect();
  });

  it("届けるあいだに書き足すと、直している指示に留まり、次の Ctrl+Enter を別の送信として送る", async () => {
    const e = await editing();
    await e.up();
    const gate = deferred();
    const send = e.f.api.send;
    e.f.api.send = async (...args) => {
      await gate.promise;
      return send(...args);
    };
    const first = e.controller.submitPrompt(e.controller.promptText(), true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    e.type("終わったらテストの件数と所要時間を教えて");
    gate.resolve();
    await first;
    const label = e.prompt().label;
    e.f.api.send = send;
    await e.controller.submitPrompt(e.controller.promptText(), true);
    expect({ label, edits: e.edits, sends: e.sends }).toEqual({
      label: "預けた指示を直す (2 / 2 件目)",
      edits: [["q2", { text: "終わったらテストの件数と所要時間を教えて", images: [] }]],
      sends: [
        { text: "", images: [], mode: "interrupt", clientMessageId: "message-1" },
        { text: "", images: [], mode: "interrupt", clientMessageId: "message-2" },
      ],
    });
    e.disconnect();
  });

  it("画面を離れるときに直した内容を保存できなくても、入力欄を開き直さない", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    e.f.api.editQueue = async () => {
      throw new ConversationApiError(500, "internal", "保存できませんでした");
    };
    e.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect({
      prompt: e.controller.snapshot().prompt,
      notice: e.controller.snapshot().notice,
    }).toEqual({ prompt: null, notice: { message: "保存できませんでした", kind: "error" } });
  });

  it("直しているあいだに別のタブが書きかけを変えても、入力欄の内容は直している指示のまま", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    e.f.data.draft = { text: "別のタブの書きかけ", images: [], updatedAt: 50, updatedBy: "other" };
    await e.f.session.refresh();
    expect({ label: e.prompt().label, text: e.controller.promptText() }).toEqual({
      label: "預けた指示を直す (2 / 2 件目)",
      text: "件数と所要時間を教えて",
    });
    e.disconnect();
  });

  it("書きかけを保存しているあいだに入力欄を開き直したら、新しい入力欄では指示を呼び出さない", async () => {
    const e = await editing();
    const gate = deferred();
    const saveDraft = e.f.api.saveDraft;
    e.f.api.saveDraft = async (...args) => {
      await gate.promise;
      return saveDraft(...args);
    };
    const moving = e.up();
    e.controller.closePrompt(e.controller.promptText());
    e.controller.openPrompt(e.controller.options.prompt!()!);
    gate.resolve();
    await moving;
    expect({ label: e.prompt().label, text: e.controller.promptText() }).toEqual({
      label: "指示",
      text: "書きかけ",
    });
    e.disconnect();
  });

  it("別の指示の取り消しを戻しているあいだも、直している指示は書き換えられる", async () => {
    const e = await editing();
    await e.up();
    e.f.api.deleteQueue = async (_id, itemId) => {
      const item = e.f.data.queue.find((value) => value.id === itemId)!;
      e.f.data.queue = e.f.data.queue.filter((value) => value.id !== itemId);
      e.f.data.draft = {
        text: `書きかけ\n\n${item.text}`,
        images: [],
        updatedAt: 5,
        updatedBy: "tab",
      };
    };
    const gate = deferred();
    e.f.api.send = async () => {
      await gate.promise;
      return { result: "delivered", queueItem: null };
    };
    e.controller.registerWindow("main", {
      focus() {},
      lines: () => [{ kind: "queued", text: "届く前の指示: BOM", id: "queue:q1" }],
      position: () => ({ line: 0, column: 0, topLine: 0 }),
      place() {},
      view: "conversation",
      name: "会話",
      posKey: "c1",
      url: "/conversations/c1",
      scrollCursor() {},
    });
    e.controller.focus("main");
    await e.controller.run("item.delete");
    const undoing = e.controller.run("item.undo");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const text = e.controller.promptText();
    const allowed = e.prompt().allowChange!(
      `${text}と所要時間`,
      ChangeSet.of([{ from: text.length, insert: "と所要時間" }], text.length).desc,
    );
    expect({ allowed, notice: e.controller.snapshot().notice?.kind }).toEqual({
      allowed: true,
      notice: "info",
    });
    gate.resolve();
    await undoing;
    e.disconnect();
  });

  it("Ctrl+Enter で保存した指示がもう無いと、届けずに書きかけに戻る", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    e.f.data.queue = e.f.data.queue.filter((item) => item.id !== "q2");
    await e.controller.submitPrompt(e.controller.promptText(), true);
    expect({ sends: e.sends, label: e.prompt().label }).toEqual({ sends: [], label: "指示" });
    e.disconnect();
  });

  it.each([
    { name: "Enter", exit: "submit" },
    { name: "Ctrl+Enter", exit: "interrupt" },
    { name: "Esc", exit: "close" },
    { name: "↑", exit: "prev" },
  ])("画像を上げているあいだに $name を押しても、画像を付けて保存する", async ({ exit }) => {
    const e = await editing();
    await e.up();
    await e.up();
    await e.down();
    const gate = deferred();
    const upload = e.f.api.upload;
    e.f.api.upload = async (...args) => {
      await gate.promise;
      return upload(...args);
    };
    e.prompt().paste!([new File(["image"], "image.png", { type: "image/png" })]);
    const text = e.controller.promptText();
    const leaving =
      exit === "submit"
        ? e.controller.submitPrompt(text)
        : exit === "interrupt"
          ? e.controller.submitPrompt(text, true)
          : exit === "close"
            ? Promise.resolve(e.controller.closePrompt(text))
            : e.up();
    gate.resolve();
    await leaving;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(e.edits).toEqual([["q2", { text: "終わったらテストの件数を教えて", images: ["img"] }]]);
    e.disconnect();
  });

  it("届けるあいだに貼った画像は、届いたあとも直している指示に残る", async () => {
    const e = await editing();
    await e.up();
    const sending = deferred();
    const uploading = deferred();
    const send = e.f.api.send;
    e.f.api.send = async (...args) => {
      await sending.promise;
      return send(...args);
    };
    const upload = e.f.api.upload;
    e.f.api.upload = async (...args) => {
      await uploading.promise;
      return upload(...args);
    };
    const first = e.controller.submitPrompt(e.controller.promptText(), true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    e.prompt().paste!([new File(["image"], "image.png", { type: "image/png" })]);
    sending.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    uploading.resolve();
    await first;
    expect({ label: e.prompt().label, images: e.prompt().images }).toEqual({
      label: "預けた指示を直す (2 / 2 件目)",
      images: 1,
    });
    e.disconnect();
  });

  it("前の指示へ移る保存のあいだに入力欄を閉じると、次に開く入力欄は書きかけになる", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    const gate = deferred();
    const editQueue = e.f.api.editQueue;
    e.f.api.editQueue = async (...args) => {
      await gate.promise;
      return editQueue(...args);
    };
    const moving = e.up();
    e.controller.closePrompt(e.controller.promptText());
    gate.resolve();
    await moving;
    await new Promise((resolve) => setTimeout(resolve, 0));
    e.controller.openPrompt(e.controller.options.prompt!()!);
    expect({ label: e.prompt().label, text: e.controller.promptText() }).toEqual({
      label: "指示",
      text: "書きかけ",
    });
    e.disconnect();
  });

  it("書きかけを読み直すあいだに別の入力欄を開くと、その入力欄を書きかけに差し替えない", async () => {
    const e = await editing();
    await e.up();
    const gate = deferred();
    const get = e.f.api.get;
    e.f.api.get = async (...args) => {
      await gate.promise;
      return get(...args);
    };
    const moving = e.down();
    await new Promise((resolve) => setTimeout(resolve, 0));
    e.controller.closePrompt(e.controller.promptText());
    e.f.session.openReviewPrompt(["s1"]);
    gate.resolve();
    await moving;
    expect({ label: e.prompt().label, prevHint: e.prompt().prevHint }).toEqual({
      label: "指示",
      prevHint: undefined,
    });
    e.disconnect();
  });

  it("閉じたあとに直した指示が取り消されていたと分かると、開いている入力欄に戻した書きかけを出す", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    const gate = deferred();
    e.f.api.editQueue = async () => {
      await gate.promise;
      throw new ConversationApiError(404, "not_found", "預かった指示が見つかりません");
    };
    e.controller.closePrompt(e.controller.promptText());
    e.f.session.openReviewPrompt(["s1"]);
    e.f.data.queue = e.f.data.queue.filter((item) => item.id !== "q2");
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect({ text: e.controller.promptText(), prevHint: e.prompt().prevHint }).toEqual({
      text: "書きかけ\n\n件数と所要時間を教えて",
      prevHint: undefined,
    });
    e.disconnect();
  });

  it("書きかけを書いているあいだに AI が作業を始めて指示が預けられると、↑ の案内とすぐ送る動詞を出す", async () => {
    const f = fixture();
    await f.session.load();
    const disconnect = f.session.connect();
    const controller = f.session.controller;
    controller.openPrompt(controller.options.prompt!()!);
    f.data.conversation.runState = "working";
    f.data.queue = [queued("q1", "別のタブの指示", 1)];
    await f.session.refresh();
    expect({
      prevHint: controller.snapshot().prompt?.prevHint,
      interruptVerb: controller.snapshot().prompt?.interruptVerb,
    }).toEqual({ prevHint: "届く前の指示を直す", interruptVerb: "AI を止めてすぐ送る" });
    disconnect();
  });

  it("直している指示に画像が 20 枚あると、それ以上は貼れない", async () => {
    const e = await editing();
    e.f.data.queue[1].images = Array.from({ length: 20 }, (_, index) => `image-${index}`);
    await e.f.session.refresh();
    await e.up();
    e.prompt().paste!([new File(["image"], "image.png", { type: "image/png" })]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect({ images: e.prompt().images, notice: e.controller.snapshot().notice }).toEqual({
      images: 20,
      notice: { message: "画像は 1 通に 20 枚までです", kind: "error" },
    });
    e.disconnect();
  });

  it("以前の相談の本文の位置が分からなくなる直し方では、保存せずに理由を出す", async () => {
    const e = await editing();
    e.f.data.queue[1] = {
      ...queued("q2", "旧形式の相談", 2),
      timeline_anchors: [
        {
          from: 0,
          to: 6,
          originalText: "旧形式の相談",
          comments: [{ task_id: "t1", text: "旧形式の相談" }],
        },
      ],
    };
    await e.f.session.refresh();
    await e.up();
    e.type("旧形式を直した相談");
    await e.controller.submitPrompt(e.controller.promptText());
    expect({ edits: e.edits, notice: e.controller.snapshot().notice }).toEqual({
      edits: [],
      notice: { message: unlocatedConsultationNotice, kind: "error" },
    });
    e.disconnect();
  });

  it("相談を直すと、相談の範囲を直した本文に合わせて保存する", async () => {
    const e = await editing();
    const text = "タイムラインのタスク t1「書き出し」について: 文字コードを確かめて";
    const bodyFrom = text.indexOf("文字コード");
    e.f.data.queue[1] = {
      ...queued("q2", text, 2),
      timeline_anchors: [{ task_id: "t1", from: 0, bodyFrom, to: text.length }],
    };
    await e.f.session.refresh();
    await e.up();
    e.type(`${text}と改行も`);
    await e.controller.submitPrompt(e.controller.promptText());
    expect(e.edits).toEqual([
      [
        "q2",
        {
          text: `${text}と改行も`,
          images: [],
          timeline_anchors: [{ task_id: "t1", from: 0, bodyFrom, to: text.length + 4 }],
        },
      ],
    ]);
    e.disconnect();
  });

  it.each([
    {
      name: "ストックとまとめて預けた指示",
      head: "ストックした指示が 1 件あります。順に対応してください。\n\n1. この会話の発言から\n> 引用した行\n指摘の本文\n\n",
      item: (head: string) => ({
        deliveryContext: {
          stockIds: ["s1"],
          original: { text: "開発者の本文", images: [] },
          originalRanges: [{ from: head.length, to: head.length + 6 }],
        },
      }),
    },
    {
      name: "本文の範囲を持たないまとめた指示",
      head: "ストックした指示が 1 件あります。順に対応してください。\n\n1. この会話の発言から\n> 引用した行\n指摘の本文\n\n",
      item: () => ({
        deliveryContext: { stockIds: ["s1"], original: { text: "開発者の本文", images: [] } },
      }),
    },
    {
      name: "ストックから預けた指示",
      head: "src/a.ts 1〜2 行目\n> 一行目\n> 二行目\n",
      item: () => ({ stockItemId: "s1" }),
    },
  ])("$name は、前置きと引用を入力欄に出さず、保つ", async ({ head, item }) => {
    const e = await editing();
    e.f.data.queue[1] = {
      ...queued("q2", `${head}開発者の本文`, 2),
      images: ["developer-image"],
      ...item(head),
    };
    await e.f.session.refresh();
    await e.up();
    const shown = e.controller.promptText();
    e.type("直した本文");
    await e.controller.submitPrompt(e.controller.promptText());
    expect({ shown, edits: e.edits }).toEqual({
      shown: "開発者の本文",
      edits: [["q2", { text: `${head}直した本文`, images: ["developer-image"] }]],
    });
    e.disconnect();
  });

  const bundledText = "差し戻しの前置き\n\n一つ目の本文\n\nストックの引用\n\n二つ目の本文";
  const bundled = (
    ranges?: { from: number; to: number }[],
    anchors?: Snapshot["queue"][number]["timeline_anchors"],
  ): Partial<Snapshot["queue"][number]> => ({
    deliveryContext: {
      stockIds: ["s1"],
      original: { text: "一つ目の本文\n\n二つ目の本文", images: [] },
      ...(ranges ? { originalRanges: ranges } : {}),
    },
    ...(anchors ? { timeline_anchors: anchors } : {}),
  });
  it.each([
    {
      name: "本文が複数の範囲に分かれた指示",
      text: bundledText,
      item: bundled([
        { from: 10, to: 16 },
        { from: 27, to: 33 },
      ]),
    },
    { name: "本文の範囲が分からない指示", text: bundledText, item: bundled(undefined) },
    {
      name: "前置きに相談の範囲を持つ指示",
      text: bundledText,
      item: bundled([{ from: 27, to: 33 }], [{ task_id: "t1", from: 0, bodyFrom: 3, to: 8 }]),
    },
    {
      name: "引用の行のあとに本文の行が無いストックの指示",
      text: "src/a.ts 1 行目\n> 一行目\n> 開発者の行",
      item: { stockItemId: "s1" },
    },
  ])("$name は、前置きを含めた全文を入力欄に出す", async ({ text, item }) => {
    const e = await editing();
    e.f.data.queue[1] = { ...queued("q2", text, 2), ...item };
    await e.f.session.refresh();
    await e.up();
    expect(e.controller.promptText()).toBe(text);
    e.disconnect();
  });

  it("届く前の指示の行の cc でも、書きかけを脇に置いて指示を直せる", async () => {
    const e = await editing();
    e.controller.closePrompt(e.controller.promptText());
    e.controller.registerWindow("main", {
      focus() {},
      lines: () => [{ kind: "queued", text: "届く前の指示: BOM", id: "queue:q1" }],
      position: () => ({ line: 0, column: 0, topLine: 0 }),
      place() {},
      view: "conversation",
      name: "会話",
      posKey: "c1",
      url: "/conversations/c1",
      scrollCursor() {},
    });
    e.controller.focus("main");
    await e.controller.run("item.edit");
    e.type("BOM 付きと改行コードも確かめて");
    await e.f.session.saveDraft();
    expect({
      label: e.prompt().label,
      text: e.controller.promptText(),
      draft: e.f.data.draft?.text,
    }).toEqual({
      label: "預けた指示を直す (1 / 2 件目)",
      text: "BOM 付きと改行コードも確かめて",
      draft: "書きかけ",
    });
    e.disconnect();
  });

  const showQueueLine = (controller: BufferController, id: string) => {
    controller.registerWindow("main", {
      focus() {},
      lines: () => [{ kind: "queued", text: "届く前の指示", id: `queue:${id}` }],
      position: () => ({ line: 0, column: 0, topLine: 0 }),
      place() {},
      view: "conversation",
      name: "会話",
      posKey: "c1",
      url: "/conversations/c1",
      scrollCursor() {},
    });
    controller.focus("main");
  };

  it("前の指示へ移る保存を待つあいだに書き足すと、移らずに今の指示に留まり、次の ↑ で保存して移る", async () => {
    const e = await editing();
    await e.up();
    e.type("件数を教えて");
    const gate = deferred();
    const editQueue = e.f.api.editQueue;
    e.f.api.editQueue = async (...args) => {
      await gate.promise;
      return editQueue(...args);
    };
    const moving = e.up();
    await Promise.resolve();
    e.type("件数と所要時間を教えて");
    gate.resolve();
    await moving;
    const stayed = { label: e.prompt().label, text: e.controller.promptText() };
    await e.up();
    expect({ stayed, label: e.prompt().label, edits: e.edits }).toEqual({
      stayed: { label: "預けた指示を直す (2 / 2 件目)", text: "件数と所要時間を教えて" },
      label: "預けた指示を直す (1 / 2 件目)",
      edits: [
        ["q2", { text: "件数を教えて", images: [] }],
        ["q2", { text: "件数と所要時間を教えて", images: [] }],
      ],
    });
    e.disconnect();
  });

  it("前の指示へ移る保存を待つあいだに貼った画像は、上がり終わるのを待って今の指示に付け、移らない", async () => {
    const e = await editing();
    await e.up();
    e.type("件数を教えて");
    const saving = deferred();
    const uploading = deferred();
    const editQueue = e.f.api.editQueue;
    e.f.api.editQueue = async (...args) => {
      await saving.promise;
      return editQueue(...args);
    };
    const upload = e.f.api.upload;
    e.f.api.upload = async (...args) => {
      await uploading.promise;
      return upload(...args);
    };
    const moving = e.up();
    await Promise.resolve();
    e.prompt().paste!([new File(["image"], "image.png", { type: "image/png" })]);
    saving.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    uploading.resolve();
    await moving;
    expect({ label: e.prompt().label, images: e.prompt().images }).toEqual({
      label: "預けた指示を直す (2 / 2 件目)",
      images: 1,
    });
    e.disconnect();
  });

  it("↓ で書きかけに戻る読み直しを待つあいだに打った文は、書きかけに入り、直していた指示を変えない", async () => {
    const e = await editing();
    await e.up();
    const gate = deferred();
    const get = e.f.api.get;
    e.f.api.get = async (...args) => {
      await gate.promise;
      return get(...args);
    };
    const moving = e.down();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const during = { label: e.prompt().label, text: e.controller.promptText() };
    e.type(`${e.controller.promptText()}に追記`);
    gate.resolve();
    await moving;
    await e.f.session.saveDraft();
    expect({
      during,
      text: e.controller.promptText(),
      draft: e.f.data.draft?.text,
      edits: e.edits,
    }).toEqual({
      during: { label: "指示", text: "書きかけ" },
      text: "書きかけに追記",
      draft: "書きかけに追記",
      edits: [],
    });
    e.disconnect();
  });

  it("直しているあいだに配信で知った書きかけの置き換わりは、↓ で書きかけに戻ったときに知らせる", async () => {
    const e = await editing();
    await e.up();
    const before = e.controller.snapshot().notice;
    e.f.data.draft = { text: "別のタブの書きかけ", images: [], updatedAt: 50, updatedBy: "other" };
    await e.f.session.refresh();
    const during = e.controller.snapshot().notice;
    await e.down();
    expect({
      during: during === before,
      text: e.controller.promptText(),
      notice: e.controller.snapshot().notice,
    }).toEqual({
      during: true,
      text: "別のタブの書きかけ",
      notice: { message: "別の端末で書いた内容に置き換わりました", kind: "info" },
    });
    e.disconnect();
  });

  it("直した内容を保存できないと、別の指示の行で cc を押しても移らず、保存できれば移る", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    const editQueue = e.f.api.editQueue;
    e.f.api.editQueue = async () => {
      throw new ConversationApiError(500, "internal", "保存できませんでした");
    };
    showQueueLine(e.controller, "q1");
    await e.controller.run("item.edit");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const failed = {
      label: e.prompt().label,
      text: e.controller.promptText(),
      notice: e.controller.snapshot().notice,
    };
    e.f.api.editQueue = editQueue;
    await e.controller.run("item.edit");
    expect({
      failed,
      label: e.prompt().label,
      text: e.controller.promptText(),
      edits: e.edits,
    }).toEqual({
      failed: {
        label: "預けた指示を直す (2 / 2 件目)",
        text: "件数と所要時間を教えて",
        notice: { message: "保存できませんでした", kind: "error" },
      },
      label: "預けた指示を直す (1 / 2 件目)",
      text: "BOM 付きのときも確かめて",
      edits: [["q2", { text: "件数と所要時間を教えて", images: [] }]],
    });
    e.disconnect();
  });

  it.each([
    {
      name: "i で開いた入力欄",
      open: "i",
      expected: { label: "預けた指示を直す (2 / 2 件目)", text: "件数と所要時間を教えて" },
    },
    {
      name: "i で開いて ↑ で別に直し始めた入力欄",
      open: "recall",
      expected: { label: "預けた指示を直す (2 / 2 件目)", text: "所要時間だけ教えて" },
    },
    {
      name: "ストックの指示と一緒に送る入力欄",
      open: "review",
      expected: { label: "指示", text: "書きかけ" },
    },
    { name: "ほかの機能の入力欄", open: "other", expected: { label: "質問", text: "" } },
  ])(
    "Esc で閉じた保存に失敗したとき、すぐに開いた$nameの中身は、書きかけのときだけ直した内容に戻す",
    async ({ open, expected }) => {
      const e = await editing();
      await e.up();
      e.type("件数と所要時間を教えて");
      const gate = deferred();
      e.f.api.editQueue = async () => {
        await gate.promise;
        throw new ConversationApiError(500, "internal", "保存できませんでした");
      };
      e.controller.closePrompt(e.controller.promptText());
      if (open === "review") e.f.session.openReviewPrompt(["s1"]);
      else if (open === "other")
        e.controller.openPrompt({
          label: "質問",
          target: "会話",
          verb: "送る",
          initialText: "",
          submit() {},
          close() {},
        });
      else e.controller.openPrompt(e.controller.options.prompt!()!);
      if (open === "recall") {
        await e.up();
        e.type("所要時間だけ教えて");
      }
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect({
        label: e.prompt().label,
        text: e.controller.promptText(),
        notice: e.controller.snapshot().notice,
      }).toEqual({ ...expected, notice: { message: "保存できませんでした", kind: "error" } });
      e.disconnect();
    },
  );

  it.each([{ start: "↑" }, { start: "cc" }])(
    "置き換わりを知らせずに閉じたあと、$start で直し始めて書きかけに戻っても、前の置き換わりを知らせない",
    async ({ start }) => {
      const e = await editing();
      await e.up();
      e.f.data.draft = {
        text: "別のタブの書きかけ",
        images: [],
        updatedAt: 50,
        updatedBy: "other",
      };
      await e.f.session.refresh();
      e.controller.closePrompt(e.controller.promptText());
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (start === "↑") {
        e.controller.openPrompt(e.controller.options.prompt!()!);
        await e.up();
      } else {
        showQueueLine(e.controller, "q2");
        await e.controller.run("item.edit");
      }
      const before = e.controller.snapshot().notice;
      await e.down();
      expect({
        label: e.prompt().label,
        text: e.controller.promptText(),
        unchanged: e.controller.snapshot().notice === before,
      }).toEqual({ label: "指示", text: "別のタブの書きかけ", unchanged: true });
      e.disconnect();
    },
  );

  it("cc で移る保存を待つあいだにもう一度 cc を押しても、保存を 1 回だけ送る", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    const gate = deferred();
    const editQueue = e.f.api.editQueue;
    e.f.api.editQueue = async (...args) => {
      await gate.promise;
      return editQueue(...args);
    };
    showQueueLine(e.controller, "q1");
    const first = e.controller.run("item.edit");
    const second = e.controller.run("item.edit");
    gate.resolve();
    await Promise.all([first, second]);
    expect({ label: e.prompt().label, edits: e.edits }).toEqual({
      label: "預けた指示を直す (1 / 2 件目)",
      edits: [["q2", { text: "件数と所要時間を教えて", images: [] }]],
    });
    e.disconnect();
  });

  it("直している指示の行で cc を押すと、保存した直した内容のまま直し続ける", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    showQueueLine(e.controller, "q2");
    await e.controller.run("item.edit");
    expect({ label: e.prompt().label, text: e.controller.promptText(), edits: e.edits }).toEqual({
      label: "預けた指示を直す (2 / 2 件目)",
      text: "件数と所要時間を教えて",
      edits: [["q2", { text: "件数と所要時間を教えて", images: [] }]],
    });
    e.disconnect();
  });

  it("cc で移る保存を待つあいだに選んだ指示が届く前の指示から消えると、移らずに今の指示に留まる", async () => {
    const e = await editing();
    await e.up();
    e.type("件数と所要時間を教えて");
    const gate = deferred();
    const editQueue = e.f.api.editQueue;
    e.f.api.editQueue = async (...args) => {
      await gate.promise;
      return editQueue(...args);
    };
    showQueueLine(e.controller, "q1");
    const moving = e.controller.run("item.edit");
    e.f.data.queue = e.f.data.queue.filter((item) => item.id !== "q1");
    await e.f.session.refresh();
    gate.resolve();
    await moving;
    expect({ label: e.prompt().label, text: e.controller.promptText() }).toEqual({
      label: "預けた指示を直す (1 / 1 件目)",
      text: "件数と所要時間を教えて",
    });
    e.disconnect();
  });

  it("取り消しの復帰を待っているあいだは、直している指示の Ctrl+Enter で送らず、復帰を待つように出す", async () => {
    const e = await editing();
    await e.up();
    e.f.api.deleteQueue = async (_id, itemId) => {
      const item = e.f.data.queue.find((value) => value.id === itemId)!;
      e.f.data.queue = e.f.data.queue.filter((value) => value.id !== itemId);
      e.f.data.draft = {
        text: `書きかけ\n\n${item.text}`,
        images: [],
        updatedAt: 5,
        updatedBy: "tab",
      };
    };
    const gate = deferred();
    e.f.api.send = async (_id, body) => {
      e.sends.push(body);
      await gate.promise;
      return { result: "delivered", queueItem: null };
    };
    showQueueLine(e.controller, "q1");
    await e.controller.run("item.delete");
    const undoing = e.controller.run("item.undo");
    await new Promise((resolve) => setTimeout(resolve, 0));
    e.type("件数と所要時間を教えて");
    await e.controller.submitPrompt(e.controller.promptText(), true);
    expect({
      modes: e.sends.map((body) => body.mode),
      edits: e.edits,
      label: e.prompt().label,
      notice: e.controller.snapshot().notice,
    }).toEqual({
      modes: ["send"],
      edits: [],
      label: "預けた指示を直す (2 / 2 件目)",
      notice: {
        message:
          "預けた指示を戻しています。対象の編集や送信は、復帰の結果が出てから行ってください。",
        kind: "error",
      },
    });
    gate.resolve();
    await undoing;
    e.disconnect();
  });

  it("相談をまとめて預けた指示を直すと、相談の範囲を全文の位置に合わせて保存する", async () => {
    const e = await editing();
    const head =
      "ストックした指示が 1 件あります。順に対応してください。\n\n1. この会話の発言から\n> 引用した行\n指摘の本文\n\n";
    const consultation = "タイムラインのタスク t1「書き出し」について: 文字コードを確かめて";
    const bodyFrom = consultation.indexOf("文字コード");
    const text = head + consultation;
    e.f.data.queue[1] = {
      ...queued("q2", text, 2),
      timeline_anchors: [
        { task_id: "t1", from: head.length, bodyFrom: head.length + bodyFrom, to: text.length },
      ],
      deliveryContext: {
        stockIds: ["s1"],
        original: {
          text: consultation,
          images: [],
          timeline_anchors: [{ task_id: "t1", from: 0, bodyFrom, to: consultation.length }],
        },
        originalRanges: [{ from: head.length, to: text.length }],
      },
    };
    await e.f.session.refresh();
    await e.up();
    const shown = e.controller.promptText();
    e.type(`${consultation}と改行も`);
    await e.controller.submitPrompt(e.controller.promptText());
    expect({ shown, edits: e.edits }).toEqual({
      shown: consultation,
      edits: [
        [
          "q2",
          {
            text: `${text}と改行も`,
            images: [],
            timeline_anchors: [
              {
                task_id: "t1",
                from: head.length,
                bodyFrom: head.length + bodyFrom,
                to: text.length + 4,
              },
            ],
          },
        ],
      ],
    });
    e.disconnect();
  });

  it("本文を空にしても画像が残っていれば、画像だけの指示として保存する", async () => {
    const e = await editing();
    e.f.data.queue[1].images = ["img"];
    await e.f.session.refresh();
    await e.up();
    e.type("");
    await e.controller.submitPrompt("");
    expect({ edits: e.edits, notice: e.controller.snapshot().notice }).toEqual({
      edits: [["q2", { text: "", images: ["img"] }]],
      notice: null,
    });
    e.disconnect();
  });

  it("画像の段で画像を選んでいるあいだに書きかけへ移ると、画像の選択を外して本文に戻る", async () => {
    const e = await editing();
    e.f.data.queue[1].images = ["img-q"];
    await e.f.session.refresh();
    await e.up();
    await e.controller.run("win.down");
    const selected = {
      image: e.controller.snapshot().promptImage,
      mode: e.controller.snapshot().mode,
    };
    await e.down();
    expect({
      selected,
      image: e.controller.snapshot().promptImage,
      mode: e.controller.snapshot().mode,
      label: e.prompt().label,
    }).toEqual({
      selected: { image: "img-q", mode: "IMAGE" },
      image: null,
      mode: "NORMAL",
      label: "指示",
    });
    e.disconnect();
  });

  describe("直している指示が列から消えたとき", () => {
    const original = "終わったらテストの件数を教えて";
    const edited = "件数と所要時間を教えて";
    const cancelled = "この指示は取り消されました。直した内容を書きかけに戻しました";
    const delivered = "この指示はもう届いていました。直した内容を書きかけの後ろに足しました";
    const image = () => new File(["image"], "image.png", { type: "image/png" });
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    async function editingSecond({ pasteImage = false } = {}) {
      const e = await editing();
      await e.up();
      if (!pasteImage) e.type(edited);
      const notices: string[] = [];
      const notify = e.controller.notify;
      e.controller.notify = (message, kind) => {
        notices.push(message);
        notify(message, kind);
      };
      const holdUpload = () => {
        const gate = deferred();
        const upload = e.f.api.upload;
        e.f.api.upload = async (...args) => {
          await gate.promise;
          return upload(...args);
        };
        return gate;
      };
      const paste = () => e.prompt().paste!([image()]);
      const removeSecond = () => {
        e.f.data.queue = e.f.data.queue.filter((item) => item.id !== "q2");
      };
      const cancelElsewhere = () => {
        removeSecond();
        e.f.data.draft = {
          text: `書きかけ\n\n${original}`,
          images: [],
          updatedAt: 50,
          updatedBy: "other",
        };
      };
      const deliver = () => {
        e.f.data.queue = [];
        e.f.session.receiveEvent({
          seq: 2,
          createdAt: 2,
          type: "user_message",
          payload: {
            text: `BOM 付きのときも確かめて\n\n${original}`,
            images: [],
            origin: "developer",
            queued_ids: ["q1", "q2"],
          },
        });
      };
      const savedDraft = async () => {
        await e.f.session.saveDraft();
        return { text: e.f.data.draft?.text, images: e.f.data.draft?.images };
      };
      const judged = () => notices.filter((message) => [cancelled, delivered].includes(message));
      return {
        ...e,
        notices,
        holdUpload,
        paste,
        removeSecond,
        cancelElsewhere,
        deliver,
        savedDraft,
        judged,
      };
    }

    it("別のタブが取り消し、配信で列が届くと、書きかけの元の本文を直した内容に置き換える", async () => {
      const e = await editingSecond();
      e.cancelElsewhere();
      await e.f.session.refresh();
      expect({
        label: e.prompt().label,
        text: e.controller.promptText(),
        notice: e.controller.snapshot().notice,
      }).toEqual({
        label: "指示",
        text: `書きかけ\n\n${edited}`,
        notice: { message: cancelled, kind: "info" },
      });
      e.disconnect();
    });

    it.each([
      { name: "画像のアップロード中に、別のタブが取り消す", close: false },
      { name: "入力欄を閉じたあと、画像のアップロード中に別のタブが取り消す", close: true },
    ])("$name と、画像が上がってから 1 回だけ判定し、画像も書きかけに入る", async ({ close }) => {
      const e = await editingSecond({ pasteImage: true });
      const uploading = e.holdUpload();
      e.paste();
      if (close) e.controller.closePrompt(e.controller.promptText());
      e.cancelElsewhere();
      await e.f.session.refresh();
      const judgedBeforeUpload = e.judged().length;
      uploading.resolve();
      await tick();
      await tick();
      if (close) e.controller.openPrompt(e.controller.options.prompt!()!);
      expect({
        judgedBeforeUpload,
        judged: e.judged(),
        prompt: { label: e.prompt().label, text: e.controller.promptText() },
        draft: await e.savedDraft(),
      }).toEqual({
        judgedBeforeUpload: 0,
        judged: [cancelled],
        prompt: { label: "指示", text: `書きかけ\n\n${original}` },
        draft: { text: `書きかけ\n\n${original}`, images: ["img"] },
      });
      e.disconnect();
    });

    it("保存の応答を待つあいだに配信の列から消えると、保存の応答 (404) のあとに 1 回だけ判定する", async () => {
      const e = await editingSecond();
      const saving = deferred();
      const editQueue = e.f.api.editQueue;
      e.f.api.editQueue = async (...args) => {
        await saving.promise;
        return editQueue(...args);
      };
      const submitting = e.controller.submitPrompt(e.controller.promptText());
      e.cancelElsewhere();
      await e.f.session.refresh();
      const during = { label: e.prompt().label, text: e.controller.promptText() };
      saving.resolve();
      await submitting;
      expect({
        during,
        judged: e.judged(),
        prompt: { label: e.prompt().label, text: e.controller.promptText() },
      }).toEqual({
        during: { label: "預けた指示を直す (2 / 2 件目)", text: edited },
        judged: [cancelled],
        prompt: { label: "指示", text: `書きかけ\n\n${edited}` },
      });
      e.disconnect();
    });

    it.each([
      {
        name: "直してから dd を押し、配信の読み直しが届く前に u を押す",
        edit: true,
        expected: {
          sent: [],
          notice: {
            message: "戻した指示を書きかけの中で確認できません。書きかけはそのまま残しました。",
            kind: "error",
          },
          text: `書きかけ\n\n${edited}`,
        },
      },
      {
        name: "内容を変えずに dd を押し、読み直しが届く前に u を押す",
        edit: false,
        expected: { sent: [original], notice: undefined, text: "書きかけ" },
      },
    ])("$name と、u は判定を終えた書きかけに対して働く", async ({ edit, expected }) => {
      const e = await editing();
      await e.up();
      if (edit) e.type(edited);
      e.f.api.deleteQueue = async (_id, itemId) => {
        e.f.data.queue = e.f.data.queue.filter((value) => value.id !== itemId);
        e.f.data.draft = {
          text: `書きかけ\n\n${original}`,
          images: [],
          updatedAt: 50,
          updatedBy: "tab",
        };
      };
      showQueueLine(e.controller, "q2");
      await e.controller.run("item.delete");
      await e.controller.run("item.undo");
      await e.f.session.refresh();
      expect({
        sent: e.sends.map((body) => body.text),
        notice: edit ? e.controller.snapshot().notice : undefined,
        text: e.controller.promptText(),
      }).toEqual(expected);
      e.disconnect();
    });

    it("画像のアップロード中に dd を押し、上がる前に u を押すと、dd は画像が上がってから取り消し、画像は書きかけに 1 回だけ入る", async () => {
      const e = await editingSecond({ pasteImage: true });
      const uploading = e.holdUpload();
      e.paste();
      const deleted: string[][] = [];
      e.f.api.deleteQueue = async (_id, itemId) => {
        deleted.push([...(e.f.data.queue.find((value) => value.id === itemId)?.images ?? [])]);
        e.f.data.queue = e.f.data.queue.filter((value) => value.id !== itemId);
        e.f.data.draft = {
          text: `書きかけ\n\n${original}`,
          images: [],
          updatedAt: 50,
          updatedBy: "tab",
        };
      };
      showQueueLine(e.controller, "q2");
      const deleting = e.controller.run("item.delete");
      await tick();
      await e.controller.run("item.undo");
      const deletedBeforeUpload = deleted.length;
      uploading.resolve();
      await deleting;
      expect({
        deletedBeforeUpload,
        deleted: deleted.length,
        sent: e.sends,
        draft: await e.savedDraft(),
      }).toEqual({
        deletedBeforeUpload: 0,
        deleted: 1,
        sent: [],
        draft: { text: `書きかけ\n\n${original}`, images: ["img"] },
      });
      e.disconnect();
    });

    it.each([
      {
        name: "dd も 404 (指示はもう届いていた)",
        failure: new ConversationApiError(404, "not_found", "預かった指示が見つかりません"),
        vanish: "deliver" as const,
        expected: { text: `書きかけ\n\n${edited}`, judged: [delivered] },
      },
      {
        name: "dd は失敗し、読み直した列に指示が無い (別のタブが先に取り消していた)",
        failure: new ConversationApiError(500, "internal", "取り消せませんでした"),
        vanish: "cancel" as const,
        expected: { text: `書きかけ\n\n${edited}`, judged: [cancelled] },
      },
    ])(
      "dd の応答を待つあいだに Esc で閉じ、保存が 404、$name とき、直した内容を書きかけに移す",
      async ({ failure, vanish, expected }) => {
        const e = await editingSecond();
        const answering = deferred();
        e.f.api.deleteQueue = async () => {
          await answering.promise;
          throw failure;
        };
        showQueueLine(e.controller, "q2");
        const deleting = e.controller.run("item.delete");
        await tick();
        if (vanish === "deliver") e.deliver();
        else e.cancelElsewhere();
        e.controller.closePrompt(e.controller.promptText());
        await tick();
        answering.resolve();
        await deleting;
        e.controller.openPrompt(e.controller.options.prompt!()!);
        expect({
          text: e.controller.promptText(),
          judged: e.judged(),
          notice: e.controller.snapshot().notice?.message,
          arrived: e.notices.filter((message) => message === "すでに届きました"),
        }).toEqual({ ...expected, notice: expected.judged[0], arrived: [] });
        e.disconnect();
      },
    );

    it("閉じたあとの保存が 404 で列の読み直しに失敗しても、あとで届いた列で判定する", async () => {
      const e = await editingSecond();
      e.cancelElsewhere();
      const get = e.f.api.get;
      e.f.api.get = async () => {
        e.f.api.get = get;
        throw new ConversationApiError(500, "internal", "会話を読み込めませんでした");
      };
      e.controller.closePrompt(e.controller.promptText());
      await tick();
      await e.f.session.refresh();
      e.controller.openPrompt(e.controller.options.prompt!()!);
      expect({ text: e.controller.promptText(), judged: e.judged() }).toEqual({
        text: `書きかけ\n\n${edited}`,
        judged: [cancelled],
      });
      e.disconnect();
    });

    it("閉じたあとの保存が通ってから dd が 404 になると、直している指示ではないので「すでに届きました」を出す", async () => {
      const e = await editingSecond();
      const saving = deferred();
      const editQueue = e.f.api.editQueue;
      e.f.api.editQueue = async (...args) => {
        await saving.promise;
        return editQueue(...args);
      };
      e.controller.closePrompt(e.controller.promptText());
      e.f.api.deleteQueue = async () => {
        e.deliver();
        throw new ConversationApiError(404, "not_found", "預かった指示が見つかりません");
      };
      showQueueLine(e.controller, "q2");
      const deleting = e.controller.run("item.delete");
      await tick();
      saving.resolve();
      await deleting;
      expect({ judged: e.judged(), notice: e.controller.snapshot().notice }).toEqual({
        judged: [],
        notice: { message: "すでに届きました", kind: "info" },
      });
      e.disconnect();
    });

    it("dd が失敗し、指示が列に残ると、直している指示のまま留まり、失敗の理由を出す", async () => {
      const e = await editingSecond();
      e.f.api.deleteQueue = async () => {
        throw new ConversationApiError(500, "internal", "取り消せませんでした");
      };
      showQueueLine(e.controller, "q2");
      await e.controller.run("item.delete");
      expect({
        label: e.prompt().label,
        text: e.controller.promptText(),
        notice: e.controller.snapshot().notice,
        draft: await e.savedDraft(),
      }).toEqual({
        label: "預けた指示を直す (2 / 2 件目)",
        text: edited,
        notice: { message: "取り消せませんでした", kind: "error" },
        draft: { text: "書きかけ", images: [] },
      });
      e.disconnect();
    });

    it.each([
      {
        name: "応答を待つあいだに書き足して、そのまま届く",
        addition: "。メモリも",
        expected: {
          prompt: { label: "指示", text: `書きかけ\n\n${edited}。メモリも` },
          judged: [delivered],
        },
      },
      {
        name: "そのあと何も変えずに届く",
        addition: "",
        expected: { prompt: null, judged: [] },
      },
    ])("Ctrl+Enter で送り、$name", async ({ addition, expected }) => {
      const e = await editingSecond();
      const sending = deferred();
      e.f.api.send = async (_id, body) => {
        e.sends.push(body);
        await sending.promise;
        e.f.data.queue = [];
        return { result: "delivered", queueItem: null };
      };
      const submitting = e.controller.submitPrompt(e.controller.promptText(), true);
      await tick();
      if (addition) e.type(`${edited}${addition}`);
      sending.resolve();
      await submitting;
      await e.f.session.refresh();
      const prompt = e.controller.snapshot().prompt;
      expect({
        prompt: prompt && { label: prompt.label, text: e.controller.promptText() },
        judged: e.judged(),
        draft: addition ? undefined : await e.savedDraft(),
      }).toEqual({
        ...expected,
        draft: addition ? undefined : { text: "書きかけ", images: [] },
      });
      e.disconnect();
    });

    const holdSave = (e: Awaited<ReturnType<typeof editing>>) => {
      const saving = deferred();
      const editQueue = e.f.api.editQueue;
      e.f.api.editQueue = async (...args) => {
        await saving.promise;
        return editQueue(...args);
      };
      return saving;
    };

    it("閉じたあとの保存を待つあいだに ↑ で同じ指示を開き直すと、直した内容を引き継ぎ、書き足した内容で保存する", async () => {
      const e = await editingSecond();
      const saving = holdSave(e);
      e.controller.closePrompt(e.controller.promptText());
      e.controller.openPrompt(e.controller.options.prompt!()!);
      await e.up();
      const reopened = e.controller.promptText();
      saving.resolve();
      await tick();
      e.type(`${edited}。`);
      await e.controller.submitPrompt(e.controller.promptText());
      expect({
        reopened,
        queued: e.f.data.queue.find((item) => item.id === "q2")?.text,
      }).toEqual({ reopened: edited, queued: `${edited}。` });
      e.disconnect();
    });

    it("閉じたあとの保存を待つあいだに開き直し、別のタブが取り消して保存が 404 になると、1 回だけ判定する", async () => {
      const e = await editingSecond();
      const saving = holdSave(e);
      e.controller.closePrompt(e.controller.promptText());
      e.controller.openPrompt(e.controller.options.prompt!()!);
      await e.up();
      e.type(`${edited}。`);
      e.cancelElsewhere();
      await e.f.session.refresh();
      saving.resolve();
      await tick();
      await tick();
      expect({
        judged: e.judged(),
        prompt: { label: e.prompt().label, text: e.controller.promptText() },
      }).toEqual({
        judged: [cancelled],
        prompt: { label: "指示", text: `書きかけ\n\n${edited}。` },
      });
      e.disconnect();
    });

    it("開き直して書き足し、もう一度閉じたあと、1 回目の保存だけが通ってから取り消されると、書き足した内容で 1 回だけ判定する", async () => {
      const e = await editingSecond();
      const gates = [deferred(), deferred()];
      const editQueue = e.f.api.editQueue;
      let calls = 0;
      e.f.api.editQueue = async (...args) => {
        await gates[calls++].promise;
        return editQueue(...args);
      };
      e.controller.closePrompt(e.controller.promptText());
      e.controller.openPrompt(e.controller.options.prompt!()!);
      await e.up();
      e.type(`${edited}。`);
      e.controller.closePrompt(e.controller.promptText());
      await tick();
      gates[0].resolve();
      await tick();
      e.removeSecond();
      e.f.data.draft = {
        text: `書きかけ\n\n${edited}`,
        images: [],
        updatedAt: 50,
        updatedBy: "other",
      };
      await e.f.session.refresh();
      gates[1].resolve();
      await tick();
      await tick();
      e.controller.openPrompt(e.controller.options.prompt!()!);
      expect({ judged: e.judged(), text: e.controller.promptText() }).toEqual({
        judged: [cancelled],
        text: `書きかけ\n\n${edited}。`,
      });
      e.disconnect();
    });

    it("閉じたあとの保存を待つあいだに ↑ ↑ で同じ指示へ移ると、直した内容を引き継ぐ", async () => {
      const e = await editing();
      await e.up();
      await e.up();
      e.type("BOM 付きと CRLF のときも確かめて");
      const saving = holdSave(e);
      e.controller.closePrompt(e.controller.promptText());
      e.controller.openPrompt(e.controller.options.prompt!()!);
      await e.up();
      await e.up();
      expect({ label: e.prompt().label, text: e.controller.promptText() }).toEqual({
        label: "預けた指示を直す (1 / 2 件目)",
        text: "BOM 付きと CRLF のときも確かめて",
      });
      saving.resolve();
      await tick();
      e.disconnect();
    });

    it("閉じたあとの保存を待つあいだに別のタブが取り消し、保存が 404 以外で失敗すると、1 回だけ判定して書きかけを出す", async () => {
      const e = await editingSecond();
      const saving = deferred();
      e.f.api.editQueue = async () => {
        await saving.promise;
        throw new ConversationApiError(500, "internal", "保存できませんでした");
      };
      e.controller.closePrompt(e.controller.promptText());
      e.cancelElsewhere();
      await e.f.session.refresh();
      saving.resolve();
      await tick();
      await tick();
      await e.f.session.refresh();
      expect({
        judged: e.judged(),
        prompt: { label: e.prompt().label, text: e.controller.promptText() },
        draft: await e.savedDraft(),
      }).toEqual({
        judged: [cancelled],
        prompt: { label: "指示", text: `書きかけ\n\n${edited}` },
        draft: { text: `書きかけ\n\n${edited}`, images: [] },
      });
      e.disconnect();
    });

    it("dd の応答を待つあいだに貼った画像が上がらず、そのあいだに u を 2 回押すと、元の指示を 1 回だけ預け直す", async () => {
      const e = await editingSecond({ pasteImage: true });
      const answering = deferred();
      e.f.api.deleteQueue = async (_id, itemId) => {
        await answering.promise;
        e.f.data.queue = e.f.data.queue.filter((value) => value.id !== itemId);
        e.f.data.draft = {
          text: `書きかけ\n\n${original}`,
          images: [],
          updatedAt: 50,
          updatedBy: "tab",
        };
      };
      showQueueLine(e.controller, "q2");
      const deleting = e.controller.run("item.delete");
      await tick();
      const uploading = deferred();
      e.f.api.upload = async () => {
        await uploading.promise;
        throw new Error("画像を上げられませんでした");
      };
      e.paste();
      answering.resolve();
      await deleting;
      const undoing = [e.controller.run("item.undo"), e.controller.run("item.undo")];
      uploading.resolve();
      await Promise.all(undoing);
      expect(e.sends.map((body) => body.text)).toEqual([original]);
      e.disconnect();
    });

    it.each([
      { name: "画像を貼り、上がる前に u を押す", work: "upload" as const },
      { name: "Enter で直し、保存の応答の前に u を押す", work: "save" as const },
    ])(
      "dd の応答を待つあいだに$name と、u は判定を終えた書きかけに対して働き、預け直さない",
      async ({ work }) => {
        const e = await editingSecond();
        const answering = deferred();
        e.f.api.deleteQueue = async (_id, itemId) => {
          await answering.promise;
          e.f.data.queue = e.f.data.queue.filter((value) => value.id !== itemId);
          e.f.data.draft = {
            text: `書きかけ\n\n${original}`,
            images: [],
            updatedAt: 50,
            updatedBy: "tab",
          };
        };
        showQueueLine(e.controller, "q2");
        const deleting = e.controller.run("item.delete");
        await tick();
        const gate = work === "upload" ? e.holdUpload() : holdSave(e);
        let saving: Promise<boolean> | undefined;
        if (work === "upload") e.paste();
        else saving = e.controller.submitPrompt(e.controller.promptText());
        answering.resolve();
        await deleting;
        const undoing = e.controller.run("item.undo");
        gate.resolve();
        await saving;
        await undoing;
        expect({
          sent: e.sends,
          judged: e.judged(),
          notice: e.controller.snapshot().notice,
          draft: await e.savedDraft(),
        }).toEqual({
          sent: [],
          judged: [cancelled],
          notice: {
            message: "戻した指示を書きかけの中で確認できません。書きかけはそのまま残しました。",
            kind: "error",
          },
          draft: { text: `書きかけ\n\n${edited}`, images: work === "upload" ? ["img"] : [] },
        });
        e.disconnect();
      },
    );
  });
});

describe("サブエージェントの記録", () => {
  const subText = (seq: number): Event => ({
    seq,
    createdAt: seq,
    type: "assistant_text",
    payload: { text: "サブの発言", parent_tool_use_id: "agent" },
  });
  const sub = (event: Event, parent = "agent"): Event =>
    ({
      ...event,
      payload: { ...event.payload, parent_tool_use_id: parent },
    }) as Event;
  const started = (seq: number): Event => ({
    seq,
    createdAt: seq,
    type: "subagent_started",
    payload: {
      task_id: "t1",
      run_id: null,
      agent_tool_use_id: "agent",
      tool_use_id: "agent",
      background: true,
      description: "調べる",
      subagent_type: null,
      prompt: "調べて",
      prompt_truncated: false,
    },
  });
  it("（US-082）サブエージェントの発言・ツールの実行・結果・差分と始まりは会話の本文に並ばず、ツールの実行のまとまりの件数にも数えない", async () => {
    const f = await resultFixture([
      instruction(1, "調べて"),
      toolUse(2, "agent", "Agent", { description: "調べる", prompt: "調べて" }),
      started(3),
      subText(4),
      sub(toolUse(5, "read", "Read", { file_path: "/project/a.ts" })),
      sub(toolResult(6, "read", "a")),
      {
        seq: 7,
        createdAt: 7,
        type: "diff",
        payload: {
          tool_use_id: "read",
          path: "a.ts",
          change: "edit",
          hunks: [{ old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines: ["-a", "+b"] }],
          truncated: false,
        },
      },
      toolResult(8, "agent", "受け付けました"),
    ]);
    await openGroups(f);
    expect(f.shown()).toEqual([
      "あなた",
      "調べて",
      "AI",
      "▾ ツールの実行を隠す (1 件)",
      "● Agent(調べる)",
      "  ▸ 結果を表示 (1 行)",
    ]);
  });
  it("（US-082）起動したツールの行で Enter を押すと、そのサブエージェントの表示を開き、記録の無い起動の行ではお知らせを出す", async () => {
    const f = await resultFixture([
      instruction(1, "調べて"),
      toolUse(2, "agent", "Agent", { description: "調べる" }),
      started(3),
      toolUse(4, "denied", "Agent", { description: "許可されない" }),
    ]);
    const opened: string[] = [];
    f.session.openSubagent = (id) => opened.push(id);
    const notices: string[] = [];
    f.session.controller.subscribe(() => {
      const notice = f.session.controller.snapshot().notice;
      if (notice && !notices.includes(notice.message)) notices.push(notice.message);
    });
    await openGroups(f);
    const launchLine = (text: string) => f.lines().find((line) => line.text === text)!;
    await launchLine("● Agent(調べる)").open!();
    await launchLine("● Agent(許可されない)").open!();
    expect({ opened, notices }).toEqual({
      opened: ["agent"],
      notices: ["このツールの実行では、サブエージェントが始まっていません"],
    });
  });
  it("（US-082）サブエージェントが編集した差分へ移ると、会話の本文ではそれを起動したツールの行に置き、そのサブエージェントの表示をその差分の記録で開く", async () => {
    const f = await resultFixture([
      instruction(1, "直して"),
      toolUse(2, "agent", "Agent", { description: "直す" }),
      started(3),
      sub(toolUse(4, "edit", "Edit", { file_path: "/project/a.ts" })),
      {
        seq: 5,
        createdAt: 5,
        type: "diff",
        payload: {
          tool_use_id: "edit",
          path: "a.ts",
          change: "edit",
          hunks: [{ old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines: ["-a", "+b"] }],
          truncated: false,
          parent_tool_use_id: "agent",
        },
      },
    ]);
    const opened: unknown[] = [];
    f.session.openSubagent = (id, record) => opened.push({ id, record });
    const target = f.session.openRecord(5, 1);
    expect({
      target,
      opened,
      shown: f.shown(),
    }).toEqual({
      target: { seq: 2 },
      opened: [{ id: "agent", record: { seq: 5, seqLine: 1 } }],
      shown: ["あなた", "直して", "AI", "▾ ツールの実行を隠す (1 件)", "● Agent(直す)"],
    });
  });
  it("サブエージェントの中で起動したサブエージェントの記録へ移ると、親をたどって会話の本文に並ぶ起動の行に置く", async () => {
    const f = await resultFixture([
      instruction(1, "調べて"),
      toolUse(2, "agent", "Agent", { description: "外側" }),
      started(3),
      sub(toolUse(4, "inner", "Agent", { description: "内側" })),
      sub(subText(5), "inner"),
    ]);
    const opened: unknown[] = [];
    f.session.openSubagent = (id, record) => opened.push({ id, record });
    expect({ target: f.session.openRecord(5), opened }).toEqual({
      target: { seq: 2 },
      opened: [{ id: "inner", record: { seq: 5 } }],
    });
  });
  it("会話の AI が書いている途中にサブエージェントの発言が届いても、書きかけの表示は消えない", async () => {
    const f = await resultFixture([instruction(1, "調べて")]);
    f.session.delta("書きかけ");
    f.session.receiveEvent(subText(2));
    expect(f.shown().at(-1)).toBe("書きかけ");
    f.session.receiveEvent(event(3));
    expect(f.shown().slice(2)).toEqual(["AI", "発言3"]);
  });
});

describe("結果が画面に見える操作", () => {
  it("タイムラインの続きを依頼すると、続きの指示を送り、メッセージは出さない", async () => {
    const f = fixture();
    await f.session.load();
    const sent: string[] = [];
    f.api.send = async (_id, body) => {
      sent.push(body.text);
      return { result: "delivered", queueItem: null };
    };
    await f.session.continueTimeline("会計");
    expect({ sent, notice: f.controller.snapshot().notice }).toEqual({
      sent: ["タイムラインのタスクツリー「会計」の作業を続けてください。"],
      notice: null,
    });
  });

  it("会話の AI を止めると、止める要求を送り、メッセージは出さない", async () => {
    const f = fixture();
    await f.session.load();
    const stopped: string[] = [];
    f.api.stop = async (id) => {
      stopped.push(id);
    };
    const stop = f.session.registerStop();
    await f.controller.run("agent.stop", { view: "conversation", window: "main", line: 0 });
    stop();
    expect({ stopped, notice: f.controller.snapshot().notice }).toEqual({
      stopped: ["c1"],
      notice: null,
    });
  });
});

it("古い表示の送信が競合すると送り先を読み直し、書きかけと添付を保つ", async () => {
  const f = fixture();
  f.data.conversation.providerRevision = 0;
  f.data.draft = { text: "確認してから送る", images: ["添付"], updatedAt: 1, updatedBy: "tab" };
  await f.session.load();
  let submissions = 0;
  f.api.send = async (_id, input) => {
    submissions++;
    expect(input).toMatchObject({
      expectedProviderRevision: 0,
      text: "確認してから送る",
      images: ["添付"],
    });
    f.data.conversation.provider = "codex";
    f.data.conversation.providerRevision = 2;
    f.data.draft = null;
    throw new ConversationApiError(
      409,
      "conflict",
      "プロバイダーが変更されました。送り先を確認して、もう一度送ってください。",
    );
  };

  const disconnect = f.session.connect();
  const draft = f.controller.options.prompt!()!;
  await expect(draft.submit!(draft.initialText!)).rejects.toThrow(/プロバイダーが変更されました/);
  disconnect();

  expect(submissions).toBe(1);
  expect(f.session.snapshot().data?.conversation).toMatchObject({
    provider: "codex",
    providerRevision: 2,
  });
  expect(f.session.store.draft.content()).toMatchObject({
    text: "確認してから送る",
    images: ["添付"],
  });
});

it("最新の区切りより古い取得を捨て、同じ変更番号の取得は開始順で反映する", async () => {
  const f = fixture();
  await f.session.load();
  const pending = [deferred(), deferred(), deferred()];
  const replies: Snapshot[] = [
    f.data,
    {
      ...f.data,
      conversation: {
        ...f.data.conversation,
        provider: "codex",
        providerRevision: 2,
        providerSwitchBlocked: null,
      },
    },
    {
      ...f.data,
      conversation: {
        ...f.data.conversation,
        provider: "codex",
        providerRevision: 2,
        providerSwitchBlocked: "作業中",
      },
    },
  ];
  let request = 0;
  f.api.get = async () => {
    const index = request++;
    await pending[index]!.promise;
    return replies[index]!;
  };

  const old = f.session.refresh();
  f.session.receiveEvent({
    type: "provider_changed",
    payload: { from: "claude", to: "codex" },
    seq: 2,
    createdAt: 2,
  });
  const first = f.session.refresh();
  const latest = f.session.refresh();
  pending[2]!.resolve();
  await latest;
  pending[1]!.resolve();
  pending[0]!.resolve();
  await Promise.all([old, first]);
  expect(f.session.snapshot().data?.conversation).toMatchObject({
    provider: "codex",
    providerRevision: 2,
    providerSwitchBlocked: "作業中",
  });
});

it.each(["回答欄", "回答確認", "別操作の確認"] as const)(
  "プロバイダー変更を受けたときの%s",
  async (mode) => {
    const { f, controller, disconnect } = await answeringFixture([firstQuestion, anotherQuestion]);
    f.data.pendingAnswers = {
      questionSeq: 2,
      answers: { "0": { choices: ["方式A"], text: null } },
    };
    await f.session.refresh();
    try {
      if (mode === "回答欄") await controller.run("conversation.answer.0", answerContext);
      else await controller.run("conversation.answers.send", answerContext);
      if (mode === "別操作の確認")
        controller.confirm("別の操作を続けますか?", answerContext, () => {});
      f.session.receiveEvent({
        seq: 3,
        createdAt: 3,
        type: "provider_changed",
        payload: { from: "claude", to: "codex" },
      });
      expect(controller.snapshot().prompt).toBeNull();
      expect(controller.snapshot().confirmation?.text ?? null).toBe(
        mode === "別操作の確認" ? "別の操作を続けますか?" : null,
      );
    } finally {
      disconnect();
    }
  },
);

it.each(["先に切り替わる", "受け付けた指示を再送する", "切り替え後の指示"] as const)(
  "取り消しの案内と u の対象は現在の送り先で受け付けた指示に限る（%s）",
  async (order) => {
    const f = fixture();
    f.data.conversation.providerRevision = 0;
    await f.session.load();
    const disconnect = f.session.connect();
    const sent = deferred();
    const boundarySeq = order === "切り替え後の指示" ? 2 : 3;
    const change = async () => {
      f.data.conversation = {
        ...f.data.conversation,
        provider: "codex",
        providerRevision: boundarySeq,
      };
      f.session.receiveEvent({
        type: "provider_changed",
        seq: boundarySeq,
        createdAt: boundarySeq,
        payload: { from: "claude", to: "codex" },
      });
      await f.session.refresh();
    };
    const recorded = (seq: number, id: string) =>
      f.session.receiveEvent({
        type: "user_message",
        seq,
        createdAt: seq,
        payload: {
          origin: "developer",
          text: "確認して",
          images: [],
          client_ids: [id],
          retract: {
            sdk_uuid: "sent",
            resume_at: null,
            first: false,
            before: { run_state: "idle", stop_reason: null, resets_at: null },
          },
        },
      });
    const attempts: string[] = [];
    const undone: string[] = [];
    f.api.retract = async (_id, clientId) => {
      undone.push(clientId);
      return { draft: null };
    };
    f.api.send = async (_id, input) => {
      const clientId = input.clientMessageId;
      attempts.push(clientId);
      if (attempts.length === 1) {
        recorded(order === "切り替え後の指示" ? 3 : 2, clientId);
        if (order === "受け付けた指示を再送する") throw new TypeError("Failed to fetch");
        await sent.promise;
      }
      return { result: "delivered", queueItem: null };
    };
    const submit = () => f.controller.options.prompt!()!.submit!("確認して");
    try {
      if (order === "切り替え後の指示") await change();
      const first = submit();
      if (order === "受け付けた指示を再送する")
        await expect(first).rejects.toThrow("Failed to fetch");
      if (order !== "切り替え後の指示") await change();
      sent.resolve();
      if (order === "受け付けた指示を再送する") {
        await submit();
        expect(attempts).toEqual([attempts[0], attempts[0]]);
      } else await first;
      const available = order === "切り替え後の指示";
      expect(f.controller.snapshot().notice?.message).toBe(
        available ? "送りました。u で取り消せます" : undefined,
      );
      await f.controller.run("item.undo", answerContext);
      expect(undone).toEqual(available ? [attempts[0]] : []);
    } finally {
      disconnect();
    }
  },
);

it.each([
  { source: "古い表示の409", eventFirst: false },
  { source: "受付前の通信切れ", eventFirst: false },
  { source: "古い表示の409", eventFirst: true },
  { source: "切り替え後の新規送信", eventFirst: false },
])(
  "切り替え後に受け付けた発言を取り消せる: $source / WSが先 $eventFirst",
  async ({ source, eventFirst }) => {
    const f = fixture();
    f.data.conversation.providerRevision = 0;
    await f.session.load();
    const disconnect = f.session.connect();
    const attempts: { id: string; revision?: number }[] = [];
    const undone: string[] = [];
    const change = () => {
      f.data.conversation = {
        ...f.data.conversation,
        provider: "codex",
        providerRevision: 2,
        lastSeq: 2,
      };
      f.session.receiveEvent({
        type: "provider_changed",
        seq: 2,
        createdAt: 2,
        payload: { from: "claude", to: "codex" },
      });
    };
    const record = (id: string) =>
      f.session.receiveEvent({
        type: "user_message",
        seq: 3,
        createdAt: 3,
        payload: {
          origin: "developer",
          text: "確認して",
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
    f.api.retract = async (_id, clientId) => {
      undone.push(clientId);
      return { draft: null };
    };
    f.api.send = async (_id, input) => {
      attempts.push({ id: input.clientMessageId, revision: input.expectedProviderRevision });
      if (attempts.length === 1 && source === "古い表示の409") {
        change();
        throw new ConversationApiError(409, "conflict", staleProviderMessage);
      }
      if (attempts.length === 1 && source === "受付前の通信切れ")
        throw new TypeError("Failed to fetch");
      if (eventFirst) record(input.clientMessageId);
      return { result: "delivered", queueItem: null, deliveredSeq: 3 };
    };
    const submit = () => f.controller.options.prompt!()!.submit!("確認して");
    try {
      if (source === "古い表示の409") await expect(submit()).rejects.toThrow(staleProviderMessage);
      else {
        if (source === "受付前の通信切れ")
          await expect(submit()).rejects.toThrow("Failed to fetch");
        change();
        await f.session.refresh();
      }
      await submit();
      const id = attempts.at(-1)!.id;
      expect(attempts).toEqual(
        source === "切り替え後の新規送信"
          ? [{ id, revision: 2 }]
          : [
              { id, revision: 0 },
              { id, revision: 2 },
            ],
      );
      if (!eventFirst) record(id);
      const notice = f.controller.snapshot().notice?.message;
      await f.controller.run("item.undo", answerContext);
      expect({ notice, undone }).toEqual({ notice: "送りました。u で取り消せます", undone: [id] });
    } finally {
      disconnect();
    }
  },
);

it.each(["AIの応答が先に届く", "新しい取り消し操作が先に確定する"] as const)(
  "発言の遅着で取り消しの案内とuを復活させない: %s",
  async (order) => {
    const f = fixture();
    await f.session.load();
    const disconnect = f.session.connect();
    const notices: string[] = [];
    const undone: string[] = [];
    let id = "";
    f.controller.options.notify = (message) => notices.push(message);
    f.api.send = async (_id, input) => {
      id = input.clientMessageId;
      return { result: "delivered", queueItem: null, deliveredSeq: 2 };
    };
    f.api.retract = async (_id, clientId) => {
      undone.push(clientId);
      return { draft: null };
    };
    try {
      await f.controller.options.prompt!()!.submit!("確認して");
      let newer: number | undefined;
      if (order === "新しい取り消し操作が先に確定する") newer = f.controller.claimUndo();
      else f.session.receiveEvent(event(3));
      f.session.receiveEvent({
        type: "user_message",
        seq: 2,
        createdAt: 2,
        payload: {
          origin: "developer",
          text: "確認して",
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
      await f.controller.run("item.undo", answerContext);
      expect(notices).not.toContain("送りました。u で取り消せます");
      expect(undone).toEqual([]);
      if (newer !== undefined) expect(f.controller.latestUndo(newer)).toBe(true);
    } finally {
      disconnect();
    }
  },
);

it.each([
  { header: false, oldFirst: true },
  { header: true, oldFirst: true },
  { header: false, oldFirst: false },
])(
  "10分を過ぎた再送は新しい受付の発言を取り消す（受付番号あり $header、旧履歴が先着 $oldFirst）",
  async ({ header, oldFirst }) => {
    let now = 1;
    const f = fixture("conversation", () => now);
    f.data.conversation.providerRevision = 0;
    await f.session.load();
    const disconnect = f.session.connect();
    let attempt = 0;
    let id = "";
    const serverOffset = oldFirst ? 6_000 : -6_000;
    const record = (seq: number) =>
      f.session.receiveEvent({
        type: "user_message",
        seq,
        createdAt: (seq === 2 ? 1 : 600002) + serverOffset,
        payload: {
          origin: "developer",
          text: "確認して",
          images: [],
          client_ids: [id],
          retract: {
            sdk_uuid: "receipt-" + seq,
            resume_at: null,
            first: true,
            before: { run_state: "idle", stop_reason: null, resets_at: null },
          },
        },
      });
    const undone: unknown[][] = [];
    f.api.retract = async (_id, clientId, seq) => {
      undone.push([clientId, seq]);
      return { draft: null };
    };
    f.api.send = async (_id, input) => {
      if (attempt++ === 0) {
        id = input.clientMessageId;
        if (oldFirst) record(2);
        throw new TypeError("Failed to fetch");
      }
      expect(input.clientMessageId).toBe(id);
      expect(input.expectedProviderRevision).toBe(4);
      return {
        result: "delivered",
        queueItem: null,
        ...(header
          ? { deliveredSeq: 5 }
          : { responseDate: Math.floor((now + serverOffset) / 1000) * 1000 }),
      };
    };
    const submit = () => f.controller.options.prompt!()!.submit!("確認して");
    try {
      await expect(submit()).rejects.toThrow("Failed to fetch");
      now = 600002;
      f.session.receiveEvent(event(3));
      f.data.conversation = {
        ...f.data.conversation,
        provider: "codex",
        providerRevision: 4,
        lastSeq: 4,
      };
      f.session.receiveEvent({
        type: "provider_changed",
        seq: 4,
        createdAt: 600001,
        payload: { from: "claude", to: "codex" },
      });
      await f.session.refresh();
      await submit();
      if (!oldFirst) {
        record(2);
        expect(f.controller.snapshot().notice?.message).toBeUndefined();
      }
      record(5);
      const notice = f.controller.snapshot().notice?.message;
      await f.controller.run("item.undo", answerContext);
      expect({ notice, undone }).toEqual({
        notice: "送りました。u で取り消せます",
        undone: [[id, 5]],
      });
    } finally {
      disconnect();
    }
  },
);

it.each([
  { condition: "履歴が先着", elapsed: 1_000, recordFirst: true, open: true },
  { condition: "履歴が遅着", elapsed: 1_000, recordFirst: false, open: true },
  {
    condition: "秒単位のDateだけでは期限切れと分からない",
    elapsed: 4600,
    clockOffset: 900,
    recordFirst: false,
    open: true,
  },
  { condition: "期限切れの履歴が遅着", elapsed: 5_001, recordFirst: false, open: false },
  { condition: "Dateなしで観測から5秒経過", elapsed: 5_001, recordFirst: true, open: false },
  {
    condition: "Dateの取得後に期限を過ぎて履歴が遅着",
    elapsed: 1000,
    lateBy: 4001,
    recordFirst: false,
    open: false,
  },
  {
    condition: "AIの最初の応答が先着",
    elapsed: 1_000,
    recordFirst: true,
    responds: true,
    open: false,
  },
] as const)("PCで送信応答を失ってから受付番号なしで再送する: $condition", async (scenario) => {
  let now = 10_000;
  const f = fixture("conversation", () => now);
  await f.session.load();
  const disconnect = f.session.connect();
  const requests: string[] = [];
  const undone: unknown[][] = [];
  let record = () => {};
  f.api.retract = async (_id, clientId, seq) => {
    undone.push([clientId, seq]);
    return { draft: null };
  };
  f.api.send = async (_id, input) => {
    const clientId = input.clientMessageId;
    requests.push(clientId);
    if (requests.length === 1) {
      const acceptedAt = now + (scenario.clockOffset ?? (scenario.elapsed > 5000 ? 6000 : 0));
      record = () =>
        f.session.receiveEvent({
          type: "user_message",
          seq: 2,
          createdAt: acceptedAt,
          payload: {
            origin: "developer",
            text: "確認して",
            images: [],
            client_ids: [clientId],
            client_receipts: [
              { client_id: clientId, result: "delivered", received_at: acceptedAt },
            ],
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
    }
    return {
      result: "delivered",
      queueItem: null,
      ...("clockOffset" in scenario
        ? { responseDate: Math.floor((now + (scenario.clockOffset ?? 0)) / 1000) * 1000 }
        : "lateBy" in scenario
          ? { responseDate: now }
          : !scenario.recordFirst && !scenario.open
            ? { responseDate: now + 6000 }
            : {}),
    };
  };
  const submit = () => f.controller.options.prompt!()!.submit!("確認して");
  try {
    await expect(submit()).rejects.toThrow("Failed to fetch");
    now += scenario.elapsed;
    if ("responds" in scenario) f.session.receiveEvent(event(3));
    await submit();
    expect(requests).toEqual([requests[0], requests[0]]);
    now += scenario.lateBy ?? 0;
    if (!scenario.recordFirst) record();
    const notice = f.controller.snapshot().notice?.message;
    await f.controller.run("item.undo", answerContext);
    expect({ notice, undone }).toEqual({
      notice: scenario.open ? "送りました。u で取り消せます" : undefined,
      undone: scenario.open ? [[requests[0], 2]] : [],
    });
  } finally {
    disconnect();
  }
});

it.each([
  { offset: 0, newer: false, open: true },
  { offset: -6_000, newer: false, open: true },
  { offset: 6_000, newer: false, open: true },
  { offset: 0, newer: true, open: false },
])(
  "番号を返さない初受付をPCで取り消す（時刻差 $offset ms、後続の取り消し操作 $newer）",
  async ({ offset, newer, open }) => {
    const now = 10_000;
    const f = fixture("conversation", () => now);
    await f.session.load();
    const disconnect = f.session.connect();
    const requests: string[] = [];
    const undone: unknown[][] = [];
    let record!: () => void;
    f.api.retract = async (_id, clientId, seq) => {
      undone.push([clientId, seq]);
      return { draft: null };
    };
    f.api.send = async (_id, input) => {
      const clientId = input.clientMessageId;
      requests.push(clientId);
      if (requests.length === 1) throw new TypeError("Failed to fetch");
      const acceptedAt = now - offset;
      record = () =>
        f.session.receiveEvent({
          type: "user_message",
          seq: 2,
          createdAt: acceptedAt,
          payload: {
            origin: "developer",
            text: "確認して",
            images: [],
            client_ids: [clientId],
            client_receipts: [
              { client_id: clientId, result: "delivered", received_at: acceptedAt },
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
    };
    const submit = () => f.controller.options.prompt!()!.submit!("確認して");
    try {
      await expect(submit()).rejects.toThrow("Failed to fetch");
      await submit();
      expect(requests).toEqual([requests[0], requests[0]]);
      const newerUndo = newer ? f.controller.claimUndo() : undefined;
      record();
      const notice = f.controller.snapshot().notice?.message;
      await f.controller.run("item.undo", answerContext);
      expect({ notice, undone }).toEqual({
        notice: open ? "送りました。u で取り消せます" : undefined,
        undone: open ? [[requests[0], 2]] : [],
      });
      if (newerUndo !== undefined) expect(f.controller.latestUndo(newerUndo)).toBe(true);
    } finally {
      disconnect();
    }
  },
);

it.each([
  { date: true, delay: 0, wait: 10_000 },
  { date: true, delay: 4_700, wait: 10_000 },
  { date: false, delay: 0, wait: 10_000 },
  { date: false, delay: 0, wait: 1_000 },
])(
  "PCで長い通信後の初受付を取り消す（前回から $wait ms、Dateあり $date、通信に $delay ms）",
  async ({ date, delay, wait }) => {
    let now = 100_000;
    const serverOffset = 600;
    const f = fixture("conversation", () => now);
    await f.session.load();
    const disconnect = f.session.connect();
    const requests: string[] = [];
    const undone: unknown[][] = [];
    f.api.retract = async (_id, clientId, seq) => {
      undone.push([clientId, seq]);
      return { draft: null };
    };
    f.api.send = async (_id, input) => {
      const clientId = input.clientMessageId;
      requests.push(clientId);
      if (requests.length === 1) throw new TypeError("Failed to fetch");
      now += delay;
      const acceptedAt = now + serverOffset;
      f.session.receiveEvent({
        type: "user_message",
        seq: 2,
        createdAt: acceptedAt,
        payload: {
          origin: "developer",
          text: "確認して",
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
      return {
        result: "delivered",
        queueItem: null,
        ...(date ? { responseDate: Math.floor(acceptedAt / 1_000) * 1_000 } : {}),
      };
    };
    const submit = () => f.controller.options.prompt!()!.submit!("確認して");
    try {
      await expect(submit()).rejects.toThrow("Failed to fetch");
      now += wait;
      await submit();
      expect(requests).toEqual([requests[0], requests[0]]);
      const notice = f.controller.snapshot().notice?.message;
      await f.controller.run("item.undo", answerContext);
      expect({ notice, undone }).toEqual({
        notice: "送りました。u で取り消せます",
        undone: [[requests[0], 2]],
      });
    } finally {
      disconnect();
    }
  },
);

it("Dateのない遅着は発言番号でランナーに照合させ、期限切れなら発言と書きかけが残る", async () => {
  let now = 1000;
  const f = fixture("conversation", () => now);
  await f.session.load();
  const disconnect = f.session.connect();
  const requests: string[] = [];
  const undone: unknown[][] = [];
  f.api.send = async (_id, input) => {
    requests.push(input.clientMessageId);
    if (requests.length === 1) throw new TypeError("Failed to fetch");
    return { result: "delivered", queueItem: null };
  };
  f.api.retract = async (_id, clientId, seq) => {
    undone.push([clientId, seq]);
    throw new ConversationApiError(409, "conflict", "取り消せる時間を過ぎました");
  };
  const submit = () => f.controller.options.prompt!()!.submit!("確認して");
  try {
    await expect(submit()).rejects.toThrow("Failed to fetch");
    now += 6000;
    await submit();
    const id = requests[0]!;
    f.session.receiveEvent({
      type: "user_message",
      seq: 2,
      createdAt: 1000,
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
    });
    f.session.store.draft.edit({ text: "書きかけを残す", images: [] }, now);
    await f.controller.run("item.undo", answerContext);
    expect(undone).toEqual([[id, 2]]);
    expect(f.controller.snapshot().notice?.message).toBe("取り消せる時間を過ぎました");
    expect(f.shown()).toContain("確認して");
    expect(f.session.store.draft.content().text).toBe("書きかけを残す");
  } finally {
    disconnect();
  }
});

it.each([
  { barrier: "assistant", date: false },
  { barrier: "provider", date: false },
  { barrier: "nonretractable", date: false },
  { barrier: "assistant", date: true },
  { barrier: "provider", date: true },
  { barrier: "nonretractable", date: true },
  { barrier: "snapshot", date: false },
  { barrier: "assistant", date: false, laterUndo: true },
  { barrier: "assistant", date: false, timesOut: true },
  { barrier: "nonretractable", date: false, acceptedSeq: 2 },
] as const)("旧履歴の次に新しい受付が届くPCの再送: %j", async (scenario) => {
  const { barrier, date } = scenario;
  let now = 100_000;
  const f = fixture("conversation", () => now);
  f.data.conversation.providerRevision = 0;
  await f.session.load();
  const disconnect = f.session.connect();
  const requests: string[] = [];
  const undone: unknown[][] = [];
  const record = (seq: number, acceptedAt: number) =>
    f.session.receiveEvent({
      type: "user_message",
      seq,
      createdAt: acceptedAt,
      payload: {
        origin: "developer",
        text: "確認して",
        images: [],
        client_ids: [requests[0]],
        client_receipts: [{ client_id: requests[0], result: "delivered", received_at: acceptedAt }],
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
  f.api.retract = async (_id, clientId, seq) => {
    undone.push([clientId, seq]);
    return { draft: null };
  };
  f.api.send = async (_id, input) => {
    requests.push(input.clientMessageId);
    if (requests.length === 1) throw new TypeError("Failed to fetch");
    return {
      result: "delivered",
      queueItem: null,
      ...(date ? { responseDate: Math.floor(now / 1_000) * 1_000 } : {}),
      ...("acceptedSeq" in scenario ? { deliveredSeq: scenario.acceptedSeq } : {}),
    };
  };
  const submit = () => f.controller.options.prompt!()!.submit!("確認して");
  const start = now;
  const expected = !(
    "laterUndo" in scenario ||
    "timesOut" in scenario ||
    "acceptedSeq" in scenario
  );
  try {
    await expect(submit()).rejects.toThrow("Failed to fetch");
    now += 600_001;
    if (barrier === "provider") {
      f.data.conversation = {
        ...f.data.conversation,
        provider: "codex",
        providerRevision: 4,
        lastSeq: 4,
      };
      await f.session.refresh();
    } else if (barrier === "snapshot") {
      f.data.conversation.lastSeq = 5;
      await f.session.refresh();
    }
    await submit();
    expect(requests).toEqual([requests[0], requests[0]]);
    if ("timesOut" in scenario) now += 4000;
    record(2, start);
    f.session.receiveEvent(
      barrier === "nonretractable" || barrier === "snapshot"
        ? { seq: 3, createdAt: start + 1, type: "resumed", payload: { by: "developer" } }
        : event(3),
    );
    if (barrier === "provider") {
      f.session.receiveEvent({
        seq: 4,
        createdAt: now - 1,
        type: "provider_changed",
        payload: { from: "claude", to: "codex" },
      });
    } else
      f.session.receiveEvent({
        seq: 4,
        createdAt: now - 1,
        type: "resumed",
        payload: { by: "developer" },
      });
    expect(f.controller.snapshot().notice?.message).toBeUndefined();
    if ("timesOut" in scenario) now += 1000;
    const newer = "laterUndo" in scenario ? f.controller.claimUndo() : undefined;
    record(5, now);
    const notice = f.controller.snapshot().notice?.message;
    await f.controller.run("item.undo", answerContext);
    expect({ notice, undone }).toEqual({
      notice: expected ? "送りました。u で取り消せます" : undefined,
      undone: expected ? [[requests[0], 5]] : [],
    });
    if (newer !== undefined) expect(f.controller.latestUndo(newer)).toBe(true);
  } finally {
    disconnect();
  }
});

it("曖昧な発言をuで取り消す途中で別の受付が届いても、押した時点の発言番号を送る", async () => {
  let now = 1;
  const f = fixture("conversation", () => now);
  await f.session.load();
  const disconnect = f.session.connect();
  let clientId: string | undefined;
  const undone: unknown[][] = [];
  const saving = deferred();
  const release = deferred();
  const record = (seq: number, text: string) =>
    f.session.receiveEvent({
      type: "user_message",
      seq,
      createdAt: seq === 2 ? 1 : now,
      payload: {
        origin: "developer",
        text,
        images: [],
        client_ids: [clientId!],
        retract: {
          sdk_uuid: `sent-${seq}`,
          resume_at: null,
          first: true,
          before: { run_state: "idle", stop_reason: null, resets_at: null },
        },
      },
    });
  f.api.send = async (_id, input) => {
    if (!clientId) {
      clientId = input.clientMessageId;
      throw new TypeError("Failed to fetch");
    }
    expect(input.clientMessageId).toBe(clientId);
    return { result: "delivered", queueItem: null };
  };
  f.api.retract = async (_id, id, seq) => {
    undone.push([id, seq]);
    throw new ConversationApiError(409, "conflict", "取り消せる時間を過ぎました");
  };
  const saveDraft = f.api.saveDraft;
  f.api.saveDraft = async (...args) => {
    saving.resolve();
    await release.promise;
    return saveDraft(...args);
  };
  const submit = () => f.controller.options.prompt!()!.submit!("確認して");
  try {
    await expect(submit()).rejects.toThrow("Failed to fetch");
    now += 600001;
    await submit();
    record(2, "先の発言");
    expect(f.controller.snapshot().notice?.message).toBe("送りました。u で取り消せます");
    f.session.store.draft.edit({ text: "書きかけを保つ", images: [] }, now);
    const undo = f.controller.run("item.undo", answerContext);
    await saving.promise;
    record(3, "次の発言");
    release.resolve();
    await undo;
    expect(undone).toEqual([[clientId, 2]]);
    expect(f.shown()).toEqual(expect.arrayContaining(["先の発言", "次の発言"]));
    expect(f.session.store.draft.content().text).toBe("書きかけを保つ");
  } finally {
    release.resolve();
    disconnect();
  }
});

it("会話の差分を畳んだままキーを変えると開くキーの案内を更新する", async () => {
  const f = fixture();
  const disconnect = f.session.connect();
  await f.session.load();
  f.session.receiveEvent({
    type: "diff",
    seq: 2,
    createdAt: 2,
    payload: {
      tool_use_id: "tool",
      change: "create",
      path: "x",
      hunks: [],
      content: Array.from({ length: 26 }, () => "a").join("\n"),
      truncated: false,
    },
  });
  f.controller.options.keymap = {
    load: async () => ({
      version: 1,
      entries: [
        { context: "normal", keys: "zo", to: null },
        { context: "normal", keys: "<CR>", to: null },
        { context: "normal", keys: "Q", to: { action: "open" } },
        { context: "normal", keys: "Q", to: { action: "menu.next" } },
        { context: "normal", keys: "O", to: { action: "open" } },
        { context: "normal", keys: "O", to: { action: "image.row.next" } },
      ],
    }),
    save: async () => {},
    subscribe: () => () => {},
  };
  const stop = f.controller.start();
  await Promise.resolve();
  await openGroups(f);
  expect(f.lines().find((line) => line.id === "diff:2")?.text).toBe("残り 16 行 (O で開く)");
  stop();
  disconnect();
});

it("非表示の会話が後から読み込みを終えても表示中の依頼だけを許可し、切断後の操作を無視する", async () => {
  const f = fixture();
  const decisions: unknown[][] = [];
  f.api.permission = async (...args) => {
    decisions.push(args);
  };
  f.data.pendingPermission = { seq: 2, requestId: "visible", toolName: "Read", summary: "B.txt" };
  const hidden = new ConversationSession("hidden", f.api, f.controller, {
    clientId: "tab",
    id: () => "id",
    now: () => 0,
    schedule: () => () => {},
  });
  await f.session.load();
  const disconnect = f.session.connect();
  f.data.pendingPermission = { seq: 2, requestId: "hidden", toolName: "Read", summary: "A.txt" };
  await hidden.load();
  f.data.pendingPermission = { seq: 2, requestId: "visible", toolName: "Read", summary: "B.txt" };
  const name = "conversation.permission.allow";
  const chosen = f.controller.actions.get(name)!;
  await f.controller.run(name, answerContext);
  disconnect();
  await chosen.run(answerContext);
  expect(decisions).toEqual([["c1", "visible", "allow"]]);
});

it("スレッドを開いた時点の依頼を拒否し、解決後に届いた次の依頼を同じ画面で許可できる", async () => {
  const f = fixture("stock-thread");
  const decisions: unknown[][] = [];
  f.api.permission = async (...args) => {
    decisions.push(args);
    f.data.pendingPermission = null;
  };
  f.data.pendingPermission = { seq: 2, requestId: "first", toolName: "Read", summary: "a" };
  await f.session.load();
  onTestFinished(f.session.connect());
  const context = { view: "stock-thread", window: "right", line: 0 };
  await f.controller.run("conversation.permission.deny", context);
  const enabled = f.controller.canRun("conversation.permission.allow", context.view);
  f.data.pendingPermission = { seq: 4, requestId: "second", toolName: "Read", summary: "b" };
  await f.session.refresh();
  await f.controller.run("conversation.permission.allow", context);
  expect({ decisions, enabled }).toEqual({
    decisions: [
      ["c1", "first", "deny"],
      ["c1", "second", "allow"],
    ],
    enabled: false,
  });
});

it("会話で登録した番号付きの操作は切断後も一覧・件数とヘルプに残り、無関係な名前は対象外になる", async () => {
  const { controller, disconnect, f } = await answeringFixture([firstQuestion]);
  controller.actions.declareHelp(conversationActionHelp([], true, true));
  f.session.receiveEvent({
    type: "diff",
    seq: 3,
    createdAt: 3,
    payload: {
      tool_use_id: "tool",
      change: "create",
      path: "x",
      hunks: [],
      content: "a",
      truncated: false,
    },
  });
  const names = ["conversation.answer.0", "conversation.choice.0.0", "conversation.diff.3"];
  const entries = [
    { context: "normal" as const, keys: "<F4>", to: { action: "conversation.diff.xyz" } },
  ];
  controller.options.keymap = {
    load: async () => ({ version: 1, entries: [...entries] }),
    save: async (entry) => {
      if (entry.to && "action" in entry.to && entry.context === "normal")
        entries.push({ context: "normal", keys: entry.keys, to: entry.to });
    },
    subscribe: () => () => {},
  };
  onTestFinished(controller.start());
  await Promise.resolve();
  for (const [index, name] of names.entries())
    await controller.command(`map <F${index + 1}> ${name}`);
  disconnect();
  const fields = keymapFields({ version: 1, entries }, controller.actions);
  expect(fields.rows.filter((row) => row.changed).map((row) => [row.action, row.keys])).toEqual(
    names.map((name, index) => [name, [`<F${index + 1}>`]]),
  );
  expect(fields.count).toBe(3);
  const lines = helpLines(controller.entries(), controller.actions.snapshot(), controller.commands);
  expect(names.map((name) => lines.find((line) => line.cols?.[2] === name)?.cols)).toEqual([
    ["F1", "質問 1 に文章で答える", "conversation.answer.0", "会話・スレッド"],
    ["F2", "質問 1 の選択肢 1 を選ぶ", "conversation.choice.0.0", "会話・スレッド"],
    ["F3", "記録 3 の差分を開く", "conversation.diff.3", "会話"],
  ]);
});

it("同じ会話を開き直すと記録番号を指定したキーでその差分を展開できる", async () => {
  const f = fixture();
  await f.session.load();
  const disconnect = f.session.connect();
  f.session.receiveEvent({
    type: "diff",
    seq: 2,
    createdAt: 2,
    payload: {
      tool_use_id: "tool",
      change: "create",
      path: "x",
      hunks: [],
      content: Array.from({ length: 26 }, (_, i) => `line${i + 1}`).join("\n"),
      truncated: false,
    },
  });
  await openGroups(f);
  disconnect();
  expect(f.controller.canRun("conversation.diff.2", "conversation")).toBe(false);
  onTestFinished(f.session.connect());
  await f.controller.run("conversation.diff.2", answerContext);
  expect(f.session.bodyLines().at(-1)?.text).toBe("26 +line26");
});
