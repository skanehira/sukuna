import type { WorkspaceError } from "./ports";

export const MAX_IMAGE_BYTES = 20_971_520;

export type ImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const EXTENSION = /\.(?:png|jpe?g|gif|webp)$/i;

function startsWith(bytes: Uint8Array, at: number, expected: readonly number[] | string): boolean {
  const codes =
    typeof expected === "string" ? Array.from(expected, (char) => char.charCodeAt(0)) : expected;
  return codes.every((code, index) => bytes[at + index] === code);
}

export function imageType(bytes: Uint8Array): ImageType | null {
  if (startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, 0, "GIF87a") || startsWith(bytes, 0, "GIF89a")) return "image/gif";
  if (startsWith(bytes, 0, "RIFF") && startsWith(bytes, 8, "WEBP")) return "image/webp";
  return null;
}

export function notImage(path: string): WorkspaceError {
  return { code: "invalid_input", message: `画像のファイルではありません: ${path}` };
}

export function imageExtensionError(path: string): WorkspaceError | null {
  return EXTENSION.test(path) ? null : notImage(path);
}

export function imageSizeError(path: string, size: number): WorkspaceError | null {
  return size > MAX_IMAGE_BYTES
    ? { code: "invalid_input", message: `画像が大きすぎます (上限 20 MB): ${path}` }
    : null;
}
