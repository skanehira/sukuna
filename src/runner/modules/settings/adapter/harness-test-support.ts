import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import type { HarnessGit } from "../domain/harness-git";

type Source = {
  branch: string | null;
  commit: string;
  files: Record<string, string>;
  failure?: string;
};

export class FakeHarnessGit implements HarnessGit {
  readonly sources = new Map<string, Source>();
  readonly calls: string[] = [];
  private mirrors = new Map<string, string>();
  private gate: Promise<void> | null = null;
  private open: (() => void) | null = null;
  private enter: (() => void) | null = null;
  entered: Promise<void> = Promise.resolve();
  hold() {
    this.gate = new Promise((resolve) => {
      this.open = resolve;
    });
    this.entered = new Promise((resolve) => {
      this.enter = resolve;
    });
  }
  private async wait() {
    this.enter?.();
    await this.gate;
  }
  releaseHold() {
    this.gate = null;
    this.open?.();
  }
  plugin(source: string, commit: string, plugin: unknown, branch: string | null = "main") {
    this.sources.set(source, {
      branch,
      commit,
      files: { ".claude-plugin/plugin.json": JSON.stringify(plugin) },
    });
  }
  private source(repository: string) {
    return this.sources.get(this.mirrors.get(repository) ?? "");
  }
  remoteUrl(repository: string) {
    this.calls.push("remote url");
    return Promise.resolve(ok(this.mirrors.get(repository) ?? ""));
  }
  async cloneMirror(source: string, repository: string) {
    this.calls.push(`clone ${source}`);
    await this.wait();
    const found = this.sources.get(source);
    if (!found || found.failure)
      return err({ message: found?.failure ?? `fatal: repository '${source}' does not exist` });
    mkdirSync(repository, { recursive: true });
    this.mirrors.set(repository, source);
    return ok(undefined);
  }
  async fetch(repository: string) {
    this.calls.push("fetch");
    await this.wait();
    const found = this.source(repository);
    return found?.failure ? err({ message: found.failure }) : ok(undefined);
  }
  headBranch(repository: string) {
    return Promise.resolve(ok(this.source(repository)?.branch ?? null));
  }
  branchCommit(repository: string) {
    return Promise.resolve(ok(this.source(repository)!.commit));
  }
  archive(repository: string, _commit: string, destination: string) {
    mkdirSync(destination, { recursive: true });
    for (const [path, text] of Object.entries(this.source(repository)!.files)) {
      mkdirSync(join(destination, path, ".."), { recursive: true });
      writeFileSync(join(destination, path), text);
    }
    return Promise.resolve(ok(undefined));
  }
}
