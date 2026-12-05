import { expect, it } from "vite-plus/test";
import { addOutputSample, outputRate } from "./output-rate";

it.each([
  {
    name: "基準から 999 ミリ秒では出さない",
    samples: [
      { at: 0, tokens: 0 },
      { at: 500, tokens: 50 },
    ],
    now: 999,
    rate: null,
  },
  {
    name: "基準から 1,000 ミリ秒ちょうどで出す",
    samples: [
      { at: 0, tokens: 0 },
      { at: 500, tokens: 50 },
    ],
    now: 1000,
    rate: 50,
  },
  {
    name: "5 秒前より古い見本があれば、基準を 5 秒前にし、その時点までの最後の見本の値を使う",
    samples: [
      { at: 0, tokens: 0 },
      { at: 2000, tokens: 100 },
      { at: 7000, tokens: 600 },
    ],
    now: 8000,
    rate: 100,
  },
  {
    name: "ちょうど 5 秒前に受けた見本は、5 秒前の時点までの見本に入る",
    samples: [
      { at: 0, tokens: 0 },
      { at: 3000, tokens: 100 },
      { at: 8000, tokens: 600 },
    ],
    now: 8000,
    rate: 100,
  },
  {
    name: "求めた値が負なら 0 にする",
    samples: [
      { at: 0, tokens: 500 },
      { at: 2000, tokens: 400 },
    ],
    now: 2000,
    rate: 0,
  },
  {
    name: "小数を切り捨てる (99.9 は 99)",
    samples: [
      { at: 0, tokens: 0 },
      { at: 1001, tokens: 100 },
    ],
    now: 1001,
    rate: 99,
  },
  {
    name: "割り切れる値を 1 小さくしない (1.1 秒で 110 は 100)",
    samples: [
      { at: 0, tokens: 0 },
      { at: 1100, tokens: 110 },
    ],
    now: 1100,
    rate: 100,
  },
])("$name", ({ samples, now, rate }) => {
  expect(outputRate(samples, now)).toBe(rate);
});

it("見本を足すとき、5 秒前の基準に使う見本より古い見本を捨てる", () => {
  const samples = [
    { at: 0, tokens: 0 },
    { at: 2000, tokens: 100 },
    { at: 3000, tokens: 150 },
  ];

  expect(addOutputSample(samples, { at: 8000, tokens: 600 })).toEqual([
    { at: 3000, tokens: 150 },
    { at: 8000, tokens: 600 },
  ]);
});
