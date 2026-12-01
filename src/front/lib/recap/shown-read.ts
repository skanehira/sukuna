import { ReadTracking, type ReadBody } from "./read-tracking";

export class ShownRead {
  private tracking: ReadTracking;
  private visible: () => boolean;
  private shown = false;
  constructor(
    send: (body: ReadBody, keepalive: boolean) => Promise<void>,
    schedule: (fn: () => void, ms: number) => () => void,
    visible: () => boolean,
  ) {
    this.tracking = new ReadTracking(send, schedule);
    this.visible = visible;
  }
  show(seq: number): () => void {
    this.shown = true;
    this.tracking.visibility(this.visible());
    this.tracking.open(seq);
    return () => {
      this.shown = false;
      this.tracking.leave();
    };
  }
  received(seq: number): void {
    if (this.shown) this.tracking.received(seq);
  }
  visibility(visible: boolean): void {
    if (this.shown) this.tracking.visibility(visible);
  }
  pagehide(): void {
    if (this.shown) this.tracking.leave();
  }
}
