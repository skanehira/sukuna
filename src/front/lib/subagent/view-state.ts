import type { RecordTarget } from "../../buffer/controller";

export type SubagentViewSnapshot = {
  groups: ReadonlySet<number>;
  results: ReadonlySet<number>;
  diffs: ReadonlySet<number>;
  placement: RecordTarget | undefined;
};

function toggled(values: ReadonlySet<number>, seq: number): Set<number> {
  const next = new Set(values);
  if (!next.delete(seq)) next.add(seq);
  return next;
}

export class SubagentViewState {
  private value: SubagentViewSnapshot = {
    groups: new Set(),
    results: new Set(),
    diffs: new Set(),
    placement: undefined,
  };
  private listeners = new Set<() => void>();
  snapshot = (): SubagentViewSnapshot => this.value;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private set(change: Partial<SubagentViewSnapshot>): void {
    this.value = { ...this.value, ...change };
    this.listeners.forEach((listener) => listener());
  }
  toggleGroup = (seq: number): void => this.set({ groups: toggled(this.value.groups, seq) });
  openGroup = (seq: number): void => this.set({ groups: new Set([...this.value.groups, seq]) });
  toggleResult = (seq: number): void => this.set({ results: toggled(this.value.results, seq) });
  openDiff = (seq: number): void => this.set({ diffs: new Set([...this.value.diffs, seq]) });
  place = (record: RecordTarget | undefined): void => this.set({ placement: record });
}
