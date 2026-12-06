export type AnthyModule = {
  FS: {
    mkdirTree(path: string): void;
    writeFile(path: string, data: Uint8Array | string): void;
    readFile(path: string): Uint8Array;
    unlink(path: string): void;
  };
  ENV: Record<string, string>;
  HEAP32: Int32Array;
  UTF8ToString(pointer: number): string;
  stringToUTF8(text: string, pointer: number, size: number): void;
  lengthBytesUTF8(text: string): number;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _anthy_init(): number;
  _anthy_create_context(): number;
  _anthy_release_context(context: number): void;
  _anthy_context_set_encoding(context: number, encoding: number): number;
  _anthy_set_string(context: number, text: number): number;
  _anthy_get_stat(context: number, stat: number): number;
  _anthy_get_segment_stat(context: number, segment: number, stat: number): number;
  _anthy_get_segment(
    context: number,
    segment: number,
    candidate: number,
    buffer: number,
    size: number,
  ): number;
  _anthy_resize_segment(context: number, segment: number, delta: number): void;
  _anthy_commit_segment(context: number, segment: number, candidate: number): number;
};

export default function createAnthy(options?: {
  preRun?: ((module: AnthyModule) => void)[];
  print?(text: string): void;
  printErr?(text: string): void;
}): Promise<AnthyModule>;
