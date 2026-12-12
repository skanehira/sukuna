import { expect } from "vite-plus/test";

export function expectTimelineGuidance(
  prefix: string,
  instructions: string | undefined,
  tools: { name: string; description: string }[],
) {
  const grouping = `複数の手順がある作業では、まず目標を題名にした親タスクを 1 件作ってください。各手順は parent にその親の ID を指定して子として追加してください。同じ目標に後から手順を足すときも、parent に同じ親の ID を指定してください。別の目標は別の木にしてください。
新しいタスクには会話内で未使用の ID を付けてください。status と done は子のないタスクだけに指定してください。親の進捗はアプリが計算します。
すでに手順ごとに木が分かれている場合は、既存の手順を親に転用せず、新たに計画する手順だけをまとめてください。`;
  expect({
    instructions: instructions?.split("\n\n").filter((text) => text.includes("timeline_tasks")),
    description: tools.find(({ name }) => name === "timeline_tasks")?.description,
  }).toEqual({
    instructions: [
      `複数の手順がある作業の計画と進み具合は、${prefix}timeline_tasks に書いてください。次の手順へ進むときと作業を終えるときに更新してください。
${grouping}
作業の続きで親の ID が分からないときは、${prefix}timeline_read で確認してください。読み取りの失敗や省略などで親を特定できなければ、ID を推測したり親を重ねて作ったりせず、確認できた手順だけを更新してください。`,
    ],
    description: `この会話の計画にタスクを足す (add)、変更する (update)、消す (remove)。
${grouping}`,
  });
}
