import type { AnthyContext, AnthyPort } from "./anthy-port";
import type { AnthyRuntime, LearningFile } from "./anthy-wasm";

export type ImeEngine = {
  enabled(): boolean;
  toggle(): void;
  port(): AnthyPort | null;
  subscribe(listener: () => void): () => void;
  pagehide(): void;
};

export type ImeEngineDependencies = {
  request: typeof fetch;
  load(dictionary: Uint8Array, learning: readonly LearningFile[]): Promise<AnthyRuntime>;
  notify(message: string, kind: "error" | "info"): void;
  schedule(fn: () => void, ms: number): () => void;
};

const saveDelay = 2000;
const keepaliveLimit = 64 * 1024;
const learningUrl = "/api/ime/learning";

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  const message =
    typeof body === "object" && body !== null && "error" in body
      ? (body.error as { message?: unknown }).message
      : undefined;
  return typeof message === "string" ? message : fallback;
}

export function createImeEngine(deps: ImeEngineDependencies): ImeEngine {
  const listeners = new Set<() => void>();
  let enabled = false;
  let runtime: AnthyRuntime | null = null;
  let port: AnthyPort | null = null;
  let loading: Promise<void> | null = null;
  let saving = false;
  let saved = "";
  let timer: (() => void) | null = null;
  let sending = false;
  let changedWhileSending = false;
  let failing = false;
  const emit = () => listeners.forEach((listener) => listener());

  const body = (current: AnthyRuntime) =>
    JSON.stringify({
      files: current
        .learningFiles()
        .map(({ name, content }) => ({ name, content: toBase64(content) })),
    });

  const save = async () => {
    timer = null;
    if (!runtime) return;
    const next = body(runtime);
    if (next === saved) return;
    sending = true;
    try {
      const response = await deps.request(learningUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: next,
      });
      if (!response.ok) throw new Error(String(response.status));
      saved = next;
      failing = false;
    } catch {
      if (!failing) deps.notify("日本語入力の学習を保存できませんでした", "error");
      failing = true;
    } finally {
      sending = false;
      if (changedWhileSending) {
        changedWhileSending = false;
        changed();
      }
    }
  };

  const changed = () => {
    if (!saving) return;
    if (sending) {
      changedWhileSending = true;
      return;
    }
    timer ??= deps.schedule(() => void save(), saveDelay);
  };

  const observed = (anthy: AnthyPort): AnthyPort => ({
    createContext(): AnthyContext {
      const context = anthy.createContext();
      return {
        convert(reading) {
          const segments = context.convert(reading);
          changed();
          return segments;
        },
        resize(segment, delta) {
          const segments = context.resize(segment, delta);
          changed();
          return segments;
        },
        commit(choices) {
          context.commit(choices);
          changed();
        },
        release: () => context.release(),
      };
    },
    registerWord(reading, word) {
      anthy.registerWord(reading, word);
      changed();
    },
  });

  const readLearning = async (): Promise<LearningFile[] | null> => {
    try {
      const response = await deps.request(learningUrl);
      if (!response.ok) return null;
      const { files } = (await response.json()) as { files: { name: string; content: string }[] };
      return files.map(({ name, content }) => ({ name, content: fromBase64(content) }));
    } catch {
      return null;
    }
  };

  const load = async () => {
    const fallback = "日本語入力を準備できませんでした";
    const fail = (message: string) => {
      deps.notify(message, "error");
      enabled = false;
    };
    try {
      const [dictionary, learning] = await Promise.all([
        deps.request("/api/ime/dictionary"),
        readLearning(),
      ]);
      if (!dictionary.ok) {
        fail(await errorMessage(dictionary, fallback));
        return;
      }
      if (learning === null)
        deps.notify(
          "日本語入力の学習を読み込めませんでした。この画面では学習を保存しません",
          "error",
        );
      runtime = await deps.load(new Uint8Array(await dictionary.arrayBuffer()), learning ?? []);
      saving = learning !== null;
      saved = body(runtime);
      port = observed(runtime.port);
    } catch {
      fail(fallback);
    } finally {
      loading = null;
      emit();
    }
  };

  return {
    enabled: () => enabled,
    toggle() {
      enabled = !enabled;
      if (enabled && !port && !loading) loading = load();
      emit();
    },
    port: () => port,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    pagehide() {
      timer?.();
      timer = null;
      if (!runtime || !saving) return;
      const next = body(runtime);
      if (next === saved || new TextEncoder().encode(next).length > keepaliveLimit) return;
      void deps
        .request(learningUrl, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: next,
          keepalive: true,
        })
        .catch(() => {});
    },
  };
}
