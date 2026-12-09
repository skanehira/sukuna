import { expect, it } from "vite-plus/test";
import { ciFailureOutcome } from "./ci-failure";

it("時間切れと人の判断が同時に来たときは、時間切れの文で止める", () => {
  expect(
    ciFailureOutcome([], {
      checks: [{ name: "型検査", bucket: "fail" }],
      timedOut: true,
      needsHuman: "secrets が足りません",
    }),
  ).toEqual({ kind: "stop", detail: "CI が 60 分で終わりませんでした" });
});

it("3 回直した後でも、人の判断が要る報告は理由の文で止める", () => {
  const fixed = (seq: number) => ({
    seq,
    createdAt: seq,
    type: "ci_failed",
    payload: {
      checks: [{ name: "型検査", bucket: "fail" }],
      timedOut: false,
      needsHuman: null,
      fixRound: seq - 1,
      summary: "",
    },
  });
  const events = [
    {
      seq: 1,
      createdAt: 1,
      type: "state_changed",
      payload: {
        from: "ready",
        to: "implementing",
        stopReason: null,
        detail: null,
        cause: "impl_started",
      },
    },
    fixed(2),
    fixed(3),
    fixed(4),
  ];
  expect(
    ciFailureOutcome(events, {
      checks: [{ name: "型検査", bucket: "fail" }],
      timedOut: false,
      needsHuman: "secrets が足りません\nリポジトリの設定に追加してください",
    }),
  ).toEqual({ kind: "stop", detail: "型検査: secrets が足りません" });
});
