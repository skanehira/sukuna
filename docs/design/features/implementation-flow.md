# issue の実装と merge

- 種別: 機能設計書
- 対象 UC: UC-010 (docs/design/USECASES.md)

## 何を作るか

実装待ちになった issue を、AI が issue ごとの worktree で実装し、PR と CI を通して merge し、完了にする機能である。

**使う人**: 開発者 (merge 前の確認を指定した issue を確かめ、止まった issue に答える)。実装と merge は AI が行う

**流れ**:

1. 実装待ちで依存先がすべて完了した issue を、優先度の高い順に、プロジェクトの同時実装の上限まで始める
2. アプリが issue 用の worktree を作り、実装の AI を始める
3. AI が実装し、テストとレビューを通してから PR を作る
4. AI が CI の結果を待ち、通ったら merge する。落ちたら原因を直して待ち直す。アプリが merge を確かめて issue を完了にし、worktree を片付ける
5. 子がすべて閉じた親の issue は、アプリが閉じる

**主な決まり**:

- 1 つのプロジェクトで同時に実装する issue は、既定で 5 件までとし、設定で変えられる (BR-042)
- 実装は issue ごとの worktree で行う。worktree を作るのも片付けるのもアプリである (BR-048、BR-050)
- 既定では CI が通ると AI が merge する。merge 前の確認を指定した issue は、PR ができると停止中になり、開発者の許可を待つ (BR-049)
- CI が失敗すると、AI が原因を直して CI を通し直す。止まるのは、直すのに人の判断が要るとき、3 回直しても通らないとき、CI が 60 分で終わらないときだけで、失敗した検査と理由を示す (BR-125)
- GitHub を使わないプロジェクトでは、検証を通った変更を、PR を作らずに既定ブランチへ入れる
- 未コミットの変更か未 push のコミットがある worktree は消さずに残し、残したことを一覧とプロジェクトのボードの完了のカードと issue の画面に出す (BR-051)
- 親の issue は実装せず、子がすべて閉じたら閉じる (BR-036)

## 部品と設計手法

| 部品 | 選んだ手法 | 選ばなかった手法と理由 |
| --- | --- | --- |
| レビューの記録 (`report_review` と `review_reported`) | 契約 | 状態機械: 報告を記録するだけで、issue の状態も実装の段階も変えない |

## 入出力と振る舞い

### この機能の前提

- issue の状態の値、停止中の理由、移り変わりの表は `features/issue-flow.md` が正本である。本書は、実装待ちから完了までの進め方を書く
- 状態を移すのはランナーの自動フロー (`flow`) だけとする。実装の AI は `features/issue.md`「AI に渡すツール」で結果を報告する
- PR・CI・merge は、GitHub を使うプロジェクトでは AI が `gh` で行う (BR-052、DESIGN.md「横断規約 > 自動フローと既存のスキル」)
- merge 前の確認の許可、merge 前の確認で止まった issue への指示、完了した issue を直させることは `features/pr-review.md` が正本である
- 段階の AI を始める評価、一時停止、報告の催促、AI が止まったときの扱いは `features/issue-flow.md` に従う
- worktree の置き場所は `features/worktree-terminal.md`「作る場所と名前」に従う

### 始める順と件数

`features/issue-flow.md`「段階の AI を始める」の評価で、プロジェクトごとに実装を始める issue を選ぶ。始める条件は次のすべてである。

1. issue が実装待ちである
2. 子が無い (親は実装しない。BR-036)
3. 依存先がすべて完了している (BR-037)。取り下げの依存先があれば、停止中 (`dependency_withdrawn`) に移して始めない
4. 親があれば、親が設計待ち・設計レビュー・停止中 (停止前の状態が設計待ちか設計レビュー) のどれでもない。設計で分けた子が、親の設計の承認より先に実装されないようにするためである
5. プロジェクトが解除されておらず、全体とプロジェクトの自動フローが一時停止しておらず、「自動で処理する段階」に実装が入っている
6. その issue の精査・設計・実装の会話のどれも、`working` / `waiting_answer` / `waiting_permission` ではない (BR-041)
7. そのプロジェクトで実装中の issue の数が、`projects.impl_concurrency` (既定 5) より少ない

条件を満たす issue が空きより多いときは、次の順に並べて、上から空きの数だけ始める。残りは実装待ちのまま、空いたときの評価で始まる (UC-010 の 1)。

1. 実効の優先度が高い順。実効の優先度は、その issue と、その issue に直接か間接に依存する閉じていない issue のうち、いちばん高い優先度とする。優先度の無い issue は中とする
2. 同じなら、番号の小さい順

- 実効の優先度を使うのは、優先度の低い依存先が後回しになり、優先度の高い issue が塞がれるのを防ぐためである (`dev-triage` の `references/priority.md`「判定の流れ」の 3)
- 件数に数えるのは実装中の issue だけである。停止中の issue は数えない
- 停止中から実装中へ戻るのは、開発者の操作か AI の再開による。上限を超えていても戻す。上限は新しく始める issue にだけ効く
- プロジェクトをまたぐ数と、開発者が始める会話には上限を設けない (BR-042)
- 並列に実装する前提 (worktree のセットアップの手順と、検証のサーバーのポートの指定のしかたが、対象のリポジトリの設計書にあること) は、実装の AI が Step 0 で確かめる。無ければ `report_needs_human` で報告する (下の読み替えの表)

### 始めるときの手順

1. issue を実装中に移し、`stage_changed` (`implement`) を足す
2. 実装の会話 (`conversations.kind` が `impl` で、`issue_id` が同じもの) があれば使う。無ければ、題名を `#<番号> の実装`、作業ディレクトリをプロジェクトのディレクトリにして、指示を送らずに作る
3. worktree を用意する (下の「worktree を作る」)
4. 実装の会話の作業ディレクトリと `worktree_id` を、その worktree にする
5. 最初の指示 (下の「実装の AI の最初の指示」) を、`origin` を `flow` として送り、`ai_started` を足す

- 3 で失敗したら、停止中 (`failed`) に移す。`cause` は `worktree_failed`、`detail` は「worktree を作れませんでした: <git の出力の 1 行目>」とする
- 停止中へ移したあとに、実装の会話に止まった記録 (`error`) を書く。会話の末尾に「再開する」が出る
- 開発者が再開を選ぶか指示を送ると、`flow` が worktree を作り直す。最初の指示と開発者の指示を 1 通で届ける (`features/issue-flow.md`「停止中から戻る」の `retryStageWorktree`)
- 完了した issue を直させるときは、`features/pr-review.md`「merge の後に直させる」の手順で始める。worktree は本書「worktree を作る」で新しく作り、`stage_changed` (`implement`) を足す

### worktree を作る

実装の worktree は、`features/worktree-terminal.md`「作る場所と名前」の規則で作る。自動フローに固有の決まりは次のとおりである。

| 項目 | 決まり |
| --- | --- |
| 名前 | `issue-<番号>`。同じ名前の worktree か手元のブランチがあれば、`issue-<番号>-<k>` (k は 2 から、空いている最小の数) にする。GitHub を使うプロジェクトでは、GitHub に同じ名前のブランチがあるときも `-<k>` を付ける |
| ブランチ | `sukuna/issue-<番号>`。名前に `-<k>` を付けたときは、ブランチにも同じものを付ける。既存のブランチは使わず、新しく作る |
| 元にするもの | GitHub を使うプロジェクトは `git fetch origin <既定ブランチ>` のあと `origin/<既定ブランチ>`、使わないプロジェクトは手元の既定ブランチ。取得に失敗したら手元の既定ブランチから作る |
| 置き場所 | `features/worktree-terminal.md`「作る場所と名前」 |
| 記録 | `worktrees` に `origin = flow`、`issue_id`、`port_slot` を入れ、`branch_created` を真にする |
| 使い直し | その issue の実装の worktree (`origin = flow`、名前が `issue-` で始まる) で片付けていないもののうち、最後の `implementation_done` と `reopened_for_fix` より後に作ったものがあれば、新しく作らずに使う。作った時刻は `worktrees.id` (ULID) の時刻で比べる。作成時の Git 登録とフォルダを照合する |

