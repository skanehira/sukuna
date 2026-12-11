import { fc, test } from "@fast-check/vitest";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { conversationEvents, conversations, projects } from "../../../../shared/db/schema";
import { eventSchema, runStateSchema, stopReasonSchema } from "../../../../shared/events";
import { reasonSchema } from "../../../../shared/inbox/schema";
import {
  createTempHome,
  openMigratedDatabase,
  removeTempHome,
  type OpenedDatabase,
} from "../../../../shared/db/test-helpers";
import type { InboxConversation, InboxProject } from "../domain/ports";
import { notificationBasis } from "../domain/notification-basis";
import { projectRelations } from "../domain/project-relations";
import { refreshRow } from "../usecase/refresh-row";
import { createInboxRepository } from "./inbox-repository";

let home: string;
let opened: OpenedDatabase;
beforeAll(() => {
  home = createTempHome();
  opened = openMigratedDatabase(home);
  opened.db
    .insert(projects)
    .values({ id: "p", name: "project-p", path: "/p", defaultBranch: "main" })
    .run();
});
afterAll(() => {
  opened?.close();
  if (home) removeTempHome(home);
});

const eventTypes = [
  ...eventSchema.options.map((option) => option.shape.type.value),
  "error",
  "unknown",
];
const payload = fc.record(
  {
    reason: fc.constantFrom(...stopReasonSchema.options),
    parent_tool_use_id: fc.constantFrom(null, "t"),
    origin: fc.constantFrom("developer", "flow", "answer_text"),
    name: fc.constantFrom("Bash", "Read"),
    input: fc.constant({ command: "vp test" }),
    tool_name: fc.constantFrom("Bash", "Edit"),
    text: fc.string({ minLength: 1, maxLength: 3 }),
    detail: fc.string({ maxLength: 3 }),
  },
  { requiredKeys: [], noNullPrototype: true },
);
const stored = fc
  .array(fc.record({ type: fc.constantFrom(...eventTypes), payload }), { maxLength: 25 })
  .chain((events) =>
    fc.record({
      events: fc.constant(events),
      lastReadSeq: fc.nat(events.length),
      runState: fc.constantFrom(...runStateSchema.options),
    }),
  );

test.prop([stored], { numRuns: 300 })(
  "一覧の行と通知の根拠は、会話のイベントをすべて読んだときと同じになる",
  ({ events, lastReadSeq, runState }) => {
    const id = "c";
    opened.db.delete(conversations).where(eq(conversations.id, id)).run();
    opened.db
      .insert(conversations)
      .values({
        id,
        projectId: "p",
        kind: "chat",
        cwd: "/p",
        runState,
        lastSeq: events.length,
        lastReadSeq,
        lastActivityAt: 1,
      })
      .run();
    events.forEach((event, index) =>
      opened.db
        .insert(conversationEvents)
        .values({ conversationId: id, seq: index + 1, ...event, createdAt: 10 + index })
        .run(),
    );
    const repository = createInboxRepository(() => opened.db);
    const deps = { repository, resetTime: () => "12:34" };
    const project = repository.load()._unsafeUnwrap().projects[0]!;
    const loaded = project.conversations[0]!;
    const full: InboxConversation = {
      ...loaded,
      events: opened.db
        .select()
        .from(conversationEvents)
        .where(eq(conversationEvents.conversationId, id))
        .orderBy(asc(conversationEvents.seq))
        .all(),
    };
    const readings = (conversation: InboxConversation) => {
      const within: InboxProject = { ...project, conversations: [conversation] };
      const row = refreshRow(projectRelations(within), conversation, deps, false);
      return {
        row,
        bases:
          row &&
          reasonSchema.options.map((reason) =>
            notificationBasis({ ...row, reason, section: "decision" }, conversation, undefined),
          ),
      };
    };
    expect(readings(loaded)).toEqual(readings(full));
  },
);
