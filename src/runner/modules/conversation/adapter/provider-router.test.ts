import { expect, it } from "vite-plus/test";
import { ProviderRouter } from "./provider-router";
import { ScriptedAgent } from "./scripted-agent";
import type { OpenParams } from "../domain/agent-port";

const params: OpenParams = {
  provider: "codex",
  sessionId: "session",
  resume: false,
  cwd: "/project",
  model: null,
  permissionMode: "default",
  appendSystemPrompt: "",
  appTools: [],
  context: { conversationId: "chat", projectId: "project", issueId: null },
  onQuestion: async () => ({}),
  onPermission: async () => ({ behavior: "allow" }),
};

it("Codex の実行がまだ無ければ、Claude Code を開かずに失敗する", () => {
  const claude = new ScriptedAgent({ rules: [], fallback: [] });
  const router = new ProviderRouter(claude);

  expect(() => router.open(params)).toThrow("Codex の実行はまだ使えません");
  expect(claude.opened).toEqual([]);
});

it("Codex の実行を渡すと、その実行で会話を開く", () => {
  const claude = new ScriptedAgent({ rules: [], fallback: [] });
  const codex = new ScriptedAgent({ rules: [], fallback: [] });
  const router = new ProviderRouter(claude, codex);

  router.open(params).close();

  expect(codex.opened).toEqual([params]);
  expect(claude.opened).toEqual([]);
});

it("Codex のモデルは 10 分で取り直す", async () => {
  const claude = new ScriptedAgent({ rules: [], fallback: [] });
  const codex = new ScriptedAgent({ rules: [], fallback: [] });
  let calls = 0;
  const read = codex.models.bind(codex);
  codex.models = (provider) => {
    calls++;
    return read(provider);
  };
  let time = 200;
  const router = new ProviderRouter(claude, codex, { now: () => time, setTimeout: () => () => {} });

  await router.models("codex");
  time += 599_999;
  await router.models("codex");
  expect(calls).toBe(1);
  time++;
  await router.models("codex");

  expect(calls).toBe(2);
});

it("Codex のモデル一覧が届かなければ 8 秒で失敗する", async () => {
  const claude = new ScriptedAgent({ rules: [], fallback: [] });
  const codex = new ScriptedAgent({ rules: [], fallback: [] });
  codex.models = () => new Promise(() => {});
  let now = 0;
  let deadline: { at: number; reply: () => void } | undefined;
  const router = new ProviderRouter(claude, codex, {
    now: () => now,
    setTimeout: (reply, ms) => {
      deadline = { at: now + ms, reply };
      return () => {
        deadline = undefined;
      };
    },
  });
  const advance = async (ms: number) => {
    now += ms;
    if (deadline && deadline.at <= now) deadline.reply();
    await new Promise((resolve) => setImmediate(resolve));
  };
  let outcome: Awaited<ReturnType<typeof router.models>> | undefined;
  void router.models("codex").then((result) => {
    outcome = result;
  });

  await advance(7_999);
  expect(outcome).toBeUndefined();
  await advance(1);

  expect(outcome?._unsafeUnwrapErr()).toEqual({ message: "8 秒たっても届きませんでした" });
});
