import { describe, expect, it } from "vite-plus/test";
import { addPrivateWord } from "./private-dictionary";

describe("私的辞書に組を足す", () => {
  it("読みの順に並んだファイルでは、読みが新しい読み以上になる最初の行の前に入れる", () => {
    const content = [
      "かんじ #T35*1000 幹事",
      "すまほ #T35*1000 酢真帆",
      "すまほ #T35*1000 スマホ",
      "わたし #T35*1000 渡し",
      "",
    ].join("\n");
    expect(addPrivateWord(content, "すまほ", "素間帆")).toBe(
      [
        "かんじ #T35*1000 幹事",
        "すまほ #T35*1000 素間帆",
        "すまほ #T35*1000 酢真帆",
        "すまほ #T35*1000 スマホ",
        "わたし #T35*1000 渡し",
        "",
      ].join("\n"),
    );
  });

  it("形に当たらない行は消さず、先頭の空白までを読みとみなして並びを比べる", () => {
    const content = "あ\n\nさーばー 壊れた行\n";
    expect(addPrivateWord(content, "かんじ", "幹事")).toBe(
      "あ\n\nかんじ #T35*1000 幹事\nさーばー 壊れた行\n",
    );
  });
});
