import type { Answers } from "../../../shared/events";
import { commentsFromAnchors } from "../../../shared/progress/draft";
import type { ConversationApi, DraftContent, MessageResult, Snapshot } from "./types";

export type SendOptions = {
  interrupt: boolean;
  clientMessageId: string;
  stockIds?: string[];
  expectedProviderRevision?: number;
};

export type ConversationActions = ReturnType<typeof createConversationActions>;

export function createConversationActions(api: ConversationApi) {
  return {
    send(
      this: void,
      id: string,
      content: DraftContent,
      { interrupt, clientMessageId, stockIds = [], expectedProviderRevision }: SendOptions,
    ): Promise<MessageResult> {
      const anchors = content.timeline_anchors;
      return api.send(id, {
        text: content.text,
        images: content.images,
        mode: interrupt ? "interrupt" : "send",
        clientMessageId,
        ...(expectedProviderRevision === undefined ? {} : { expectedProviderRevision }),
        ...(stockIds.length > 0 && { stockIds }),
        ...(anchors === undefined
          ? {}
          : {
              timeline_anchors: anchors,
              timeline_comments: commentsFromAnchors(content.text, anchors),
            }),
      });
    },
    retract: (id: string, clientMessageId: string, seq?: number) =>
      seq === undefined ? api.retract(id, clientMessageId) : api.retract(id, clientMessageId, seq),
    sendQueue(
      this: void,
      id: string,
      clientMessageId: string,
      expectedProviderRevision?: number,
    ): Promise<MessageResult> {
      return api.send(id, {
        text: "",
        images: [],
        mode: "send",
        clientMessageId,
        ...(expectedProviderRevision === undefined ? {} : { expectedProviderRevision }),
      });
    },
    async saveAnswers(
      this: void,
      id: string,
      questionSeq: number,
      answers: Answers,
    ): Promise<Snapshot["pendingAnswers"]> {
      return (await api.saveAnswers(id, questionSeq, answers)).pendingAnswers;
    },
    sendAnswers(
      this: void,
      id: string,
      questionSeq: number,
      confirmedAnswers?: Answers,
    ): Promise<unknown> {
      return api.sendAnswers(id, {
        questionSeq,
        confirmUnanswered: confirmedAnswers !== undefined,
        ...(confirmedAnswers && { confirmedAnswers }),
      });
    },
    answerPermission(
      this: void,
      id: string,
      requestId: string,
      decision: "allow" | "deny",
    ): Promise<unknown> {
      return api.permission(id, requestId, decision);
    },
    stop: (id: string): Promise<unknown> => api.stop(id),
    resume: (id: string): Promise<unknown> => api.resume(id),
    deleteQueue: (id: string, itemId: string): Promise<void> => api.deleteQueue(id, itemId),
  };
}
