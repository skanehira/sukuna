import type { AnthyContext, AnthyPort, AnthySegment } from "./anthy-port";

export type FakeAnthy = {
  port: AnthyPort;
  commits: string[][];
  calls: string[];
  registered: [string, string][];
};

export function fakeAnthy(
  words: Record<string, string[]>,
  splits: Record<string, number[]> = {},
): FakeAnthy {
  const commits: string[][] = [];
  const calls: string[] = [];
  const registered: [string, string][] = [];
  const port: AnthyPort = {
    createContext(): AnthyContext {
      let reading: string[] = [];
      let lengths: number[] = [];
      const segments = (): AnthySegment[] => {
        let at = 0;
        return lengths.map((length) => {
          const part = reading.slice(at, at + length).join("");
          at += length;
          return { candidates: words[part] ?? [part], length };
        });
      };
      return {
        convert(text) {
          calls.push(`convert:${text}`);
          reading = Array.from(text);
          lengths = splits[text] ?? [reading.length];
          return segments();
        },
        resize(segment, delta) {
          calls.push(`resize:${segment}:${delta}`);
          const before = lengths.slice(0, segment).reduce((sum, length) => sum + length, 0);
          const next = lengths[segment] + delta;
          if (next < 1 || before + next > reading.length) return segments();
          const rest = reading.length - before - next;
          lengths = [...lengths.slice(0, segment), next, ...(rest > 0 ? [rest] : [])];
          return segments();
        },
        commit(choices) {
          calls.push(`commit:${choices.join(",")}`);
          commits.push(segments().map(({ candidates }, index) => candidates[choices[index]]));
        },
        release() {
          calls.push("release");
        },
      };
    },
    registerWord(reading, word) {
      registered.push([reading, word]);
    },
  };
  return { port, commits, calls, registered };
}
