import { describe, expect, it } from "vite-plus/test";
import { fakeAnthy } from "./anthy.test-support";
import { ImeSession } from "./session";

const words = {
  にほんご: ["日本語", "にほんご", "ニホンゴ"],
  きょう: ["今日", "京", "強"],
  は: ["は", "葉"],
  きょうは: ["今日は"],
  い: ["胃", "い"],
  にほ: ["二保"],
  んご: ["ンご"],
  かんじ: ["漢字", "感じ"],
  こんや: ["今夜", "コンヤ"],
};
const splits = { きょうは: [3, 1], にほんご: [2, 2] };

function setup(initiallyReady = true) {
  const anthy = fakeAnthy(words, splits);
  let ready = initiallyReady;
  const session = new ImeSession(() => (ready ? anthy.port : null));
  const type = (text: string) => Array.from(text, (char) => session.type(char)).join("");
  const shown = () =>
    session
      .preedit()
      .map(({ text }) => text)
      .join("");
  const load = () => {
    ready = true;
  };
  return { anthy, session, type, shown, load };
}

describe("読みの入力", () => {
  it("ローマ字をかなにして未確定の文字に出し、打っている途中の末尾の n はそのまま出す", () => {
    const { session, type, shown } = setup();
    expect(type("kan")).toBe("");
    expect(shown()).toBe("かn");
    expect(session.commit()).toBe("かん");
    expect(shown()).toBe("");
  });

  it("Backspace は読みの末尾のかなを 1 文字消す", () => {
    const { session, type, shown } = setup();
    type("kyou");
    session.backspace();
    expect(shown()).toBe("きょ");
  });

  it("大文字で始めた英字は、未確定のかなを確定してから、かなにせずに未確定の文字に入れる", () => {
    const { session, type, shown } = setup();
    expect(type("kaR")).toBe("か");
    type("EADME");
    session.convert();
    type("x");
    expect(shown()).toBe("README x");
    expect(session.commit()).toBe("README x");
  });
});

describe("ASCII モード", () => {
  it("入ると打った文字をそのまま足し、出た後はかなに戻る", () => {
    const { session, type, shown } = setup();
    type("ka");
    expect(session.toggleAscii()).toBe("");
    expect(session.ascii()).toBe(true);
    type("README");
    session.convert();
    expect(shown()).toBe("かREADME ");
    session.toggleAscii();
    expect(session.ascii()).toBe(false);
    type("ki");
    expect(shown()).toBe("かREADME き");
    expect(session.commit()).toBe("かREADME き");
    expect(session.ascii()).toBe(false);
  });

  it("英字を消し切っても ASCII モードのまま", () => {
    const { session, type, shown } = setup();
    session.toggleAscii();
    type("a");
    session.backspace();
    type("B");
    expect(session.ascii()).toBe(true);
    expect(shown()).toBe("B");
  });

  it("変換中に入ると、選んでいる候補を確定してから入る", () => {
    const { session, type } = setup();
    type("kanji");
    session.convert();
    session.convert();
    expect(session.toggleAscii()).toBe("感じ");
    expect(session.ascii()).toBe(true);
  });

  it("ASCII モードの英字のあとの読みは、Space で先頭の読みだけを変換し、Enter で順に確定する", () => {
    const { session, type, shown } = setup();
    type("kanji");
    session.toggleAscii();
    type("X");
    session.toggleAscii();
    type("kyou");
    session.convert();
    expect(session.preedit()).toEqual([
      { text: "漢字", focus: true },
      { text: "X", focus: false },
      { text: "きょう", focus: false },
    ]);
    expect(session.commit()).toBeNull();
    expect(shown()).toBe("漢字X今日");
    expect(session.commit()).toBe("漢字X今日");
  });

  it("英字を消し切った ASCII モードの Space は、前の読みを変換せずに空白を足す", () => {
    const { session, type, shown } = setup();
    type("ka");
    session.toggleAscii();
    type("a");
    session.backspace();
    session.convert();
    expect(session.converting()).toBe(false);
    expect(shown()).toBe("か ");
  });

  it("読みが無く ASCII モードを出た後の Space は、英字の後ろに空白を足す", () => {
    const { session, type, shown } = setup();
    session.toggleAscii();
    type("X");
    session.toggleAscii();
    session.convert();
    expect(shown()).toBe("X ");
  });

  it("英字を打たずに ASCII モードを出た後に読みを打つと、自動の候補を出す", () => {
    const { session, type } = setup();
    session.toggleAscii();
    session.toggleAscii();
    type("kanji");
    expect(session.window()?.candidates).toEqual(["漢字", "感じ"]);
  });

  it.each([
    {
      name: "文字を打つ",
      act: (session: ImeSession) => session.type("a"),
      shown: "あ",
      ascii: false,
    },
    {
      name: "; を押す",
      act: (session: ImeSession) => session.toggleAscii(),
      shown: "",
      ascii: true,
    },
  ])(
    "読み・英字・読みを変換しているあいだに$name と、残りの読みも第一候補で確定する",
    ({ act, shown: expected, ascii }) => {
      const { session, type, shown } = setup();
      type("kanji");
      session.toggleAscii();
      type("X");
      session.toggleAscii();
      type("kyou");
      session.convert();
      expect(act(session)).toBe("漢字X今日");
      expect({ converting: session.converting(), ascii: session.ascii(), shown: shown() }).toEqual({
        converting: false,
        ascii,
        shown: expected,
      });
    },
  );
});

