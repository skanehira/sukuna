import { expect, it } from "vite-plus/test";
import { provisionalTitle, summaryTitle } from "./title";

it.each([
  { case: "囲む「」", reply: "「在庫の調査」", title: "在庫の調査" },
  { case: "囲む『』", reply: "『在庫の調査』", title: "在庫の調査" },
  { case: '囲む ""', reply: '"在庫の調査"', title: "在庫の調査" },
  { case: "囲む ''", reply: "'在庫の調査'", title: "在庫の調査" },
  { case: "囲む “”", reply: "“在庫の調査”", title: "在庫の調査" },
  { case: "囲む ‘’", reply: "‘在庫の調査’", title: "在庫の調査" },
  { case: "囲む ``", reply: "`在庫の調査`", title: "在庫の調査" },
  { case: "句点を除いてから引用符を除く", reply: "「在庫の調査」。", title: "在庫の調査" },
  { case: "末尾の . を除く", reply: "Inventory check.", title: "Inventory check" },
  { case: "末尾の句点は 1 つだけ除く", reply: "在庫の調査。。", title: "在庫の調査。" },
  { case: "引用符は 1 組だけ除く", reply: "「「在庫」」", title: "「在庫」" },
  { case: "引用符を除いたあと前後の空白を除く", reply: "「 在庫の調査 」", title: "在庫の調査" },
  {
    case: "最初の空でない行だけを残す",
    reply: "\n  \n  在庫の調査  \n補足の説明",
    title: "在庫の調査",
  },
  { case: "40 文字はそのまま", reply: "😀".repeat(40), title: "😀".repeat(40) },
  { case: "41 文字は先頭の 40 文字にする", reply: "😀".repeat(41), title: "😀".repeat(40) },
  { case: "空白だけなら変えない", reply: "  \n \n", title: null },
  { case: "引用符を除いて空なら変えない", reply: "「」", title: null },
])("要約の返りが $case とき、題名は $title になる", ({ reply, title }) => {
  expect(summaryTitle(reply)).toBe(title);
});

it.each([
  { case: "1 行目だけを使う", text: "在庫の調査\n2 行目", title: "在庫の調査" },
  { case: "1 行目が空なら空", text: "\n2 行目", title: "" },
  { case: "40 文字はそのまま", text: "😀".repeat(40), title: "😀".repeat(40) },
  { case: "41 文字は先頭の 40 文字にする", text: "😀".repeat(41), title: "😀".repeat(40) },
])("仮の題名は、指示が $case とき $title になる", ({ text, title }) => {
  expect(provisionalTitle(text)).toBe(title);
});
