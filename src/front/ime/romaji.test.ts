import { describe, expect, it } from "vite-plus/test";
import { toKana, toKatakana } from "./romaji";

describe("ローマ字からかなへ", () => {
  it.each([
    ["aiueo", "あいうえお"],
    ["ka", "か"],
    ["ki", "き"],
    ["ku", "く"],
    ["ke", "け"],
    ["ko", "こ"],
    ["ga", "が"],
    ["pa", "ぱ"],
    ["za", "ざ"],
    ["da", "だ"],
    ["watashi", "わたし"],
    ["wo", "を"],
  ])("清音・濁音・半濁音: %s は %s", (input, kana) => {
    expect(toKana(input)).toBe(kana);
  });

  it.each([
    ["kyou", "きょう"],
    ["sha", "しゃ"],
    ["sya", "しゃ"],
    ["cha", "ちゃ"],
    ["tya", "ちゃ"],
    ["ja", "じゃ"],
    ["jya", "じゃ"],
    ["fa", "ふぁ"],
    ["che", "ちぇ"],
    ["tye", "ちぇ"],
    ["fe", "ふぇ"],
    ["jugyou", "じゅぎょう"],
  ])("拗音と外来音: %s は %s", (input, kana) => {
    expect(toKana(input)).toBe(kana);
  });

  it.each([
    ["fa", "ふぁ"],
    ["fi", "ふぃ"],
    ["fu", "ふ"],
    ["fe", "ふぇ"],
    ["fo", "ふぉ"],
    ["va", "ゔぁ"],
    ["vi", "ゔぃ"],
    ["vu", "ゔ"],
    ["ve", "ゔぇ"],
    ["vo", "ゔぉ"],
    ["tsa", "つぁ"],
    ["tsi", "つぃ"],
    ["tsu", "つ"],
    ["tse", "つぇ"],
    ["tso", "つぉ"],
    ["wha", "うぁ"],
    ["whi", "うぃ"],
    ["whe", "うぇ"],
    ["who", "うぉ"],
    ["kwa", "くぁ"],
    ["kwi", "くぃ"],
    ["kwu", "くぅ"],
    ["kwe", "くぇ"],
    ["kwo", "くぉ"],
    ["gwa", "ぐぁ"],
    ["gwi", "ぐぃ"],
    ["gwu", "ぐぅ"],
    ["gwe", "ぐぇ"],
    ["gwo", "ぐぉ"],
    ["twa", "とぁ"],
    ["twi", "とぃ"],
    ["twu", "とぅ"],
    ["twe", "とぇ"],
    ["two", "とぉ"],
    ["dwa", "どぁ"],
    ["dwi", "どぃ"],
    ["dwu", "どぅ"],
    ["dwe", "どぇ"],
    ["dwo", "どぉ"],
    ["qa", "くぁ"],
    ["qi", "くぃ"],
    ["qe", "くぇ"],
    ["qo", "くぉ"],
    ["tha", "てゃ"],
    ["thi", "てぃ"],
    ["thu", "てゅ"],
    ["the", "てぇ"],
    ["tho", "てょ"],
    ["dha", "でゃ"],
    ["dhi", "でぃ"],
    ["dhu", "でゅ"],
    ["dhe", "でぇ"],
    ["dho", "でょ"],
    ["fya", "ふゃ"],
    ["fyu", "ふゅ"],
    ["fyo", "ふょ"],
    ["vya", "ゔゃ"],
    ["vyu", "ゔゅ"],
    ["vyo", "ゔょ"],
    ["ye", "いぇ"],
    ["wu", "う"],
    ["jyi", "じぃ"],
    ["jye", "じぇ"],
    ["lya", "ゃ"],
    ["lyu", "ゅ"],
    ["lyo", "ょ"],
    ["xtsu", "っ"],
    ["ltsu", "っ"],
    ["xwa", "ゎ"],
    ["lwa", "ゎ"],
    ["xn", "ん"],
  ])("規則で作る外来音と拗音: %s は %s", (input, kana) => {
    expect(toKana(input)).toBe(kana);
  });

  it.each([
    ["tte", "って"],
    ["kekka", "けっか"],
    ["matcha", "まっちゃ"],
    ["kippu", "きっぷ"],
    ["issho", "いっしょ"],
    ["tukatte", "つかって"],
  ])("促音: %s は %s", (input, kana) => {
    expect(toKana(input)).toBe(kana);
  });

  it.each([
    ["kanji", "かんじ"],
    ["konnichiha", "こんいちは"],
    ["konnnichiha", "こんにちは"],
    ["onna", "おんあ"],
    ["onnna", "おんな"],
    ["annai", "あんあい"],
    ["annnai", "あんない"],
    ["tennki", "てんき"],
    ["iitenki", "いいてんき"],
    ["iitennki", "いいてんき"],
    ["nn", "ん"],
    ["n", "ん"],
    ["honya", "ほにゃ"],
    ["honnya", "ほんや"],
    ["shinbun", "しんぶん"],
    ["hon'ya", "ほん'や"],
  ])("撥音: %s は %s", (input, kana) => {
    expect(toKana(input)).toBe(kana);
  });

  it.each([
    ["n", true, "n"],
    ["kan", true, "かn"],
    ["nn", true, "ん"],
    ["kanji", true, "かんじ"],
    ["kan", false, "かん"],
  ])("打っている途中 (%s、途中=%s) の末尾の n は %s", (input, inProgress, kana) => {
    expect(toKana(input, inProgress)).toBe(kana);
  });

  it.each([
    ["Kyou", "きょう"],
    ["KANJI", "かんじ"],
  ])("大文字は小文字として読む: %s は %s", (input, kana) => {
    expect(toKana(input)).toBe(kana);
  });

  it.each([
    ["3ji", "3じ"],
    ["-", "ー"],
    ["su-pa-", "すーぱー"],
    ["a!b", "あ!b"],
  ])("表に無い文字と長音: %s は %s", (input, kana) => {
    expect(toKana(input)).toBe(kana);
  });

  it.each([
    [",", "、"],
    [".", "。"],
    ["/", "・"],
    ["[", "「"],
    ["]", "」"],
    ["a,i.", "あ、い。"],
  ])("句読点と括弧: %s は %s", (input, kana) => {
    expect(toKana(input)).toBe(kana);
  });

  it.each([
    ["zh", "←"],
    ["zj", "↓"],
    ["zk", "↑"],
    ["zl", "→"],
    ["z-", "〜"],
    ["z,", "‥"],
    ["z.", "…"],
    ["z/", "・"],
    ["z[", "『"],
    ["z]", "』"],
    ["za", "ざ"],
    ["zya", "じゃ"],
    ["kyouhazh", "きょうは←"],
  ])("z で始まる記号: %s は %s", (input, kana) => {
    expect(toKana(input)).toBe(kana);
  });

  it("目標の文をかなにする", () => {
    expect(toKana("kyouhaiitenkidane")).toBe("きょうはいいてんきだね");
  });
});

describe("ひらがなからカタカナへ", () => {
  it.each([
    ["きょう", "キョウ"],
    ["ふぁいる", "ファイル"],
    ["ゔ", "ヴ"],
    ["かー、A", "カー、A"],
  ])("%s は %s", (input, katakana) => {
    expect(toKatakana(input)).toBe(katakana);
  });
});
