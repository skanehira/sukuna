import { objectOf } from "../activity/stage";
import { consultationMarker as marker } from "./draft";
import { timelineInputCommentSchema } from "./schema";

export function consultationInput(value: unknown) {
  const payload = objectOf(value);
  if (
    !["developer", "queued", "interrupt", "stock", "answer_text"].includes(
      String(payload.origin),
    ) ||
    typeof payload.text !== "string"
  )
    return { comments: [], texts: [] };
  if (!Array.isArray(payload.timeline_comments)) return { comments: [], texts: [payload.text] };
  return {
    comments: payload.timeline_comments.flatMap((value: unknown) => {
      const comment = timelineInputCommentSchema.safeParse(value);
      return comment.success ? [comment.data] : [];
    }),
    texts: Array.isArray(payload.timeline_legacy_texts)
      ? payload.timeline_legacy_texts.filter((text): text is string => typeof text === "string")
      : [],
  };
}

export function hasTimelineConsultation(payload: unknown): boolean {
  const { comments, texts } = consultationInput(payload);
  return (
    comments.length > 0 ||
    texts.some((text) => text.startsWith(marker) || text.includes("\n" + marker))
  );
}
