import type { Conversation } from "./conversation-store";

const text = `この会話の工程を、mcp__sukuna__report_conversation_stage で知らせてください。アプリは、この工程で一覧のどのカラムにこの会話を出すかを決めます。
- 設計書を書き始めるか、設計の相談を始めたら design
- ソースコードやテストを変え始めたら implement
- 変更のレビューを始めたら review、PR を作る前に pr、CI の結果を待つ前に ci、merge する前に merge
- 設計や実装をやめて、質問への回答や調査だけに戻ったら reply
- 工程が変わらないあいだは、知らせ直さないでください。作業の途中で寄り道の質問に答えるときも、工程は変えないでください。`;

export function stageInstructions(conversation: Pick<Conversation, "kind">): string {
  return conversation.kind === "chat" ? text : "";
}