- 取得に失敗して手元から作っても、通知もメッセージも出さない。merge の前の rebase (「merge の手順」の 7) で既定ブランチの最新を取り込むためである
- GitHub のブランチは、`git ls-remote -- origin refs/heads/<ブランチ>` で GitHub に問い合わせて読む。手元の追跡ブランチ (`refs/remotes/origin/<ブランチ>`) は数えない。GitHub でブランチを消しても、追跡ブランチは手元に残るためである (DESIGN.md「既知の制約」)。問い合わせは 5 秒で打ち切る
- GitHub に問い合わせられなければ、その名前は使わずに次の `-<k>` を選ぶ。それより後の名前は、手元の worktree とブランチだけで決める。名前がずれても push はできる。一方、同じ名前のブランチが GitHub に残っていると push を断られ、PR を作れないためである
- 作った直後に、リポジトリの直下の `.worktreeinclude` に当たるファイルのうち、git が無視するものだけを複製する。手順は `dev-impl` の SKILL.md「2.0 並列実行の可否と枠組み」と同じにする
- 依存の導入などのセットアップは、アプリは行わない。対象のリポジトリの `docs/design/DESIGN.md` の手順に沿って、実装の AI が行う
- `port_slot` は、そのプロジェクトの片付けていない実装の worktree が使っていない最小の数 (0 から) とする。AI は、対象のリポジトリの基準のポートに `port_slot` × 10 を足したポートで、検証のサーバーを起動する
- 完了した issue を直させるとき (`features/pr-review.md`「merge の後に直させる」) は、上の名前の規則で新しい worktree を作る。merge 済みのブランチの上では直さない
  - `-<k>` が付くのは、前の worktree が残っていて名前が重なるときと、前の PR のブランチが GitHub に残っているときである。後者は、開発者が GitHub で merge してブランチを消さなかったときに起こる
  - AI が merge したときは、GitHub のブランチも消える (「merge の手順」の 4)。手元のブランチは片付けが消すので、名前は `issue-<番号>` のままになる

### 実装の AI の最初の指示

実装の AI は、既存のスキル `dev-impl` の手順で、この issue 1 件だけを、用意した worktree で実装する。最初の指示は次の文とする。`<...>` は送るときに埋める。スキルは接頭辞の無い名前で指す。ハーネスの版のスキルを使わせる文は、実行を開くたびに追加の指示で渡す (`features/harness.md`「ハーネスの追加の指示」)。

```text
#<番号>「<題名>」を実装してください。

- 手順は dev-impl のスキルに従ってください。Skill ツールで読み込んでください。扱う issue はこの 1 件だけで、並列にはしません。
- この issue はアプリ sukuna が管理しています。GitHub の issue・ラベル・Project は使わず、issue の読み書きは mcp__sukuna__ のツールで行ってください。スキルの手順は、下の表のとおりに読み替えてください。
- 作業ディレクトリ <worktree のパス> は、この issue のための worktree で、ブランチ <ブランチ> を開いています。ブランチを切り替えず、ここで実装してください。worktree を消さないでください。
- 検証のサーバーのポートは、対象のリポジトリの基準のポートに <port_slot × 10> を足した値を使ってください。
- 段階が変わったら report_stage で知らせてください (review: レビューを始める、pr: PR を作る、merge: merge する)。
- PR を作り終えたら (GitHub を使わないプロジェクトでは検証を終えたら)、report_ready_for_merge で報告し、返ってきた文の指示に従ってください。
- 人の判断が要るときは、作業をコミットしてから report_needs_human で報告し、番を終えてください。選択式の質問のツール (AskUserQuestion) は使わないでください。
- プロジェクト: <プロジェクト名> (<プロジェクトのパス>)。既定ブランチ: <ブランチ>。GitHub を<使う / 使わない>プロジェクトです。<GitHub のリポジトリ名>

<読み替えの表 (下の表の「スキルの箇所」と「この会話での読み替え」の 2 列)>

<merge の手順 (下の「merge の手順」の、GitHub を使うかどうかに合う方)>
```

`dev-impl` の読み替え:

| スキルの箇所 | スキルの動き | この会話での読み替え |
| --- | --- | --- |
| モデル方針、Haiku への委譲 | implementer と review-impl を opus で、コミットと巨大な出力の検証を haiku で起動する | 同じに行う |
| Step 0: 前提チェック | `gh repo view` で既定ブランチとリポジトリ名を取る | 指示の値を使う。`gh` は GitHub を使うプロジェクトだけで使う |
| Step 0: 前提チェック | 必須の技術検証のマーカーが設計書に残っていれば止まる | 同じに確かめる。あれば `report_needs_human` で報告する |
| Step 0: 前提チェック | ラベル 4 種を用意する | 行わない |
| Step 0: 前提チェック | 設計書が push 済みかを確かめる | 作業ディレクトリのブランチの元に `docs/design/` があるかを確かめる。無ければ `report_needs_human` で、設計書を既定ブランチへ入れるよう求める |
| Step 0: 作業ログのディレクトリ | `SCRATCH` を作る | 同じに作る。worktree の外に置く |
| Step 0 と 2.0 の前提 1・2 | 並列にできるかを、設計書の worktree のセットアップの手順とポートの契約で決める | 並列にできるかは決めない。セットアップの手順と、検証のサーバーのポートを外から指定するしかたが、設計書にあるかを確かめる。無ければ `report_needs_human` で報告する |
| Step 1: issue の収集と着手順 | `next-issues.sh` で集め、担当の印を取り、着手順を出す | 行わない。扱うのは指示の 1 件だけで、順と件数はアプリが決める |
| 2.1・2.5・2.6 の印 | `next-issues.sh mark` で `started` / `closed` / `parked` を書く | 行わない |
| 前回の中断からの復帰 | 残ったブランチ・worktree・PR から再開の位置を決める | 行わない。止まった作業は、この会話の続きとして同じ worktree で再開する |
| 2.0 並列実行の可否と枠組み | worktree を作り、`.worktreeinclude` を複製し、スロットのポートを決める | worktree の作成と複製は行わない。前提 1 の worktree のセットアップは行う。ポートは指示の値を使う |
| 2.1 着手 | 作業ツリーが clean かを確かめる | 同じに確かめる。前回のコミットの上で再開するときは、未コミットの差分があれば続きとして扱う |
| 2.1 着手 | ブランチを切り、`BASE_SHA` を控える | ブランチは切らない。`BASE_SHA` は、元にしたブランチ (`origin/<既定ブランチ>` か手元の既定ブランチ) と `HEAD` の merge-base とする |
| 2.1 着手 | ラベルを `in-progress` にし、開始のコメントを書く | ラベルは変えない。開始のコメントは `issue_comment` で書く |
| 2.2 実装 | implementer に `issue_number` を渡し、implementer が `gh issue view` で本文を読む | `issue_get` で読んだ題名と本文を `<SCRATCH>/issue-<番号>.md` に書き、`issue_file: <パス>` の行を足して渡す。「issue の本文は gh issue view ではなく issue_file を読む」と添える |
| 2.3 レビュー | review-impl に `issue_number` を渡す | 2.2 と同じに `issue_file` を渡す。始める前に `report_stage` (`review`) を呼ぶ |
| 2.3 レビュー | review JSON を検収し、親の裁定と収束の判定を行う | 同じに行う。r<k> の JSON が検収を通るたびに、親の裁定の前に `report_review` で `round` に k を、`high`・`medium`・`decision`・`preexisting` に JSON の指摘の severity ごとの件数を入れて報告する。r1 は受け持ちの JSON をまとめた後の件数を報告する。検収の失敗で同じ r<k> を起動し直したときは、通った後に 1 回だけ報告する |
| 2.3 issue にする指摘 | PR のコメントに残す | 同じに行う。GitHub を使わないプロジェクトでは `issue_comment` で残す |
| 2.4 コミット・検証 | 論理単位でコミットし、全体の検証を 1 巡する | 同じに行う |
| 2.4 PR の push と `--head` | ブランチ `issue-<N>` を push し、`workflow-create-pr` の `--head` に渡す | 指示のブランチ (`sukuna/issue-<番号>`、名前に `-<k>` が付けば同じものが付く) を使う |
| 2.4 PR | 本文の先頭行に `Closes #<N>` を書く | 書かない。`Closes` などのキーワードも書かない (GitHub の同じ番号の別の issue を閉じるため)。先頭行は `sukuna: #<番号> <題名>` とする |
| 2.4 PR | `workflow-create-pr` を非対話で起動する | 同じに行う。始める前に `report_stage` (`pr`) を呼ぶ。`PR_FAILED issue_link` は起きない |
| 2.4 PR のあと | `merge-pr.sh` で CI を待ち、merge し、後片付けをする | 使わない。`report_ready_for_merge` で報告し、返ってきた文に従う。CI の待ちと merge は「merge の手順」で行う |
| 2.4 CI の失敗 (終了コード 11) | merge せず、直す周回を回さずに駐車する | 使わない。CI の失敗は「merge の手順」の 3 に従い、直せる失敗は直して報告し直す |
| 2.5 完了処理 | issue と親を close し、ラベルを外す | 行わない。アプリが行う |
| 2.5 完了処理 | 指摘から `gh issue create` で issue を作る | `issue_create` で作る。作った issue は確定済みで精査される。作成済みの印は `issue_list` の `text` で探す |
| 2.5 完了処理 | 完了のコメントを書く | `issue_comment` で書き、そのあと `report_implementation_done` で報告する |
| 2.5 完了処理 | 完了のコメントの `CI:` の行を `merge-pr.sh` の出力から写す | 写さない。`CI:` の行は「merge の手順」の 3 で見た結果で書く |
| 2.6 エスカレーション | WIP をコミットして push し、`needs-human` を付けて駐車し、worktree を消す | WIP をコミットする。push はしない。`report_needs_human` で報告し、番を終える。worktree は消さない |
| Step 3: 終了処理 | 親の掃き掃除、指摘の作り残しの回収、最終報告 | 親の掃き掃除は行わない (アプリが行う)。この PR の指摘の issue は 2.5 で作り切る。最終報告は `report_implementation_done` の `summary` に書く |
| Step 3: 終了処理 | 既定ブランチへ戻って `git pull` する | 行わない。worktree のブランチを切り替えない |
| エスカレーション回答後の再開 | 回答を本文に反映し、`ready` を付けて再実行する | 回答はこの会話に届く。仕様に関わる回答は `issue_update` で本文に反映し、`<SCRATCH>/issue-<番号>.md` を書き直してから続ける |
| 会話の入口 (`CLAUDE_JOB_DIR`) | 駐車のコメントに `claude attach` の行を足す | 行わない |

