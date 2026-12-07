import { posix } from "node:path";
import { err, ok, type Result } from "neverthrow";
import {
  imageExtensionError,
  imageSizeError,
  imageType,
  notImage,
  type ImageType,
} from "../domain/image-file";
import { guardPath } from "../domain/path-guard";
import type { FileSystemPort, WorkspaceDependencies, WorkspaceError } from "../domain/ports";
import { workspaceContext, type WorkspaceScope } from "./workspace-context";

export type ImageFile = { bytes: Uint8Array; type: ImageType; modified: number };

function missing(path: string): WorkspaceError {
  return { code: "not_found", message: `画像が見つかりません: ${path}` };
}

async function readImageAt(
  shown: string,
  absolutePath: string,
  fs: FileSystemPort,
): Promise<Result<ImageFile, WorkspaceError>> {
  const extension = imageExtensionError(shown);
  if (extension) return err(extension);
  const info = await fs.stat(absolutePath);
  if (info.isErr() || !info.value.file) return err(missing(shown));
  const size = imageSizeError(shown, info.value.size);
  if (size) return err(size);
  const bytes = await fs.read(absolutePath);
  if (bytes.isErr()) return err(missing(shown));
  const type = imageType(bytes.value);
  if (!type) return err(notImage(shown));
  return ok({ bytes: bytes.value, type, modified: info.value.modified });
}

export async function readLocalImage(
  path: string,
  fs: FileSystemPort,
): Promise<Result<ImageFile, WorkspaceError>> {
  if (!path || path.includes("\0") || !(path.startsWith("/") || path.startsWith("~/")))
    return err({
      code: "invalid_input",
      message: `画像の場所は絶対パスで書いてください: ${path}`,
    });
  const absolutePath = path.startsWith("~/") ? posix.join(fs.home, path.slice(2)) : path;
  return readImageAt(path, absolutePath, fs);
}

export async function readWorkspaceImage(
  scope: WorkspaceScope,
  path: string,
  deps: WorkspaceDependencies,
): Promise<Result<ImageFile, WorkspaceError>> {
  const context = await workspaceContext(scope, deps);
  if (context.isErr()) return err(context.error);
  const guarded = await guardPath(context.value.cwd, path, deps.fs, context.value.outside);
  if (guarded.isErr())
    return err(guarded.error.code === "not_found" ? missing(path) : guarded.error);
  return readImageAt(path, guarded.value.absolutePath, deps.fs);
}
