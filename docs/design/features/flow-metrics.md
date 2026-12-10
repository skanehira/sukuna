# 自動フローの指標

- 種別: 機能設計書
- 対象 UC: UC-014 (docs/design/USECASES.md)

## 何を作るか

自動フローの精査・設計・実装の結果を、指定した期間についてハーネスの版ごとに数え、ハーネスを直したときの良し悪しを比べられるようにする機能である。

**使う人**: 開発者と、ハーネスを直す AI

**流れ**:

1. 段階の AI は、結果を報告するときに、設計の差し戻しの理由の分類、レビューの周回と指摘の件数、merge 済みの issue を直す issue かどうかも報告する
2. アプリは、報告と状態の移り変わりを issue の記録に残す
3. 開発者か AI が、期間とプロジェクトを指定して指標を取り出す
4. アプリは、段階の AI の 1 回の取り組みを、それが動いたハーネスの版の行に数え、版ごとに指標を返す

**数える指標**: 片方だけを良くできる指標は、組にして返す。

| 組 | 指標 | 組にする理由 |
| --- | --- | --- |
| 実装の自律 | 人の介入なしで merge まで進んだ割合 / merge のあとの手戻りの割合 | 止めて人に任せるほど手戻りは減り、止めないほど手戻りが増える |
| 設計の確かさ | 設計の差し戻しの割合 / merge の前の確認で直させた割合 | 差し戻しを減らすと、確かめの甘さが merge の前に出る |
| 止まり方 | 人に判断を任せて止まった割合 / 報告を催促した割合 | 止まらずに済ませるほど、報告の無い番の終わりが増える |
| レビュー | レビューの周回数 / 初回のレビューの high の件数 | 初回の指摘を減らすと、周回は減って見える |

**主な決まり**:

- 数える単位は、issue ではなく段階の取り組みである。1 つの issue でも、設計と実装は別の版で動くことがある
- 取り組みは、それを始めてから、ハーネスのプラグインを読み込んで最初に終わった AI の番の版に数える。版の分からない取り組みは「版なし」の行に数える (BR-127)
- 設計の承認と、merge の前の確認の許可は、人の介入に数えない
- 手戻りは、merge から 14 日のあいだの再開・直し・直すための issue を数える。14 日たっていない merge は、手戻りの割合の分母に入れない
- 指標は画面に出さず、API で返す
- 記録は、AI が報告し、アプリが記録する。ハーネスのスキルの本文は変えず、報告のしかたは段階の AI への指示で伝える (BR-126)

## 部品と設計手法

| 部品 | 選んだ手法 | 選ばなかった手法と理由 |
| --- | --- | --- |
| 取り組みの切り出しと版の帰属 | デシジョンテーブル | 状態機械: 記録を読み返して数えるだけで、この部品が状態を持たない。issue の状態の移り変わりは `features/issue-flow.md` の表が持つ |
| 指標の数え方 (介入・手戻り・割合) | デシジョンテーブル | 不変条件: 数える側は保存しないので、守り続ける約束を持たない |
| 指標の API | 契約 | シーケンス: 1 回の読み取りで返し、プロセスをまたぐやりとりが無い |

## 入出力と振る舞い

### この機能の前提

- 本書は、取り組みの切り出し方、版の帰属、指標の定義、`GET /api/flow-metrics` の正本である
- 数える材料は、既存の記録と、この機能が足す記録である。それぞれの payload の正本は次の表の文書が持つ

