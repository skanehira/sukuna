import type { ProjectSettings } from "../../../shared/api/project";
import type { FieldValue } from "../../buffer/line";
import { fieldProjectId } from "./project-setting-values";

type Pending = {
  value: FieldValue;
  scope?: string;
  result: Promise<ProjectSettings | void>;
};

export class SettingsSaves {
  private readonly pending = new Map<string, Pending>();
  private readonly inherited = new Set<string>();
  private held?: Map<string, Pending>;

  hold() {
    this.held = new Map(this.pending);
    return () => {
      this.held = undefined;
    };
  }

  clear = () => {
    this.held = undefined;
    this.pending.clear();
    this.inherited.clear();
  };

  take(projectIds: readonly string[]) {
    const next = new SettingsSaves();
    for (const [name, save] of this.held ?? this.pending) {
      const owner = fieldProjectId(name);
      if (owner && !projectIds.includes(owner)) continue;
      next.pending.set(name, save);
      next.inherited.add(name);
    }
    this.clear();
    return next;
  }

  savingModel(id: string) {
    return this.pending.has(`project.${id}.model`) || this.pending.has(`project.${id}.provider`);
  }

  async write(
    name: string,
    value: FieldValue,
    scope: string | undefined,
    send: () => Promise<ProjectSettings | void>,
  ) {
    if (this.pending.has(name)) return;
    const save = { value, scope, result: send() };
    this.pending.set(name, save);
    this.held?.set(name, save);
    try {
      await save.result;
    } finally {
      if (this.pending.get(name) === save) this.pending.delete(name);
    }
  }

  resume(name: string, apply?: (saved: ProjectSettings) => Promise<void>, conflict?: () => void) {
    const save = this.pending.get(name);
    if (!save || !this.inherited.delete(name)) return;
    const current = () => this.pending.get(name) === save;
    const result = save.result
      .then(
        async (saved) => {
          if (saved && current()) await apply?.(saved);
        },
        (error: unknown) => {
          if (current()) conflict?.();
          throw error;
        },
      )
      .finally(() => {
        if (current()) this.pending.delete(name);
      });
    return { value: save.value, scope: save.scope, result };
  }
}
