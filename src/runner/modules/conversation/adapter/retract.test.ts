import { afterEach, expect, it } from "vite-plus/test";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
} from "../../../../shared/db/test-helpers";
import { createWorktreeActivity } from "../../../../shared/workspace/sqlite-worktree-activity";
import type { AgentScript } from "../../../../shared/agent-script";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { ScriptedAgent, turnEnd } from "./scripted-agent";
import { createImageFiles } from "./image-files";
import type { AgentOutput, AgentSession, OpenParams } from "../domain/agent-port";
import type { Clock } from "../domain/clock";
import { ConversationRuntime } from "../usecase/runtime";
import { TitleSummaries } from "../usecase/summarize-title";
import { ok } from "neverthrow";

class TestClock implements Clock {
  time = 100_000;
  private timers = new Map<symbol, { at: number; callback: () => void | Promise<void> }>();
  now = () => this.time;
  setTimeout(callback: () => void | Promise<void>, ms: number): () => void {
    const id = Symbol();
    this.timers.set(id, { at: this.time + ms, callback });
    return () => this.timers.delete(id);
  }
  async advance(ms: number): Promise<void> {
    this.time += ms;
    for (const [id, timer] of this.timers)
      if (timer.at <= this.time) {
        this.timers.delete(id);
        await timer.callback();
      }
  }
}
class LateReplyAgent extends ScriptedAgent {
  replyDuringInterrupt = false;
  rebuildFails = false;
  interrupted = () => {};
  rebuildThrows = false;
  beforePrompt?: (output: Extract<AgentOutput, { kind: "prompt_started" }>) => Promise<void>;
  override open(params: OpenParams): AgentSession {
    if (params.resumeAt !== undefined && this.rebuildThrows) throw new Error("開けません");
    const session = super.open(params);
    let interrupting = false;
    let refuse = params.resumeAt !== undefined && this.rebuildFails;
    const late = () => this.replyDuringInterrupt && interrupting;
    const beforePrompt = (output: Extract<AgentOutput, { kind: "prompt_started" }>) =>
      this.beforePrompt?.(output);
    return {
      ...session,
      output: {
        async *[Symbol.asyncIterator]() {
          for await (const output of session.output) {
            if (output.kind === "prompt_started") {
              const ready = beforePrompt(output);
              if (ready) await ready;
            }
            if (output.kind === "turn_end" && refuse) {
              refuse = false;
              yield turnEnd("error_during_execution");
              continue;
            }
            if (output.kind === "turn_end" && late())
              yield {
                kind: "assistant_text",
                uuid: "late-reply",
                text: "始めます",
                parentToolUseId: null,
              } satisfies AgentOutput;
            yield output;
          }
        },
      },
      interrupt: () => {
        interrupting = true;
        this.interrupted();
        return session.interrupt();
      },
    };
  }
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
const script: AgentScript = {
  rules: [{ match: "^待って", steps: [{ hold: true }] }],
  fallback: [{ text: "了解しました" }, { end: "success" }],
};
function fixture(agentScript: AgentScript = script) {
  const home = createTempHome();
  const database = openMigratedDatabase(home);
  const store = new SqliteConversationStore(database.sqlite, database.directories.state);
  const agent = new LateReplyAgent(
    agentScript,
    (() => {
      let n = 0;
      return () => `sdk-${++n}`;
    })(),
  );
  const clock = new TestClock();
  const runtimes: ConversationRuntime[] = [];
  const create = () => {
    const runtime = new ConversationRuntime({
      store,
      agent,
      images: createImageFiles(home),
      clock,
      id: (() => {
        let n = 0;
        return () => `id-${runtimes.length}-${++n}`;
      })(),
      uuid: (() => {
        let n = 0;
        return () => `uuid-${runtimes.length}-${++n}`;
      })(),
      log: () => {},
      notice: () => {},
    });
    runtimes.push(runtime);
    return runtime;
  };
  let runtime = create();
  cleanups.push(async () => {
    for (const created of runtimes) await created.shutdown();
    database.close();
    removeTempHome(home);
  });
  const settled = async (id: string, state: string) => {
    await expect.poll(() => store.get(id)?.runState).toBe(state);
  };
  return {
    database,
    home,
    store,
    agent,
    clock,
    runtime: () => runtime,
    restart: async () => {
      await runtime.shutdown();
      runtime = create();
    },
    settled,
    start: async (workspace: { cwd: string; worktreeId?: string } = { cwd: "/tmp" }) =>
      (
        await runtime.start({ projectId: "p", kind: "chat", title: "新しい会話", ...workspace })
      )._unsafeUnwrap().conversationId,
    send: (id: string, text: string, interrupt = false) =>
      runtime.send(id, { text, images: [], clientId: text, interrupt, origin: "developer" }),
    types: (id: string) => store.events(id).map((event) => event.type),
  };
}
async function answeredThenHeld(f: ReturnType<typeof fixture>) {
  const id = await f.start();
  await f.send(id, "最初");
  await f.settled(id, "idle");
  await f.send(id, "待って直して");
  return id;
}

it("最初の発言を取り消すと、会話の識別子と題名を空に戻し、次の発言で新しい会話として開いて題名を付け直す", async () => {
  const f = fixture();
  const id = await f.start();
  await f.send(id, "待って");
  const sessionBefore = f.store.get(id)?.sessionId;

  const retracted = await f.runtime().retract(id, "待って");
  const after = { sessionId: f.store.get(id)?.sessionId, title: f.store.get(id)?.title };
  await f.send(id, "改めて頼む");
  await f.settled(id, "idle");

  expect({
    retracted: retracted.isOk(),
    sessionBefore: typeof sessionBefore,
    after,
    opened: f.agent.opened.map(({ resume, resumeAt }) => ({ resume, resumeAt })),
    title: f.store.get(id)?.title,
  }).toEqual({
    retracted: true,
    sessionBefore: "string",
    after: { sessionId: null, title: "" },
    opened: [
      { resume: false, resumeAt: undefined },
      { resume: false, resumeAt: undefined },
    ],
    title: "改めて頼む",
  });
});

it.each([
  { elapsed: 5_000, result: { draft: "待って直して" } },
  { elapsed: 5_001, result: { error: "取り消せる時間を過ぎました" } },
])("送ってから $elapsed ミリ秒で取り消すと $result になる", async ({ elapsed, result }) => {
  const f = fixture();
  const id = await answeredThenHeld(f);
  f.clock.time += elapsed;

  const retracted = await f.runtime().retract(id, "待って直して");

  expect(
    retracted.isOk() ? { draft: retracted.value.draft?.text } : { error: retracted.error.message },
  ).toEqual(result);
});

it("AI が応答を始めた発言を取り消そうとすると、409 で「AI が応答を始めたので、取り消せません」を返し、AI を止めない", async () => {
  const f = fixture({
    rules: [{ match: "^待って", steps: [{ text: "見ます" }, { hold: true }] }],
    fallback: [{ text: "了解しました" }, { end: "success" }],
  });
  const id = await answeredThenHeld(f);
  await expect.poll(() => f.types(id).at(-1)).toBe("assistant_text");

  const retracted = await f.runtime().retract(id, "待って直して");

  expect({ error: retracted._unsafeUnwrapErr(), runState: f.store.get(id)?.runState }).toEqual({
    error: { code: "conflict", message: "AI が応答を始めたので、取り消せません" },
    runState: "working",
  });
});

it("割り込みで送った発言を取り消そうとすると、409 で「この発言は取り消せません」を返す", async () => {
  const f = fixture();
  const id = await f.start();
  await f.send(id, "待って", true);

  expect((await f.runtime().retract(id, "待って"))._unsafeUnwrapErr()).toEqual({
    code: "conflict",
    message: "この発言は取り消せません",
  });
});

it("中断を待つあいだに AI が応答を始めると、取り消さずに AI を止め、409 で「AI が応答を始めたので、取り消せません。AI を止めました」を返す", async () => {
  const f = fixture();
  const id = await answeredThenHeld(f);
  f.agent.replyDuringInterrupt = true;

  const retracted = await f.runtime().retract(id, "待って直して");

  expect({
    error: retracted._unsafeUnwrapErr(),
    tail: f.types(id).slice(-4),
    runState: f.store.get(id)?.runState,
  }).toEqual({
    error: {
      code: "conflict",
      message: "AI が応答を始めたので、取り消せません。AI を止めました",
    },
    tail: ["user_message", "assistant_text", "turn_end", "stopped"],
    runState: "stopped",
  });
});

it("中断したあとに呼び出し側が切れても、取り消しを最後まで行い、会話を取り消す前の状態に戻す", async () => {
  const f = fixture();
  const id = await answeredThenHeld(f);
  let cancelled = false;
  f.agent.interrupted = () => {
    cancelled = true;
  };

  const retracted = await f.runtime().retract(id, "待って直して", () => cancelled);

  expect({
    cancelled,
    draft: retracted.isOk() ? retracted.value.draft?.text : retracted.error,
    tail: f.types(id).slice(-2),
    runState: f.store.get(id)?.runState,
  }).toEqual({
    cancelled: true,
    draft: "待って直して",
    tail: ["user_message", "retracted"],
    runState: "idle",
  });
});

it("中断したあとの作り直しで実行を開けないと、会話を止めた状態にし、操作の失敗を返す", async () => {
  const f = fixture();
  const id = await answeredThenHeld(f);
  f.agent.rebuildThrows = true;

  const retracted = await f.runtime().retract(id, "待って直して");

  expect({
    error: retracted._unsafeUnwrapErr(),
    tail: f.types(id).slice(-2),
    runState: f.store.get(id)?.runState,
    stopReason: f.store.get(id)?.stopReason,
  }).toEqual({
    error: { code: "internal", message: "会話の操作に失敗しました。もう一度操作してください。" },
    tail: ["user_message", "stopped"],
    runState: "stopped",
    stopReason: "user",
  });
});

it("SDK が作り直しを断ると、発言を残したまま resume だけで開き直して AI を止め、409 で「取り消せませんでした。発言は AI に届いたまま、AI を止めました」を返す", async () => {
  const f = fixture({ ...script, resume_drops_turn: "refuse" });
  const id = await answeredThenHeld(f);

  const retracted = await f.runtime().retract(id, "待って直して");

  expect({
    error: retracted._unsafeUnwrapErr(),
    tail: f.types(id).slice(-2),
    runState: f.store.get(id)?.runState,
    lastOpen: f.agent.opened.at(-1)?.resumeAt,
  }).toEqual({
    error: {
      code: "conflict",
      message: "取り消せませんでした。発言は AI に届いたまま、AI を止めました",
    },
    tail: ["user_message", "stopped"],
    runState: "stopped",
    lastOpen: undefined,
  });
});

it("取り消した発言と同じ client_id で送り直すと、409 で「この発言は取り消しました」を返す", async () => {
  const f = fixture();
  const id = await answeredThenHeld(f);
  await f.runtime().retract(id, "待って直して");

  expect((await f.send(id, "待って直して"))._unsafeUnwrapErr()).toEqual({
    code: "conflict",
    message: "この発言は取り消しました",
  });
});

it("worktree の排他を解放してから Codex の番 ID を記録し、取り消しで使う", async () => {
  const f = fixture();
  f.database.sqlite
    .prepare(
      "INSERT INTO projects (id,name,path,default_branch,provider) VALUES ('p','project',?,'main','codex')",
    )
    .run(f.home);
  f.database.sqlite
    .prepare(
      "INSERT INTO worktrees (id,project_id,path,branch,origin) VALUES ('w','p',?,'topic','user')",
    )
    .run(f.home);
  const id = await f.start({ cwd: f.home, worktreeId: "w" });
  (await f.send(id, "最初"))._unsafeUnwrap();
  await f.settled(id, "idle");

  let observePrompt!: (turnId: string | undefined) => void;
  let releasePrompt!: () => void;
  const observed = new Promise<string | undefined>((resolve) => (observePrompt = resolve));
  const gate = new Promise<void>((resolve) => (releasePrompt = resolve));
  f.agent.beforePrompt = async ({ turnId }) => {
    observePrompt(turnId);
    await gate;
  };
  (await f.send(id, "待って直して"))._unsafeUnwrap();
  const turnId = await observed;
  const activity = createWorktreeActivity(f.database.directories.state);
  const lease = activity.acquire(["w"])._unsafeUnwrap();
  const latestTurnId = () => {
    const message = f.store.events(id).findLast((event) => event.type === "user_message");
    return message?.type === "user_message" ? message.payload.retract?.turn_id : undefined;
  };

  let turnIdAtInterrupt: string | undefined;
  f.agent.interrupted = () => {
    turnIdAtInterrupt = latestTurnId();
  };
  const retraction = f.runtime().retract(id, "待って直して");
  try {
    expect(activity.acquire(["w"])._unsafeUnwrapErr().code).toBe("conflict");
    expect(turnId).toEqual(expect.any(String));
    releasePrompt();
    await new Promise((resolve) => setImmediate(resolve));
    expect(latestTurnId()).toBeUndefined();
  } finally {
    releasePrompt();
    lease.release();
    await f.clock.advance(100);
    await retraction;
  }

  expect((await retraction)._unsafeUnwrap().draft?.text).toBe("待って直して");
  expect(turnIdAtInterrupt).toBe(turnId);
  expect(latestTurnId()).toBe(turnId);
  expect(f.agent.opened.at(-1)?.resumeAt?.turnId).toBe(turnId);
});

it("作り直したあと次の発言を届けるまでは、ランナーを起動し直しても同じ位置から作り直して開き、届けたあとは渡さない", async () => {
  const f = fixture();
  const id = await answeredThenHeld(f);
  const sent = f.store.events(id).findLast((event) => event.type === "user_message");
  await f.runtime().retract(id, "待って直して");
  const rebuild = f.agent.opened.at(-1)?.resumeAt;

  await f.restart();
  await f.send(id, "書き直した");
  await f.settled(id, "idle");
  await f.restart();
  await f.send(id, "続き");
  await f.settled(id, "idle");

  expect({
    rebuild,
    reopened: f.agent.opened.slice(-2).map(({ resumeAt }) => resumeAt),
    types: f.types(id),
  }).toEqual({
    rebuild: {
      sessionAt: "sdk-1",
      dropsTurn: sent?.type === "user_message" ? sent.payload.retract?.sdk_uuid : null,
    },
    reopened: [rebuild, undefined],
    types: [
      "user_message",
      "assistant_text",
      "turn_end",
      "user_message",
      "retracted",
      "user_message",
      "assistant_text",
      "turn_end",
      "user_message",
      "assistant_text",
      "turn_end",
    ],
  });
});

it("その会話に無い発言を取り消そうとすると、404 で「取り消す発言がありません。」を返す", async () => {
  const f = fixture();
  const id = await answeredThenHeld(f);

  expect((await f.runtime().retract(id, "送っていない"))._unsafeUnwrapErr()).toEqual({
    code: "not_found",
    message: "取り消す発言がありません。",
  });
});

it.each([
  {
    case: "裏のタスクが動いている会話",
    script: {
      rules: [
        {
          match: "^裏で",
          steps: [{ text: "裏で動かします" }, { background: "t1" }, { end: "success" }],
        },
      ],
      fallback: [{ hold: true }],
    } satisfies AgentScript,
    finish: false,
  },
  {
    case: "裏のタスクの終わりで AI が始めた番",
    script: {
      rules: [
        {
          match: "^裏で",
          steps: [{ background: "t1", ambient: true, type: "monitor" }, { end: "success" }],
          after_background: [{ text: "テストが終わりました" }, { hold: true }],
        },
      ],
      fallback: [{ hold: true }],
    } satisfies AgentScript,
    finish: true,
  },
])(
  "$case に送った発言を取り消そうとすると、409 で「この発言は取り消せません」を返す",
  async ({ script: agentScript, finish }) => {
    const f = fixture(agentScript);
    const id = await f.start();
    await f.send(id, "裏で");
    await f.settled(id, "idle");
    if (finish) {
      f.agent.finishBackground("t1");
      await expect.poll(() => f.types(id).at(-1)).toBe("assistant_text");
    }
    await f.send(id, "待って");

    expect((await f.runtime().retract(id, "待って"))._unsafeUnwrapErr()).toEqual({
      code: "conflict",
      message: "この発言は取り消せません",
    });
  },
);

it.each([
  {
    case: "ストックの指示を添えて送った発言",
    send: async (f: ReturnType<typeof fixture>, id: string) => {
      f.runtime().runOptions.registerStockBatch(async () =>
        ok({ text: "ストックの指示", ids: ["s1"], check: () => null, commit: () => {} }),
      );
      await f.runtime().send(id, {
        text: "待って",
        images: [],
        clientId: "待って",
        origin: "developer",
        stockIds: ["s1"],
      });
    },
  },
  {
    case: "最初の発言を AI の応答の前に止めたあとに送った発言",
    send: async (f: ReturnType<typeof fixture>, id: string) => {
      await f.send(id, "待って最初");
      await f.runtime().stop(id);
      await f.settled(id, "stopped");
      await f.send(id, "待って");
    },
  },
])("$case を取り消そうとすると、409 で「この発言は取り消せません」を返す", async ({ send }) => {
  const f = fixture();
  const id = await f.start();
  await send(f, id);

  expect((await f.runtime().retract(id, "待って"))._unsafeUnwrapErr()).toEqual({
    code: "conflict",
    message: "この発言は取り消せません",
  });
});

it("書きかけがある会話で発言を取り消すと、書きかけの後ろに取り消した発言をつないで戻す", async () => {
  const f = fixture();
  const id = await answeredThenHeld(f);
  f.store.writeDraft(id, {
    text: "書きかけ",
    images: ["img-1"],
    updatedAt: f.clock.now(),
    updatedBy: "tab",
  });

  const retracted = await f.runtime().retract(id, "待って直して");

  const draft = retracted._unsafeUnwrap().draft;
  expect({ text: draft?.text, images: draft?.images }).toEqual({
    text: "書きかけ\n\n待って直して",
    images: ["img-1"],
  });
});

it("止めた会話に送った発言を取り消すと、止めた理由も取り消す前に戻す", async () => {
  const f = fixture();
  const id = await answeredThenHeld(f);
  await f.runtime().stop(id);
  await f.settled(id, "stopped");
  await f.send(id, "待って再び");

  await f.runtime().retract(id, "待って再び");

  const c = f.store.get(id);
  expect({ runState: c?.runState, stopReason: c?.stopReason, resetsAt: c?.resetsAt }).toEqual({
    runState: "stopped",
    stopReason: "user",
    resetsAt: null,
  });
});

it("利用枠切れで止まっていた会話に送った発言を取り消すと、利用枠切れに戻し、戻る時刻に自動で再開する", async () => {
  const resetsAt = 200;
  const f = fixture({
    rules: [
      {
        match: "^枠",
        steps: [
          { text: "見ます" },
          { rate_limit: { status: "rejected", resetsAt } },
          { end: "error_during_execution" },
        ],
      },
      { match: "^待って", steps: [{ hold: true }] },
    ],
    fallback: [{ text: "再開しました" }, { end: "success" }],
  });
  const id = await f.start();
  await f.send(id, "枠");
  await f.settled(id, "usage_limited");
  await f.send(id, "待って直して");

  await f.runtime().retract(id, "待って直して");
  const restored = f.store.get(id)?.runState;
  await f.clock.advance(resetsAt * 1000 + 60_000 - f.clock.time);

  expect({ restored, last: f.types(id).filter((type) => type === "resumed") }).toEqual({
    restored: "usage_limited",
    last: ["resumed"],
  });
});

it("最初の発言の題名の要約が返る前にその発言を取り消すと、返った要約で題名を書かない", async () => {
  const f = fixture();
  const id = await f.start();
  let reply: (text: string) => void = () => {};
  const titles = new TitleSummaries({
    store: f.store,
    agent: {
      complete: () =>
        new Promise((resolve) => {
          reply = (text) => resolve(ok({ text, inputTokens: 0, outputTokens: 0 }));
        }),
    },
    clock: f.clock,
    changed: () => {},
    failure: () => {},
  });
  await f.send(id, "待って");
  titles.recorded(id, 1);
  await f.runtime().retract(id, "待って");
  await f.runtime().send(id, {
    text: "待って",
    images: [],
    clientId: "送り直し",
    origin: "developer",
  });

  reply("取り消した発言の要約");
  await titles.stop();

  expect(f.store.get(id)?.title).toBe("待って");
});

it("作り直しを持ち越して開いた実行で、SDK が空の成功でなく失敗の結果を返すと、その失敗を記録する", async () => {
  const f = fixture();
  const id = await answeredThenHeld(f);
  await f.runtime().retract(id, "待って直して");
  await f.restart();
  f.agent.rebuildFails = true;

  await f.send(id, "書き直した");

  await expect.poll(() => f.types(id).slice(-2)).toEqual(["turn_end", "stopped"]);
});