| 材料 | 記録 | 正本 |
| --- | --- | --- |
| 状態の移り変わりと停止の理由 | `issue_events` の `state_changed` | `features/issue-flow.md`「`issue_events` の種類」 |
| 報告の催促 | `issue_events` の `report_nudged` | `features/issue-flow.md`「番の終わりで報告が無いとき」 |
| 直すための issue の印 | `issue_events` の `triage_reported` の `fixes` | `features/issue-flow.md`「精査の結果」 |
| 設計の提出と差し戻しの理由の分類 | `issue_events` の `design_submitted` の `rejectionReasons` | `features/design-review.md`「設計の完了の記録」 |
| 差し戻し | `issue_events` の `design_rejected` | `features/design-review.md`「設計の完了の記録」 |
| レビューの周回と指摘の件数 | `issue_events` の `review_reported` | `features/implementation-flow.md`「レビューの記録」 |
| merge の前の確認での直しの指示 | `issue_events` の `implementation_revision_requested` | `features/pr-review.md`「指示を送ったときの移り変わり」 |
| merge のあとの直し | `issue_events` の `reopened_for_fix` | `features/pr-review.md`「merge の後に直させる」 |
| 使ったハーネスの版 | `conversation_events` の `turn_end` の `harness` | `features/harness.md`「使った版の記録」 |
| 開発者の指示と操作 | `conversation_events` の `user_message` の `origin`、`permission_decision`、`stopped`、`resumed` | `features/runtime.md`「会話の記録の種類」 |

- この機能は、記録を読むだけで書かない。指標を保存せず、要求のたびに記録から求める
- この機能より前の記録は、新しい項目を持たない。差し戻しは「分類なし」に、レビューは「報告なし」に数え、直すための issue の印は無いものとして数える

### 取り組み

段階の取り組みは、次の `state_changed` で始まる。同じ issue の同じ段階の次の始まりまでが、1 つの取り組みである。

| 段階 | 始まりの `state_changed` | 段階の会話 |
| --- | --- | --- |
| 精査 | `to` が `triage` で、`cause` が `confirm` / `ai_created` / `reopen` | `conversations.kind` が `triage` |
| 設計 | `to` が `design` で、`cause` が `triage_reported` | `conversations.kind` が `design` |
| 実装 | `to` が `implementing` で、`cause` が `impl_started` / `reopened_for_fix` | `conversations.kind` が `impl` |

- 差し戻し・衝突の解消・停止中から戻る移り変わりでは、新しい取り組みを始めない。同じ取り組みが続く
- 記録は、次の表の段階の、その記録より前で最後に始まった取り組みに属する。属する取り組みが無い記録は数えない

| 記録 | 段階 |
| --- | --- |
| `triage_reported` | 精査 |
| `design_submitted`、`design_rejected` | 設計 |
| `review_reported`、`implementation_revision_requested`、`implementation_done` | 実装 |
| `state_changed` で `to` が `stopped` のもの | `from` の段階 (`triage` は精査、`design` と `design_review` は設計、`implementing` は実装)。`from` が `stopped` のものは、その前に停止中へ移した記録と同じ段階に数える。`from` が `ready` のものは数えない |
| `report_nudged` | payload の会話の `kind` の段階 |
| 段階の会話の `user_message`・`permission_decision`・`stopped`・`resumed` | その会話の `kind` の段階 |

- 期間に入る取り組みは、始まりの時刻が `from` 以上 `to` 未満のものである。結果の記録は、期間の後に起きたものも数える
- 段階の会話の番が 1 度も終わっていない取り組みは数えない。一時停止のあいだに始まり、まだ AI が動いていない取り組みが当たる
- 取り組みの終わりは、実装では `implementation_done`、どの段階でも取り下げ (`state_changed` の `cause` が `withdraw`) とする

### 版の帰属

取り組みの版は、段階の会話の `turn_end` を、取り組みの始まり以後の古い順に見て決める。

| 見ている `turn_end` | 版 |
| --- | --- |
| `harness` が無い (ハーネスを設定していない、取得できていない) | 版なし。後の番は見ない |
| `harness.loaded` が偽 (`init` の前に終わった番か、プラグインを読み込めなかった番) | 次の `turn_end` を見る。次が無ければ版なし |
| `harness.loaded` が真 | その `harness` の `name`・`version`・`commit` |

- 行の分け方は、要求の `group` で決める。`version` なら `name` と `version` の組で 1 行にする。`commit` なら `name` と `commit` の組で 1 行にする。`version` が `null` の版は、`version` でも `null` を 1 つの値として扱う
- 取り組みの途中で版が替わっても、行は替えない

