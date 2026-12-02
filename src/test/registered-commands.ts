import { realpathSync } from "node:fs";
import type { CommandResult } from "../shared/command";
import type { ShellCommand } from "../runner/modules/conversation/adapter/scripted-agent";

export type RegisteredCommand = (opts: {
  cwd: string;
  signal: AbortSignal;
}) => CommandResult | Promise<CommandResult>;

export function registeredCommands(handlers: Record<string, RegisteredCommand>): ShellCommand {
  return async (command, opts) => {
    const handler = Object.hasOwn(handlers, command) ? handlers[command] : undefined;
    if (!handler)
      return { stdout: "", stderr: `登録の無いコマンドです: ${command}`, exitCode: 127 };
    return handler(opts);
  };
}

export function workingDirectory(cwd: string): CommandResult {
  try {
    return { stdout: `${realpathSync(cwd)}\n`, stderr: "", exitCode: 0 };
  } catch (error) {
    return {
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: 1,
    };
  }
}
