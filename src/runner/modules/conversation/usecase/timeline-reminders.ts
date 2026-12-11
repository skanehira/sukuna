import { timelineWriteTool } from "../../../../shared/progress/timeline-replay";

import type { FinishedTool } from "../domain/timeline-reminders";

export class TimelineReminders {
  private lastRequest = 0;
  private remindedInEmptyTurn = false;
  private completedOnRequest = -1;
  private requests = 0;

  startTurn() {
    this.lastRequest = this.requests;
    this.remindedInEmptyTurn = false;
    this.completedOnRequest = -1;
  }

  requestStarted() {
    this.requests++;
  }

  toolFinished(tool: FinishedTool, working: boolean, includesPlan: () => boolean) {
    if (!working) return;
    if (tool.name === timelineWriteTool && tool.succeeded) {
      this.lastRequest = this.requests;
      this.completedOnRequest = this.requests;
      return;
    }
    if (this.completedOnRequest === this.requests) return;
    const hasPlan = includesPlan();
    if (!hasPlan) {
      if (this.remindedInEmptyTurn) return;
      this.remindedInEmptyTurn = true;
      return "この会話には sukuna の計画がまだありません。複数の手順がある作業では計画を書いてください。";
    }
    if (this.requests - this.lastRequest < 8) return;
    this.lastRequest = this.requests;
    this.completedOnRequest = this.requests;
    return "sukuna の計画がしばらく更新されていません。作業の進み具合を計画に反映してください。";
  }
}