決定: 取り組みは、始めてから、プラグインを読み込んで最初に終わった番の版に数える
理由: AI は取り組みの初めにスキルを読み込み、その文を会話の文脈に持ち続ける。再開で新しい版のプラグインを渡しても、すでに読んだスキルの文は替わらない。差し戻しと merge のあとの直しのように AI の番の外で起きる出来事も、判定された成果物を作った取り組みの版に数えられる
採らなかった案: 出来事ごとに、その時点の番の版に数える (差し戻しが、差し戻された設計を作った版ではなく、直しを始めた版に数えられる)。issue ごとに 1 つの版に数える (設計と実装が別の版で動いたとき、どちらの版の結果か決まらない)

### 介入と手戻り

実装の取り組みに、次のどれかが 1 つでもあれば、人の介入があったとする。

| 記録 | 介入か |
| --- | --- |
| 停止中 (`question`・`failed`・`ci_failed`) への `state_changed` | 介入。`failed` は、worktree を作れなかったときも含む |
| 停止中 (`usage_limit`・`dependency_withdrawn`・`merge_confirm`) への `state_changed` | 介入でない。利用枠切れは自動で再開し、依存先の取り下げは開発者が別の issue でした操作の結果で、merge の前の確認は開発者が先に指定した確認である |
| `implementation_revision_requested` | 介入 |
| 実装の会話の `user_message` で、`origin` が `developer`・`queued`・`interrupt`・`stock`・`answer_text` のもの | 介入。ただし、`reopened_for_fix` で始まった取り組みでは、その記録の後で最初の、これらの `origin` の `user_message` を数えない (直しを始めた指示である) |
| 実装の会話の `permission_decision` | 介入 |
| 実装の会話の `stopped` で、`reason` が `user` で `flow_trigger` を持たないもの (開発者が AI を止めた) | 介入。`flow_trigger` を持つものは、依存先の取り下げなどでアプリが止めたので介入でない |
| 実装の会話の `resumed` で、`by` が `developer` のもの | 介入 |
| `merge_allowed` | 介入でない |
| 開発者が GitHub で PR を直接 merge した `implementation_done` | それだけでは介入でない。その前に止まったか指示を送っていれば、その記録で介入になる |

決定: 介入は、ハーネスの良し悪しではなく、merge までに開発者の手が要ったかで数える
理由: 指標の問いは「人の手を借りずに merge まで進んだか」である。手が要った理由の内訳は、停止の理由ごとの数で別に見られる
採らなかった案: ハーネスのせいの停止だけを数える (worktree の失敗のように、手は要ったのに数えない取り組みができ、割合が実際より良く見える)

merge した実装の取り組みに、merge から 14 日のあいだに次のどれかが起きたら、手戻りがあったとする。merge の時刻は、その取り組みの `implementation_done` の時刻である。

| 手戻り | 時刻 |
| --- | --- |
| 同じ issue の `reopened_for_fix` | その記録の時刻 |
| 同じ issue の再開 (`state_changed` の `cause` が `reopen`) | その記録の時刻 |
| 同じプロジェクトのほかの issue の `triage_reported` の `fixes` が、この issue の番号を含む | その issue の `created` の時刻 |

- 手戻りは、その issue で、出来事より前に merge した最後の取り組みに数える
- 直すための issue は、merge より後に作られたものだけを数える

決定: 手戻りは merge から 14 日のあいだに起きたものを数え、14 日たっていない merge は割合の分母に入れない
理由: 期間を切らないと、古い版ほど手戻りの起きる時間が長く、割合が高く出る。分母に入れると、merge したばかりの新しい版ほど割合が低く出る
採らなかった案: 期間を切らずに数える (上の理由で版を比べられない)。分母に入れて、たっていない件数だけを添える (割合だけを見ると新しい版がよく見える)

### 指標の定義

割合は、分子と分母と値を返す。平均は、合計と件数と値を返す。分母か件数が 0 なら、値を `null` にする。

