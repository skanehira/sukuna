import { expect, it } from "vite-plus/test";
import {
  decideConflictCarry,
  leftoverConflictMarkers,
  replacesOnlyConflictRanges,
  type ConflictCarryDecision,
  type ConflictCarryFacts,
} from "./conflict-carry";

const merged = "head\n<<<<<<< ours\nmain\n=======\ndesign\n>>>>>>> theirs\ntail\n";
const rewrittenOutside = {
  path: "a.md",
  merged,
  resolved: "edited head\nboth\ntail\n",
  labels: { ours: "ours", theirs: "theirs" },
};
const failing: ConflictCarryFacts = {
  directMode: false,
  fileConflicts: ["moved.md"],
  changedOutside: ["b.md"],
  textConflicts: [rewrittenOutside],
  empty: true,
  reserved: false,
};

it.each([
  { passed: {}, expected: { carried: false, reason: "mode_changed", changedPaths: [] } },
  {
    passed: { directMode: true },
    expected: { carried: false, reason: "file_conflict", changedPaths: ["moved.md"] },
  },
  {
    passed: { directMode: true, fileConflicts: [] },
    expected: { carried: false, reason: "changed", changedPaths: ["b.md"] },
  },
  {
    passed: { directMode: true, fileConflicts: [], changedOutside: [] },
    expected: { carried: false, reason: "changed", changedPaths: ["a.md"] },
  },
  {
    passed: {
      directMode: true,
      fileConflicts: [],
      changedOutside: [],
      textConflicts: [{ ...rewrittenOutside, resolved: "head\nboth\ntail\n" }],
    },
    expected: { carried: false, reason: "empty", changedPaths: [] },
  },
  {
    passed: {
      directMode: true,
      fileConflicts: [],
      changedOutside: [],
      textConflicts: [{ ...rewrittenOutside, resolved: "head\nboth\ntail\n" }],
      empty: false,
    },
    expected: { carried: false, reason: "unregistering", changedPaths: [] },
  },
  {
    passed: {
      directMode: true,
      fileConflicts: [],
      changedOutside: [],
      textConflicts: [{ ...rewrittenOutside, resolved: "head\nboth\ntail\n" }],
      empty: false,
      reserved: true,
    },
    expected: { carried: true, reason: null, changedPaths: [] },
  },
] satisfies { passed: Partial<ConflictCarryFacts>; expected: ConflictCarryDecision }[])(
  "引き継ぐかの判定は表の上から最初に当たった理由を返す ($expected.reason)",
  ({ passed, expected }) => {
    expect(decideConflictCarry({ ...failing, ...passed })).toEqual(expected);
  },
);

it("解いた版から消えた衝突のファイルは、衝突した箇所のほかが変わったとみなす", () => {
  expect(
    decideConflictCarry({
      ...failing,
      directMode: true,
      fileConflicts: [],
      changedOutside: [],
      textConflicts: [{ ...rewrittenOutside, resolved: null }],
    }),
  ).toEqual({ carried: false, reason: "changed", changedPaths: ["a.md"] });
});

const approvedText = "head\ndesign\ntail\n";
const baseText = "<<<<<<< documented\n";

it.each([
  {
    case: "始まりの印が残る",
    resolved: "head\n<<<<<<< ours\nboth\ntail\n",
    approved: approvedText,
    base: baseText,
    expected: true,
  },
  {
    case: "既定ブランチにある印の行",
    resolved: "head\n<<<<<<< documented\nboth\ntail\n",
    approved: approvedText,
    base: baseText,
    expected: false,
  },
  {
    case: "終わりの印だけが残る",
    resolved: "head\nboth\n>>>>>>> theirs\ntail\n",
    approved: approvedText,
    base: baseText,
    expected: true,
  },
  {
    case: "承認した版にある印の行",
    resolved: "head\n<<<<<<< documented\nboth\ntail\n",
    approved: "head\n<<<<<<< documented\ndesign\ntail\n",
    base: "head\nmain\ntail\n",
    expected: false,
  },
  {
    case: "承認した版にも既定ブランチにも無いファイル",
    resolved: "head\nboth\ntail\n",
    approved: null,
    base: null,
    expected: false,
  },
])(
  "解いた版の衝突の印が、承認した版にも既定ブランチにも無ければ残っているとみなす ($case: $expected)",
  ({ resolved, approved, base, expected }) => {
    expect(leftoverConflictMarkers(resolved, approved, base)).toBe(expected);
  },
);

const labels = { ours: "1".repeat(40), theirs: "2".repeat(40) };
const conflictRange = (ours: string, theirs: string) =>
  `<<<<<<< ${labels.ours}\n${ours}=======\n${theirs}>>>>>>> ${labels.theirs}\n`;

it.each([
  {
    place: "衝突の前に閉じた例があり、例を書き換えた",
    merged: `intro\n<<<<<<< HEAD\nexample\n>>>>>>> feature\npolicy\n${conflictRange("main\n", "design\n")}tail\n`,
    resolved: "intro\nUNAPPROVED\npolicy\nboth\ntail\n",
    expected: false,
  },
  {
    place: "衝突の前に閉じない例があり、例と衝突の間を書き換えた",
    merged: `intro\n<<<<<<< HEAD\npolicy\n${conflictRange("main\n", "design\n")}tail\n`,
    resolved: "intro\n<<<<<<< HEAD\nUNAPPROVED\nboth\ntail\n",
    expected: false,
  },
  {
    place: "衝突の片側に例の閉じる行があり、衝突だけを解いた",
    merged: `head\n${conflictRange("main\n>>>>>>> feature\n", "design\n")}tail\n`,
    resolved: "head\nboth\ntail\n",
    expected: true,
  },
  {
    place: "名前を変えたファイルの印にパスが付き、衝突だけを解いた",
    merged: `head\n<<<<<<< ${labels.ours}:moved.md\nmain\n=======\ndesign\n>>>>>>> ${labels.theirs}:design.md\ntail\n`,
    resolved: "head\nboth\ntail\n",
    expected: true,
  },
  {
    place: "改行が CRLF のファイルで、衝突だけを解いた",
    merged: `head\r\n<<<<<<< ${labels.ours}\r\nmain\r\n=======\r\ndesign\r\n>>>>>>> ${labels.theirs}\r\ntail\r\n`,
    resolved: "head\r\nboth\r\ntail\r\n",
    expected: true,
  },
])("合成が付けた名前の印だけを衝突の範囲とみなす ($place)", ({ merged, resolved, expected }) => {
  expect(replacesOnlyConflictRanges(merged, resolved, labels)).toBe(expected);
});
