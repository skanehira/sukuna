import { expect, it } from "vite-plus/test";
import { questionGuidance } from "./question-guidance";

const guidance = (askLine: string) => `開発者に判断を求めるときの書き方:
- ${askLine}
- 開発者は会話を読み返さず、その 1 件だけを読んで判断します。1 件ごとに、何を決めてほしいかを先頭の 1 文に書いてください。続けて、どの件の話か、なぜいま判断が要るかを 1〜3 文で書いてください。
- 選べる案があるときは、推奨の案を先頭に置き、案ごとに選んだときに起きることを 1 行で添えて箇条書きにしてください。Yes か No で答えられる確認なら、案の箇条書きは要りません。
- 1 件は空の行をはさまずにひとまとまりで書き、件と件のあいだに空の行を入れてください。
- 「残る論点は 3 つです」のように、論点の名前だけを並べて判断を求めないでください。論点が残るときも、1 件ずつ上の形で書いてください。`;

it.each([
  {
    kind: "chat",
    askLine:
      "判断を求めるときは、mcp__sukuna__ask_developer で、判断することを 1 件ずつ渡してください。渡した 1 件ずつが、画面の右の「判断すること」と一覧の「判断待ち」に出ます。発言の文章だけに書いた問いは、開発者に知らされません。渡した文は会話の本文にもそのまま出るので、同じ文を発言にも書かないでください。",
  },
  ...(["triage", "design", "impl"] as const).map((kind) => ({
    kind,
    askLine:
      "判断を求めるときは、mcp__sukuna__report_needs_human の questions に、判断することを 1 件ずつ入れてください。入れた 1 件ずつが、画面の右の「判断すること」に出ます。選択肢を options に入れたときは、同じ案を text に書かないでください。",
  })),
  {
    kind: "thread",
    askLine: "判断を求めるときは、発言に書いてください。開発者はこのスレッドを開いて読みます。",
  },
] as const)(
  "US-073: 会話の種類 $kind の AI には、決めること・文脈・選べる案をひとまとまりにし、種類に合う渡し方で 1 件ずつ渡す指示が渡る",
  ({ kind, askLine }) => {
    expect(questionGuidance({ kind })).toBe(guidance(askLine));
  },
);
