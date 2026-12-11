import type { OpenedDatabase } from "../db/open";
import { timelineImports } from "../db/schema";

export function seedTimelineImport(
  db: OpenedDatabase["db"],
  conversationId: string,
  input: { journal?: unknown[]; reports?: unknown[]; comments?: unknown[] },
) {
  db.insert(timelineImports)
    .values({
      conversationId,
      journal: input.journal ?? [],
      reports: input.reports ?? [],
      comments: input.comments ?? [],
    })
    .run();
}
