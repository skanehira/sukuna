type VisibilityTarget = { visibility(visible: boolean): void };

export function watchVisibility(
  tab: Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
    readonly visibilityState: DocumentVisibilityState;
  },
  {
    conversations,
    notifications,
  }: { conversations: VisibilityTarget; notifications: VisibilityTarget },
): () => void {
  const report = () => {
    const visible = tab.visibilityState === "visible";
    conversations.visibility(visible);
    notifications.visibility(visible);
  };
  tab.addEventListener("visibilitychange", report);
  report();
  return () => tab.removeEventListener("visibilitychange", report);
}
