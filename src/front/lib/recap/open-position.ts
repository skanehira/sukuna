export function openPosition<Event extends { seq: number; type: string }>(
  events: readonly Event[],
  lastReadSeq: number,
  working: boolean,
  visible: (event: Event) => boolean = () => true,
) {
  const unreadSeq =
    events.find(
      (event) =>
        event.seq > lastReadSeq &&
        event.type !== "user_message" &&
        event.type !== "retracted" &&
        visible(event),
    )?.seq ?? null;
  const lastUser = working
    ? undefined
    : events.findLast((event) => event.type === "user_message" && visible(event));
  const tail = working || (unreadSeq === null && !lastUser);
  return {
    seq: tail ? (events.findLast(visible)?.seq ?? null) : (unreadSeq ?? lastUser?.seq ?? null),
    unreadSeq,
    recent: unreadSeq !== null,
    tail,
  };
}
