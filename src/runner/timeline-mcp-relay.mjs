import { request } from "node:http";
import { createInterface } from "node:readline";

const socketPath = process.env.SUKUNA_TIMELINE_SOCKET;
const token = process.env.SUKUNA_TIMELINE_TOKEN;

function tools(input) {
  return new Promise((resolve, reject) => {
    if (!socketPath || !token) {
      reject(new Error("タイムラインの中継設定がありません。"));
      return;
    }
    const req = request(
      {
        socketPath,
        path: "/timeline-mcp/tools",
        method: input === undefined ? "GET" : "POST",
        headers: { "x-sukuna-timeline-token": token, "content-type": "application/json" },
        timeout: 5_000,
      },
      async (response) => {
        try {
          if (response.statusCode !== 200) throw new Error("タイムラインに接続できません。");
          let body = "";
          response.setEncoding("utf8");
          for await (const chunk of response) body += chunk;
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("timeout", () => req.destroy(new Error("タイムラインに接続できません。")));
    req.on("error", reject);
    req.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

function reply(id, body) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
}

const supportedVersions = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
async function serve(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    reply(null, { error: { code: -32700, message: "JSON を読み取れません。" } });
    return;
  }
  if (!message || message.id === undefined) return;
  const { id, method, params } = message;
  try {
    if (method === "initialize") {
      await tools();
      reply(id, {
        result: {
          protocolVersion: supportedVersions.includes(params?.protocolVersion)
            ? params.protocolVersion
            : supportedVersions.at(-1),
          capabilities: { tools: {} },
          serverInfo: { name: "sukuna_timeline", version: "1.0.0" },
        },
      });
    } else if (method === "tools/list") {
      reply(id, { result: await tools() });
    } else if (method === "tools/call") {
      reply(id, { result: await tools({ name: params?.name, arguments: params?.arguments }) });
    } else if (method === "ping") {
      reply(id, { result: {} });
    } else {
      reply(id, { error: { code: -32601, message: "この操作は使えません。" } });
    }
  } catch {
    const text = "タイムラインに接続できません。";
    reply(
      id,
      method === "tools/call"
        ? {
            result: {
              isError: true,
              content: [{ type: "text", text }],
              structuredContent: { sukunaAccepted: false },
            },
          }
        : { error: { code: -32000, message: text } },
    );
  }
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on(
  "line",
  (line) => void serve(line),
);
