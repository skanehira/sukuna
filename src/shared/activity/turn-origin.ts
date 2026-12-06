import { objectOf } from "./stage";

export type TurnEvent = { seq: number; type: string; payload: unknown };
export type TurnOrigin = "developer" | "flow";
export type LastTurn = { startSeq: number; origin: TurnOrigin | null };

const developerOrigins = ["developer", "stock", "queued", "interrupt", "answer_text"];
const subagentOutputTypes = ["assistant_text", "tool_use", "tool_result", "diff"];
const heldCounts = ["alive", "unresponsive"];
const memberCounts = [...heldCounts, "child"];

type Turn = { start: number; message: TurnEvent | null };
type Finished = { seq: number; enteredAt: number };

export function isSubagentRecord(event: TurnEvent): boolean {
  return (
    event.type === "subagent_started" ||
    event.type === "subagent_ended" ||
    (subagentOutputTypes.includes(event.type) && objectOf(event.payload).parent_tool_use_id != null)
  );
}

function messageOrigin(message: TurnEvent | undefined): TurnOrigin | null {
  if (message === undefined) return null;
  return developerOrigins.includes(String(objectOf(message.payload).origin)) ? "developer" : "flow";
}

function tasksCounted(event: TurnEvent, counts: readonly string[]): Set<string> {
  const tasks = objectOf(event.payload).tasks;
  return new Set(
    (Array.isArray(tasks) ? tasks : [])
      .map(objectOf)
      .filter((task) => counts.includes(String(task.counted)))
      .map((task) => String(task.task_id)),
  );
}

export function lastTurn(events: readonly TurnEvent[]): LastTurn | null {
  const turns: Turn[] = [];
  const messages: TurnEvent[] = [];
  const finished: Finished[] = [];
  const enteredAt = new Map<string, number>();
  let members = new Set<string>();
  let held = new Set<string>();
  let open = false;
  for (const event of events) {
    if (event.type === "turn_end") {
      open = false;
    } else if (event.type === "background_tasks") {
      const nextMembers = tasksCounted(event, memberCounts);
      for (const id of nextMembers) if (!members.has(id)) enteredAt.set(id, event.seq);
      const next = tasksCounted(event, heldCounts);
      for (const id of held)
        if (!nextMembers.has(id)) finished.push({ seq: event.seq, enteredAt: enteredAt.get(id)! });
      members = nextMembers;
      held = next;
    } else if (event.type === "user_message") {
      turns.push({ start: event.seq, message: event });
      messages.push(event);
      open = true;
    } else if (!open && !isSubagentRecord(event)) {
      turns.push({ start: event.seq, message: null });
      open = true;
    }
  }
  const origins: (TurnOrigin | null)[] = [];
  turns.forEach((turn, index) => {
    if (turn.message !== null) {
      origins.push(messageOrigin(turn.message));
      return;
    }
    const since = turns[index - 1]?.start ?? 0;
    const launchers = finished
      .filter((task) => task.seq > since && task.seq < turn.start)
      .map((task) => origins[turns.findLastIndex((other) => other.start <= task.enteredAt)]);
    origins.push(
      launchers.includes("developer")
        ? "developer"
        : launchers.includes("flow")
          ? "flow"
          : messageOrigin(messages.findLast((message) => message.seq < turn.start)),
    );
  });
  const last = turns.at(-1);
  return last === undefined ? null : { startSeq: last.start, origin: origins.at(-1)! };
}