| 指標 | 分子 / 合計 | 分母 / 件数 |
| --- | --- | --- |
| 人の介入なしで merge まで進んだ割合 | 介入が無く、merge した実装の取り組み | 終わった実装の取り組み (merge した、または issue が「取り下げ」になった) |
| merge のあとの手戻りの割合 | 手戻りがあった、merge した実装の取り組み | merge から要求を受けた時刻までに 14 日たった、または手戻りがすでにあった、merge した実装の取り組み |
| 設計の差し戻しの割合 | 設計の取り組みの `design_rejected` のうち、その前で最後の `design_submitted` が `resolvedConflict` を持たないものの数 | 設計の取り組みの `design_submitted` のうち、`resolvedConflict` を持たないものの数 |
| merge の前の確認で直させた割合 | 停止中 (`merge_confirm`) から指示で実装中に戻した `implementation_revision_requested` がある実装の取り組み | 停止中 (`merge_confirm`) になった実装の取り組み |
| 人に判断を任せて止まった割合 | 停止中 (`question` か `ci_failed`) になった取り組み (全段階) | 取り組み (全段階) |
| 報告を催促した割合 | `report_nudged` がある取り組み (全段階) | 取り組み (全段階) |
| レビューの周回数 | 取り組みごとの周回数の合計。取り組みの `review_reported` を古い順に見て、`round` が前の報告の `round` より小さく戻るたびに区切り、区切りごとの `round` の最大を足したものを、その取り組みの周回数とする。同じ `round` が続いても区切らない | `review_reported` がある実装の取り組み |
| 初回のレビューの high の件数 | 取り組みごとの、最初の `round` が 1 の `review_reported` の `high` の合計 | `round` が 1 の `review_reported` がある実装の取り組み |

- 段階ごとの内訳として、取り組みの数、停止の理由ごとの停止の数、止まった取り組みの数、催促した取り組みの数も返す
- 設計では、差し戻しの理由の分類ごとの数を返す。差し戻しの分類は、その差し戻しの後で最初の `design_submitted` の `rejectionReasons` から取る。1 つの差し戻しは、現れた分類ごとに 1 を数える。同じ分類の要素が 2 つあっても 1 と数える。後の提出が無いか、`rejectionReasons` が `null` なら、「分類なし」に 1 を数える
- 実装では、merge した取り組みのうち `review_reported` の無いものの数と、14 日たっていない merge の数も返す
- 例: dev-impl が r1〜r5 のあと止まり、回答のあと r1 から数え直して r2 で終えたら、その取り組みの周回数は 5 + 2 = 7 である。r1、r2、r2 と報告したら 2 である

## API

共通のエラー応答は DESIGN.md「横断規約 > エラー応答」参照。

### GET `/api/flow-metrics`

指定した期間に始まった段階の取り組みを、ハーネスの版ごとに数えて返す。

| クエリ | 形 | 既定 |
| --- | --- | --- |
| `from` | Unix ミリ秒 | `to` の 30 日前 |
| `to` | Unix ミリ秒 | 要求を受けた時刻 |
| `project` | プロジェクトの ID | 全プロジェクト (解除したものを含む) |
| `group` | `version` / `commit` | `version` |

