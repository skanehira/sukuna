export class ManualClock {
  time: number;
  private timers = new Map<number, { at: number; callback: () => void | Promise<void> }>();
  private next = 0;
  constructor(start = 0) {
    this.time = start;
  }
  now = () => this.time;
  setTimeout = (callback: () => void | Promise<void>, milliseconds: number): (() => void) => {
    const id = ++this.next;
    this.timers.set(id, { at: this.time + milliseconds, callback });
    return () => {
      this.timers.delete(id);
    };
  };
  async advance(milliseconds: number): Promise<void> {
    const target = this.time + milliseconds;
    for (;;) {
      let due: [number, { at: number; callback: () => void | Promise<void> }] | undefined;
      for (const entry of this.timers)
        if (entry[1].at <= target && (!due || entry[1].at < due[1].at)) due = entry;
      if (!due) break;
      this.timers.delete(due[0]);
      this.time = due[1].at;
      await due[1].callback();
    }
    this.time = target;
  }
}
