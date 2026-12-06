export type RewriteQuestion = { id: string; text: string };

export interface RewritePort {
  request(conversationId: string, turnEndSeq: number, questions: RewriteQuestion[]): Promise<void>;
}
