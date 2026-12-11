import type {
  CompletionAnswer,
  CompletionSource,
  CompletionSpec,
} from "../../buffer/completion-window";
import { createDirectoryListings, matchDirectoryEntries } from "../../buffer/directory-listings";
import { ConversationApiError } from "./api";
import {
  directoryItem,
  fileItem,
  matchFiles,
  matchSkills,
  skillItem,
  splitPathTerm,
} from "./completion-sources";
import type { ConversationEnvironment } from "./session";
import type { Commands, ConversationApi } from "./types";

export type CompletionApi = Pick<ConversationApi, "commands" | "files" | "directory">;
export type CompletionClock = Pick<ConversationEnvironment, "now" | "schedule">;

type SkillList = { commands: Commands["commands"] | null; failure: string | null };
type Skills = {
  list: SkillList;
  holders: number;
  request: number;
  cancelRetry: (() => void) | null;
  listeners: Set<() => void>;
};
type Files =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; files: string[]; truncated: boolean }
  | { kind: "failed"; message: string };

const skillsTimeoutMs = 30_000;
const skillsRetryMs = 1_000;
const reason = (error: unknown) => (error instanceof Error ? error.message : "操作に失敗しました");

export class ConversationCompletion {
  private readonly conversations = new Map<string, Skills>();
  private readonly api: CompletionApi;
  private readonly clock: CompletionClock;

  constructor(api: CompletionApi, clock: CompletionClock) {
    this.api = api;
    this.clock = clock;
  }

  show(id: string): () => void {
    const release = this.hold(id);
    this.loadSkills(id);
    return release;
  }

  providerChanged(id: string): void {
    const skills = this.skills(id);
    skills.list = { commands: null, failure: null };
    this.stopSkills(skills);
    skills.listeners.forEach((listener) => listener());
    if (skills.holders > 0) this.loadSkills(id);
  }

  spec(id: string): CompletionSpec {
    const skills = this.skills(id);
    const changed = () => skills.listeners.forEach((listener) => listener());
    return {
      sources: [this.skillSource(skills), this.fileSource(id, changed)],
      subscribe: (listener) => {
        skills.listeners.add(listener);
        const release = this.show(id);
        return () => {
          skills.listeners.delete(listener);
          release();
        };
      },
    };
  }

  private skills(id: string): Skills {
    let skills = this.conversations.get(id);
    if (!skills) {
      skills = {
        list: { commands: null, failure: null },
        holders: 0,
        request: 0,
        cancelRetry: null,
        listeners: new Set(),
      };
      this.conversations.set(id, skills);
    }
    return skills;
  }

  private hold(id: string): () => void {
    const skills = this.skills(id);
    skills.holders += 1;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      skills.holders -= 1;
      if (skills.holders === 0) this.stopSkills(skills);
    };
  }

  private stopSkills(skills: Skills): void {
    skills.request += 1;
    skills.cancelRetry?.();
    skills.cancelRetry = null;
  }

  private loadSkills(id: string): void {
    const skills = this.skills(id);
    this.stopSkills(skills);
    const request = skills.request;
    const started = this.clock.now();
    skills.list = { ...skills.list, failure: null };
    const settle = (list: SkillList) => {
      skills.list = list;
      skills.listeners.forEach((listener) => listener());
    };
    const ask = () => {
      this.api.commands(id).then(
        (response) => {
          if (request !== skills.request) return;
          if (!response.loading) settle({ commands: response.commands, failure: null });
          else if (this.clock.now() - started >= skillsTimeoutMs)
            settle({
              ...skills.list,
              failure: "スキルの一覧を読み込めませんでした: 30 秒たっても届きませんでした",
            });
          else skills.cancelRetry = this.clock.schedule(ask, skillsRetryMs);
        },
        (error: unknown) => {
          if (request !== skills.request) return;
          settle({
            ...skills.list,
            failure:
              error instanceof ConversationApiError
                ? error.message
                : `スキルの一覧を読み込めませんでした: ${reason(error)}`,
          });
        },
      );
    };
    ask();
  }

  private skillSource(skills: Skills): CompletionSource {
    return {
      char: "/",
      anywhere: false,
      name: "スキル",
      query: (term) => {
        const { commands, failure } = skills.list;
        if (failure !== null) return { kind: "message", text: failure };
        if (commands === null) return { kind: "message", text: "スキルを読み込んでいます…" };
        return { kind: "items", items: matchSkills(commands, term).map(skillItem) };
      },
    };
  }

  private fileSource(id: string, changed: () => void): CompletionSource {
    let files: Files = { kind: "idle" };
    const load = () => {
      const loading: Files = { kind: "loading" };
      files = loading;
      this.api.files(id).then(
        (list) => {
          if (files !== loading) return;
          files = { kind: "ready", ...list };
          changed();
        },
        (error: unknown) => {
          if (files !== loading) return;
          files = { kind: "failed", message: reason(error) };
          changed();
          files = { kind: "idle" };
        },
      );
    };
    const directories = this.directorySource(id, changed);
    return {
      char: "@",
      anywhere: true,
      name: "ファイル",
      query: (term) => {
        const path = splitPathTerm(term);
        if (path) return directories(path.directory, path.prefix);
        if (files.kind === "idle") load();
        if (files.kind === "failed")
          return {
            kind: "message",
            text: `ファイルの一覧を読み込めませんでした: ${files.message}`,
          };
        if (files.kind !== "ready") return { kind: "message", text: "ファイルを読み込んでいます…" };
        return {
          kind: "items",
          items: matchFiles(files.files, term).map(fileItem),
          ...(files.truncated
            ? { note: "ファイルが多いため、先頭の 20,000 件から探しています" }
            : {}),
        };
      },
    };
  }

  private directorySource(
    id: string,
    changed: () => void,
  ): (directory: string, prefix: string) => CompletionAnswer {
    const lookup = createDirectoryListings(
      (directory) => this.api.directory(id, directory),
      changed,
    );
    return (directory, prefix) => {
      const state = lookup(directory);
      if (state.kind === "failed")
        return {
          kind: "message",
          text: `ファイルの一覧を読み込めませんでした: ${reason(state.error)}`,
        };
      if (state.kind === "loading") return { kind: "message", text: "ファイルを読み込んでいます…" };
      const { listing } = state;
      if (listing.status === "unreadable")
        return { kind: "message", text: `ディレクトリを読めません: ${directory}` };
      return {
        kind: "items",
        items: matchDirectoryEntries(listing.entries, prefix).map((entry) =>
          directoryItem(directory, entry),
        ),
        ...(listing.truncated
          ? { note: "項目が多いため、名前の順の先頭 5,000 件から探しています" }
          : {}),
      };
    };
  }
}
