import { act, render } from "@testing-library/react";
import { SWRConfig } from "swr";
import { vi } from "vite-plus/test";
import { inboxFixture } from "../lib/inbox.test-support";
import { issueApi, issueView } from "../pages/issue/issue.test-support";
import type { MermaidRender } from "../lib/files/markdown-mermaid";
import { DiagramRenderer } from "./Markdown";
import { createFlash } from "./parts";
import { PhoneApp, type PhoneServices } from "./PhoneApp";
import {
  conversationFixture,
  createMemoryNavigation,
  snapshot,
  userMessage,
} from "./phone.test-support";

export function appServices(
  url: string,
  patch: Partial<PhoneServices> = {},
  conversation = conversationFixture(snapshot(), [userMessage(1, "始めて")]),
) {
  const flash = createFlash(conversation.clock.schedule);
  const services: PhoneServices = {
    navigation: createMemoryNavigation(url),
    inbox: inboxFixture().store,
    search: vi.fn(async () => ({ results: [] })),
    issues: {
      get: vi.fn(async () => issueView()),
      project: vi.fn(issueApi(issueView()).project),
      create: vi.fn(async () => issueView({ state: "draft" })),
      update: vi.fn(async () => issueView({ state: "draft" })),
      confirm: vi.fn(async () => issueView({ state: "triage" })),
    },
    design: {
      get: vi.fn(async () => {
        throw new Error("設計を用意していません");
      }),
      approve: vi.fn(async () => ({ status: "reflecting" as const })),
      reject: vi.fn(async () => ({ deliveredStockIds: [] })),
    },
    pr: {
      get: vi.fn(async () => {
        throw new Error("PR を用意していません");
      }),
      allowMerge: vi.fn(async () => ({ state: "implementing" as const })),
    },
    files: () => ({
      list: vi.fn(async () => ({ files: [], truncated: false, changed: [] })),
      content: vi.fn(async (_id: string, path: string) => ({
        path,
        kind: "text" as const,
        size: 0,
        content: "",
      })),
    }),
    worktrees: vi.fn(async () => []),
    watchIssue: vi.fn(() => () => {}),
    watchTimeline: vi.fn(() => () => {}),
    startConversation: vi.fn(async () => ({
      conversation: snapshot().conversation,
      notice: null,
    })),
    conversations: { ...conversation.services, flash: flash.show },
    flash,
    orientation: { snapshot: () => "portrait", subscribe: () => () => {} },
    update: { snapshot: () => false, subscribe: () => () => {} },
    reload: vi.fn(),
    ...patch,
  };
  return { services, conversation };
}

export async function openPhone(services: PhoneServices, drawDiagram?: MermaidRender) {
  const app = <PhoneApp services={services} />;
  await act(async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        {drawDiagram ? <DiagramRenderer value={drawDiagram}>{app}</DiagramRenderer> : app}
      </SWRConfig>,
    );
  });
}
