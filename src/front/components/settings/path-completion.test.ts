import { expect, it } from "vite-plus/test";
import type { PathCandidates } from "../../../shared/api/project";
import type { CompletionAnswer } from "../../buffer/completion-window";
import { createPathCompletion } from "./path-completion";

const loading: CompletionAnswer = { kind: "message", text: "ディレクトリを読み込んでいます…" };
const listing = (patch: Partial<PathCandidates>): PathCandidates => ({
  entries: [{ name: "shop-api", repository: true }],
  truncated: false,
  status: "listed",
  repository: false,
  ...patch,
});

it.each([
  {
    name: "読む権限が無いと返ったら、読めないことの案内",
    read: () => Promise.resolve(listing({ entries: [], status: "unreadable" })),
    answer: { kind: "message", text: "ディレクトリを読めません: ~/work/" },
  },
  {
    name: "API が失敗したら、失敗の案内",
    read: () => Promise.reject(new Error("つながりません")),
    answer: {
      kind: "message",
      text: "ディレクトリの一覧を読み込めませんでした: つながりません",
    },
  },
  {
    name: "5,000 件で切れていたら、候補と下の段の説明",
    read: () => Promise.resolve(listing({ truncated: true })),
    answer: {
      kind: "items",
      items: [
        { insert: "~/work/shop-api/", label: "~/work/shop-api/", description: "Git リポジトリ" },
      ],
      note: "項目が多いため、名前の順の先頭 5,000 件から探しています",
    },
  },
] satisfies { name: string; read: () => Promise<PathCandidates>; answer: CompletionAnswer }[])(
  "読み込み中の案内を出し、読み終えて候補の元が変わったと知らせたときは、$name を出す",
  async ({ read, answer }) => {
    const result = read();
    const completion = createPathCompletion(() => result);
    const [source] = completion.sources;
    const answers: CompletionAnswer[] = [];
    completion.subscribe(() => answers.push(source.query("~/work/")));
    answers.push(source.query("~/work/"));
    await result.catch(() => undefined);
    expect(answers).toEqual([loading, answer]);
  },
);