```json
{
  "from": 1793000000000,
  "to": 1795592000000,
  "now": 1795592000000,
  "group": "version",
  "reworkWindowDays": 14,
  "rows": [
    {
      "harness": { "name": "harness", "version": "0.1.0", "commits": ["3f2a9c1..."] },
      "pairs": {
        "autonomy": {
          "mergedWithoutIntervention": { "numerator": 6, "denominator": 9, "value": 0.667 },
          "rework": { "numerator": 1, "denominator": 7, "value": 0.143 }
        },
        "designQuality": {
          "rejection": { "numerator": 3, "denominator": 12, "value": 0.25 },
          "mergeConfirmRevision": { "numerator": 1, "denominator": 2, "value": 0.5 }
        },
        "stopping": {
          "parked": { "numerator": 4, "denominator": 31, "value": 0.129 },
          "nudged": { "numerator": 2, "denominator": 31, "value": 0.065 }
        },
        "review": {
          "rounds": { "total": 17, "count": 8, "value": 2.125 },
          "firstRoundHigh": { "total": 11, "count": 8, "value": 1.375 }
        }
      },
      "stages": {
        "triage": { "attempts": 11, "parked": 1, "nudged": 0, "stops": { "question": 1, "failed": 0, "usage_limit": 0, "ci_failed": 0, "merge_confirm": 0, "dependency_withdrawn": 0 } },
        "design": {
          "attempts": 10, "parked": 2, "nudged": 1, "stops": { "question": 2, "failed": 0, "usage_limit": 1, "ci_failed": 0, "merge_confirm": 0, "dependency_withdrawn": 0 },
          "submissions": 12, "rejections": 3,
          "rejectionReasons": { "requirement_missed": 1, "behavior_wrong": 1, "inconsistent": 0, "unclear": 1, "scope": 0, "request_changed": 0, "other": 0, "unclassified": 0 }
        },
        "impl": {
          "attempts": 10, "parked": 1, "nudged": 1, "stops": { "question": 0, "failed": 1, "usage_limit": 0, "ci_failed": 1, "merge_confirm": 2, "dependency_withdrawn": 0 },
          "finished": 9, "merged": 8, "mergedWithoutIntervention": 6,
          "reworked": 1, "reworkPending": 1,
          "mergeConfirmStopped": 2, "mergeConfirmRevised": 1,
          "reviewed": 8, "mergedWithoutReview": 0
        }
      }
    }
  ]
}
```

- `rows` は、行の取り組みのうち最も早い始まりの時刻の順に並べる。「版なし」の行は `harness` を `null` にし、末尾に置く。取り組みが 0 件の版の行は返さない
- `harness.commits` は、行に数えた取り組みの版のコミットを、最初に現れた順に重ねずに並べる。`group` が `commit` なら 1 件である
- `stages.*.stops` は、停止中への `state_changed` の数である。停止中から停止中へ移したものも 1 と数える
- 割合と平均の `value` は、小数第 3 位で丸める
- 400 `invalid_input`: `from` が `to` 以上、期間が 366 日を超える、`group` が上の値でない、数でない時刻
- 404 `not_found`: `project` のプロジェクトが無い

## 実装の配置

| 処理 | 層 | 実装先ファイル | 作る / 足す |
| --- | --- | --- | --- |
| `GET /api/flow-metrics` のクエリと応答の Zod のスキーマ | 共有 | `src/shared/api/flow-metrics.ts` | 作る |
| 取り組みの切り出し、版の帰属、介入と手戻りの判定、指標の集計 (記録の並びから応答の `rows` を作る関数) | ドメイン | `src/server/modules/flow/domain/flow-metrics.ts` | 作る |
| 記録の読み出し → issues, issue_events, conversations, conversation_events | インフラ (Repository) | `src/server/modules/flow/adapter/flow-metrics-repository.ts` | 作る |
| 期間とプロジェクトから記録を集め、集計を呼ぶ | ユースケース | `src/server/modules/flow/usecase/get-flow-metrics.ts` | 作る |
| API ハンドラ | API ハンドラ | `src/server/modules/flow/adapter/flow-metrics-routes.ts` | 作る |
| ハンドラを `/api` に登録する (`createApp` のオプションに依存を足す) | インフラ | `src/server/app.ts` | 足す |
| 依存を組み立てて `createApp` に渡す (本番と開発のサーバー) | インフラ | `src/server/main.ts`、`src/server/dev.ts` | 足す |

- 読み出しは、期間に始まった取り組みを持つ issue の `issue_events` の全件と、その issue の段階の会話の `turn_end`・`user_message`・`permission_decision`・`stopped`・`resumed` を読む。直すための issue の印は、同じプロジェクトの `triage_reported` のうち `fixes` を持つものをすべて読む
- `turn_end` は、`conversation_events (conversation_id, type, seq)` の索引で会話ごとに引く
- テーブルの定義は DESIGN.md「データスキーマ」参照

