type VisibilityTarget = { visibility(visible: boolean): void };

export function watchVisibility(
  tab: Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
    readonly visibilityState: DocumentVisibilityState;
  },
  { conversations, notices }: { conversations: VisibilityTarget; notices: VisibilityTarget },
): () => void {
  const report = () => {
    const visible = tab.visibilityState === "visible";
    conversations.visibility(visible);
    notices.visibility(visible);
  };
  tab.addEventListener("visibilitychange", report);
  report();
  return () => tab.removeEventListener("visibilitychange", report);
}
