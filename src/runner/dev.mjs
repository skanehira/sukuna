import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nextWatchState, scanSources } from "./dev-watch.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

if (process.argv[2] === "--run") {
  if (!process.connected) process.exit(0);
  process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
  const { createServer } = await import("vite");
  const server = await createServer({
    configFile: false,
    root,
    envDir: false,
    cacheDir: join(root, "node_modules", ".vite-runner"),
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { entries: [] },
  });

  try {
    await server.ssrLoadModule("/src/runner/main.ts");
  } catch (error) {
    await server.close();
    throw error;
  }
} else {
  if (typeof process.send === "function" && !process.connected) process.exit(0);
  let stopping = false;
  let changes = Promise.resolve();

  function startRunner() {
    const child = fork(fileURLToPath(import.meta.url), ["--run"], {
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      detached: true,
    });
    return { child, ended: once(child, "close") };
  }

  let runner = startRunner();

  async function stopRunner(signal) {
    if (runner.child.exitCode === null && runner.child.signalCode === null) {
      runner.child.kill(signal);
    }
    await runner.ended;
  }

  const sources = ["src/runner", "src/shared", "src/server/modules/issue"].map((directory) =>
    join(root, directory),
  );
  let sourceState = nextWatchState(undefined, scanSources(sources)).state;
  const polling = setInterval(() => {
    if (stopping) return;
    const next = nextWatchState(sourceState, scanSources(sources));
    sourceState = next.state;
    if (!next.restart) return;
    changes = changes.then(async () => {
      if (stopping) return;
      await stopRunner("SIGTERM");
      if (!stopping) runner = startRunner();
    });
  }, 200);

  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    clearInterval(polling);
    try {
      await changes;
      await stopRunner(signal);
    } finally {
      if (process.connected) process.disconnect();
    }
  }

  process.once("disconnect", () => void shutdown("SIGTERM"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}
