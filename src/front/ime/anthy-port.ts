export type AnthySegment = { candidates: string[]; length: number };

export type AnthyContext = {
  convert(reading: string): AnthySegment[];
  resize(segment: number, delta: number): AnthySegment[];
  commit(choices: readonly number[]): void;
  release(): void;
};

export type AnthyPort = {
  createContext(): AnthyContext;
  registerWord(reading: string, word: string): void;
};