### merge の手順

`report_ready_for_merge` が「CI を待って merge してください」か「merge してください」を返したら、AI は次の手順で進める。指示の文には、プロジェクトに合う方だけを入れる。

```text
merge の手順 (GitHub を使うプロジェクト)
1. PR の先頭のコミットが手元の HEAD と同じになるまで、10 秒おきに最大 12 回待つ。ならなければ report_needs_human で報告する。
2. リポジトリに .github/workflows があれば、PR の検査が登録されるまで 10 秒おきに最大 12 回待つ。0 件のままなら CI は無いものとして 4 へ進む。
3. gh pr checks <PR の URL> --json name,bucket,link を 30 秒おきに見る。全件が pass か skipping になったら 4 へ進む。2 で待ち始めてから 60 分を過ぎても終わらなければ、merge せずに時間切れとして report_ci_failed で報告し、番を終える。fail か cancel が 1 件でもあれば、pending が無くなるまで待ってから、merge せずに次のとおり進める。
   - 失敗した検査の link の actions/runs/<実行の ID>/job/<ジョブの ID> から ID を取り、gh run view <実行の ID> --job <ジョブの ID> --log-failed でログを読んで原因を調べる。link が GitHub Actions のジョブでない検査は、ログを読めないので、コードでは直せない失敗として扱う。
   - 取り消しか、ネットワークやレジストリの障害のような原因がコードに無い一時的な失敗で、この先頭のコミットでまだ再実行していなければ、その実行ごとに gh run rerun <実行の ID> で 1 回だけ再実行し、3 の初めから見直す。
   - 直すのに設計書か受け入れ基準を変える必要があるときと、secrets の不足・権限・CI の実行環境の障害などコードでは直せないときは、作業をコミットしてから、理由を needs_human に書いて report_ci_failed で報告し、番を終える。
   - それ以外は、needs_human を付けずに report_ci_failed で報告する。停止中にしたと返ってきたら、番を終える。既定ブランチで先に落ちていた検査も、この PR の中で直す。テストの期待値を変えて通すのは、設計書と受け入れ基準に合わせるときだけにする。
   - 直すよう返ってきたら、原因を直し、全体の検証をもう 1 巡して green を確かめ、コミットして push する。そのあと report_ready_for_merge を呼び直し、返ってきた文に従う。
4. report_stage (merge) を呼び、gh pr merge <PR の URL> --repo <リポジトリ名> --squash --delete-branch --match-head-commit <HEAD> で merge する。
5. gh pr view <PR の URL> --json state,mergeCommit で state が MERGED であることを確かめる。
6. MERGED なら、指摘の issue と完了のコメントを書き、report_implementation_done で PR の URL と merge のコミットを報告する。
7. ぶつかって merge できない (mergeable が CONFLICTING、mergeStateStatus が DIRTY か BEHIND) ときは、1 回だけ origin/<既定ブランチ> へ rebase し、全体の検証をもう 1 巡して green を確かめ、git push --force-with-lease で押し直す。そのあと report_ready_for_merge を rebased: true で呼び直し、返ってきた文に従う。2 回目もぶつかったら report_needs_human で報告する。
8. ほかの理由で merge できないときは、gh pr view <PR の URL> --json state,mergeCommit を見る。state が MERGED なら 6 へ進む。そうでなければ、gh の出力を添えて report_needs_human で報告する。
```

```text
merge の手順 (GitHub を使わないプロジェクト)
1. report_stage (merge) を呼ぶ。
2. 手元の既定ブランチへ rebase する。rebase で差分が変わったら、全体の検証をもう 1 巡して green を確かめる。
3. 既定ブランチがどこかの worktree (ふつうはプロジェクトのディレクトリ) で開かれていれば、その worktree で git merge --ff-only <ブランチ> を実行する。開かれていなければ、git branch -f を使わずに git update-ref で既定ブランチの参照だけを進める。
4. 既定ブランチが先に進んでいて fast-forward できなければ、2 と 3 を 1 回だけやり直す。それでも入れられないか、開かれている worktree の未コミットの変更とぶつかったら、report_needs_human で報告する。
5. 入れたら、完了のコメントを書き、report_implementation_done で既定ブランチの新しい先頭のコミットを報告する。
```

決定: GitHub を使うプロジェクトの merge では、`--delete-branch` で PR のブランチを GitHub から消す
理由: 完了の片付けは手元の `sukuna/issue-<番号>` を消すので、merge の後に直させるときは同じ名前でブランチを作る。squash で merge した古いブランチが GitHub に残ると、新しいブランチの push は non-fast-forward で断られる。`--repo` を付けると gh は手元のブランチを消さない。手元のブランチは「worktree の片付け」が消す。merge できたのに gh が 0 以外で終わったときは、手順の 8 で state が MERGED であることを確かめて 6 へ進む
採らなかった案: worktree の片付けでリモートのブランチも消す (片付けが GitHub への書き込みを持つことになる)

### 実装の段階の記録

実装中の段階は、`issue_events` の種類 `stage_changed` (`{ "stage": "<段階>" }`) で記録する。`features/work-monitor.md` が工程の表示に使う。

| 段階 | 記録するとき |
| --- | --- |
| `implement` | 実装を始めたとき。完了した issue を直させるときと、停止中から実装中に戻ったときも記録する |
| `review` | AI が `report_stage` で `review` を知らせたとき |
| `pr` | AI が `report_stage` で `pr` を知らせたとき |
| `ci` | `report_ready_for_merge` を受けて、CI を待って merge する指示を返したとき。merge の許可を受けたとき |
| `ci_fix` | `report_ci_failed` を受けて、CI の失敗を直す指示を返したとき。payload には `stage` に加えて直す周回の数 `round` を入れる (`{ "stage": "ci_fix", "round": <数> }`) |
| `merge` | AI が `report_stage` で `merge` を知らせたとき |

- 同じ段階が続けて来たときは、2 件目を記録しない。`ci_fix` は、`round` も同じときだけ同じ段階とみなす
- 段階は表示のためだけに使い、状態の移り変わりには使わない

### レビューの記録

