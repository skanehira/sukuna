import type { AnthyContext, AnthyPort, AnthySegment } from "./anthy-port";
import { toKana, toKatakana } from "./romaji";

type Piece =
  | { kind: "kana"; romaji: string }
  | { kind: "latin"; text: string; closed: boolean }
  | { kind: "confirmed"; text: string };
type CompletionItem = { text: string; single: boolean };
export type PreeditPart = { text: string; focus: boolean };
export type CandidateWindowModel = {
  kind: "conversion" | "completion";
  candidates: string[];
  selected: number | null;
  anchor: number;
};

const isUpper = (char: string) => /^[A-Z]$/.test(char);
const isKanaReading = (text: string) => /^[ぁ-ゖー]+$/.test(text);

export function registrable(reading: string, text: string, baseline: string): boolean {
  const length = Array.from(reading).length;
  return (
    text !== baseline &&
    text !== reading &&
    !/\s/.test(text) &&
    !text.startsWith("#") &&
    length >= 2 &&
    length <= 12 &&
    isKanaReading(reading)
  );
}

export class ImeSession {
  private pieces: Piece[] = [];
  private asciiMode = false;
  private conversion: {
    piece: number;
    reading: string;
    baseline: string;
    segments: AnthySegment[];
    focus: number;
    choices: number[];
    windowOpen: boolean;
  } | null = null;
  private completion: { reading: string; items: CompletionItem[]; index: number } | null = null;
  private context: { port: AnthyPort; anthy: AnthyContext } | null = null;

  private readonly port: () => AnthyPort | null;

  constructor(port: () => AnthyPort | null) {
    this.port = port;
  }

  dispose(): void {
    this.context?.anthy.release();
    this.context = null;
  }

  empty(): boolean {
    return this.conversion === null && this.composedText() === "";
  }
  converting(): boolean {
    return this.conversion !== null;
  }
  ascii(): boolean {
    return this.asciiMode;
  }
  completionShown(): boolean {
    return this.completion !== null;
  }
  completionSelected(): boolean {
    return (this.completion?.index ?? 0) > 0;
  }

  preedit(): PreeditPart[] {
    if (this.completion && this.completion.index > 0)
      return [{ text: this.completion.items[this.completion.index - 1].text, focus: false }];
    return this.pieces.flatMap((piece, index): PreeditPart[] => {
      if (this.conversion?.piece === index)
        return this.selectedTexts().map((text, segment) => ({
          text,
          focus: segment === this.conversion?.focus,
        }));
      return [{ text: this.pieceText(piece, true), focus: false }];
    });
  }

  window(): CandidateWindowModel | null {
    const conversion = this.conversion;
    if (conversion?.windowOpen) {
      const parts = this.preedit();
      const anchor = parts
        .slice(
          0,
          parts.findIndex(({ focus }) => focus),
        )
        .reduce((sum, { text }) => sum + text.length, 0);
      return {
        kind: "conversion",
        candidates: conversion.segments[conversion.focus].candidates,
        selected: conversion.choices[conversion.focus],
        anchor,
      };
    }
    if (!this.completion) return null;
    return {
      kind: "completion",
      candidates: this.completion.items.map(({ text }) => text),
      selected: this.completion.index > 0 ? this.completion.index - 1 : null,
      anchor: 0,
    };
  }

  type(char: string): string {
    let committed = this.commitCompletion();
    if (this.conversion) committed += this.commitAll();
    committed += this.input(char);
    this.refreshCompletion();
    return committed;
  }

  toggleAscii(): string {
    let committed = this.commitCompletion();
    if (this.conversion) committed += this.commitAll();
    const tail = this.pieces.at(-1);
    if (this.asciiMode) {
      this.asciiMode = false;
      if (tail?.kind === "latin") tail.closed = true;
    } else {
      this.asciiMode = true;
      this.pieces.push({ kind: "latin", text: "", closed: false });
    }
    this.refreshCompletion();
    return committed;
  }

  convert(): "converted" | "loading" {
    if (this.conversion) {
      this.stepCandidate(1);
      return "converted";
    }
    const index = this.pieces.findIndex(({ kind }) => kind === "kana");
    if (this.inLatin() || index < 0) {
      this.input(" ");
      return "converted";
    }
    if (!this.anthy()) return "loading";
    this.completion = null;
    this.startConversion(index);
    return "converted";
  }

  refresh(): void {
    if (!this.completion) this.refreshCompletion();
  }

  select(index: number): void {
    if (this.conversion) {
      const count = this.conversion.segments[this.conversion.focus].candidates.length;
      if (index >= 0 && index < count) this.conversion.choices[this.conversion.focus] = index;
      return;
    }
    if (this.completion && index >= 0 && index < this.completion.items.length)
      this.completion.index = index + 1;
  }

