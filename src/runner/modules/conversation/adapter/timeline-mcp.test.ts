import { Hono } from "hono";
import { expect, it } from "vite-plus/test";
import { createTimelineMcp, timelineMcpTokenKey } from "./timeline-mcp";
import type { AppTool, OpenParams } from "../domain/agent-port";

it("中継のトークンは実行元の会話の計画にだけ使え、実行を閉じると失効する", async () => {
  const app = new Hono();
  let nextToken = 0;
  const bridge = createTimelineMcp(
    "/tmp/runner.sock",
    "/app/relay.mjs",
    "/path/node",
    () => `test-token-${++nextToken}`,
  );
  bridge.register(app);
  const read: AppTool = {
    name: "timeline_read",
    description: "既存の計画を読む",
    input: {},
    alwaysLoad: true,
    handler: async (_input, context) => ({ text: context.conversationId, isError: false }),
  };
  const params = (id: string): OpenParams => ({
    cwd: "/app",
    provider: "codex",
    resume: true,
    sessionId: id,
    model: null,
    permissionMode: "default",
    appendSystemPrompt: "",
    context: { conversationId: id, projectId: "project", issueId: null },
    appTools: [read, { ...read, name: "issue_get" }],
    onQuestion: async () => ({}),
    onPermission: async () => ({ behavior: "allow" }),
  });
  const first = bridge.open(params("first"));
  const second = bridge.open(params("second"));
  const call = async (config: typeof first, name = "timeline_read") => {
    const response = await app.request("/timeline-mcp/tools", {
      method: "POST",
      headers: { "x-sukuna-timeline-token": config.env[timelineMcpTokenKey]! },
      body: JSON.stringify({ name, arguments: {} }),
    });
    return { status: response.status, body: await response.json() };
  };
  expect(await call(first)).toEqual({
    status: 200,
    body: {
      isError: false,
      content: [{ type: "text", text: "first" }],
      structuredContent: { sukunaAccepted: true },
    },
  });
  expect(await call(first, "issue_get")).toEqual({
    status: 200,
    body: {
      isError: true,
      content: [{ type: "text", text: "このツールは使えません。" }],
      structuredContent: { sukunaAccepted: false },
    },
  });
  bridge.close(first);
  expect(await call(first)).toEqual({ status: 401, body: { error: "実行が見つかりません。" } });
  expect(await call(second)).toEqual({
    status: 200,
    body: {
      isError: false,
      content: [{ type: "text", text: "second" }],
      structuredContent: { sukunaAccepted: true },
    },
  });
  bridge.close(second);
});