実装の AI がレビューの周回を終えるたびに `report_review` で報告し、`flow` が `issue_events` に種類 `review_reported` の行を足す。payload は `{ "round": <数>, "high": <数>, "medium": <数>, "decision": <数>, "preexisting": <数> }` とする。`features/flow-metrics.md` が、レビューの周回数と初回のレビューの high の件数に数える。

- `flow` は状態が実装中であることだけを確かめ、ほかは確かめずに記録する。状態を変えず、段階 (`stage_changed`) も足さない
- 同じ `round` の報告が 2 回来ても、どちらも記録する。指標の数え方は `features/flow-metrics.md`「指標の定義」に従う
- 件数は、レビュワーが出した指摘の数である。親が誤検出と裁定した指摘も数える
- AI にどう報告させるかは、「実装の AI の最初の指示」の読み替えの表の 2.3 の行で伝える。ハーネスのスキルの本文には書かない

決定: レビューの周回と件数は、実装の AI が新しい報告のツールで知らせる
理由: 周回と件数は、AI の手元のレビューの JSON にしか無い。`report_stage` (`review`) は同じ段階の 2 件目を記録しないので、周回を数えられない。状態を変えない報告にすれば、記録が欠けても実装の流れは止まらない
採らなかった案: `report_stage` の `review` に件数を足す (同じ段階の 2 件目を記録しない決まりと食い違う)。完了の報告の `summary` の文から読み取る (文の書き方が版ごとに変わり、数えられない)

### PR の用意ができたとき

AI が `report_ready_for_merge` を呼ぶと、`flow` は次を行う。

1. 状態が実装中であることを確かめる。違えばツールは失敗を返す
2. GitHub を使うプロジェクトでは、`pr_url` が要る。`gh pr view` で、PR が開いていて、先頭のコミットが報告の `head_sha` と同じことを確かめる。違えばツールは失敗を返し、違いを文で伝える
3. `ready_for_merge` (`{ "prUrl": "..." \| null, "headSha": "...", "rebased": <真偽>, "summary": "..." }`) を足し、`issues.pr_url` を報告の URL にする
4. 次の表で決め、ツールの戻りの文で AI に伝える

| 条件 | issue | ツールが返す文 |
| --- | --- | --- |
| `issues.confirm_before_merge` が真で、許可済みの rebase ではない | 停止中 (`merge_confirm`)。`detail` は「merge 前の確認」 | 「merge 前の確認で止めました。番を終えてください。開発者が許可すると、この会話に merge の指示が届きます」 |
| 上に当たらず、GitHub を使う | 実装中のまま。`stage_changed` (`ci`) | 「CI を待って merge してください」 |
| 上に当たらず、GitHub を使わない | 実装中のまま | 「merge してください」 |

- 許可済みの rebase は、同じ PR と作業場所に限る。ランナーは GitHub が返す base のコミットを比較に使う。許可した版の変更を今回の比較元に適用した結果が、報告版と一致するときに許可を引き継ぐ
- 許可済みの rebase で確認で止めないのは、merge のための rebase は issue の差分を変えず、開発者の許可がすでにあるためである。許可の前の rebase と、許可の後に直した報告は、ふつうの報告と同じに確認で止める
- 一時停止のあいだも、この戻りの文は返す。AI は番の途中で動いているからである (`features/issue-flow.md`「一時停止と自動で処理する段階」)

### merge の前に自分が確認する issue

merge 前の確認を指定した issue (`issues.confirm_before_merge` が真) は、PR ができると停止中 (`merge_confirm`) になる (UC-010 A、BR-049)。

- 開発者は PR の画面で確かめ、merge を許可する。許可を受けると、`flow` が issue を実装中に戻し、実装の会話に merge の指示を届ける。届けた後の AI は「merge の手順」で進める。許可の受け方と指示の文は `features/pr-review.md`「merge の許可」に従う
- 開発者が指示を送ると、issue は実装中に戻る。指示には、merge の前に報告し直す案内が付く。AI が直して `report_ready_for_merge` を呼ぶと、もう一度停止中 (`merge_confirm`) になる (BR-099。`features/pr-review.md`)
- GitHub を使わないプロジェクトでも同じに止まる。開発者は実装のブランチの差分を読んで許可する (`features/pr-review.md`)
- 確認の指定を実装の途中で変えたときは、`report_ready_for_merge` を受けた時点の値で決める

### GitHub を使わないプロジェクト

`projects.uses_github` が偽のプロジェクトでは、PR と CI を使わない (UC-010 B)。

- AI は、テスト・lint・DoD の検証を通した後に、`pr_url` を付けずに `report_ready_for_merge` を呼ぶ
- merge 前の確認で許可を得た場合は、そのときの作業ブランチの先頭を既定ブランチに入れる。rebase で別の先頭になったときは、その版で許可を得る
- 確認の指定が無ければ「merge してください」が返り、AI は「merge の手順 (GitHub を使わないプロジェクト)」で既定ブランチへ入れる
- `flow` は、`report_implementation_done` の `merge_commit` と worktree の `HEAD` が既定ブランチに含まれることを確かめてから完了にする (「完了」の 2)

### 実装の途中で人の判断が要るとき

AI は、作業をコミットしてから `report_needs_human` で報告する (UC-010 C)。

- `flow` は issue を停止中 (`question`) にする。worktree と実装の会話はそのまま残す
- 開発者が実装の会話で答えると、AI が同じ worktree で、保存した作業の続きから再開する。答えが会話に記録されると、issue は実装中に戻る (`features/issue-flow.md`「停止中から戻る」)
- AI は、仕様に関わる回答を `issue_update` で本文に反映してから続ける。implementer は本文しか読まないためである

### CI の失敗

AI は CI の失敗を直して通し直し、下の表で止める場合に当たるときだけ issue を停止中にする (UC-010 E1、BR-125)。

AI は CI の失敗を見つけると、merge せずに `report_ci_failed` で報告する (「merge の手順」の 3)。人の判断が要るかは AI が決め、理由を `needs_human` に書く。直す周回はアプリが数える。`flow` は次を行う。

1. 直した周回を数える。数えるのは、区切りより後の `ci_failed` のうち、`fixRound` が入っているものである。区切りは「merge を確かめる PR」と同じで、実装を始めた記録 (`impl_started` か `reopened_for_fix`) と、停止中から開発者の指示で実装中に戻した記録 (`state_changed` の `cause` が `impl_instruction`) のうち、後のほうである
2. 次の表を上から見て、最初に当てはまる行で止めるか直させるかを決める
3. `ci_failed` (`{ "checks": [ { "name": "...", "bucket": "fail" \| "cancel" \| "pending", "link": "..." } ], "timedOut": <真偽>, "needsHuman": "<理由>" \| null, "fixRound": <数> \| null, "summary": "..." }`) を足す。`fixRound` は直させるときの周回の数で、止めるときは `null` とする

| 条件 | issue | `fixRound` | ツールが返す文 |
| --- | --- | --- | --- |
| `timed_out` が真 | 停止中 (`ci_failed`)。`detail` は「CI が 60 分で終わりませんでした」 | `null` | 「停止中にしました。番を終えてください」 |
| `needs_human` がある | 停止中 (`ci_failed`)。`detail` は「<検査名>: <`needs_human` の 1 行目>」 | `null` | 同上 |
| 直した周回が 3 回 | 停止中 (`ci_failed`)。`detail` は「<検査名>: 3 回直しても通りませんでした」 | `null` | 同上 |
| 上のどれでもない | 実装中のまま。`stage_changed` (`ci_fix`、`round` は数えた周回 + 1) を足す | 数えた周回 + 1 | 「CI の失敗を直してください (<n> 回目)。直して push したら、report_ready_for_merge を呼び直してください」 |

