import { z } from "zod";
import { askDeveloperInput } from "../../../../shared/recap/tool-questions";
import type { AppToolRegistry } from "../../conversation/usecase/app-tool-registry";

const accepted = { text: "開発者に渡しました。答えは、この会話への発言で届きます", isError: false };
const refused = {
  text: "questions には 1〜20 件の質問を入れ、text は 1〜2,000 字にしてください。",
  isError: true,
};
const schema = z.strictObject(askDeveloperInput);

export function registerAskTool(registry: AppToolRegistry): void {
  registry.register(
    {
      name: "ask_developer",
      description:
        "開発者に判断を求める質問を 1 件ずつ渡します。渡した質問は、画面の右の「判断すること」と一覧の判断待ちに出ます。サブエージェントからは呼ばず、この会話で呼んでください",
      input: askDeveloperInput,
      alwaysLoad: true,
      autoAllow: true,
      handler: async (value) => (schema.safeParse(value).success ? accepted : refused),
    },
    ["chat"],
  );
}
