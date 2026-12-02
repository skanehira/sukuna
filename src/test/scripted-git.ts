import type { CommandOptions, CommandResult } from "../shared/command";

export type ScriptedGitResponse = {
  match: RegExp;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  before?: () => void | Promise<void>;
  after?: () => void | Promise<void>;
};

export type ScriptedGitCall = { args: string[]; cwd: string; stdin?: string };

export class ScriptedGit {
  readonly calls: ScriptedGitCall[] = [];
  private pending: ScriptedGitResponse[];
  constructor(responses: ScriptedGitResponse[]) {
    this.pending = [...responses];
  }
  run(args: string[], opts: CommandOptions): Promise<CommandResult> {
    const line = args.join(" ");
    const index = this.pending.findIndex((response) => response.match.test(line));
    if (index < 0) throw new Error(`台本に無い git の呼び出しです: ${line} (${opts.cwd})`);
    const [response] = this.pending.splice(index, 1);
    this.calls.push({
      args: [...args],
      cwd: opts.cwd,
      ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
    });
    return (async () => {
      await response!.before?.();
      const result = {
        stdout: response!.stdout ?? "",
        stderr: response!.stderr ?? "",
        exitCode: response!.exitCode ?? 0,
      };
      await response!.after?.();
      return result;
    })();
  }
}