- <検査名> は、`bucket` が `fail` か `cancel` の検査の名前を「、」でつないだ文である
- `timed_out` と `needs_human` が同時に来たときは、`detail` を時間切れの文にする。`needs_human` の理由は `ci_failed` の payload に残る
- 周回を数え直すのは、停止中から開発者の指示で戻したときだけである。merge の許可、質問への回答による再開、rebase による報告し直し、実装中の会話に開発者が送った発言では数え直さない
- 直しているあいだ、作業中の表示の工程と、進行中のタスクが無いときの一覧のカードの工程は「CI の修正 (<n> 回目)」になる (`features/work-monitor.md`「作業の状況の求め方」、`features/inbox.md`「実装中のカードの状況の欄」)
- 止まった理由と失敗した検査は、一覧の状況の文 (`features/inbox.md`) と会話の末尾 (`features/issue.md`) に出る。失敗した検査は PR の画面 (`features/pr-review.md`) にも出る
- merge 前の確認を指定した issue で、許可の後に CI が落ちて直したときは、報告し直すと merge 前の確認でもう一度止まる。直した版は許可した版と差分が違い、「PR の用意ができたとき」の許可済みの rebase に当たらないためである
- 同時に実装中の issue が、既定ブランチで先に落ちていた同じ検査をそれぞれ直すと、後から merge する PR がぶつかる。ぶつかりは「merge の手順」の 7 の rebase で解く
- 止まった issue に開発者が実装の会話で指示を送ると、届ける前に issue は実装中に戻る (`features/pr-review.md` の `deliverImplInstruction`)。指示には、merge の前に報告し直す案内が付く (`features/pr-review.md`「報告し直す案内」)。AI は直して push し、`report_ready_for_merge` を呼び直す

決定: CI の失敗は、人の判断が要るときを除いて AI が直して続ける
理由: CI の失敗の多くは、テストの漏れ・lint・型の誤り・既定ブランチとの食い違いなど、ログを読めば AI が直せるものである。止めると、開発者は「直して」と送るだけになり、merge が開発者の手待ちで遅れる
採らなかった案: CI が落ちたら必ず止め、開発者に直し方を決めさせる (直せる失敗でも手待ちになる。環境の差のようにコードでは直せない失敗は、`needs_human` で止まる)

決定: 既定ブランチで先に落ちていた検査も、その PR の中で直す
理由: 止めると、既定ブランチが直るまで、そのあいだに PR を作った issue がすべて止まり、開発者がそれぞれに指示を送ることになる
採らなかった案: 止めて開発者の指示を仰ぐ (上の理由)。既定ブランチの CI が通るまでアプリが待ち、rebase してやり直させる (既定ブランチの CI を見張る仕組みが新しく要る)

決定: 直す周回はアプリが数え、3 回直しても通らなければ止める
理由: 上限が無いと、直せない失敗で CI を回し続ける。AI に数えさせると、再起動や会話の途切れで数を失う
採らなかった案: 最初の指示の文で AI に数えさせる (上の理由)

決定: CI を直したコミットは、レビュー (review-impl) を通さずに push する
理由: 直しは失敗した検査を通すための小さな変更で、全体の検証を 1 巡して確かめる。周回ごとにレビューを挟むと、CI の待ちに加えてレビューの時間がかかる
採らなかった案: 直すたびにレビューを通す (周回の時間が延びる)

### 完了

AI が `report_implementation_done` を呼ぶと、`flow` は merge を確かめてから完了にする。

1. 状態が実装中であることを確かめる。違えばツールは失敗を返す
2. GitHub を使うプロジェクトでは、下の「merge を確かめる PR」の照合をすべて満たすことを確かめる。使わないプロジェクトでは、`merge_commit` と worktree の `HEAD` が既定ブランチに含まれることを確かめる
3. 確かめられなければ、ツールは「merge を確かめられませんでした: <理由>。merge の手順を見直してから、もう一度報告してください」を返し、状態を変えない
4. 確かめたら、`implementation_done` (`{ "prUrl": "..." \| null, "mergeCommit": "...", "summary": "..." }`) を足し、issue を完了に移す
5. worktree を片付ける (下の「worktree の片付け」)。実装の会話の作業ディレクトリは、片付けたらプロジェクトのディレクトリにする。会話は残し、あとで再開できる (BR-058)
6. 親の issue を確かめる (下の「親の issue を閉じる」)
7. 評価を行う。この issue を待っていた issue の実装がここで始まる
8. ツールは「完了にしました。番を終えてください」を返す

#### merge を確かめる PR

GitHub を使うプロジェクトでは、完了の報告を、この実装で受けた PR の用意の報告 (`ready_for_merge`) と照らす。照らす報告と照合は、開発者の指示 (`state_changed` の `cause` が `impl_instruction`) より後に報告があるかで決める。区切りは、実装を始めた記録 (`impl_started` か `reopened_for_fix`) と最後の指示のうち、後のほうである。

| 場合 | 照らす報告 | 照合 |
| --- | --- | --- |
| 区切りより後に報告がある | 区切りより後の最後の報告 | 共通の照合に加えて、報告の worktree が実装の worktree と同じで、PR の先頭のコミットが報告の `headSha` と同じ |
| 区切りより後に報告が無く、実装を始めてから区切りまでに報告がある (指示より前の報告だけがある) | 実装を始めてから最後の報告 | 共通の照合だけを行う。PR の先頭のコミットと worktree は比べない |
| 実装を始めてから報告が 1 件も無い | 無い | URL の照合で断る (merge 前の確認の issue では、許可の照合が先に断る) |

共通の照合は次の 4 つである。

- 完了の報告の PR の URL が、照らす報告の URL と `issues.pr_url` の両方と同じ。この実装でまだ完了に使っていない PR である
- `gh pr view` で取った PR の head のブランチが実装の worktree のブランチで、base が既定ブランチである
- PR の状態が `MERGED` である
- 完了の報告に `merge_commit` があれば、PR の merge のコミットと同じである

AI の報告で、merge 前の確認を指定した issue (`issues.confirm_before_merge` が真) は、照らす報告に開発者の許可があることも求める (`features/pr-review.md`「merge の許可」)。指示より前の報告への許可は、指示を受けた時点で使えなくなる。そのため、指示より前の報告だけと照らすときは、AI の報告を断る。GitHub で merge されたとき (下の節) は許可を問わない。

照合は次の表の順に調べ、最初に満たさない照合の理由を返す。表に無い失敗 (実装の worktree が見つからない、PR を取得できない、PR のブランチか base が違う) は、取得の失敗としてその文を理由にする。ツールの文は「完了」の 3 に従う。許可が無いときだけは、ツールの文を「merge を確かめられませんでした: この実装への merge の許可がありません。merge したなら、report_needs_human で、許可なしに merge したことと、開発者が PR の画面を開くと issue が完了になることを書いて報告してください」にする。merge 済みの PR は報告し直せないので、開発者に知らせて止めるためである。許可の照合とこの文は、GitHub を使わないプロジェクトにも当てる。GitHub を使わないプロジェクトで照らす報告は、区切りより後の報告だけである (表の 2 行目は使わない)。

| 満たさない照合 | 理由の文 |
| --- | --- |
| 報告の worktree が実装の worktree と違う | 用意した実装の作業場所が変わりました |
| 許可が無い | この実装への merge の許可がありません |
| 報告が 1 件も無い、または URL が違う | この実装で用意した PR の URL を指定してください |
| 状態、merge のコミット、先頭のコミットのどれかが違う | PR の状態か merge のコミットが一致しません |

指示より前の報告と照らすときに報告の worktree を比べないのは、PR のブランチが実装の worktree のブランチであることを `gh pr view` で照らしているためである。

決定: 指示より後に報告が無い merge 済みの PR は、指示より前の報告と URL で照らし、先頭のコミットは比べない
理由: PR の用意の報告は開いた PR しか受けないので、PR が merge されたあとは報告し直せない。画面にも手で完了にする操作は無い。ここで断ると、issue は実装中のまま止まり続ける。指示のあとに AI が push した直しが merge されていても、PR のブランチが実装の worktree のブランチであることは `gh pr view` の照合で確かめている
採らなかった案: PR の先頭のコミットが実装の worktree の `HEAD` と同じことも求める (開発者が PR のブランチに GitHub で push してから merge すると、また完了にできなくなる)
採らなかった案: 指示より前の報告への許可も、merge 前の確認の許可として使う (開発者が許可したあとに直させた版を、許可なしに merge できてしまう)

### GitHub で merge されたとき

開発者が GitHub で PR を直接 merge したときも、`flow` が merge を確かめて完了にする。画面のサーバーは、PR の取得で状態が `MERGED` なら、`/flow/notify` を `issue_id` 付きで送る (`features/pr-review.md`「取得と最後に取得した内容」)。

