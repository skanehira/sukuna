import { compareUrgentCards } from "../../../../shared/inbox/order";
import type { CardSign, InboxCard, ProjectsResponse } from "../../../../shared/inbox/schema";
import type { InboxDependencies, InboxSnapshot } from "../domain/ports";
import { projectCards } from "./build-inbox";

const counted = ["decision", "instruction", "working"] as const;

export function buildTree(snapshot: InboxSnapshot, deps: InboxDependencies): ProjectsResponse {
  const boards = snapshot.projects.map((project) => ({
    project,
    cards: projectCards(project, deps, snapshot.flowPaused),
  }));
  const signOf = (cards: ReadonlyMap<string, InboxCard>, key: string) => {
    const card = cards.get(key);
    return { sign: card?.sign ?? ("waiting" as CardSign), unread: card?.unread ?? false };
  };
  const terminals = deps.terminals?.() ?? [];
  return {
    urgent: boards
      .flatMap(({ cards }) => cards.filter(({ column }) => column === "urgent"))
      .map(({ card }) => card)
      .sort(compareUrgentCards)
      .map((card) => ({
        key: card.key,
        kind: card.kind,
        id: card.id,
        project: card.project,
        title: card.title,
        sign: card.sign,
        unread: card.unread,
        issue: card.issue === null ? null : { number: card.issue.number, state: card.issue.state },
      })),
    projects: boards.map(({ project: p, cards }) => {
      const cardsByKey = new Map(cards.map(({ card }) => [card.key, card]));
      return {
        id: p.id,
        name: p.name,
        flowPaused: p.flowPaused || snapshot.flowPaused,
        counts: Object.fromEntries(
          counted.map((sign) => [sign, cards.filter(({ card }) => card.sign === sign).length]),
        ) as Record<(typeof counted)[number], number>,
        conversations: p.conversations
          .filter((c) => c.kind === "chat" && c.closedAt === null)
          .map((c) => ({
            id: c.id,
            title: c.title ?? "",
            ...signOf(cardsByKey, `conversation:${c.id}`),
          })),
        issues: p.issues
          .filter((i) => i.state !== "done" && i.state !== "withdrawn")
          .sort((a, b) => a.number - b.number)
          .map((i) => ({
            id: i.id,
            number: i.number,
            title: i.title,
            state: i.state,
            ...signOf(cardsByKey, `issue:${i.id}`),
          })),
        terminals: terminals
          .filter((terminal) => terminal.projectId === p.id)
          .map(({ id, worktreeId, name }) => ({ id, worktreeId, name })),
      };
    }),
    homeTerminals: terminals
      .filter((terminal) => terminal.projectId === null)
      .map(({ id, name }) => ({ id, name })),
  };
}
