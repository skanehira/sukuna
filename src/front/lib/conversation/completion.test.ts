import { expect, it, vi } from "vite-plus/test";
import { ConversationCompletion, type CompletionApi } from "./completion";

const skillList = [{ name: "dev-spec", description: "設計を進める" }];

function fakeClock() {
  const clock = {
    time: 0,
    timers: new Set<{ at: number; fn: () => void }>(),
    now: () => clock.time,
    schedule: (fn: () => void, ms: number) => {
      const timer = { at: clock.time + ms, fn };
      clock.timers.add(timer);
      return () => {
        clock.timers.delete(timer);
      };
    },
    async advance(ms: number) {
      const until = clock.time + ms;
      for (;;) {
        const next = [...clock.timers].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > until) break;
        clock.timers.delete(next);
        clock.time = next.at;
        next.fn();
        await settle();
      }
      clock.time = until;
    },
  };
  return clock;
}

function completionWith(commands: CompletionApi["commands"]) {
  const clock = fakeClock();
  const api = {
    commands: vi.fn(commands),
    files: async () => ({ files: [], truncated: false }),
    directory: async () => ({ entries: [], truncated: false, status: "listed" as const }),
  } satisfies CompletionApi;
  return { completion: new ConversationCompletion(api, clock), api, clock };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const skillsShown = (completion: ConversationCompletion) =>
  completion.spec("c").sources[0].query("");

it("会話の表示を開いたままストックの入力欄を閉じても、スキルの一覧の問い合わせ直しを続け、届いた一覧を覚える", async () => {
  const { completion, api, clock } = completionWith(async () =>
    clock.time < 2000 ? { commands: [], loading: true } : { commands: skillList, loading: false },
  );
  completion.show("c");
  const unsubscribe = completion.spec("c").subscribe(() => {});
  await settle();
  unsubscribe();
  await clock.advance(2000);

  expect({ asked: api.commands.mock.calls.length, shown: skillsShown(completion) }).toEqual({
    asked: 4,
    shown: {
      kind: "items",
      items: [{ insert: "/dev-spec", label: "/dev-spec", description: "設計を進める" }],
    },
  });
});

it("会話の表示が無いままストックの入力欄を閉じると、スキルの一覧の問い合わせ直しをやめる", async () => {
  const { completion, api, clock } = completionWith(async () => ({ commands: [], loading: true }));
  const unsubscribe = completion.spec("c").subscribe(() => {});
  await settle();
  unsubscribe();
  await clock.advance(5000);

  expect(api.commands).toHaveBeenCalledTimes(1);
});

it("ほかの会話のスキルの一覧を受け取っていても、その会話の一覧が届くまでは読み込み中と出す", async () => {
  const { completion } = completionWith((id) =>
    id === "c" ? Promise.resolve({ commands: skillList, loading: false }) : new Promise(() => {}),
  );
  completion.show("c");
  await settle();
  completion.spec("d").subscribe(() => {});
  await settle();

  expect(completion.spec("d").sources[0].query("")).toEqual({
    kind: "message",
    text: "スキルを読み込んでいます…",
  });
});

it("問い合わせ直して一覧を受け取った後に、置き換えた前の問い合わせの失敗が届いても、一覧を候補に並べたままにする", async () => {
  let asked = 0;
  let rejectFirst: (error: Error) => void = () => {};
  const { completion } = completionWith(() => {
    asked += 1;
    return asked === 1
      ? new Promise((_, reject) => {
          rejectFirst = reject;
        })
      : Promise.resolve({ commands: skillList, loading: false });
  });
  completion.show("c");
  completion.spec("c").subscribe(() => {});
  await settle();
  rejectFirst(new Error("接続が切れました"));
  await settle();

  expect(skillsShown(completion)).toEqual({
    kind: "items",
    items: [{ insert: "/dev-spec", label: "/dev-spec", description: "設計を進める" }],
  });
});