describe("自動の候補", () => {
  it("読みを打つと候補を並べ、選んで確定すると、その候補を学習させて返す", () => {
    const { anthy, session, type, shown } = setup();
    type("nihongo");
    expect(session.window()).toEqual({
      kind: "completion",
      candidates: ["二保ンご", "日本語", "にほんご", "ニホンゴ"],
      selected: null,
      anchor: 0,
    });
    expect(shown()).toBe("にほんご");
    session.nextCandidate();
    session.nextCandidate();
    expect(shown()).toBe("日本語");
    expect(session.window()?.selected).toBe(1);
    expect(session.commit()).toBe("日本語");
    expect(anthy.commits.at(-1)).toEqual(["日本語"]);
    expect(session.window()).toBeNull();
  });

  it("最後の候補の次は読みのままに戻る", () => {
    const { session, type, shown } = setup();
    type("kanji");
    session.nextCandidate();
    session.nextCandidate();
    session.nextCandidate();
    expect(session.window()?.selected).toBeNull();
    expect(shown()).toBe("かんじ");
  });

  it("候補を選んでいるときの Backspace は、文字を消さずに読みのままに戻す", () => {
    const { session, type, shown } = setup();
    type("kanji");
    session.nextCandidate();
    session.backspace();
    expect(shown()).toBe("かんじ");
    expect(session.window()?.selected).toBeNull();
  });

  it("候補を選んでいるときの Esc は未確定の文字を捨てる", () => {
    const { session, type } = setup();
    type("kanji");
    session.nextCandidate();
    session.cancelCompletion();
    expect(session.empty()).toBe(true);
    expect(session.window()).toBeNull();
  });

  it("候補を選んでいるときに文字を打つと、候補を確定してから新しい読みに足す", () => {
    const { session, type, shown } = setup();
    type("kanji");
    session.nextCandidate();
    expect(type("wo")).toBe("漢字");
    expect(shown()).toBe("を");
  });

  it("打ちかけのローマ字が残る読み、ASCII モード、部品の読み込み前は候補を求めない", () => {
    const ready = setup();
    ready.type("nihk");
    expect(ready.session.window()).toBeNull();
    ready.session.backspace();
    ready.session.toggleAscii();
    expect(ready.session.window()).toBeNull();
    const loading = setup(false);
    loading.type("nihongo");
    expect(loading.session.window()).toBeNull();
    expect(loading.anthy.calls).toEqual([]);
  });

  it("読み込みが終わる前に打った読みにも、読み込みが終わったら候補を求める", () => {
    const { session, type, load } = setup(false);
    type("kanji");
    load();
    session.refresh();
    expect(session.window()?.candidates).toEqual(["漢字", "感じ"]);
  });
});

describe("変換と候補", () => {
  it("Space で変換し、もう一度押すと候補のウィンドウを出して次の候補に替え、Ctrl+p で前に戻る", () => {
    const { session, type, shown } = setup();
    type("kanji");
    expect(session.convert()).toBe("converted");
    expect(shown()).toBe("漢字");
    expect(session.window()).toBeNull();
    session.convert();
    expect(shown()).toBe("感じ");
    expect(session.window()).toEqual({
      kind: "conversion",
      candidates: ["漢字", "感じ"],
      selected: 1,
      anchor: 0,
    });
    session.prevCandidate();
    expect(shown()).toBe("漢字");
  });

  it("候補のウィンドウの行を選ぶと、変換中は注目する文節の候補を、読みの入力中は自動の候補を選ぶ", () => {
    const converted = setup();
    converted.type("kanji");
    converted.session.convert();
    converted.session.select(1);
    expect(converted.shown()).toBe("感じ");
    const completed = setup();
    completed.type("kanji");
    completed.session.select(1);
    expect(completed.shown()).toBe("感じ");
    expect(completed.session.window()?.selected).toBe(1);
  });

  it("最後の候補の次は先頭の候補に戻る", () => {
    const { session, type, shown } = setup();
    type("kanji");
    session.convert();
    session.nextCandidate();
    session.nextCandidate();
    expect(shown()).toBe("漢字");
  });

  it("部品の読み込み前は変換しない", () => {
    const { session, type, shown } = setup(false);
    type("kanji");
    expect(session.convert()).toBe("loading");
    expect(shown()).toBe("かんじ");
  });

  it("注目する文節を移し、伸び縮みさせると、文節の区切りと候補が変わる", () => {
    const split = setup();
    split.type("kyouha");
    split.session.convert();
    expect(split.session.preedit()).toEqual([
      { text: "今日", focus: true },
      { text: "は", focus: false },
    ]);
    split.session.nextSegment();
    split.session.nextSegment();
    expect(split.session.preedit()).toEqual([
      { text: "今日", focus: false },
      { text: "は", focus: true },
    ]);
    split.session.convert();
    expect(split.session.window()).toEqual({
      kind: "conversion",
      candidates: ["は", "葉"],
      selected: 1,
      anchor: 2,
    });
    split.session.prevSegment();
    split.session.prevSegment();
    split.session.expand();
    expect(split.session.preedit()).toEqual([{ text: "今日は", focus: true }]);
    split.session.shrink();
    expect(split.session.preedit()).toEqual([
      { text: "今日", focus: true },
      { text: "は", focus: false },
    ]);
  });

  it("確定はすべての文節を選んだ候補で Anthy に渡す", () => {
    const { anthy, session, type } = setup();
    type("kyouha");
    session.convert();
    session.nextCandidate();
    expect(session.commit()).toBe("京は");
    expect(anthy.commits).toEqual([["京", "は"]]);
  });

  it("変換中に文字を打つと、選んでいる候補を確定してから新しい読みに足す", () => {
    const { session, type, shown } = setup();
    type("kanji");
    session.convert();
    expect(type("ha")).toBe("漢字");
    expect(shown()).toBe("は");
  });
});

