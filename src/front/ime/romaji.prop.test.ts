import { fc, test } from "@fast-check/vitest";
import { toKana } from "./romaji";

const syllables: [string, string][] = [
  ["a", "あ"],
  ["i", "い"],
  ["u", "う"],
  ["e", "え"],
  ["o", "お"],
  ["ka", "か"],
  ["shi", "し"],
  ["kyo", "きょ"],
  ["tsu", "つ"],
  ["chi", "ち"],
  ["na", "な"],
  ["nya", "にゃ"],
  ["fu", "ふ"],
  ["ja", "じゃ"],
  ["ryo", "りょ"],
  ["wo", "を"],
  ["te", "て"],
  ["ga", "が"],
  ["pa", "ぱ"],
  ["ma", "ま"],
  ["yo", "よ"],
];
const spelled = fc.array(fc.constantFrom(...syllables), { minLength: 1, maxLength: 8 });
const typed = fc
  .array(fc.constantFrom(..."abcdefghijkmnoprstuwyz-.,".split("")), { maxLength: 12 })
  .map((letters) => letters.join(""));

test.prop([spelled])("母音で終わる綴りを並べると、対応するかなを並べたものになる", (parts) => {
  return (
    toKana(parts.map(([romaji]) => romaji).join("")) === parts.map(([, kana]) => kana).join("")
  );
});

test.prop([typed])("打っている途中と確定のかなは、末尾の n を除いて同じになる", (romaji) => {
  return toKana(romaji, true).replace(/n$/, "ん") === toKana(romaji);
});