1. `flow` は、その issue が実装中か、停止前の状態が実装中の停止中で、`issues.pr_url` があるときだけ確かめる
2. 実装の会話が `working` / `waiting_answer` / `waiting_permission` なら、まだ確かめない。`flow` はその issue をメモリに覚えておき、その会話の番が終わるか止まったときに 1 から確かめる。覚えた issue はランナーの再起動で消えるが、次に PR を取得したときの知らせで確かめ直す
3. 「merge を確かめる PR」の照合を、`issues.pr_url` を完了の報告の URL として行う。merge 前の確認の許可は問わない。満たさなければ何もしない
4. 「完了」の 4〜7 を行う。`implementation_done` の `mergeCommit` は取得した値、`summary` は「GitHub で merge されました」とする

### 報告の催促

`features/issue-flow.md`「番の終わりで報告が無いとき」で数える実装の報告は、`report_ready_for_merge`・`report_ci_failed`・`report_implementation_done`・`report_needs_human` の 4 つである。`report_stage` と `report_review` は数えない。催促の文の報告のツール名は `report_ready_for_merge` とする。直させた `report_ci_failed` (`fixRound` が入るもの) は報告に数えず、それより前の報告も数えない。催促 (`report_nudged`) も、直させた `report_ci_failed` より後のものだけを数える。直させたあとに AI が報告し直さずに番を終えると、1 回催促し、催促の後の番も報告が無ければ停止中 (`failed`) にする。`features/issue-flow.md`「番の終わりで報告が無いとき」の「最後の `ai_started` より後」は、実装では、最後の `ai_started` と最後の直させた `report_ci_failed` のうち後のほうより後と読む。

### worktree の片付け

完了した issue と、取り下げの issue の worktree (`origin = flow`) を片付ける。実装の worktree と設計の worktree の両方が対象である。開発者が作った worktree (`origin = user`) は片付けない (BR-050)。

- 片付けるのは、merge で完了したとき、子がすべて閉じて親が完了したとき、取り下げたとき、ランナーを起動したとき (閉じた issue を見直す) である
- 設計の worktree は、その issue の設計の worktree (`origin = flow`、名前が `design-` で始まる) で片付けていないものを選ぶ。設計を反映した時点では片付けない (`features/design-review.md`「設計の作業場所」)
- 設計を直接入れる反映をした issue で、設計の worktree の HEAD が承認した版の `headCommit` と同じなら、未 push のコミットは無いとする。承認した版の変更は既定ブランチに入ったからである。反映の後に既定ブランチが同じ行を変えると、`features/worktree-terminal.md`「消す」の 3 の merge が衝突して、入ったと分からないためである
- 設計の worktree で端末の終了を確かめる接続が無いときは、取り下げのときと同じく `awaitingTerminal: true` を付けて保留し、接続が戻ったら確かめ直す

消してよいかは、`features/worktree-terminal.md`「消す」の表の 3〜6 で決める。どれかに当てはまれば消さない (BR-051)。表の 1 と 2 は、自動フローの片付けでは当てはまらない。判定は、同書の `src/shared` の関数を画面のサーバーと同じに使う。未 push のコミットの数え方と、`HEAD` が merge を確かめた PR の先頭と同じときの例外も、同書に従う。

- 表の 3 (会話の AI が動いている) は、その issue の段階の会話 (精査・設計・実装の会話) を数えない。片付けは報告のツールの処理の中で行い、そのとき段階の会話は作業中だからである。スレッドなど、ほかの会話は数える。数える会話は、判定の関数に渡す前に `flow` が選ぶ
- 消せる worktree は、同書「消す」の確認を行う。ランナーは画面のサーバーから、同じ worktree の管理ターミナルが終了したと確認してから、フォルダと Git の worktree 登録を消す。確認を得られないときは片付けを保留し、接続が戻ったときに改めて確認する
- 初期化済みのサブモジュールや状態を確かめられないサブモジュールがあれば、worktree を保持する。
- Git の登録を指す名前を変えずに、作業ディレクトリの実物を非公開の一時パスへ移す。Git 登録と実物の双方を、作成時の記録に照合してから削除する。確認できなければ残す
- worktree を消したら、続けてアプリが作ったブランチを `features/worktree-terminal.md`「ブランチを消す」の手順で消す。自動フローは古いブランチを開き直さない。完了した issue を直させるときも、新しいブランチで作る (本書「worktree を作る」)
- ブランチの扱いまで終えたら、`worktree_removed` (`{ "worktreeId": "...", "path": "...", "retainedBranch": "sukuna/issue-42" }`) を足す。`retainedBranch` は、アプリが作ったブランチを残したときだけ入れる
- 起動時の復旧 (「ランナーの再起動のあと」) で worktree を消し終えたときも、同じ手順でブランチを消す
- 消さないときは、`worktree_kept` (`{ "worktreeId": "...", "path": "...", "uncommittedFiles": <数>, "unpushedCommits": <数> }`) を足し、ランナーの `issue` の知らせを出す (UC-010 E2)。画面のサーバーはそれを受けて `inbox` に `changed` を出す (`features/runtime.md`「配信」)
- 残したことは、一覧とプロジェクトのボードの完了と取り下げの issue のカード (`features/inbox.md`) と、issue の画面の末尾 (`features/issue.md`) に「worktree を残しました: <パス>」と出す
- 残したことは通知にしない。開発者の対応が要る変化ではなく、issue の画面とプロジェクトの画面で分かるためである
- 残した worktree は、開発者が消す。消すのは、worktree の一覧の `dd` (`features/worktree-terminal.md`) か、一覧かプロジェクトの画面の、完了のカラムの issue のカードの `dd` (`features/inbox.md`「閉じた issue のカードの dd」) である
- 設計の worktree の端末確認を保留した記録 (`awaitingTerminal: true`) は、接続が戻ったときに再評価する
- 片付けに失敗したとき (git の失敗) も、残したときと同じに記録する。issue の完了は取り消さない

### 親の issue を閉じる

子が完了か取り下げになったとき、子の親が変わったとき、子が再開したとき、完了した子を直させるとき、親が実装待ち (親) になったときに、その親を確かめる。

| 親の状態 | 子の様子 | 起きること |
| --- | --- | --- |
| 実装待ち | 子がすべて閉じていて (完了か取り下げ)、1 件以上が完了 | 親を完了にする (BR-036)。`cause` は `children_closed` |
| 実装待ち | 子がすべて取り下げ | 何もしない。親は実装待ちのまま残り、開発者が取り下げるか子を足す |
| 完了 | 閉じていない子がある | 親を実装待ち (親) に戻す。`cause` は `child_reopened` |
| そのほか | 問わない | 何もしない。親が実装待ちになったときに確かめ直す |

- 親を完了にしたら、その親の親も同じに確かめる
- 子の再開を保存できない間は、祖先に依存する実装も始めない。処理を保留した親は排他の解除後に確かめ直す
- 親を閉じたことで、その親に依存していた issue の実装が始まることがある。閉じた後に評価を行う

### ランナーの再起動のあと

段階の会話の続きと評価は `features/issue-flow.md`「ランナーの再起動のあと」に従う。実装に固有のことは次のとおりである。

- CI の待ちと直しは AI の会話の中で行っているので、再起動で止まる。続きの指示を受けた AI が、「merge の手順」の 1 からやり直す。CI の失敗を直している途中で止まったときは、会話に残る直しを終えて push し、`report_ready_for_merge` を呼び直してから進める
- 実装中で、実装の会話に指示がまだ届いていない issue (始めるときの手順の途中で止まった) は、手順の 3 からやり直す。worktree があれば使い直す
- 片付け途中で止まった処理は、会話の作業場所を読む前に復旧する。保存した同一性と削除の記録を使い、確かめられる worktree だけを戻すか片付ける。完了・取り下げの issue に未片付けの worktree があれば、保持が確定したものを除いて改めて片付ける

## API

画面向けの API は持たない。

- merge の許可は、`features/pr-review.md` の `POST /api/issues/:id/pr/allow-merge` から、ランナーの `flow` に渡る
- 同時に実装する件数の設定と一時停止は、`features/project-settings.md` の `PATCH /api/projects/:id` で変わり、`/flow/notify` で評価が行われる
- 実装の AI が使うツール (`report_stage`、`report_ready_for_merge`、`report_ci_failed`、`report_implementation_done`、`report_needs_human`) の引数と戻りは、`features/issue.md`「AI に渡すツール」にある

## 実装の配置

