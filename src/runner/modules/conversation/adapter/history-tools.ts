import { z } from "zod";
import type { HandoffMessage } from "../../../../shared/conversation/provider-handoff";
import type { ConversationStore } from "../domain/conversation-store";
import { historyExcerpt, searchHistory } from "../domain/history";
import type { AppToolRegistry } from "../usecase/app-tool-registry";

const queryError =
  "query には空白だけでない検索語を UTF-16 で 200 コード単位以内にして指定してください。";
const offsetError = "offset には 0 以上の整数を指定してください。";
const numberField = (error: string) => z.number({ error }).int(error).positive(error).optional();
const search = z.strictObject(
  {
    query: z
      .string({ error: queryError })
      .trim()
      .min(1, queryError)
      .refine((query) => query.length <= 200, queryError),
    before: numberField("before には検索結果の nextBefore を指定するか、指定を省いてください。"),
  },
  { error: "query と before 以外の引数を取り除いてください。検索対象はこの会話に限ります。" },
);
const read = z.strictObject(
  {
    seq: numberField("seq には検索結果の正の発言番号を指定するか、指定を省いてください。"),
    offset: z.number({ error: offsetError }).int(offsetError).nonnegative(offsetError).optional(),
  },
  { error: "seq と offset 以外の引数を取り除いてください。取得対象はこの会話に限ります。" },
);
const invalid = (text: string) => ({ isError: true, text });
const failed = invalid(
  "会話の履歴を読み込めませんでした。しばらく待ってからもう一度試してください。",
);
const success = (data: unknown) => ({ isError: false, text: JSON.stringify(data) });

export function historyToolSchema(name: string) {
  if (name === "history_search") return search;
  if (name === "history_read") return read;
  return undefined;
}

function take(messages: Iterable<HandoffMessage>, count: number) {
  const result = [];
  for (const message of messages) {
    result.push(message);
    if (result.length === count) break;
  }
  return result;
}

export function registerHistoryTools(
  registry: AppToolRegistry,
  store: Pick<ConversationStore, "historyMessages">,
  searchLimit?: number,
) {
  registry.register({
    name: "history_search",
    description:
      "この会話の発言から query を含むものを新しい順に10件まで検索する。続きは nextBefore を before に指定する。抜粋の seq と offset で前後を読める。",
    input: search.shape,
    alwaysLoad: true,
    autoAllow: true,
    async handler(value, { conversationId }) {
      const parsed = search.safeParse(value);
      if (!parsed.success) return invalid(parsed.error.issues[0]!.message);
      try {
        const { query, before } = parsed.data;
        return success(
          searchHistory(store.historyMessages(conversationId, before), query, searchLimit),
        );
      } catch {
        return failed;
      }
    },
  });
  registry.register({
    name: "history_read",
    description:
      "この会話の発言番号 seq と前後各2件を発言順に読む。省略すると最新5件。長い発言の続きは同じ seq と nextOffset を offset に指定する。",
    input: read.shape,
    alwaysLoad: true,
    autoAllow: true,
    async handler(value, { conversationId }) {
      const parsed = read.safeParse(value);
      if (!parsed.success) return invalid(parsed.error.issues[0]!.message);
      const { seq, offset } = parsed.data;
      try {
        if (seq === undefined) {
          if (offset !== undefined)
            return invalid("offset を指定するときは、検索結果の seq も指定してください。");
          const latest = take(store.historyMessages(conversationId), 5).reverse();
          return success({ messages: latest.map((message) => historyExcerpt(message)) });
        }
        const following = take(store.historyMessages(conversationId, seq, "from"), 3);
        if (following[0]?.seq !== seq)
          return invalid(
            "指定した発言が見つかりません。検索し直すか、引数を省いて直近の発言を読んでください。",
          );
        const target = historyExcerpt(following[0], offset);
        if (!target.text)
          return invalid(
            "offset が本文の範囲外です。offset を省くか、同じ発言の nextOffset を指定してください。",
          );
        const previous = take(store.historyMessages(conversationId, seq), 2).reverse();
        return success({
          messages: [
            ...previous.map((message) => historyExcerpt(message)),
            target,
            ...following.slice(1).map((message) => historyExcerpt(message)),
          ],
        });
      } catch {
        return failed;
      }
    },
  });
}