describe("取り消しと消去", () => {
  it("Ctrl+g は変換中なら読みに戻して候補を求め直し、読みの入力中なら未確定の文字を捨てる", () => {
    const { session, type, shown } = setup();
    type("kanji");
    session.convert();
    session.cancel();
    expect(shown()).toBe("かんじ");
    expect(session.window()?.kind).toBe("completion");
    session.cancel();
    expect(session.empty()).toBe(true);
    expect(session.window()).toBeNull();
  });

  it("Ctrl+w は未確定の文字をすべて捨てて ASCII モードを出る", () => {
    const { session, type } = setup();
    type("ka");
    session.toggleAscii();
    type("X");
    session.clear();
    expect(session.empty()).toBe(true);
    expect(session.ascii()).toBe(false);
  });
});

describe("カタカナと英字で確定", () => {
  it("F7 は読みをカタカナにして確定し、候補に同じカタカナがあれば学習させる", () => {
    const { anthy, session, type } = setup();
    type("nihongo");
    expect(session.katakana()).toBe("ニホンゴ");
    expect(anthy.commits.at(-1)).toEqual(["ニホンゴ"]);
    expect(session.empty()).toBe(true);
  });

  it("F10 は打ったローマ字を英小文字のまま確定する", () => {
    const { session, type } = setup();
    type("foo");
    session.convert();
    expect(session.alphabet()).toBe("foo");
    expect(session.empty()).toBe(true);
  });

  it("英字を打たずに ASCII モードを出た後の読みは、F7 でカタカナにして確定する", () => {
    const { session, type } = setup();
    session.toggleAscii();
    session.toggleAscii();
    type("kanji");
    expect(session.katakana()).toBe("カンジ");
  });

  it("英字を打たずに ASCII モードを出入りした後の読みは、F7 で読みごとにかなにしてからカタカナにし、候補に同じカタカナがあれば学習させる", () => {
    const { anthy, session, type, shown } = setup();
    type("kon");
    session.toggleAscii();
    session.toggleAscii();
    type("ya");
    expect(shown()).toBe("こnや");
    expect(session.katakana()).toBe("コンヤ");
    expect(anthy.commits.at(-1)).toEqual(["コンヤ"]);
  });

  it("前の読みが打ちかけの子音で終わると、F7 はその子音を英字のまま残してカタカナにする", () => {
    const { session, type } = setup();
    type("kat");
    session.toggleAscii();
    session.toggleAscii();
    type("te");
    expect(session.katakana()).toBe("カtテ");
  });

  it("英字を含む未確定の文字では、F7 も F10 も何もしない", () => {
    const { session, type, shown } = setup();
    type("ka");
    session.toggleAscii();
    type("X");
    expect(session.katakana()).toBe("");
    expect(session.alphabet()).toBe("");
    expect(shown()).toBe("かX");
  });
});

describe("ほかのキーの前の確定", () => {
  it("自動の候補を選んでいればその候補を、変換中なら残りの読みも第一候補で確定する", () => {
    const selected = setup();
    selected.type("kanji");
    selected.session.nextCandidate();
    selected.session.nextCandidate();
    expect(selected.session.commitAll()).toBe("感じ");
    const mixed = setup();
    mixed.type("kanji");
    mixed.session.toggleAscii();
    mixed.type("X");
    mixed.session.toggleAscii();
    mixed.type("kyou");
    mixed.session.convert();
    mixed.session.convert();
    expect(mixed.session.commitAll()).toBe("感じX今日");
  });
});