| 処理 | 層 | 実装先ファイル | 作る / 足す |
| --- | --- | --- | --- |
| 始める条件、実効の優先度、始める順 | ドメイン | `src/runner/modules/flow/domain/impl-queue.ts` | 足す |
| worktree の名前・ブランチ・`port_slot` の決め方 | ドメイン | `src/runner/modules/flow/domain/impl-worktree.ts` | 足す |
| 親を閉じるか戻すかの判定 | ドメイン | `src/runner/modules/flow/domain/parent-closing.ts` | 足す |
| 最初の指示の文、読み替えの表、merge の手順の文 | ドメイン | `src/runner/modules/flow/domain/impl-instructions.ts` | 足す |
| 実装を始める → issues, issue_events, conversations, worktrees | ユースケース | `src/runner/modules/flow/usecase/start-implementation.ts` | 足す |
| 実装の報告の催促で、報告と催促を数える範囲を直させた `report_ci_failed` より後にする (「報告の催促」) → issue_events | ユースケース | `src/runner/modules/flow/usecase/start-implementation.ts` | 足す |
| PR の用意・CI の失敗・段階・レビューの報告を受ける → issues, issue_events | ユースケース | `src/runner/modules/flow/usecase/on-impl-report.ts` | 足す |
| CI の失敗で止めるか直させるかの判定と、区切りより後に直した周回の数え方 (「CI の失敗」の表) | ドメイン | `src/runner/modules/flow/domain/ci-failure.ts` | 作る |
| 完了の報告と照らす PR の用意の報告の選び方 (「merge を確かめる PR」)。PR の用意の報告を数える既存の関数 (`implementationReady`) は、merge の許可と rebase の許可の引き継ぎも使うので変えず、別の関数を足す | ドメイン | `src/runner/modules/flow/domain/impl-history.ts` | 足す |
| 完了と片付けと親の確かめ → issues, issue_events, worktrees, conversations。片付けで worktree を消したあとと、起動時の復旧で消し終えたあとに、ブランチを消す (`features/worktree-terminal.md`「ブランチを消す」) | ユースケース | `src/runner/modules/flow/usecase/complete-implementation.ts` | 足す |
| ランナーの git の Port に、ブランチを開いている worktree を読む口、ブランチの先端で未 push を数える口、先端を条件にブランチを消す口を足す。設計の参照を作る口も含め、口の実物は画面のサーバーと同じ `createWorktreeGit` を使う | インフラ (git の Port) | `src/runner/modules/flow/domain/design-ports.ts`、`src/runner/modules/flow/domain/impl-ports.ts`、`src/runner/modules/workspace/adapter/git-cli.ts`、`src/runner/modules/flow/adapter/runner-git.ts` | 足す |
| worktree の作成と削除、名前を決めるときに GitHub のブランチを問い合わせる口 (git の実行) | インフラ (git の Port) | `src/runner/modules/workspace/adapter/git-cli.ts` | 足す |
| PR の状態の確認 (`gh pr view`) | インフラ (GitHub の Port) | `src/runner/modules/flow/adapter/gh-cli.ts` | 足す |

- 評価の本体は `features/issue-flow.md` の `evaluate-project.ts` で、実装を始める判断だけを `impl-queue.ts` に置く
- 消してよいかの判定は `features/worktree-terminal.md` が `src/shared` に置く関数を使う。git と `gh` で判定の材料を集めるのは、ランナーの git と GitHub の Port である
- テーブルの定義は DESIGN.md「データスキーマ」参照

## エッジケースの決定

1. **空・最小データ**: 実装待ちの issue が 0 件なら何もしない。依存先が 0 件の issue は、依存の条件を満たしたものとして扱う。変更が 0 件のまま `report_ready_for_merge` が来ても、そのまま受ける (PR の画面が「変更はありません」を出す)
2. **上限・境界値**: 同時実装の件数の範囲は `features/project-settings.md` が決める。上限ちょうどの件数が実装中なら、新しく始めない。CI の待ちは、検査の登録を待ち始めてから 60 分までとする。CI の失敗を直す周回は 3 回まで、取り消しと一時的な失敗の再実行は先頭のコミットごとに 1 回までとする。rebase による復旧は 1 回までとする
3. **エラー時に利用者へ見えるもの**: worktree を作れない、CI の失敗で止める場合に当たる (「CI の失敗」の表)、merge できない、のどれも停止中にして、理由を `detail` に入れる。一覧の状況の文と会話の末尾に出る。worktree を残したときは `worktree_kept` を記録し、ボードの完了のカードと issue の画面に出す
4. **並行操作・二重実行**: 評価は何度呼んでも同じ結果になり、実装中の件数の数えと移り変わりを 1 つのトランザクションで行う。`report_implementation_done` が 2 回来たら、2 回目は状態が完了なのでツールが失敗を返す。開発者の指示のあと、AI が報告し直さずに PR を merge したときの扱いは「merge を確かめる PR」に従う。GitHub を使わないプロジェクトには PR の画面からの完了が無いので、merge 前の確認の issue を許可なしに入れたときは、AI を止めるだけで完了にはしない。指示のあと AI が古い PR を閉じ、同じブランチで新しい PR を作って報告し直さずに merge したときは、URL が違うので断る。同じプロジェクトの複数の issue が同時に merge して既定ブランチが進んだら、後の issue は「merge の手順」の 7 の rebase で取り込む
5. **再表示時の整合**: 状態と段階は `issue_events` に残し、画面は配信を受けて API で読み直す。PR の状況は PR の画面が GitHub から読み直す (`features/pr-review.md`)
6. **表示の寿命**: 「worktree を残しました」は、issue が閉じていて、残した worktree を開発者が消すまで、issue の画面の末尾に出す。ボードのカードでの出し方は `features/inbox.md` に従う。停止中の `detail` は、実装中に戻ると消える。段階 (`stage_changed`) は完了の後も記録として残す
7. **送る前のデータ**: 該当なし (この機能は開発者の入力を受けない。merge 前の確認への指示は会話とストックが持つ)
8. **状態の移り変わり**: 実装待ち → 実装中 → (停止中 → 実装中)* → 完了。停止中になるのは、質問・失敗・利用枠切れ・CI の失敗 (止める場合に当たるもの)・merge 前の確認・依存先の取り下げのときである。表は `features/issue-flow.md` にある。親は実装待ちから、子がすべて閉じると完了に移る
9. **自動で進むこと**: 実装の開始、CI の待ち、merge、完了、worktree の片付け、親を閉じることは、開発者の操作なしに進める (P2)。CI の失敗は、止める場合に当たらなければ、AI が直して通し直す (3 回まで)。merge できないときは自動でやり直さない。保持が確定した worktree の片付けは自動でやり直さない
10. **端末と画面をまたぐこと**: issue の状態・段階・worktree の記録はサーバーに置き、どの端末でも同じにする (P3)。merge の許可はどの端末からでもよく、先に届いた 1 回だけが効く (`features/pr-review.md`)
11. **並びと数え方**: 始める順は実効の優先度の高い順、同じなら番号の小さい順とする。件数は、そのプロジェクトの実装中の issue を数える。CI の 60 分は、検査の登録を待ち始めた時刻から数え、直して報告し直したあとは待ち始め直した時刻から数える。直す周回は 1 から数える。`port_slot` は 0 から数える

## テスト方針