## エッジケースの決定

1. **空・最小データ**: 期間に始まった取り組みが無ければ、`rows` を空の配列で返す。ハーネスを設定したことが無ければ、すべての取り組みが「版なし」の 1 行に入る
2. **上限・境界値**: 期間は 366 日まで。`from` ちょうどに始まった取り組みは入り、`to` ちょうどに始まった取り組みは入らない。merge からちょうど 14 日の時刻に起きた手戻りは数える
3. **エラー時に利用者へ見えるもの**: クエリの誤りは 400、無いプロジェクトは 404 で、`message` に直し方を書く。記録の payload が読めない行は数えずに飛ばす
4. **並行操作・二重実行**: 該当なし (読むだけで書かない。同じ要求を重ねても同じ記録から同じ値を返す)
5. **再表示時の整合**: 指標を保存しないので、要求のたびにその時点の記録から求める
6. **表示の寿命**: 該当なし (画面に出さない)
7. **送る前のデータ**: 該当なし (入力を受けない)
8. **状態の移り変わり**: 該当なし (この機能は状態を持たない。issue の状態は `features/issue-flow.md` の表のとおり)
9. **自動で進むこと**: 該当なし (要求を受けたときだけ数える)
10. **端末と画面をまたぐこと**: 記録はサーバーにあり、どの端末から求めても同じ値を返す
11. **並びと数え方**: 取り組みは始まりの時刻で期間に入れる。手戻りの 14 日は `implementation_done` の時刻から数える。行の並びは上の「API」のとおりとする。時刻が同じ記録の前後は `issue_events.seq` で決め、会話の記録とは `created_at` で比べる。時刻が同じなら会話の記録を後とみなす

## テスト方針

| 受け入れ基準 (docs/design/USECASES.md) | レベル |
| --- | --- |
| （US-087）期間を指定して指標を求めると、その期間に始まった精査・設計・実装の取り組みが、取り組みを始めてから、ハーネスのプラグインを読み込んで最初に終わった AI の番の版ごとの行に数えられて返る | 結合 |
| （US-087）実装の取り組みのうち、質問・失敗・CI の失敗で止まらず、開発者の指示も無く merge したものだけが、人の介入なしで merge まで進んだ取り組みに数えられる | 単体 |
| （US-087）merge から 14 日のあいだに、再開か直しの指示か、その issue を直すための issue の作成があると手戻りに数えられ、14 日たっていない merge は手戻りの割合の分母に入らない | 単体 |
| （US-087）設計の差し戻しの割合と、差し戻しの理由の分類ごとの数が返り、分類の報告が無い差し戻しは分類なしに数えられる | 単体 |
| （US-087）レビューの周回数と、初回のレビューの high の件数の平均が、レビューの報告のある実装の取り組みについて返る | 単体 |
| （US-087）指標は、片方だけを良くできる 2 つを組にして返り、それぞれの割合に分子と分母が付く | 単体 |
| （US-087）質問か CI の失敗で止まった取り組みの割合と、報告を催促した取り組みの割合が、精査・設計・実装をまとめて返る | 単体 |
| （US-087）merge の前の確認で止まった実装の取り組みのうち、開発者が指示で直させたものの割合が返る | 単体 |

- 結合は、本物の SQLite に、issue と記録と会話の `turn_end` を前提データで入れ、画面のサーバーの API を呼んで確かめる
- 単体は、`flow-metrics.ts` の集計の関数に記録の並びを渡して確かめる。時計は使わず、`now` を引数で渡す
- 集計の関数は入出力を持たず、記録の組み合わせが多いので、`src/server/modules/flow/domain/flow-metrics.prop.test.ts` の property テストでも確かめる。正の性質には「merge した実装の取り組みを 1 件足すと、終わった取り組みの数と merge の数が 1 ずつ増える」と「数える取り組みはどれも、ちょうど 1 つの行に数えられる」を入れる