  nextCandidate(): void {
    this.selectCandidate(1);
  }
  prevCandidate(): void {
    this.selectCandidate(-1);
  }
  nextSegment(): void {
    if (this.conversion)
      this.conversion.focus = Math.min(
        this.conversion.focus + 1,
        this.conversion.segments.length - 1,
      );
  }
  prevSegment(): void {
    if (this.conversion) this.conversion.focus = Math.max(this.conversion.focus - 1, 0);
  }
  expand(): void {
    this.resize(1);
  }
  shrink(): void {
    this.resize(-1);
  }

  commit(): string | null {
    const completed = this.commitCompletion();
    if (completed) return completed;
    if (!this.conversion) return this.finish();
    this.commitActive();
    const next = this.pieces.findIndex(({ kind }) => kind === "kana");
    if (next >= 0 && this.startConversion(next)) return null;
    return this.finish();
  }

  commitAll(): string {
    const completed = this.commitCompletion();
    if (completed) return completed;
    if (this.conversion) {
      this.commitActive();
      for (
        let next = this.pieces.findIndex(({ kind }) => kind === "kana");
        next >= 0;
        next = this.pieces.findIndex(({ kind }) => kind === "kana")
      ) {
        if (this.startConversion(next)) this.commitActive();
        else this.pieces[next] = { kind: "confirmed", text: "" };
      }
    }
    return this.finish();
  }

  cancel(): void {
    if (this.conversion) {
      this.conversion = null;
      this.refreshCompletion();
      return;
    }
    this.reset();
  }

  cancelCompletion(): void {
    if (this.completionSelected()) this.reset();
  }

  clear(): void {
    this.reset();
  }

  backspace(): void {
    if (this.completion && this.completion.index > 0) {
      this.completion.index = 0;
      return;
    }
    if (this.conversion) return;
    const tail = this.pieces.at(-1);
    if (!tail || tail.kind === "confirmed") return;
    if (tail.kind === "latin") {
      tail.text = tail.text.slice(0, -1);
      if (tail.text === "") this.pieces.pop();
    } else {
      const before = Array.from(toKana(tail.romaji, true)).length;
      while (tail.romaji.length > 0) {
        tail.romaji = tail.romaji.slice(0, -1);
        const kana = toKana(tail.romaji, true);
        if (!/[A-Za-z]$/.test(kana) && Array.from(kana).length < before) break;
      }
      if (tail.romaji === "") this.pieces.pop();
    }
    this.refreshCompletion();
  }

  katakana(): string {
    if (!this.readingOnly()) return "";
    const reading = this.reading();
    if (reading === "") return "";
    const katakana = toKatakana(reading);
    const baseline = this.ordinaryText(reading);
    this.learnSingle(reading, katakana);
    if (baseline !== null) this.register(reading, katakana, baseline);
    this.reset();
    return katakana;
  }

  alphabet(): string {
    if (!this.readingOnly()) return "";
    const text = this.pieces.map((piece) => (piece.kind === "kana" ? piece.romaji : "")).join("");
    if (text === "") return "";
    this.reset();
    return text;
  }

  private anthy(): AnthyContext | null {
    const port = this.port();
    if (!port) return null;
    if (this.context?.port !== port) {
      this.context?.anthy.release();
      this.context = { port, anthy: port.createContext() };
    }
    return this.context.anthy;
  }

  private pieceText(piece: Piece, inProgress: boolean): string {
    return piece.kind === "kana" ? toKana(piece.romaji, inProgress) : piece.text;
  }

  private composedText(): string {
    return this.pieces.map((piece) => this.pieceText(piece, true)).join("");
  }

  private selectedTexts(): string[] {
    const conversion = this.conversion;
    if (!conversion) return [];
    return conversion.segments.map(
      ({ candidates }, index) => candidates[conversion.choices[index]],
    );
  }

  private inLatin(): boolean {
    const tail = this.pieces.at(-1);
    return this.asciiMode || (tail?.kind === "latin" && !tail.closed);
  }

  private readingOnly(): boolean {
    const pieces = this.pieces.filter((piece) => !this.emptyLatin(piece));
    return pieces.length > 0 && pieces.every(({ kind }) => kind === "kana");
  }

  private emptyLatin(piece: Piece): boolean {
    return piece.kind === "latin" && piece.text === "";
  }

  private reading(): string {
    return this.pieces.map((piece) => (piece.kind === "kana" ? toKana(piece.romaji) : "")).join("");
  }