| 受け入れ基準 (docs/design/USECASES.md) | レベル |
| --- | --- |
| （US-010）issue が実装待ちになり、依存先がすべて閉じていると、issue 用の worktree で実装の AI が始まる | 結合 |
| （US-010）実装の AI が始まると、AI は実装し、テストを通し、レビューの指摘を直してから PR を作る | 単体 |
| （US-087）実装の AI がレビューの周回ごとに周回の番号と severity ごとの指摘の件数を報告すると、issue の記録に残り、issue の状態と工程は変わらない | 結合 |
| （US-038）merge の前の確認を指定していない issue で CI が通ると、AI が PR を merge し、issue が完了になる | 結合 |
| （US-010）実装待ちの issue がプロジェクトの上限より多いとき、優先度の高い順に上限の件数だけ実装が始まり、残りは空くまで待つ | 結合 |
| （US-038）CI が失敗すると、AI が直して PR の用意を報告し直し、CI が通ると merge されて issue が完了になる | 結合 |
| （US-038）直すのに人の判断が要る CI の失敗か、3 回直しても通らない CI か、60 分で終わらない CI では、merge されずに issue が停止中になり、失敗した検査と止まった理由が表示される | 結合 |
| （US-054）merge の前に自分が確認すると指定した issue は、PR ができると停止中になり、許可すると merge される | 結合 |
| （US-011）実装の途中で AI が質問を書くと、issue が停止中になり、答えると保存した作業の続きから再開する | 結合 |
| （US-013）issue が完了になると、自動フローが作った worktree とそのブランチが片付けられる | 結合 |
| （US-013）未コミットの変更か未 push のコミットがある worktree は消されずに残り、残したことが知らされる | 結合 |
| （US-060）GitHub を使わないプロジェクトでは、検証を通った変更が、PR を作らずに既定ブランチへ merge される | 結合 |
| （US-038）CI の失敗で止まった issue に開発者が指示を送ったあとで PR が merge されると、issue が完了になる | 結合 |
| （US-038）CI の失敗か merge 前の確認で止まった issue に指示を送ると、merge の前に PR の用意を報告し直す案内が、指示の後ろに付いて AI に届く | 結合 |
| （US-038）止まった issue に指示を送ったあと、AI が裏の作業の終わりで自分から動き出しても、PR の用意の報告が受け付けられる | 結合 |
| （US-054）merge 前の確認で止まった issue に指示を送ったあと、AI が許可なしに merge すると、AI は止まり、開発者が PR の画面を開くと issue が完了になる | 結合 |

- 結合: ランナーの `flow` を、本物の SQLite と、git の Port の偽物 (既定ブランチとリモートのブランチを状態に持つ。`features/runtime.md`「git の偽物」) で動かす。Agent SDK は台本どおりに動く偽物、`gh` は Port の偽物 (決めた PR の状態と merge の結果を返す) に差し替える。Agent SDK の偽物は、名前が `mcp__sukuna__` で始まるツールの呼び出しでは、登録した処理を実際に呼ぶ (`features/runtime.md`)。報告のツールを呼ぶ台本で、`flow` の処理まで通す
- 「AI は実装し、テストを通し、レビューの指摘を直してから PR を作る」は AI のスキルの振る舞いで、アプリが渡すのは最初の指示だけである。単体テストで、最初の指示に `dev-impl` の手順、読み替えの表の全行、worktree のパス、merge の手順が入ることを完全一致で確かめる
- レビューの記録の行は、偽物の AI の台本で `report_review` を `round` 1 と 2 で呼び、`review_reported` が 2 行残ることを確かめる。issue の状態と `stage_changed` が変わらないことも確かめる
- 上限の行は、実装待ちの issue を 7 件 (優先度と依存を混ぜる) 用意し、上限 5 で実効の優先度の高い 5 件だけが始まり、1 件の完了で次の 1 件が始まることを確かめる
- merge 前の確認の行は、許可の受け付け (`features/pr-review.md`) から入り、偽物の AI が merge の完了を報告すると完了になることまで確かめる
- worktree の行は、git の偽物の状態で、未コミットのファイルがある場合、squash の merge の後に手元だけのコミットを足した場合、何も残っていない場合の 3 つを作って確かめる。git の出力から未コミットのファイルと手元だけのコミットを読む処理は、アダプタのテストで git の出力の見本から確かめる。残したときは、`worktree_kept` が記録され、`notifications` に行が増えないことも確かめる
- GitHub を使わない行は、偽物の AI の台本の `shell` の段に登録した処理が git の偽物の既定ブランチを fast-forward し、`flow` が完了にすることを確かめる
- worktree の行の、手元だけのコミットと未コミットのファイルは、テストのコードが台本を流す前に git の偽物の状態として作る
- CI が通る行は、実装待ちの issue を前提データで用意し、偽物の AI と偽物の `gh` で PR・CI の成功・merge を流すと、issue が完了になり、`inbox` の `changed` が出ることを確かめる
- CI を直す行は、偽物の AI の台本で、PR の用意の報告、`needs_human` の無い `report_ci_failed`、PR の用意の報告、偽物の `gh` の CI の成功と merge、`report_implementation_done` の順に流す。issue が停止中にならずに完了になり、`stage_changed` (`ci_fix`、`round` 1) が残ることを確かめる
- CI で止まる行は、`needs_human` のある報告、時間切れの報告、`needs_human` の無い報告の 4 回目の 3 つを流す。issue が停止中 (`ci_failed`) になり、`detail` が「CI の失敗」の表の文になることを確かめる。4 回目の手前の 3 回目では止まらないことと、開発者の指示のあとは周回が 1 から数え直されることも確かめる
- 催促の行は、直させた `report_ci_failed` のあとに偽物の AI が報告なしで番を終えると、催促が 1 回届くことを確かめる。実装の途中で 1 度催促を受けていた issue でも同じに届くことを確かめる
- 止めるか直させるかの判定と直した周回の数え方は、`src/runner/modules/flow/domain/ci-failure.test.ts` の単体テストで、「CI の失敗」の表の各行と、周回が 2 回 (3 回目を直させる) と 3 回 (止める) の境目と、区切りより前の `ci_failed` を数えないことを確かめる
- GitHub で直接 merge された PR は、偽物の `gh` が `MERGED` を返すと、`/flow/notify` の後に issue が完了になることを結合で確かめる
- 指示のあとの merge の行は、PR の用意の報告、CI の失敗の報告、開発者の指示の順に流した issue で、偽物の `gh` が `MERGED` を返す 2 つの場合を確かめる。1 つは、偽物の AI が報告し直さずに `report_implementation_done` を呼ぶと完了になる場合である。もう 1 つは、AI が報告しないまま `/flow/notify` を送ると完了になる場合である。PR の先頭のコミットが指示より前の報告の `headSha` と違っても完了になることも確かめる
- 許可なしに merge する行は、merge 前の確認を指定した issue を、PR の用意の報告、merge 前の確認での停止、開発者の指示、偽物の `gh` が `MERGED` を返す順で確かめる。指示のあとに偽物の AI が呼んだ `report_implementation_done` は、許可が無いときの文 (「merge を確かめる PR」) で断られ、`/flow/notify` では完了になる。実装を始めてから PR の用意の報告が 1 件も無い issue では、どちらも完了にならないことを確かめる
- 同じ行で、指示より後に PR の用意の報告があるときは、PR の先頭のコミットがその報告の `headSha` と違えば断られることを確かめる
- 案内の行は、merge 前の確認と CI の失敗で止まった issue に指示を送り、AI に届く文が「開発者の文、空行、報告し直す案内」になることを完全一致で確かめる。AI の作業中に預けた指示が届いたときも同じ文になり、預けた記録の開発者が書いた範囲には案内が入らないことも確かめる。預けた指示の直しと取り消しは、画面のサーバーの単体テストで確かめる。見本は、ランナーが作るのと同じ形の預けた記録 (`original` と `originalRanges` を持つ) にする。開発者の本文を直すと案内が保たれ、取り消すと書きかけに案内が戻らないことを確かめる。取り消すと開発者の本文と画像が書きかけに戻ることも確かめる。完了した issue への指示には案内が付かないことも確かめる
- SDK が始めた番の行は、CI の失敗で止まった issue に指示を送ったあと、偽物の AI の台本で裏のタスクを終わらせ、SDK が始めた番から `report_ready_for_merge` を呼ぶと受け付けられることを確かめる。SDK が始めた番が動いているあいだに指示を送ったときは、届けたあとにその番から呼んだ報告が受け付けられることも確かめる。届ける前の報告は issue が停止中なので状態で断られ、番号の判定は `features/runtime.md` の行で確かめる。AI の作業中に停止中の issue へ指示を預けたときは、動いている番から呼んだ報告が断られることも確かめる
- 照らす報告の選び方は、`src/runner/modules/flow/domain/impl-history.prop.test.ts` の property テストで確かめる。実装の開始・指示・PR の用意の報告をでたらめな順に並べた記録で、正の性質として「最後の区切りより後に報告があれば、その最後の報告を選び、先頭のコミットを比べる」「区切りより後に無ければ、実装を始めてから最後の報告を選び、先頭のコミットを比べない」「実装を始めてから報告が無ければ何も選ばない」を確かめる

E2E 対象動線: なし (画面を持たない。merge から完了までは `features/pr-review.md` の E2E がなぞる)
