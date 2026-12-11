import { fc, test } from "@fast-check/vitest";
import { expect } from "vite-plus/test";
import { searchResumeCandidates } from "./resume-search";

test.prop([
  fc
    .array(fc.tuple(fc.constantFrom("a", "Ｂ", "予", "🙂"), fc.boolean()), {
      minLength: 1,
      maxLength: 20,
    })
    .filter((letters) => letters.some(([, selected]) => selected)),
])(
  "題名から順に抜き出した文字を正規化して探すと、無関係な候補を除いて元の会話を見つける",
  (letters) => {
    const candidate = { title: letters.map(([letter]) => letter).join("") };
    const query = letters
      .filter(([, selected]) => selected)
      .map(([letter]) => letter)
      .join("");
    expect(
      searchResumeCandidates(
        [{ title: "無関係" }, candidate],
        " " + query.normalize("NFKC").toUpperCase() + " ",
      ),
    ).toEqual([candidate]);
  },
);

test("題名の一致順、範囲、位置が同じなら元の一覧の順を保つ", () => {
  const titles = ["xAxB", "AxB2", "AxB1", "xAB", "ABx", "AB", "AxxB", "xAByAB"];
  const candidates = titles.map((title) => ({ title }));
  expect(searchResumeCandidates(candidates, "ab").map(({ title }) => title)).toEqual([
    "AB",
    "ABx",
    "xAB",
    "xAByAB",
    "AxB2",
    "AxB1",
    "xAxB",
    "AxxB",
  ]);
});

test("部分一致の位置は絵文字を一文字として比べる", () => {
  const candidates = [{ title: "xxab" }, { title: "🙂ab" }];
  expect(searchResumeCandidates(candidates, "ab")).toEqual([candidates[1], candidates[0]]);
});
