const table: Record<string, string> = {
  a: "あ",
  i: "い",
  u: "う",
  e: "え",
  o: "お",
  ka: "か",
  ki: "き",
  ku: "く",
  ke: "け",
  ko: "こ",
  ga: "が",
  gi: "ぎ",
  gu: "ぐ",
  ge: "げ",
  go: "ご",
  sa: "さ",
  si: "し",
  shi: "し",
  su: "す",
  se: "せ",
  so: "そ",
  za: "ざ",
  zi: "じ",
  ji: "じ",
  zu: "ず",
  ze: "ぜ",
  zo: "ぞ",
  ta: "た",
  ti: "ち",
  chi: "ち",
  tu: "つ",
  tsu: "つ",
  te: "て",
  to: "と",
  da: "だ",
  di: "ぢ",
  du: "づ",
  de: "で",
  do: "ど",
  na: "な",
  ni: "に",
  nu: "ぬ",
  ne: "ね",
  no: "の",
  ha: "は",
  hi: "ひ",
  hu: "ふ",
  fu: "ふ",
  he: "へ",
  ho: "ほ",
  ba: "ば",
  bi: "び",
  bu: "ぶ",
  be: "べ",
  bo: "ぼ",
  pa: "ぱ",
  pi: "ぴ",
  pu: "ぷ",
  pe: "ぺ",
  po: "ぽ",
  ma: "ま",
  mi: "み",
  mu: "む",
  me: "め",
  mo: "も",
  ya: "や",
  yu: "ゆ",
  yo: "よ",
  ra: "ら",
  ri: "り",
  ru: "る",
  re: "れ",
  ro: "ろ",
  wa: "わ",
  wo: "を",
  wi: "うぃ",
  wu: "う",
  we: "うぇ",
  kya: "きゃ",
  kyu: "きゅ",
  kyo: "きょ",
  gya: "ぎゃ",
  gyu: "ぎゅ",
  gyo: "ぎょ",
  sya: "しゃ",
  syu: "しゅ",
  syo: "しょ",
  sha: "しゃ",
  shu: "しゅ",
  sho: "しょ",
  she: "しぇ",
  ja: "じゃ",
  ju: "じゅ",
  jo: "じょ",
  je: "じぇ",
  jya: "じゃ",
  jyi: "じぃ",
  jyu: "じゅ",
  jye: "じぇ",
  jyo: "じょ",
  zya: "じゃ",
  zyu: "じゅ",
  zyo: "じょ",
  tya: "ちゃ",
  tyu: "ちゅ",
  tyo: "ちょ",
  tye: "ちぇ",
  cha: "ちゃ",
  chu: "ちゅ",
  cho: "ちょ",
  che: "ちぇ",
  cya: "ちゃ",
  cyu: "ちゅ",
  cyo: "ちょ",
  dya: "ぢゃ",
  dyu: "ぢゅ",
  dyo: "ぢょ",
  nya: "にゃ",
  nyu: "にゅ",
  nyo: "にょ",
  hya: "ひゃ",
  hyu: "ひゅ",
  hyo: "ひょ",
  bya: "びゃ",
  byu: "びゅ",
  byo: "びょ",
  pya: "ぴゃ",
  pyu: "ぴゅ",
  pyo: "ぴょ",
  mya: "みゃ",
  myu: "みゅ",
  myo: "みょ",
  rya: "りゃ",
  ryu: "りゅ",
  ryo: "りょ",
  vu: "ゔ",
  xa: "ぁ",
  xi: "ぃ",
  xu: "ぅ",
  xe: "ぇ",
  xo: "ぉ",
  la: "ぁ",
  li: "ぃ",
  lu: "ぅ",
  le: "ぇ",
  lo: "ぉ",
  xya: "ゃ",
  xyu: "ゅ",
  xyo: "ょ",
  lya: "ゃ",
  lyu: "ゅ",
  lyo: "ょ",
  xtu: "っ",
  ltu: "っ",
  xtsu: "っ",
  ltsu: "っ",
  xwa: "ゎ",
  lwa: "ゎ",
  xn: "ん",
  ye: "いぇ",
  "-": "ー",
  ",": "、",
  ".": "。",
  "/": "・",
  "[": "「",
  "]": "」",
  zh: "←",
  zj: "↓",
  zk: "↑",
  zl: "→",
  "z-": "〜",
  "z,": "‥",
  "z.": "…",
  "z/": "・",
  "z[": "『",
  "z]": "』",
};

const vowels = ["a", "i", "u", "e", "o"] as const;
type Vowel = (typeof vowels)[number];
const smallA: Record<Vowel, string> = { a: "ぁ", i: "ぃ", u: "ぅ", e: "ぇ", o: "ぉ" };
const smallY: Record<Vowel, string> = { a: "ゃ", i: "ぃ", u: "ゅ", e: "ぇ", o: "ょ" };
const glides: [string, string, Record<Vowel, string>, Vowel[]][] = [
  ["f", "ふ", smallA, ["u"]],
  ["v", "ゔ", smallA, ["u"]],
  ["ts", "つ", smallA, ["u"]],
  ["wh", "う", smallA, ["u"]],
  ["kw", "く", smallA, []],
  ["gw", "ぐ", smallA, []],
  ["tw", "と", smallA, []],
  ["dw", "ど", smallA, []],
  ["q", "く", smallA, []],
  ["qw", "く", smallA, []],
  ["th", "て", smallY, []],
  ["dh", "で", smallY, []],
  ["fy", "ふ", smallY, []],
  ["vy", "ゔ", smallY, []],
];
for (const [prefix, base, small, skip] of glides)
  for (const vowel of vowels)
    if (!skip.includes(vowel)) table[prefix + vowel] = base + small[vowel];

const isConsonant = (char: string) => /^[bcdfghjkmpqrstvwxyz]$/.test(char);
const isVowel = (char: string) => /^[aeiou]$/.test(char);

export function toKana(romaji: string, inProgress = false): string {
  const text = romaji.toLowerCase();
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    const length = [4, 3, 2, 1].find(
      (size) => table[text.slice(index, index + size)] !== undefined,
    );
    if (length !== undefined) {
      out += table[text.slice(index, index + length)];
      index += length;
      continue;
    }
    const next = text[index + 1] ?? "";
    if (char === "n") {
      if (next === "n") {
        out += "ん";
        index += 2;
        continue;
      }
      if ((next === "" && !inProgress) || (next !== "" && !isVowel(next) && next !== "y")) {
        out += "ん";
        index += 1;
        continue;
      }
    }
    if (
      isConsonant(char) &&
      (next === char || (char === "t" && next === "c" && text[index + 2] === "h"))
    ) {
      out += "っ";
      index += 1;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

export function toKatakana(text: string): string {
  return text.replace(/[ぁ-ゖ]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0x60));
}
