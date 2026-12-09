import type { HarnessCurrent } from "../../../../shared/settings/harness";

export function harnessInstructions(harness: Pick<HarnessCurrent, "name"> | null): string {
  if (!harness)
    return "指示や手順が指すスキル (dev-triage、dev-impl など) が接頭辞の無い名前で見つからないときは、名前の前にプラグインの名前の付いた同じ名前のスキル (harness:dev-triage など) を使ってください。";
  const { name } = harness;
  return `このセッションには、ハーネスのプラグイン ${name} を読み込んでいます。
- 指示や手順が、スキルやサブエージェントを接頭辞の無い名前 (dev-triage、dev-impl、review-impl など) で指していても、${name}: の付いた同じ名前のもの (${name}:dev-triage など) を使ってください。
- ${name}: の付いたものが無いときだけ、接頭辞の無い名前のものを使ってください。`;
}
