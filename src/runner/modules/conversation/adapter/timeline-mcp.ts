import { z } from "zod";
import type { Hono } from "hono";
import type { OpenParams } from "../domain/agent-port";
import { isTimelineTool } from "./timeline-tools";
import { historyToolSchema } from "./history-tools";

export const timelineMcpName = "sukuna_timeline";
export const importMcpName = "sukuna_import";
type RelayName = typeof timelineMcpName | typeof importMcpName;
export const timelineMcpTokenKey = "SUKUNA_TIMELINE_TOKEN";
export const isSessionMcpTool = (name: string) =>
  isTimelineTool(name) || historyToolSchema(name) !== undefined;

type RelayConfig = {
  command: string;
  args: string[];
  env: Record<string, string>;
  required: true;
  default_tools_approval_mode: "approve";
};

export interface TimelineMcp {
  open(params: OpenParams, server?: RelayName): RelayConfig;
  close(config: RelayConfig): void;
}

export function createTimelineMcp(
  socket: string,
  relayPath: string,
  node: string,
  createToken: () => string,
) {
  const sessions = new Map<string, Pick<OpenParams, "context" | "appTools">>();
  const mcp = {
    open({ context, appTools }, server = timelineMcpName) {
      const token = createToken();
      sessions.set(token, {
        context,
        appTools: appTools.filter(
          (tool) => isSessionMcpTool(tool.name) === (server === timelineMcpName),
        ),
      });
      return {
        command: node,
        args: [relayPath],
        env: { SUKUNA_TIMELINE_SOCKET: socket, [timelineMcpTokenKey]: token },
        required: true,
        default_tools_approval_mode: "approve",
      };
    },
    close(config) {
      sessions.delete(config.env[timelineMcpTokenKey]!);
    },
  } satisfies TimelineMcp;

  function register(app: Hono) {
    app.get("/timeline-mcp/tools", (c) => {
      const run = sessions.get(c.req.header("x-sukuna-timeline-token") ?? "");
      if (!run) return c.json({ error: "実行が見つかりません。" }, 401);
      return c.json({
        tools: run.appTools.map(({ name, description, input }) => ({
          name,
          description,
          inputSchema: z.toJSONSchema(z.strictObject(input), { io: "input" }),
        })),
      });
    });
    app.post("/timeline-mcp/tools", async (c) => {
      const token = c.req.header("x-sukuna-timeline-token") ?? "";
      const run = sessions.get(token);
      if (!run) return c.json({ error: "実行が見つかりません。" }, 401);
      const value = await c.req.json<unknown>().catch(() => null);
      const call = z
        .strictObject({ name: z.string(), arguments: z.unknown().optional() })
        .safeParse(value);
      if (sessions.get(token) !== run) return c.json({ error: "実行が見つかりません。" }, 401);
      const tool = call.success
        ? run.appTools.find(({ name }) => name === call.data.name)
        : undefined;
      const history = tool && historyToolSchema(tool.name);
      const args = call.success ? call.data.arguments : undefined;
      const input = history
        ? history.safeParse(args === undefined ? {} : args)
        : tool && z.strictObject(tool.input).safeParse(args ?? {});
      const result =
        tool && input?.success
          ? await tool.handler(input.data, run.context)
          : {
              text:
                history && input?.success === false
                  ? input.error.issues[0]!.message
                  : "このツールは使えません。",
              isError: true,
            };
      return c.json({
        isError: result.isError,
        content: [{ type: "text", text: result.text }],
        structuredContent: { sukunaAccepted: !result.isError },
      });
    });
  }

  return { ...mcp, register };
}