  private input(char: string): string {
    const tail = this.pieces.at(-1);
    if (this.asciiMode) {
      if (tail?.kind === "latin") tail.text += char;
      else this.pieces.push({ kind: "latin", text: char, closed: false });
      return "";
    }
    if (tail?.kind === "latin" && !tail.closed) {
      tail.text += char;
      return "";
    }
    if (isUpper(char)) {
      const committed = this.pieces.length > 0 ? this.finish() : "";
      this.pieces.push({ kind: "latin", text: char, closed: false });
      return committed;
    }
    if (tail?.kind === "kana") tail.romaji += char;
    else this.pieces.push({ kind: "kana", romaji: char });
    return "";
  }

  private startConversion(index: number): boolean {
    const piece = this.pieces[index];
    const anthy = this.anthy();
    if (piece.kind !== "kana" || !anthy) return false;
    const reading = toKana(piece.romaji);
    if (reading === "") return false;
    const segments = anthy.convert(reading);
    this.conversion = {
      piece: index,
      reading,
      baseline: segments.map(({ candidates }) => candidates[0]).join(""),
      segments,
      focus: 0,
      choices: segments.map(() => 0),
      windowOpen: false,
    };
    return true;
  }

  private commitActive(): void {
    const conversion = this.conversion;
    if (!conversion) return;
    const text = this.selectedTexts().join("");
    this.anthy()?.commit(conversion.choices);
    this.register(conversion.reading, text, conversion.baseline);
    this.pieces[conversion.piece] = { kind: "confirmed", text };
    this.conversion = null;
  }

  private stepCandidate(step: number): void {
    const conversion = this.conversion;
    if (!conversion) return;
    const count = conversion.segments[conversion.focus].candidates.length;
    conversion.choices[conversion.focus] =
      (conversion.choices[conversion.focus] + step + count) % count;
    conversion.windowOpen = true;
  }

  private selectCandidate(step: number): void {
    if (this.conversion) {
      this.stepCandidate(step);
      return;
    }
    if (!this.completion) return;
    const count = this.completion.items.length + 1;
    this.completion.index = (this.completion.index + step + count) % count;
  }

  private resize(delta: number): void {
    const conversion = this.conversion;
    const anthy = this.anthy();
    if (!conversion || !anthy) return;
    conversion.segments = anthy.resize(conversion.focus, delta);
    conversion.choices = conversion.segments.map(() => 0);
    conversion.focus = Math.min(conversion.focus, conversion.segments.length - 1);
  }

  private finish(): string {
    const text = this.pieces.map((piece) => this.pieceText(piece, false)).join("");
    this.reset();
    return text;
  }

  private reset(): void {
    this.pieces = [];
    this.asciiMode = false;
    this.conversion = null;
    this.completion = null;
  }

  private singleSegment(reading: string): AnthySegment[] {
    const anthy = this.anthy();
    if (!anthy) return [];
    let segments = anthy.convert(reading);
    const total = Array.from(reading).length;
    for (let attempt = 0; attempt < 8 && segments.length > 1; attempt++)
      segments = anthy.resize(0, total - segments[0].length);
    return segments;
  }

  private ordinaryText(reading: string): string | null {
    const segments = this.anthy()?.convert(reading);
    return segments ? segments.map(({ candidates }) => candidates[0]).join("") : null;
  }

  private register(reading: string, text: string, baseline: string): void {
    if (registrable(reading, text, baseline)) this.port()?.registerWord(reading, text);
  }

  private learnSingle(reading: string, text: string): void {
    if (!isKanaReading(reading)) return;
    const segments = this.singleSegment(reading);
    if (segments.length !== 1) return;
    const index = segments[0].candidates.indexOf(text);
    if (index >= 0) this.anthy()?.commit([index]);
  }

  private refreshCompletion(): void {
    this.completion = null;
    if (this.conversion || this.asciiMode) return;
    const [piece, ...rest] = this.pieces.filter((candidate) => !this.emptyLatin(candidate));
    if (piece?.kind !== "kana" || rest.length > 0) return;
    const reading = toKana(piece.romaji);
    const anthy = this.anthy();
    if (reading === "" || /[A-Za-z]/.test(reading) || !anthy) return;
    const best = anthy
      .convert(reading)
      .map(({ candidates }) => candidates[0])
      .join("");
    const items: CompletionItem[] = [{ text: best, single: false }];
    const segments = this.singleSegment(reading);
    if (segments.length === 1)
      for (const candidate of segments[0].candidates)
        if (!items.some(({ text }) => text === candidate))
          items.push({ text: candidate, single: true });
    this.completion = { reading, items, index: 0 };
  }

  private commitCompletion(): string {
    const completion = this.completion;
    if (!completion || completion.index === 0) return "";
    const item = completion.items[completion.index - 1];
    if (item.single) {
      this.learnSingle(completion.reading, item.text);
      this.register(completion.reading, item.text, completion.items[0].text);
    } else {
      const segments = this.anthy()?.convert(completion.reading) ?? [];
      this.anthy()?.commit(segments.map(() => 0));
    }
    this.reset();
    return item.text;
  }
}
