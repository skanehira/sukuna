# 画面のサーバーとランナーの土台

- 種別: 機能設計書
- 対象 UC: なし (タスク説明から起こした)

## 何を作るか

AI を動かすランナーと画面のサーバーを別々に動かし、AI の出力を保存して画面へ届ける土台を作る。

**使う人**: 開発者 (画面を通して間接に使う)。ほかの機能を実装する AI は、この土台の上に会話や自動フローを作る。

**流れ**:

1. Mac の起動時に、画面のサーバーとランナーが別々に起動し、どちらか先に起動した方がデータベースの形を最新にする
2. 開発者が画面で操作すると、画面のサーバーがランナーへ操作を頼む
3. ランナーが Claude Code を動かし、発言・ツールの実行・差分・質問・番の終わりを 1 件ずつ記録に保存する
4. ランナーは、どの会話が変わったかを画面のサーバーに知らせる
5. 画面のサーバーは記録を読み、その会話を開いている画面へ届ける

**主な決まり**:

- 画面のサーバーを入れ替えても、ランナーの AI は止まらない。入れ替えたあと、画面は続きから受け取る (BR-069)
- 会話の記録を書くのはランナーだけで、1 つの会話を動かすのは同時に 1 つだけである
- 画面は、つなぎ直したときに、最後に受け取った番号の続きから記録を受け取る。途切れが長いときは読み直す
- ランナーが再起動すると、開発者が始めた会話は止まった扱いになり、指示を送るまで動かない。自動フローの会話は続きから動く
- 利用枠切れで止まった会話は、枠が戻る時刻の 1 分後に自動で再開する。時刻が分からないときは 15 分ごとに試す。自動フローの会話は、一時停止のときと、その段階を自動で処理しないときは再開しない
- 作業中に届いた指示は、AI の番が正常に終わってから 1 通にまとめて届ける。止めたときと失敗したときは届けずに残す。割り込みで送った指示は、AI を止めてすぐに届ける
- テストでは本物の Claude を呼ばず、台本どおりに出力を流す偽物を使う

## 部品と設計手法

本書を変える設計が触る部品だけを挙げる。

| 部品 | 選んだ手法 | 選ばなかった手法と理由 |
| --- | --- | --- |
| 会話の工程の列の書き手 (ランナーと画面のサーバー) | 不変条件 | 状態機械: 列の値の移り方は `features/work-monitor.md`「開発者が始めた会話の工程」が持つ。本書が守るのは、2 つのプロセスが書いても後の知らせを上書きしない約束だけである |
| 知らせ `conversation_parts` と配信の `stage` | 契約 | シーケンス: 送る順は既存の `conversation_parts` と同じで、足すのは `parts` の値だけである |
| 計画ツールを渡す実行と、催促・タイムラインの知らせ | 契約, シーケンス | 状態機械: 番の状態は実行が持ち、タイムラインの更新は保存を起点に知らせる |
| ハーネスの手動更新の受付 | 契約 | シーケンス: 取得の順序と結果の扱いは `features/harness.md`「ランナーとのやりとり」が持つ |

## 入出力と振る舞い

### この機能の前提

- 本書は、プロセスの間のやりとり、会話の記録の種類と形、画面への配信、AI を包む Port、ランナーの再起動の機構、マイグレーション、ログの正本である
- 本書は、書くプロセスの分担、`gh` の実行器とその偽物の正本でもある
- 環境変数の値の形、既定の値、読むプロセス、起動を失敗させる条件は `features/operations.md`「環境変数」が正本である
- 再起動のときの規則そのものは DESIGN.md「横断規約 > ランナーの再起動」が正本で、本書はその実現の手順を書く
- 配信の 1 件の形と接続範囲は DESIGN.md「横断規約 > 配信」「横断規約 > 接続範囲」参照
- エラーの形とコードは DESIGN.md「横断規約 > エラー応答」参照
- 会話の画面での見せ方、指示の送り方の UI は `features/conversation.md` が持つ。本書は、その下で動く仕組みだけを持つ

### プロセスと起動

画面のサーバーとランナーは、同じリポジトリの別の入口から起動する。どちらもデータのディレクトリ (`features/operations.md`「データの置き場所」) の同じ SQLite のファイルを開く。

| 項目 | 画面のサーバー | ランナー |
| --- | --- | --- |
| 入口 | `src/server/main.ts` | `src/runner/main.ts` |
| 待ち受け | 0.0.0.0 の `PORT` (HTTP と `/ws`) | Unix ドメインソケット `SUKUNA_RUNNER_SOCKET` |
| 相手とのつながり | ランナーのソケットへ接続する側 | 接続を受ける側 |
| 落ちたとき | ランナーの AI は動き続ける | 画面のサーバーは API に 503 を返し続ける |

ソケットのパスは環境変数 `SUKUNA_RUNNER_SOCKET` で決め、権限は所有者だけの読み書き (0600) にする。macOS のソケットのパスは 104 バイト未満に限られる。パスが 103 バイトを超えたら、起動を失敗させて理由をログに出す。

ランナーは起動時に次の順で進む。

1. データ・状態・実行時のディレクトリ (`features/operations.md`「データの置き場所」) が無ければ作る
2. データベースを開き、マイグレーションを当てる (「マイグレーション」)
3. ソケットのファイルがあれば接続を試す。つながったらほかのランナーが動いているので、起動を失敗させる。つながらなければファイルを消す
4. 前回の起動で残った Claude Code の子プロセスを止める (「ランナーの再起動」)
5. 会話の状態を直し、利用枠切れの会話のタイマーを張り直す (「ランナーの再起動」)
6. ソケットで待ち受けを始める
7. 自動フローを始める

2 つ目のランナーを起動させないのは、同じ会話を 2 つのプロセスで動かさないためである (DESIGN.md「既知の制約」)。

ランナーは、終了の合図 (SIGTERM) を受けると、次の順で 20 秒以内に終わる。止め方を決めておくのは、復元とランナーの入れ替え (`features/operations.md`) がこの終わり方を前提にするためである。

1. ソケットの新しい操作を受け付けず、利用枠切れのタイマーと自動フローを止める
2. 動いている AI をすべて止め (`interrupt`)、それまでに届いた出力を記録に保存する
3. 子プロセスが終わるのを待ち、データベースを閉じて終わる

- 止めたことで届く番の終わりは記録に書かず、止まった理由も判定しない。`run_state` も書き換えず、次の起動の「会話の状態を直す」が `stopped` (`restarted`) にする
- 20 秒で終わらないときは launchd が強制で止める。残った子プロセスは次の起動で止める

画面のサーバーは、起動時にデータベースを開いてマイグレーションを当て、API と `/ws` の待ち受けを始める。構成は FEASIBILITY.md「PoC 結果 > vite-plus-node-stack」の推奨アプローチに従う。

- `/ws` は、`ws` の `WebSocketServer({ noServer: true })` を包んだ upgrade の受け口を 1 つ作る。開発 (`vp dev`) では自作の Vite プラグインが `upgrade` でこれを呼び、本番では `serve()` の戻り値に同じ受け口を付ける
- データベースの接続、配信、ランナーとのつながりは、プロセスに 1 つのモジュール `src/server/runtime.ts` に置く。`vp dev` で HTTP ハンドラだけを再評価するときは、既存の接続を保つ。`src/server/runtime.ts` 自身か、同モジュールが import する依存を再評価するときは、開発サーバーを再起動する (DESIGN.md「既知の制約」)。

画面のサーバーは、ランナーのソケットに、つながるまで 1 秒ごとに接続を試す。

### 環境変数

ランナーに固有の変数の使い方を次に書く。変数の表は `features/operations.md`「環境変数」にある。

- `SUKUNA_AGENT=fake` のとき、ランナーは Agent SDK の代わりに偽物を使い、`SUKUNA_AGENT_SCRIPT` の台本を読む。台本の形は「偽物 (`ScriptedAgent`)」にある
- `SUKUNA_GH` があると、両方のプロセスは `gh` の実行器を偽物にし、そのファイルを台本として読む。台本の形は「`gh` の偽物」にある
- 環境変数の読み取りと起動を失敗させる検査は、両方のプロセスが `src/shared/env.ts` で行う

### 書くプロセスの分担

書き手は列ごとに決め、1 つの列は原則として 1 つのプロセスだけが書く。行の状態で書き手が替わる列は、表の行を分ける。

| テーブル・列 | 書くプロセス | 理由 |
| --- | --- | --- |
| `conversations` の行の作成、`session_id`、`cwd`、`worktree_id`、`run_state`、`stop_reason`、`resets_at`、`last_seq`、`last_activity_at`、`title`、`background_tasks`、`background_wait` | ランナー | 会話を始められないときに行を残さない。状態は AI の出力から決まる。`cwd` と `worktree_id` は、worktree の削除のときだけ画面のサーバーも書く (表の下の、2 つのプロセスが書く列) |
| `conversations` の `removed_worktree_id` | 画面のサーバー、ランナー | 画面のサーバーが worktree を消したときに入れ、ランナーが作り直したときと作業場所を切り替えたときに空にする (`features/worktree-terminal.md`「消した worktree を作り直す」) |
| `conversations` の `status_line` | ランナー | 会話の実行の知らせから決まる (`features/status-line.md`「値の持ち方」) |
| `conversations` の `stage`、`stage_changed_at` | ランナー | AI がアプリのツールで知らせる (`features/work-monitor.md`「開発者が始めた会話の工程」)。開き直すときだけ画面のサーバーも書く (表の下の、2 つのプロセスが書く列) |
| `conversations` の `no_question_turn_at` | ランナー | 番の終わりを記録するときに書く (`features/conversation-lifecycle.md`「issue を作った会話を自動で閉じる」) |
| `conversations` の `last_read_seq`、`last_position` | 画面のサーバー | 開発者の操作で決まる |
| `conversations` の `closed_at` (開発者が閉じる・開き直す) | 画面のサーバー | 開発者の操作で決まる (`features/conversation-lifecycle.md`) |
| `conversations` の `closed_at` (issue を作った会話を自動で閉じる) | ランナー | 番の終わりの記録と同じトランザクションで書く (`features/conversation-lifecycle.md`「issue を作った会話を自動で閉じる」) |
| `conversation_events` | ランナー | 記録の `seq` を 1 か所で振る |
| `conversations.timeline_seed`、`timeline_reports` | ランナー | 分岐先の会話の作成と報告の保存で書く (`features/work-monitor.md`「タイムラインの読み方」「定期レポートの生成」) |
| `timeline_imports` | アプリ外の移行作業を行う AI | 旧版のタイムラインの操作・報告・相談を一度だけ書く (`features/work-monitor.md`「旧版からの更新と会話の分岐」) |
| `queued_instructions` の追加 (`stock_item_id` と `delivery_context` を含む) と、届けたときの削除 | ランナー | 預けるか届けるかは、ランナーだけが知る AI の状態で決まる |
| `queued_instructions` の編集と取り消し | 画面のサーバー | 開発者の操作。届けた行は残っていないので、409 になる |
| `pending_answers` の保存 | 画面のサーバー | 開発者の操作 |
| `pending_answers` の削除、`questions` の `answered` | ランナー | 回答を送ったときと、プロバイダーの変更を確定したときに書く。待ちの消えた選択式の質問は、回答以外の指示を届けて AI が次の応答を始めたときにも書く (BR-090、`features/conversation.md`) |
| `questions` の `answered` (開発者が文章の質問を判断済みにする) | 画面のサーバー | 開発者の操作。立てるだけで戻さないので、ランナーの書き込みとぶつからない (`features/recap.md`「質問を判断済みにする」) |
| `drafts` の通常の保存と貼り付けた画像のファイル | 画面のサーバー | 画面から受け取る (`features/conversation.md`「書きかけの入力と未送信」) |
| ツールの結果の画像のファイル | ランナー | ツールの結果を記録するのはランナーだけである (「Agent SDK のメッセージからの写し方」) |
| 差し戻しを受理したときの `drafts` の初期化 | ランナー | 受理と同時に、送った版だけを空にする (`features/design-review.md`「差し戻し」) |
| 取り消した指示を復帰させたときの `drafts` の更新 | ランナー | 指示の受付と同じ取引で書く (`features/conversation.md`「書きかけの入力と未送信」) |
| `stock_items` の行の追加、`text`、`state` (`stocked` と `cancelled` の行き来、届く前の指示の取り消しで `sent` から `stocked`)、`github_comment_url` | 画面のサーバー | 開発者の操作 (`features/stock-thread.md`、`features/pr-review.md`) |
| `stock_items` の `state` (`stocked` から `sent`)、`sent_at`、`sent_seq`、`thread_conversation_id` (送ったとき) | ランナー | 送ると届けるは、ランナーが会話ごとに 1 列で行う (`features/stock-thread.md`) |
| `issues` と `issue_dependencies` の、下書きの行 | 画面のサーバー | 下書きは開発者だけが書く (`features/issue.md`) |
| `issues` と `issue_dependencies` の、下書きでない行。下書きから精査待ちへ移す書き込み。`issue_events` | ランナー (自動フロー) | DESIGN.md「横断規約 > 自動フローと既存のスキル」 |
| `settings` のキー `usage.rate_limit` | ランナー | Claude Code の利用枠のイベントから決まる (`features/project-settings.md`) |
| `settings` のキー `usage.windows` (Claude Code) と `usage.windows.codex` (Codex) | ランナー | 利用量の問い合わせと利用枠のイベントから決まる (`features/status-line.md`「利用枠の取り方」) |
| `settings` のキー `runner-release:<会話の id>` | ランナー | 終了保存までの実行の予約 (`features/stock-thread.md`「終了の予約に使う内部の口」) |
| `settings` のキー `runner-workspace-switch:<要求の UUID>` | ランナー、画面のサーバー | ランナーが切り替え結果を、画面のサーバーが取消しを書く (`features/worktree-terminal.md` の作業場所の切り替え API) |
| `settings` の `runner-stock-send:` で始まるキー | ランナー、画面のサーバー | ストック送信の受付結果と取消し (`features/stock-thread.md`「POST /api/conversations/:id/stock/send」) |
| `settings` のキー `runner-accepted-input:<指摘の id>` | ランナー | 受理から発言の記録までの指摘を保存する (`features/design-review.md`「差し戻し」) |
| `settings` のキー `conversation-usage-retired:<会話の id>` | 画面のサーバー | 閉鎖で取り消した利用枠タイマーの記録番号 (「再開と利用枠の戻り」) |
| `settings` のキー `conversation-close-withdraw:<会話の id>` | 画面のサーバー | 閉鎖時刻と未取り下げの通知 ID (`features/conversation-lifecycle.md`「閉じる」) |
| `settings` のキー `backup_status` | ランナー | バックアップはランナーがとる (`features/operations.md`) |
| `settings` のキー `harness_repository` | 画面のサーバー | 開発者の操作で決まる (`features/harness.md`「ハーネスの設定」) |
| `settings` のキー `harness_state` | ランナー | ハーネスの取得はランナーが行う (`features/harness.md`「ハーネスの取得」) |
| `settings` のキー `last_restore` と、復元のときの `flow_paused` | 復元の処理と、起動時の後始末 (`db.lock` の中) | 復元時の一時停止はデータベースの置き換えと同時に反映する。復元結果にはサービスの起動状態を含める (`features/operations.md`) |
| `settings` のキー `restore_generation` | 復元の処理 (`db.lock` の中) | データベースの置き換えを識別する (`features/operations.md`「復元」) |
| `settings` の `inbox_notification_markers:` で始まるキー | 画面のサーバー | 待機中の通知の契機を再起動後も照合する (`features/inbox.md`「通知を出す条件」) |
| `settings` のキー `inbox_notification_sequence` | 画面のサーバー | 表示通知の最後の発行番号 (`features/inbox.md`「通知の文面」) |
| `settings` のキー `implementation-worktree:<worktree の id>` | ランナー | 実装と設計の worktree の登録・フォルダ・片付け先・自前の Git ロックを照合する (`features/implementation-flow.md`「worktree の片付け」) |
| `settings` のほかのキー、`projects`、`workspaces` | 画面のサーバー | 開発者の操作 |
| `worktrees` の行の作成 (`origin = user`) | 画面のサーバー、ランナー | 画面のサーバーは開発者が作った worktree と、一覧で外から見つけた worktree を登録する。ランナーは消した worktree を作り直すか、CLI の会話で使った worktree を引き継ぐときに登録する |
| `worktrees.keep_after_conversation` | ランナー | CLI の会話から引き継ぐ worktree に付け、会話の確定と同時に書く (`features/conversation-resume.md`「CLI の会話を開く」) |
| `cli_session_imports` | ランナー、画面のサーバー | ランナーが試行と成功の記録を書く。画面のサーバーは、会話の削除と同時に対応行のリンクを外す |
| `conversations.codex_import_tools` | ランナー | Codex の引き継ぎとスレッドの分岐、プロバイダーの切り替えで書く (`features/provider.md`「アプリのツール」) |
| `worktrees` の行の作成 (`origin = flow`) | ランナー (自動フロー) | 自動フローが段階の worktree を作る (`features/worktree-terminal.md`「書くプロセス」) |
| `worktrees` の `removed_at` | 消したプロセス | 開発者が消すと画面のサーバー、自動フローが片付けるとランナーが書く (`features/worktree-terminal.md`「書くプロセス」) |
| `notifications`、`push_subscriptions` | 画面のサーバー | 通知と Web Push を出すのは画面のサーバーだけである (`features/inbox.md`) |
| 削除する会話とスレッドの、全テーブルの行 | 画面のサーバー | ランナーが実行を手放したあとに消す (`features/conversation-lifecycle.md`) |

2 つのプロセスが同じ列やキーを書けるのは、次の箇所だけである。既存の行を更新するときは、元の値を条件に付け、後から書いた方が前の変化を上書きしないようにする。

- `stock_items` の `state` と `thread_conversation_id` (`features/stock-thread.md`)
- `settings` の `runner-stock-send:` で始まるキー。ランナーが受付結果を、画面のサーバーが残りの受付の取消しを書く
- 下書きから精査待ちへ移す `issues` (`features/issue.md`)
- `drafts` の `text`、`images`、`updated_at`、`updated_by`、`timeline_anchors`。ランナーは、差し戻しの受付では、本文・更新時刻・更新元・相談の範囲を送った版と照合し、画像がない下書きだけを空にする。取り消した指示の復帰では、画面から送られた版と保存済みの版が一致する下書きだけを更新する
- `conversations` の `cwd` と `worktree_id`。worktree の削除では、画面のサーバーが `cwd` が消した worktree のパスのときだけ書く。merge のあとの直しなど、自動フローが worktree を用意したときと、開発者が作業場所を切り替えたときはランナーが書く。切り替えでは、読んだときの `cwd` を条件に付ける。消した worktree を作り直したときもランナーが書き、`worktree_id` が空で `cwd` がプロジェクトのディレクトリのときだけ書く (`features/worktree-terminal.md`、`features/implementation-flow.md`)
- `settings` の `runner-workspace-switch:` で始まるキー。ランナーは確定結果を、画面のサーバーは未確定の要求の取消しを書く。どちらも SQLite の書き込みロック内で同じ要求の行が無いことを確かめてから追加する。この名前で始まる期限切れの行だけを掃除する
- `worktrees` の `removed_at`。どちらのプロセスも、`removed_at` が空のときだけ書く (`features/worktree-terminal.md`「書くプロセス」)
- `conversations` の `removed_worktree_id`。画面のサーバーは、worktree を消して会話を移すときに、`cwd` が消した worktree のパスのときだけ入れる。ランナーは、作り直した worktree へ会話を戻すときと作業場所を切り替えるときに空にする。スレッドを分岐する前に作り直せなかったときは、元の会話の値をスレッドに写す (`features/worktree-terminal.md`「消した worktree を作り直す」)
- `conversations` の `stage` と `stage_changed_at`。ランナーは AI の知らせで書く。画面のサーバーは開き直すときに、`closed_at` を空にするのと同じトランザクションで、`stage_changed_at` が空か `closed_at` 以前のときだけ空にする。ランナーが送信を受け付けた後に知らせた工程を上書きしないためである (`features/work-monitor.md`「開発者が始めた会話の工程」)
- `conversations` の `closed_at`。ランナーは、会話の最後の番を反映するトランザクションの中で、`closed_at` が空のときだけ書く。開き直しは開発者の送信をランナーが受け付けた後に行う。受け付けた会話は `working` になり、スレッドへの返信ならスレッドが動くので、どちらもランナーの閉じる条件に当たらず、開き直しを上書きしない。画面のサーバーは、閉じる操作では自動で閉じた時刻を上書きしてよい (`features/conversation-lifecycle.md`「エッジケースの決定」の 4)

会話の画像は `<データのディレクトリ>/images/<conversation_id>/<ID>.<拡張子>` に置く (`features/operations.md`「データの置き場所」)。貼り付けた画像は画面のサーバーが書き、ツールの結果の画像はランナーが書く。ランナーは、指示を送るときに貼り付けた画像を読む。画面のサーバーは、画面に表示するために両方を読む (`features/conversation.md`「GET /api/conversations/:id/images/:imageId」)。

- `<ID>` は画像の識別子 (ULID) で、`drafts.images`、`queued_instructions.images`、`tool_result` の記録の `images` に入る値である。`user_message` の記録には、データのディレクトリからの相対のパスで残す
- 同じ ID のファイルは、書いたあとに書き換えない
- 拡張子は、保存するときの形式 (`image/png` なら `png`、`image/jpeg` なら `jpg`、`image/gif` なら `gif`、`image/webp` なら `webp`) から決める
- 識別子からファイルを引くときは、`images/<conversation_id>/` の中で `<ID>.` で始まるファイルを探す。無ければ、画像が見つからないとして扱う (`features/conversation.md`)

この表に無いテーブルと列の書き手は、そのテーブルを持つ機能設計書が決める。ストックとスレッドは `features/stock-thread.md`、質問の一覧は `features/recap.md` の「書く列の分担」の表にある。2 つのプロセスが書くテーブルは、SQLite の WAL と書き込みのロックで直列にする (「マイグレーション」の接続の設定)。

### 画面のサーバーからランナーへの操作

ソケットの上の HTTP で送る。入出力は JSON で、形は `src/shared/ipc.ts` の Zod のスキーマが正本である。API の名前空間 (`/api`) とは別の内部の口で、ブラウザからは呼べない。

| メソッド | パス | 用途 | 主な入力 | 主な出力 |
| --- | --- | --- | --- | --- |
| POST | `/conversations` | 会話を始める | `project_id`、`kind`、`cwd`、`worktree_id?`、`issue_id?`、`parent_conversation_id?`、`title`、`message?` | `conversation_id` |
| POST | `/conversations/:id/messages` | 指示を送る | `text`、`images`、`interrupt`、`client_id`、`origin`、`restore_draft?`、`stock_ids?`、`expected_provider_revision?` | `result` (`delivered` / `queued`)、`queued_id?`、`seq?` |
| POST | `/conversations/:id/queue/deliver` | 残った届く前の指示をいま届ける (BR-088) | なし | `seq` |
| POST | `/conversations/:id/stop` | AI を止める | なし | `run_state` |
| POST | `/conversations/:id/resume` | 止まった作業を再開する | なし | `seq` |
| POST | `/conversations/:id/messages/:clientId/retract` | 送った発言を取り消す (`features/conversation.md`「送った発言の取り消し」) | なし | `draft` |
| POST | `/conversations/:id/messages/:clientId/retract-record` | 番号を指定して送った発言を取り消す | `seq` | `draft` |
| POST | `/conversations/:id/fork` | 分岐して新しい会話を作る (スレッド) | `title`、`kind` | `conversation_id` |
| POST | `/conversations/:id/answers` | 未回答の確認を伴わない回答を送る | `request_id`、`question_seq?`、`draft_revision?`、`answers` (質問の位置ごとの回答) | `result` (`answered` / `delivered` / `queued`)、`seq?` |
| POST | `/conversations/:id/answers/checked` | 未回答の確認を受けた回答を照合して送る | `request_id`、`question_seq`、`draft_revision?`、`answers` | `/conversations/:id/answers` と同じ |
| POST | `/conversations/:id/permissions/:requestId` | 許可の確認に答える | `behavior` (`allow` / `deny`)、`message?` | `seq` |
| GET | `/conversations/:id/commands` | スキルとスラッシュコマンドの候補。一覧が無いときは待たずに返し、裏で取る (「Agent SDK を包む Port」の「候補の一覧」) | なし | `commands` (`name` は先頭の `/` を含まない名前、`description`)、`loading` |
| POST | `/conversations/:id/provider` | 開発者が始めた会話のプロバイダーを変更する (`features/provider.md`「会話の設定」) | `provider`、`expected_revision` | `provider`、`provider_revision` |
| POST | `/conversations/:id/workspace` | 開発者が始めた会話の作業ディレクトリを切り替える。開いている実行を閉じる (`features/worktree-terminal.md`「作業場所の切り替え」) | `cwd`、`worktree_id?`、`attempt?` (要求 ID と有効期限) | `cwd` |
| POST | `/conversations/:id/release` | 実行を手放し、利用枠の戻りを待つタイマーを外す | なし | `run_state` |
| POST | `/conversations/:id/release/reserve` | 実行を手放し、会話を閉じる・削除する・スレッドを終える操作の保存まで予約する (`features/stock-thread.md`「終了の予約に使う内部の口」) | `only_idle?`、`idle_only?` (スレッドを確定事項つきで終了する場合) | `token` |
| POST | `/conversations/:id/release/complete` | 終了の予約を解除する (同上) | `token` | なし |
| POST | `/conversations/:id/stock/send` | ストックを送る (`features/stock-thread.md`) | `kinds`、`stockIds?`、`attempt_id?`、`expectedProviderRevision?` | stock-thread.md の `POST /api/conversations/:id/stock/send` の 200 と同じ |
| POST | `/conversations/:id/finish/propose` | スレッドの確定事項の案を求める (`features/stock-thread.md`「スレッドを終える」) | なし | `run_state` (`working`) |
| POST | `/flow/issues/:id/confirm` | 下書きを確定する (`features/issue.md`) | なし | `issue` |
| POST | `/flow/issues/:id/withdraw` | 取り下げる (`features/issue.md`) | なし | `issue`、`stopped_dependents` |
| POST | `/flow/issues/:id/reopen` | 再開する (`features/issue.md`) | なし | `issue` |
| PATCH | `/flow/issues/:id` | 確定した issue の親・依存・優先度・merge 前の確認を直す (`features/issue.md`) | `parent_number?`、`depends_on?`、`priority?`、`confirm_before_merge?` | `issue` |
| POST | `/flow/issues/:id/design/approve` | 設計を承認し、反映を始める (`features/design-review.md`) | `head_commit` | `status` |
| POST | `/flow/issues/:id/design/reject` | メニューから設計を差し戻す (`features/design-review.md`) | `text`、`draft?` | `delivered_stock_ids` |
| POST | `/flow/issues/:id/pr/allow-merge` | merge を許可し、実装の会話に merge の指示を届ける (`features/pr-review.md`) | `head_sha` | `state` |
| POST | `/flow/terminal-cleanup` | 実装 worktree の管理ターミナルの終了依頼を受理し、処理結果を返す | `request_id`、`worktree_id`、`directory_key`、`step` (`claim` / `closed` / `defer`) | `accepted` |
| POST | `/flow/projects/:id/stop` | プロジェクトの解除の前に、そのプロジェクトの会話を止める (`features/project-settings.md`「解除」) | なし | `stopped_conversation_ids` |
| POST | `/harness/refresh` | ハーネスの設定を保存したことを知らせ、取得を始めさせる (`features/harness.md`「ランナーとのやりとり」) | なし | なし (204) |
| POST | `/harness/refresh-and-wait` | ハーネスを手動で取得し、完了を待つ (`features/harness.md`「ランナーとのやりとり」) | `repository` | `harness` |
| POST | `/flow/notify` | issue の項目、プロジェクトの設定、一時停止が変わったことと、PR が GitHub で merge されたのを見たことを自動フローに知らせる | `project_id?`、`issue_id?` | なし |
| GET | `/providers/:provider/models` | プロバイダーのモデル一覧 | なし | `models` |
| GET | `/health` | 生きているかと版 | なし | `pid`、`started_at`、`version` |
| GET | `/changes` | ランナーからの変化の知らせを受け続ける | なし | 改行区切りの JSON の流れ |

- 親会話からスレッドを始める操作と分岐は、親会話の直列処理で行う。待っている間に親が閉じたら 409 を、削除されたら 404 を返す
- `only_idle` を指定して終了を予約する場合、ランナーは同じ会話で先に届いた操作を処理してから状態を読む。作業中、回答待ち、許可待ちなら、AI を止めずに 409 を返す
- 状態が合わない操作は 409 (`conflict`) を返す。例: 作業中でない会話の停止、再開できない状態の会話の再開、待っていない許可の確認への答え
- 再開できるのは、`stopped` (`restarted`)・`failed`・`usage_limited` の会話だけである (`features/conversation.md`)
- issue のいまの段階の担当でない会話への、指示を送る・再開・ストックの送信は、409 (`conflict`) を返す。`message` は「この issue はいま <段階> の会話で進んでいます」とする (`features/conversation.md`「指示を届ける規則」)
- issue が停止中 (`failed`、`cause` が `worktree_failed`) の段階の会話への指示と再開は、届ける前に `flow` の `retryStageWorktree` に回す (`features/issue-flow.md`「停止中から戻る」)。作り直しに失敗したときは、指示を届けず、記録も書かずに 500 `worktree_failed` を返す
- `/flow/notify` は、画面のサーバーが issue の項目、プロジェクトの設定、一時停止を書いたあとに送る。全体の一時停止のように対象のプロジェクトが無いときは、どちらの id も付けない
- PR の取得で GitHub で merge されたのを見たときも、画面のサーバーは `/flow/notify` を `issue_id` 付きで送る (`features/pr-review.md`「取得と最後に取得した内容」)
- ランナーにつながらない、応答期限 (原則 10 秒) を過ぎた、または知らせの流れが切れた場合、画面のサーバーは API に 503 (`runner_unavailable`) を返す。`message` は「AI を動かすプロセスにつながりません。少し待ってから、もう一度操作してください。」とする。作業場所の切り替えは共有 SQLite で確定を確認し、`features/worktree-terminal.md` の PUT の規則に従って応答する
- `/harness/refresh-and-wait` の応答期限は `features/harness.md`「ランナーとのやりとり」に従う
- 手動の再開、作業場所とプロバイダーの切り替え、ストック送信の受付を確定する前に、IPC の切断と期限を確認する。画面のサーバーは、10 秒後の時刻を Unix ミリ秒で `x-sukuna-ipc-deadline` に渡す
- ストック送信の応答が途切れたときは、保存済みの受付結果を取り出す (`features/stock-thread.md`「POST /api/conversations/:id/stock/send」)
- 質問と許可の確認の `request_id` は、ランナーが `question` / `permission_request` の記録の `payload` に入れる
- 画面のサーバーは、保存済みの回答と質問の `question_seq`、`request_id` を渡す。秘密の質問を含む場合は `pending_answers.revision` を `draft_revision` に入れる。未回答の確認を受けた送信は、質問番号が必須の `/answers/checked` に送る
- 質問番号のある送信では、ランナーは受付のトランザクションで保存済みの通常の回答を照合する。秘密の質問を含む場合は下書きの版も照合する。違いがあれば 409 `answers_changed` を返し、新しい下書きを残す
- 画面のサーバーだけを更新したとき、旧ランナーが `/answers/checked` を知らなければ、画面のサーバーは送信を止める。公開 API から 503 `runner_unavailable` を返し、ランナーの更新を案内する (`features/operations.md`「更新」)
- Codex へ切り替える前に、画面のサーバーはランナーから Claude Code のモデル一覧を取得する。ランナーがこの操作に対応していれば、Codex の実物を組み込んでいなくても切り替えられる。未対応なら 503 を返し、ランナーの更新を案内する
- 回答の操作の `result` は、質問を待っている会話に答えを返したとき `answered` とする。待ちの消えた質問の回答を指示の文にして送ったときは、指示を送る操作と同じく `delivered` か `queued` とする。`seq` は、記録を書いたときだけ返す
- `/flow/projects/:id/stop` は、作業中と回答待ち・許可待ちの会話を止める。作業中でない `usage_limited` と `stopped` (`restarted`) の会話も、`stopped` (`user`) にし、利用枠の戻りを待つタイマーを外す。`idle` で `background_tasks` が 1 以上の会話も、バックグラウンドのタスクを止めて `stopped` (`user`) にする。その会話でタスクの終わりに SDK が始めた番が動いていれば、作業中の会話と同じく番も止める。この操作では、作業中でない会話も 409 にしない
- `client_id` は、画面が送信ごとに作る ULID である (API の `clientMessageId`)。二重の送信の判定は、ランナーのこの操作の 1 か所だけで行う
- 同じ会話で、同じ `client_id` が 10 分以内に届いていたら、ランナーは何もせずに前の結果を返す。届いていたかは、届く前の指示の `client_id` と、記録の `user_message` の `client_receipts` で調べる
- 預けた指示は、`client_id` を `queued_instructions.client_id` に持つ。まとめて届けるときは、`user_message.client_receipts` に各指示の `client_id`、受付時刻、初回の結果を対応付けて残す。預けた指示の `client_receipts` には元の `queued_id` も入れる。`client_ids` と `queued_ids` は、まとめた指示の番号の一覧である。`queued_ids` には、`client_id` がない預かりや、配達できず預かりに戻した元の行の ID も残す
- 自動フローは同じランナーの中で動くので、これらの操作をソケットを通さずに直接呼ぶ
- 会話のモジュールは、自動フローだけが呼ぶ口として、段階の会話に止まった記録を書く操作を持つ。`stopped` の記録と `run_state` を 1 つのトランザクションで書く
- 段階の worktree を作れなかったとき、`flow` はこの口で `stopped` (`reason` は `error`) を書き、会話を `failed` にする。`detail` には worktree を作れなかったことを書く (`features/issue-flow.md`)
- `failed` は再開の操作を受け付ける状態なので、会話の末尾に「再開する」が出る (`features/conversation.md`「状態と止まった理由」)
- ほかの機能が操作を足すときは、その機能設計書に書き、`src/shared/ipc.ts` に足す

指示を送る操作の動きは、会話の状態で決まる。

| 会話の状態 | `interrupt` | 動き |
| --- | --- | --- |
| `idle` / `stopped` / `failed` / `usage_limited` | どちらでも | 残っている届く前の指示を書いた順に並べ、最後に新しい指示を付けて、すぐに 1 通で届ける。止まっていた会話はこの指示で再開する |
| `working` / `waiting_answer` / `waiting_permission` | `false` | `queued_instructions` に預ける |
| `working` / `waiting_answer` / `waiting_permission` | `true` | AI を止め、届く前の指示を書いた順に並べ、最後に新しい指示を付けて 1 通で届ける |

1 通にまとめるときは、各指示の本文を空行 1 つで区切ってつなぐ。画像は、まとめた指示の画像を書いた順に並べる。

質問か許可の確認を保留しているあいだに割り込みか停止が来たら、保留を拒否で解いてから AI を止める。拒否の理由は「開発者が割り込んだ」とする (`features/conversation.md`)。

`origin` は発言の出どころで、記録の `user_message` に残す。値は「会話の記録の種類」の表にある。

### ランナーからの知らせ

`GET /changes` の応答は終わらない流れで、1 行に 1 件の JSON を書く。知らせを受けた画面のサーバーは、変更内容を SQLite から読む。
管理ターミナルの終了依頼もこの接続で送る。

```ts
type RunnerNotice =
  | { kind: "conversation"; conversation_id: string; seq: number; run_state: RunState; project_id: string; issue_id: string | null }
  | { kind: "delta"; conversation_id: string; text: string }
  | { kind: "output_tokens"; conversation_id: string; tokens: number }
  | { kind: "conversation_parts"; conversation_id: string; parts: ("queue" | "answers" | "draft" | "recap" | "stock" | "threads" | "status_line" | "background_tasks" | "background_wait" | "title" | "stage" | "timeline")[] }
  | { kind: "conversation_auto_closed"; conversation_id: string; closed_at: number }
  | { kind: "usage_windows"; windows: UsageWindows } // features/status-line.md「値の持ち方」
  | { kind: "issue"; issue_id: string; project_id: string; seq: number }
  | { kind: "project"; project_id: string }
  | { kind: "harness" } // features/harness.md「ランナーとのやりとり」
  | { kind: "notice"; level: "info" | "error"; message: string; conversation_id?: string; issue_id?: string }
  | { kind: "worktree_terminal_close"; request_id: string; worktree_id: string; path: string; directory_key: string; expires_at: number };
```

- `conversation` は、記録を保存するたびに出す。`seq` はその会話の `last_seq` である
- `delta` は、AI の発言の書きかけの文字である。保存しない。会話ごとに 100 ミリ秒の間の分をまとめて 1 件にする
- `delta` を出すのは、サブエージェントでない AI の発言 (`parent_tool_use_id` が無いもの) だけにする。1 つの会話で同時に書きかけになる発言は 1 つである
- `output_tokens` は、作業中の表示に出す、AI が出力したトークンの数である。数え方は「番の途中の出力トークンの数」に従う。保存しない。会話ごとに 500 ミリ秒の間に変わった分を、最後の値の 1 件にまとめる
- `conversation_parts` は、記録以外のものが変わったときに出す (届く前の指示、送る前の回答、直近と質問の一覧、ストック、スレッド、ステータスラインの値、バックグラウンドのタスクの数、待っている内訳、要約した題名、開発者が始めた会話の工程)
- `conversation_auto_closed` は、issue を作った会話をランナーが自動で閉じたときに、`auto_closed` の記録の `conversation` より先に出す。画面のサーバーは、会話とスレッドの通知を取り下げ、続けて会話の worktree を消す (`features/conversation-lifecycle.md`「issue を作った会話を自動で閉じる」「閉じた会話の worktree を消す」)
- ランナーは、`settings` の `usage.windows` か `usage.windows.codex` を書き替えたときに `usage_windows` を知らせる
- `harness` は、`settings` の `harness_state` を書き替えたときに出す。画面のサーバーは、配信の `app` の `settings_changed` を送る
- AI がツールで渡した質問を質問の一覧に足したときも、`conversation_parts` (`recap`) を出す (`features/recap.md`「質問の受け取り」)
- タイムラインの更新を保存したときも、`conversation_parts` (`timeline`) を出す (`features/work-monitor.md`「タイムラインの更新」)。この知らせのために会話のイベント番号を進めない
- `issue` は、`issue_events` に記録を足したときに出す (状態の移り変わり、`worktree_kept` など)。`seq` は `issue_events.seq` である
- `notice` は、開発者に知らせる AI 側の出来事である。例: 設計書を反映できなかった、預けた指示の画像が見つからず外して届けた。画面のサーバーは、これを AI 側の知らせの通知にする (`features/notices.md`「AI 側の知らせ」)。同じ処理で会話を失敗 (`failed`) か `stopped` (`error`) に移すときは送らない。失敗は判断待ちの通知で知らせるためである
- 知らせには番号を振らない。画面のサーバーは、つなぎ直したときに、購読中の対象を SQLite から読み直す (「配信」)。知らせが欠けても記録は欠けない

ランナーは `x-sukuna-terminal-cleanup: 1` を送る購読に限り、終了依頼を届ける。終了依頼はブラウザーへ配信しない。
画面のサーバーは、登録された worktree ID とディレクトリの識別子が一致する管理ターミナルを選び、期限内に `claim` を送る。受理後にその端末を閉じ、同じ依頼の `closed` を返す。終了を確認できなければ `defer` を返す。

Git のロックは、公開先にリンクする前に物理識別子を記録する。再起動時は、記録と一致する自前のロックを解除する。

旧接続の応答は、新しい終了依頼には使わない。再接続で古い依頼が残っている場合は、その依頼の排他を解いてから片付けを再評価する。
期限のフィールドと識別子の型は `src/shared/ipc.ts` を参照する。

### 会話の記録の種類

`conversation_events` の 1 行が 1 件である。列の定義は DESIGN.md「データスキーマ」参照。`seq` は会話の中で 1 から 1 ずつ増え、`created_at` はランナーの時計で付ける。`payload` の形は `src/shared/events.ts` の Zod のスキーマが正本である。

| `type` | いつ書くか | 主な `payload` |
| --- | --- | --- |
| `user_message` | ランナーが AI に指示を送る直前 | `text`、`images`、`origin`、`client_ids?`、`queued_ids?`、`client_receipts?`、`question_ids?`、`handoff_text?` (保存済みの記録だけが持つ) |
| `assistant_text` | AI の発言が 1 つ終わったとき | `text`、`parent_tool_use_id` |
| `tool_use` | AI がツールを呼んだとき | `tool_use_id`、`name`、`input`、`parent_tool_use_id` |
| `tool_result` | ツールの結果が届いたとき | `tool_use_id`、`is_error`、`content`、`truncated`、`bytes`、`images?`、`omitted_images?`、`parent_tool_use_id?` |
| `diff` | ファイルの編集の結果が届いたとき (`tool_result` の直後) | `tool_use_id`、`path`、`change` (`edit` / `create` / `update`)、`hunks`、`content?`、`truncated`、`parent_tool_use_id?` |
| `subagent_started` | サブエージェントの 1 回が始まったとき (本書「サブエージェントの記録」) | `task_id`、`run_id`、`agent_tool_use_id`、`tool_use_id`、`background`、`description`、`subagent_type`、`prompt`、`prompt_truncated` |
| `subagent_ended` | サブエージェントの 1 回が終わったとき | `task_id`、`run_id`、`agent_tool_use_id`、`status` (`completed` / `failed` / `stopped`)、`summary`、`truncated`、`usage` |
| `question` | AI が選択式の質問を出したとき | `request_id`、`questions`、`secret?` (秘密の質問があるときだけ、0 始まりの位置の配列) |
| `answer` | 開発者の回答を受け付けたとき | `request_id`、`answers`、`as_message`、`queued_id?`。秘密の回答は `features/provider.md`「質問と許可の確認」に従う |
| `permission_request` | AI がツールの実行の許可を求めたとき | `request_id`、`tool_name`、`input`、`title?`、`reason?`、`blocked_path?` |
| `permission_decision` | 開発者が許可か拒否をしたとき | `request_id`、`behavior`、`message?` |
| `turn_end` | AI の番が終わったとき | `subtype`、`usage`、`cost_usd`、`duration_ms`、`permission_denials`、`terminal_reason?`、`input_seq?`、`harness?` (その番に渡したハーネスの版。`features/harness.md`「使った版の記録」) |
| `stopped` | 作業が止まったとき | `reason`、`detail?`、`resets_at?`、`flow_trigger?`、`previous_run_state?`、`background_tasks?`、`tasks_stopped?` |
| `resumed` | 止まった作業を再開したとき | `by` (`developer` / `usage_limit` / `flow`) |
| `background_tasks` | 持っているバックグラウンドのタスクか、その生きているかが変わったとき (本書「タスクの集合の記録」) | `tasks` |
| `retracted` | 開発者が送った発言を取り消したとき (`features/conversation.md`「送った発言の取り消し」) | `seq` (取り消した `user_message` の `seq`)、`client_id` |
| `provider_changed` | 会話で使うプロバイダーを変更したとき | `from` と `to`。どちらも `claude` / `codex` |
| `auto_closed` | issue を作った会話をランナーが自動で閉じたとき (`features/conversation-lifecycle.md`「issue を作った会話を自動で閉じる」) | `issues` (数えた issue の番号。小さい順) |

プロバイダーの変更後、指示を届けた番が正常に終わると、ランナーはその指示の `seq` を `turn_end.input_seq` に入れる。引き継ぎの完了判定には、最新の区切りより後にあるこの記録を使う。

```ts
type UserMessage = {
  text: string;
  images: { path: string; media_type: string }[]; // path はデータのディレクトリからの相対
  origin: "developer" | "queued" | "interrupt" | "stock" | "resume" | "flow" | "answer_text" | "finish_proposal" | "question_rewrite";
  client_receipts?: ({ client_id: string; received_at: number } & ({ result: "queued"; queued_id: string } | { result: "delivered" }))[];
  client_ids?: string[]; // 1 通にまとめた指示の client_id (届く前の指示の分を含む)
  queued_ids?: string[]; // まとめて届けた届く前の指示の id
  question_ids?: string[]; // 書き直しを頼んだ質問の id (origin が question_rewrite のときだけ。保存済みの記録だけが持つ)
  retract?: { sdk_uuid: string; turn_id?: string; resume_at: string | null; first: boolean; before: { run_state: string; stop_reason: string | null; resets_at: number | null } }; // 取り消せる発言だけに付ける。resume_at は first が真のときだけ null (本書「送った発言の取り消し」)
};
type ToolResult = {
  tool_use_id: string;
  is_error: boolean;
  content: string; // 結果の文字。画像を含む結果では、文字のブロックだけを改行でつなぐ
  truncated: boolean;
  bytes: number;
  images?: { id: string; media_type: string }[]; // 保存したツールの結果の画像。結果の中の順
  omitted_images?: number; // 保存できなかった画像の数。0 なら省く
  parent_tool_use_id?: string; // サブエージェントのツールの結果のとき、そのサブエージェントを起動した tool_use_id。会話の AI のツールでは省く
};
type Diff = {
  tool_use_id: string;
  path: string;
  change: "edit" | "create" | "update";
  hunks: { old_start: number; old_lines: number; new_start: number; new_lines: number; lines: string[] }[]; // lines は "+" / "-" / " " で始まる
  content?: string; // change が create のときのファイルの全体
  truncated: boolean;
  parent_tool_use_id?: string; // tool_result と同じ
};
type TurnEnd = {
  subtype: string;
  usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number }; // SDK の result の usage
  cost_usd: number | null; // SDK の result の total_cost_usd。Codex の会話は null
  duration_ms: number;
  permission_denials: number;
  terminal_reason?: string;
};
type Question = {
  request_id: string;
  questions: { question: string; header: string; options: { label: string; description: string }[]; multi_select: boolean }[];
};
type Stopped = {
  reason: "user" | "restarted" | "api_error" | "error" | "credits_required" | "usage_limit"; // conversations.stop_reason と同じ値
  detail?: string; // 開発者に見せる文
  resets_at?: number; // Unix ミリ秒。usage_limit のときだけ
  previous_run_state?: RunState; // restarted のときだけ。再起動の前の run_state
  background_tasks?: number; // 止める前の conversations.background_tasks。タスクも止まる stopped だけに入れ、0 なら省く (「バックグラウンドのタスクの数」)
  tasks_stopped?: true; // タスクも止まる stopped に入れる。数が 0 でも入れる。画面がサブエージェントを止まった扱いにするために使う (features/subagent.md「回と状況」)
};
type SubagentStarted = {
  task_id: string; // SDK の task_id。続きの依頼で再開しても変わらない
  run_id: string | null; // SDK の run_id。回ごとに変わる。無ければ null
  agent_tool_use_id: string | null; // サブエージェントを起動したツールの実行の tool_use_id。分からなければ null
  tool_use_id: string | null; // この回を始めた実行 (1 回目は起動の Agent、続きは SendMessage) の tool_use_id。task_started の tool_use_id
  background: boolean; // task_started の is_backgrounded。無ければ false
  description: string;
  subagent_type: string | null;
  prompt: string | null; // この回の依頼の文。16 KiB まで
  prompt_truncated: boolean;
};
type SubagentEnded = {
  task_id: string;
  run_id: string | null;
  agent_tool_use_id: string | null;
  status: "completed" | "failed" | "stopped";
  summary: string; // サブエージェントの報告の文。64 KiB まで
  truncated: boolean;
  usage: { total_tokens: number; tool_uses: number; duration_ms: number } | null;
};
```

`origin` の値の意味は次のとおりである。

| `origin` | 出どころ |
| --- | --- |
| `developer` | 開発者が入力欄で書いて送った。開発者が書いた文にアプリが前置きを付けて送った指示も含む (メニューからの設計の差し戻し、merge のあとの直し。`features/design-review.md`、`features/pr-review.md`)。会話には、前置きも含めて開発者の発言として出す |
| `queued` | 届く前の指示を、番の終わりにまとめて届けた |
| `interrupt` | 割り込みで、届く前の指示と新しい指示をまとめて届けた |
| `stock` | ストックの指示を送った (`features/stock-thread.md`) |
| `resume` | 再開の操作で、アプリが決まった文を送った |
| `flow` | 開発者が文を書かずに、自動フローが文を作って送った。段階の最初の指示、報告の催促、依存先の取り下げが解けたときの続きの指示、再起動のあとの続きの指示、設計書の PR の merge を頼む指示と既定ブランチとの衝突を解くよう頼む指示 (`features/issue-flow.md`)、merge の許可の指示 (`features/pr-review.md`)、worktree を作り直したときの最初の指示 (`features/issue-flow.md`「停止中から戻る」)。会話には「自動フローが指示を送りました」の区切りの行で出す |
| `answer_text` | 停止か再起動で待ちが消えた質問への回答を、指示として送った |
| `finish_proposal` | スレッドを終えるときに、確定事項の案を求める決まった文を送った (`features/stock-thread.md`) |
| `question_rewrite` | 質問の書き直しを、ランナーが決まった文で頼んだ。保存済みの記録を読むためだけに残し、ランナーはもう送らない |

### Agent SDK のメッセージからの写し方

SDK のメッセージは、まず Port の出力 (「Agent SDK を包む Port」の `AgentOutput`) に写し、次に記録に写す。2 段に分けるのは、偽物が SDK の形を作らずに済み、写し方を SDK の見本で単体テストできるためである。

| SDK のメッセージ | `AgentOutput` | 記録 |
| --- | --- | --- |
| `system` の `init` | `init` (`session_id`、`model`、`fast_mode_state`、`plugins`、`plugin_errors`。`plugins` の `version` が無ければ `null`) | 書かない。`init` のスキルとコマンドは名前だけで説明が無いので、候補の一覧には使わない。モデルと fast mode は `conversations.status_line` に写す (`features/status-line.md`「値の集め方」) |
| `stream_event` の `content_block_delta` の `text_delta` | `text_delta` | 書かない。サブエージェントでなければ知らせの `delta` にする。文字数を出力トークンの数の見積もりに足す |
| `stream_event` の `message_start` | `message_start` | 書かない。出力トークンの数を数える区切りに使う |
| `stream_event` の `content_block_delta` の `thinking_delta`・`input_json_delta` | `output_chars` (`thinking` か `partial_json` の文字数) | 書かない。出力トークンの数の見積もりに足す |
| `stream_event` の `message_delta` の `usage.output_tokens` | `message_usage` (`outputTokens`) | 書かない。そのメッセージの出力トークンの数として、見積もりと置き換える |
| `assistant` の `content` の `text` | `assistant_text` | `assistant_text` |
| `assistant` の `message.usage` (サブエージェントでないもの) | `context_usage` (`model`、入力・キャッシュの作成・キャッシュの読み取りのトークンの和) | 書かない。番の中で最後の値を、番の終わりのコンテキストの使用率に使う |
| `assistant` の `content` の `tool_use` | `tool_use` | `tool_use` |
| `user` の `content` の `tool_result` | `tool_result` | `tool_result` |
| `user` の `tool_use_result` の `structuredPatch` (Edit、Write の `update`) | `tool_result` の `diff` | `diff` (`hunks`) |
| `user` の `tool_use_result` の `type: "create"` (Write) | `tool_result` の `diff` | `diff` (`content`) |
| `result` | `turn_end` (`usage`、`total_cost_usd`、`duration_api_ms`、`modelUsage` の各モデルの `contextWindow`、`fast_mode_state` を写す) | `turn_end` (`usage`、`cost_usd`)。止まった理由があれば続けて `stopped`。ステータスラインの値は `conversations.status_line` に写す |
| `assistant` の `error` | `assistant_error` | 書かない。番の終わりの理由の判定に使う |
| `rate_limit_event` | `rate_limit` | 書かない。会話ごとに最後の 1 件を覚え、受け取ったままの形をログに出す。`settings` の `usage.rate_limit` に保存する (形は `features/project-settings.md`「利用量」)。`rateLimitType` と `utilization` があれば `usage.windows` も替える (`features/status-line.md`「利用枠の取り方」) |
| Stop のフックの入力 (`agent_id` が無いもの) | `effort` (`effort.level`。無ければ null) | 書かない。番の終わりに `conversations.status_line` の effort に写す |
| `system` の `task_started`、`task_notification`、`background_tasks_changed` | `background_task` (`task_started` では `toolUseId` に `tool_use_id` を、`parentTaskId` に `parent_task_id` を入れる。ほかは null) | 書かない。止めるときと、活動をタスクに引き当てるときに使う |
| `system` の `task_started` で、`task_type` が `local_agent` | 上の `background_task` に加えて `subagent_started` (`uuid`、`taskId`、`runId`、`toolUseId`、`background`、`description`、`subagentType`、`prompt`) | `subagent_started` (本書「サブエージェントの記録」) |
| `system` の `task_notification` | 上の `background_task` に加えて `subagent_ended` (`uuid`、`taskId`、`runId`、`status`、`summary`、`usage`) | その `task_id` の `subagent_started` をこの会話に書いてあるときだけ `subagent_ended`。ほかは書かない |
| `system` の `background_tasks_changed` | `background_tasks` (集合の全体。タスクごとの `task_id`、`task_type`、`subagent_type`、`parent_task_id`、`description`、`ambient`) | `background_tasks` (本書「タスクの集合の記録」)。本書「バックグラウンドのタスクの数」に使う |
| `system` の `task_progress`・`task_updated`、`tool_progress` (`task_id` か `parent_tool_use_id` があるもの) | `task_activity` (`taskId`、`parentToolUseId`) | 書かない。本書「バックグラウンドのタスクの数」の活動に使う |
| `canUseTool` の `AskUserQuestion` | Port の `onQuestion` | `question` |
| `canUseTool` のほかのツール | Port の `onPermission` | `permission_request` |
| 上のどれでもない `type` | 出さない | 書かない |

- SDK のメッセージの流れには、開発者の指示は出てこない。ランナーは指示を送る直前に `user_message` を自分で書く
- `sdk_uuid` は SDK の `uuid` に、ブロックの種類と 0 始まりの番号を付けて作る (例: `<uuid>:text:0`)。1 件の SDK メッセージに複数のブロックが入るためである。同じ識別子の 2 件目は書かない。差分は、ツールの結果の識別子に `:diff` を付ける
- `parent_tool_use_id` がある発言・ツール・結果・差分は、サブエージェントのものである。同じ種類で保存し、`parent_tool_use_id` で親のツールの実行に結びつける。結果と差分では、`parent_tool_use_id` が無いとき (会話の AI のツール) は項目ごと省く
- `tool_result` の `content` は、文字に直して 64 KiB までを保存する。超えた分は切り、`truncated: true` と元の `bytes` を入れる
- `tool_result` の `content` が配列で、`type` が `image` のブロックを含むときは、画像を記録の文字に入れない。文字のブロック (`type` が `text`) の `text` だけを改行でつないで `content` にする。画像のブロックを含まない配列は、配列を JSON の文字にしたまま `content` にする
- 画像のブロックのうち、`source.type` が `base64` で、`media_type` が `image/png` / `image/jpeg` / `image/gif` / `image/webp` のものを `AgentOutput` の `images` に入れる。ほかの画像のブロック (`source.type` が `url` など) は `omittedImages` に数える
- ランナーは、`tool_result` を記録する前に、`images` を 1 件ずつ画像のファイルに書き (「書くプロセスの分担」)、書けた画像の ID を記録の `images` に入れる。デコードした大きさが 5 MB を超える画像、21 枚目以降の画像、書き込みに失敗した画像は書かず、`omitted_images` に足す。書き込みの失敗はログに残し、番は止めない
- 同じ `sdk_uuid` の `tool_result` をすでに記録していれば、画像を書かない。記録されない画像のファイルを残さないためである
- `diff` の `hunks` は合わせて 5,000 行までを保存する。`create` の `content` も 5,000 行までとする。超えた分は切り、`truncated: true` を入れる
- `tool_use` の `input` は、文字の値ごとに 16 KiB までとし、超えた分は切る
- `turn_end` の `usage` と `cost_usd` は、SDK の値をそのまま写す。1 回の番の値か累計かの扱いは `features/project-settings.md`「利用量」が決める

決定: 画像のブロックを含まない配列の結果は、配列を JSON の文字にしたまま残す
理由: ツールの行から開く先 (例: `issue_create` が作った issue) は、結果の文字を読んで決めている。文字の形を変えると開く先の決め方にも手が入り、画像の表示と関係のない変更が広がる
採らなかった案: 文字だけの配列も、文字のブロックをつないだ文にそろえる (要約の行は読みやすくなるが、開く先の決め方を作り直すことになる)

番の終わりの理由は、次の順に判定して `stopped` を書く。利用枠の判定は FEASIBILITY.md「PoC 結果 > usage-limit-detect」の推奨アプローチに従う。

| 条件 | `stopped.reason` | `run_state` |
| --- | --- | --- |
| 開発者の停止の操作のあとの `result` | `user` | `stopped` |
| 依存先の取り下げでランナーが停止したあとの `result` | `user` (`flow_trigger` は `dependency_withdrawn`) | `stopped` |
| 割り込みで番が終わり、続く指示を受理した | 書かない | 続けて書く `user_message` で `working` |
| 割り込みで番が終わり、続く指示を受理できず、会話に作業中の状態が残る | `error` | `failed` |
| 最後の `rate_limit` が `status: "rejected"` で、`overageStatus` が `allowed` / `allowed_warning` でなく、`errorCode` が `credits_required` | `credits_required` | `failed` |
| 最後の `rate_limit` が `status: "rejected"` で、`overageStatus` が `allowed` / `allowed_warning` でない | `usage_limit` (`resets_at` は `resetsAt` の 1000 倍) | `usage_limited` |
| `result` の `terminal_reason` が `api_error`、または `assistant_error` が `overloaded` / `server_error` などの API の失敗 | `api_error` | `failed` |
| `result` の `subtype` がほかの `error_*` | `error` | `failed` |
| `result` の `subtype` が `success` | 書かない | `idle` |
| ランナーの再起動で止めた (「ランナーの再起動」) | `restarted` | `stopped` |

`stopped.reason` と `run_state` の組は、`features/conversation.md`「状態と止まった理由」の表と同じである。

割り込みでは、前の番の終了か SDK の出力の終了を確かめてから、次の指示を扱う。出力を閉じた実行を、新しい指示には使わない。

次の指示を受理したときは、届く前の指示と新しい指示をまとめた `user_message` を書く。割り込んだ番の停止の合図は出さない。受理できなかったときは表に従い、会話に残った作業中の状態を確定して配信する。

`assistant` の `error` が `rate_limit` であることだけでは、利用枠切れと判定しない (DESIGN.md「既知の制約」)。

### サブエージェントの記録

ランナーは、サブエージェントの 1 回の始まりと終わりを `subagent_started` と `subagent_ended` に書く。画面がサブエージェントの状況と依頼の文と報告を出すためである (`features/subagent.md`)。発言とツールの実行は、ほかの記録と同じ種類で `parent_tool_use_id` 付きで書く (「Agent SDK のメッセージからの写し方」)。

`agent_tool_use_id` は、そのサブエージェントを起動したツールの実行の `tool_use_id` で、次の順に決める。

1. `task_started` の `tool_use_id` が、この会話の `tool_use` のうち名前が `Agent` か `Task` のものを指すなら、その値。1 回目の始まりである。サブエージェントの中で起動したサブエージェント (`parent_tool_use_id` のある `tool_use`) も同じに扱う
2. 1 に当たらず、この会話に同じ `task_id` の `subagent_started` で `agent_tool_use_id` が空でないものがあれば、その値。`SendMessage` で頼んだ続きの回で、`tool_use_id` は `SendMessage` の実行を指す
3. どちらでもなければ `null` とし、ログに残す

- 1 と 2 は、この会話の記録から引く。ランナーの再起動のあとも同じに決まるよう、手元の対応表に頼らない
- `subagent_ended` の `agent_tool_use_id` は、同じ `task_id` の最後の `subagent_started` から写す
- `run_id` は SDK の `run_id` を写し、無ければ `null` にする。画面が回の始まりと終わりを対にするために使う (`features/subagent.md`「回と状況」)
- `subagent_type` は `task_started` の `subagent_type` を写し、無ければ `null` にする
- `prompt` は `task_started` の `prompt` を写し、無ければ `null` にする。16 KiB を超えた分は切り、`prompt_truncated` を真にする
- `summary` は `task_notification` の `summary` を写す。64 KiB を超えた分は切り、`truncated` を真にする。`usage` は無ければ `null` にする
- `sdk_uuid` は、SDK の `uuid` に `:subagent_started` か `:subagent_ended` を付けて作る
- `task_type` が `local_agent` でないタスク (`local_bash`・`local_workflow` など) は、この 2 つの記録を書かない
- 記録から会話の AI の発言を読む処理は、`parent_tool_use_id` が空の `assistant_text` だけを読む。例: 設計書の PR が merge されなかったときに issue に残す「AI の最後の発言」(`features/design-review.md`)。サブエージェントの発言を会話の AI の発言と取り違えないためである
- サブエージェントの発言 (最後の報告の文を含む) は、`forwardSubagentText: true` を渡した実行でだけ `assistant` のメッセージとして流れる。書きかけの文 (`stream_event`) は、この設定でも流れない (DESIGN.md「既知の制約」)

決定: 続きの回のサブエージェントを、記録の `subagent_started` から引いて最初の起動に結びつける
理由: 続きの回の `task_started` の `tool_use_id` は `SendMessage` の実行を指し、起動の行を指さない。`task_id` は続きの回でも変わらないので、同じ `task_id` の最初の回の記録から起動の行が分かる
採らなかった案: ランナーが会話ごとに対応表をメモリに持つ (ランナーの再起動で消え、再起動の後の続きの回を結びつけられない)

### 会話の状態の移り変わり

`run_state` は、記録を保存するのと同じトランザクションで更新する (DESIGN.md「トランザクション境界」)。

| きっかけの記録 | 移った先 |
| --- | --- |
| `user_message` | `working` |
| `question` | `waiting_answer` |
| `permission_request` | `waiting_permission` |
| `answer`、`permission_decision`、`resumed` | `working` |
| `turn_end` (`success`) | `idle` |
| `stopped` | 上の表の `run_state` |
| `retracted` | 取り消した `user_message` の `retract.before` の `run_state` |
| `provider_changed` | `idle`。受け付ける条件は `features/provider.md`「会話の設定」に従う |

- `stop_reason` と `resets_at` は `stopped` を書くときに入れ、次の `user_message`、`resumed`、`provider_changed` で空にする。`retracted` では `retract.before` の値に戻す
- `last_activity_at` は、タスクの集合の記録 (`background_tasks`) を除くすべての記録の保存で、その記録の `created_at` にする

### 番の途中の出力トークンの数

ランナーは、サブエージェントでない AI (`parentToolUseId` が `null`) が出力したトークンの数を会話ごとに数え、変わるたびに知らせの `output_tokens` を出す。数え方は、受けた出力から数を求める純粋な関数にし、会話のモジュールの合図 (`outputTokens`) を `src/runner/app.ts` が知らせに渡す。作業中の表示が、AI が書き進めていることを数で見せるためである (`features/work-monitor.md`「作業中の会話の表示」)。

| 受けた出力 | 数え方 |
| --- | --- |
| `message_start` | 前のメッセージの数を「終わったメッセージの合計」に足し、今のメッセージの文字数と確定した数を空にする |
| `text_delta`・`output_chars` | 今のメッセージの文字数に足す。文字数はコードポイントの数 (`Array.from` の長さ) で数える |
| `message_usage` | 今のメッセージの確定した数を、その値にする |

- 知らせる数は「終わったメッセージの合計 + 今のメッセージの数」である。今のメッセージの数は、確定した数があればその値、無ければ文字数 ÷ 4 の切り上げとする
- 数を 0 に戻すのは、`user_message`・`resumed`・`answer`・`permission_decision` を保存したときである。作業中の表示の番の経過と同じ起点から数えるためである。終わったメッセージの合計、今のメッセージの文字数、確定した数の 3 つを空にする
- 戻す前の数が 0 でなければ、`output_tokens` の 0 を知らせる。0 のままなら知らせない。数が変わったときだけ知らせるためである
- 数はメモリーにだけ持つ。ランナーが再起動すると、作業中の会話は止まるので、引き継がない

決定: メッセージの途中は、届いた文字数から見積もり、メッセージの終わりに API の数で置き換える
理由: 出力トークンの数が届くのは、`message_delta` の `usage.output_tokens` (そのメッセージの中の累計) だけである。`message_delta` は、メッセージの本文のブロックをすべて流したあとに届く (Messages API のストリーミングの順。型は Agent SDK 0.3.332 が使う `@anthropic-ai/sdk` 1.14.0 の `BetaMessageDeltaUsage`)。これだけを使うと、AI が長く考えているあいだ数が増えず、作業が続いていることを示せない
採らなかった案: `message_delta` の数だけを出す (考えているあいだ数が止まる)。文字数から見積もった数だけを出す (日本語のように 1 文字が 1 トークンに近い文では、少なく見積もったまま残る)

### ランナーの中の合図

ランナーの中のほかのモジュールは、ソケットを通さずに、会話のモジュールが出す合図を受ける。

| 合図 | 出すとき | 主な受け手 |
| --- | --- | --- |
| `turnEnded` (`conversation_id`、番の最初と最後の `seq`、`subtype`) | `turn_end` を保存したあと | `features/issue-flow.md` |
| `runStateChanged` (`conversation_id`、前と後の `run_state`) | `run_state` が変わったあと | `features/issue-flow.md` |
| `stopped` (`conversation_id`、`reason`、`previous_run_state?`) | `stopped` を保存したあと | `features/issue-flow.md` |
| `inputRecorded` (`conversation_id`、記録の `seq` と `type`) | `origin` が `developer`・`stock`・`queued`・`interrupt`・`answer_text` の `user_message` か、`answer` か、`resumed` を保存したあと | `features/issue-flow.md` (停止中から戻す)、`features/conversation.md`「会話の題名」 (最初の指示の要約) |
| `backgroundTasksChanged` (`conversation_id`、前と後の数) | `conversations.background_tasks` を書き換えたあと (本書「バックグラウンドのタスクの数」) | `features/issue-flow.md` (報告の判定) |
| `autoClosed` (`conversation_id`、閉じた時刻、記録 `auto_closed` の `seq`、手放すスレッド) | 番の終わりと同じトランザクションで会話を自動で閉じ、コミットしたあと | `features/conversation-lifecycle.md`「issue を作った会話を自動で閉じる」の手順 3〜5 |

合図の受け手が失敗しても、記録の保存は取り消さない。失敗はログに出す。

### 番の始まりの番号

ランナーは、動いている番ごとに、その番の始まりの番号を持つ。自動フローは、報告がどの番から来たかをこの番号で判定する (`features/pr-review.md`「指示を送ったときの移り変わり」)。番が動いていないときは番号を持たない。

| 番 | 始まりの番号 |
| --- | --- |
| ランナーが指示を送った番 | その指示の `user_message` の `seq` |
| タスクの終わりで SDK が始めた番 (本書「バックグラウンドのタスクの数」の「番が動いている」) | 番の始まりを知った時点の、会話の最後の記録の `seq` |
| SDK が始めた番の途中で、ランナーが指示を届けた番 | 届けた指示の `user_message` の `seq` |

- SDK が始めた番の途中で届けた指示は、その番に入る (本書「エッジケースの決定」の 8、DESIGN.md「既知の制約」の作業中に送った指示)。そのため、届けた時点でその番を、ランナーが指示を送った番と同じに扱う。届ける前に受けた報告は前の番号で、届けたあとに受けた報告は指示の番号で判定する
- 番の `turn_end` のあとに、親の無い `message_start`・`assistant_text`・`tool_use` が届けば、新しい番として番号を決め直す
- 指示を届けていない SDK が始めた番の番号は、報告の判定に使う。`turnEnded` の番の最初の `seq` は、ランナーが指示を送った番の番号のまま変えない。質問と許可の確認は、本書「質問と許可の確認を受け付ける番」の条件で受け付ける

決定: SDK が始めた番の始まりの番号は、番の始まりを知った時点の会話の最後の記録の `seq` にする
理由: 指示の受理より前に始まった番は、受理したときの最後の記録の番号以下になる。受理より後に始まった番は、指示の `user_message` より大きくなる。どちらも記録を足さずに決まる
採らなかった案: その番の最初の記録の `seq` にする (`message_start` は記録を書かない。番の始まりを知ってから最初の記録を書くまでに指示を受理すると、受理より前に始まった番が受理より後の番に見える)
採らなかった案: ランナーが指示を送った番と同じ「番が動いている」印を立てる (`turnEnded` の番の最初の `seq` が変わる。応答の始まりで前の番の質問を回答済みにする処理も、SDK が始めた番で動くようになる)

決定: SDK が始めた番の途中で指示を届けたら、その番の番号を指示の `user_message` の `seq` に替える
理由: 指示はその番に入り、AI は同じ番の中で指示を読んで直し、報告し直す。番号を替えないと、指示が求める報告し直しが同じ番の中ではすべて断られる
採らなかった案: SDK が始めた番のあいだは、停止中の issue への指示を預ける (本書「エッジケースの決定」の 8 の例外が増え、指示を送った開発者から見ると、AI が動いているのに指示が届かない)

ランナーは、SDK が指示をその番のどこに入れたかを知らない。そのため、指示を届けてから AI が指示を読むまでに出した報告も受け付ける。

### 質問と許可の確認を受け付ける番

ランナーは、ランナーが指示を送った番と、タスクの終わりで SDK が始めた番の両方で、AI の選択式の質問と許可の確認を受け付ける。どちらの番かは、本書「番の始まりの番号」の表で決まる。

| コールバックを受けたときの番 | 扱い |
| --- | --- |
| ランナーが指示を送った番が動いている | 最後に指示を届けてから、停止と割り込みを受けていなければ受け付ける |
| SDK が始めた番が動いている | 下の「SDK が始めた番で受け付ける条件」をすべて満たせば受け付ける |
| どちらの番も動いていない (会話の AI のコールバック) | 番が動き出すまで待ち、動き出したら 1 行目か 2 行目で決める |
| どちらの番も動いていない (サブエージェントのコールバック) | 断る |

SDK が始めた番で受け付ける条件は、次の 2 つである。

- 最後に指示を届けてから、停止と割り込みを受けていない
- 自動フローの会話 (`triage` / `design` / `impl`) では、issue がその会話の段階 (精査待ち・設計待ち・実装中) にある。判定は `flow` が受け持つ (`features/issue-flow.md`「人の判断が要るとき」)

- コールバックを受けた実行がいまの実行でないときは、どの行でも断る
- 断るときは、質問も許可の確認も記録しない。質問には「この番は終了しました。」のエラーを返し、許可の確認には同じ文で拒否を返す
- サブエージェントのコールバックかは、SDK の `canUseTool` の `agentID` があるかで決める。Port は、質問と許可の確認の要求にこの区別を載せる (本書「Agent SDK を包む Port」)
- 3 行目の待ちは、次のどちらかで番が動き出したときに解き、受け付けの条件を見直す。1 つは SDK が始めた番の始まり (本書「数の変わり方」の「番が動いている」の 2 つ目) を読んだとき、もう 1 つはランナーが指示を届けて番を始めたときである。後者では、待っていた要求をランナーが指示を送った番のものとして 1 行目で決める。SDK は届けた指示を動いている番に入れるためである (本書「番の始まりの番号」)
- 出力の流れが終わったときと、実行が替わったときは、待ちを解いて断る
- 受け付けたあとの `run_state` は、本書「会話の状態の移り変わり」の表で移る。例: 質問で `waiting_answer`、回答で `working`、番の `success` の終わりで `idle` になる
- 回答と許可・拒否は、保留しているコールバックに返す。AI は同じ番の続きで答えを受け取る
- 質問・許可の確認とその答えは、番の始まりの番号を変えない。報告の判定は、受け付ける前と同じ番号で行う

SDK が始めた番で受け付けたあとの操作と出来事は、ランナーが指示を送った番と同じに扱う。違うのは、割り込みに失敗したときだけである (下の決定)。

| 回答待ち・許可待ちのあいだの操作と出来事 | 起きること |
| --- | --- |
| 開発者が止める | 保留を「開発者が割り込んだ」で解き、AI とバックグラウンドのタスクを止め、`stopped` (`user`) を書く |
| 開発者が普通に指示を送る | 届く前の指示として預け、その番が `success` で終わったときに届ける (本書「届く前の指示と番の終わり」) |
| 開発者が割り込みで送る | 保留を解いて AI を止め、預けた指示と新しい指示を 1 通で届ける |
| 開発者が割り込みで送り、AI を止められない | 指示は届かない。止まった記録は書かず、割り込みを受けた印を割り込む前の値に戻す。番はそのまま続き、終わると「番の終わりの理由」の表のとおりに移る。預けた指示は、番が `success` で終わったときに届く |
| ランナーが再起動する | `stopped` (`restarted`) にし、前の状態を `previous_run_state` に残す (本書「ランナーの再起動」) |

決定: タスクの終わりで SDK が始めた番でも、質問と許可の確認を受け付ける
理由: AI は、サブエージェントを裏で待って番を終え、その結果を受けて開発者に聞くことが多い。この流れの質問は SDK が始めた番から出るので、断ると選択の画面が出ない。許可の確認が要るツールも、確認を出さずに拒否される
採らなかった案: ランナーが指示を送った番だけで受け付ける (上の流れで質問が必ず断られ、AI が文で質問し直す)

決定: どちらの番も動いていないときに届いた会話の AI のコールバックは、SDK が始めた番の始まりを読むまで待たせる
理由: SDK は、質問と許可の確認のコールバックを、出力の流れとは別に呼ぶ。そのため、ランナーが番の始まりの出力を読む前に、コールバックが届くことがある。番の始まりの `message_start` は、AI が応答を書き始めたときに流れる (`includePartialMessages: true`) ので、ツールの呼び出しのコールバックより先に SDK から届いている。待てば、タスクの終わり、番の始まり、質問の記録の順が保たれる
採らなかった案: コールバックを番の始まりとして扱う (タスクの終わりを読む前に番を始めると、終わったタスクが次の番まで数に残り、その番の終わりから 60 秒は数が 0 にならない)
採らなかった案: 番の始まりを知らないまま受け付ける (止める操作が番の終わりを待たずに返る)

決定: どちらの番も動いていないときに届いたサブエージェントのコールバックは断る
理由: 会話の AI の番の外で、裏のサブエージェントが出したものである。待たせると、番はそのサブエージェントが終わるまで始まらず、互いに待ち合う。受け付けると、答えたあとに番の終わりが来ないので、会話が作業中のまま残る
採らなかった案: 会話の AI のコールバックと同じに待たせるか受け付ける (上の理由)

決定: SDK が始めた番では、会話の `run_state` を問わずに受け付ける
理由: 開発者が始めた会話は、失敗と利用枠切れで止まってもバックグラウンドのタスクを止めない (本書「数の変わり方」)。そのため、止まった会話で SDK が番を始めることがある。この番で断っても受け付けても、番が `success` で終われば会話は `idle` に戻り、止まった理由は次の指示か再開まで残る。画面は `run_state` で表示を決めるので、受け付ければ選択の画面が出て、開発者は答えられる。開発者が止めた会話は、止める操作を受けた印で断る
採らなかった案: `stopped`・`failed`・`usage_limited` の会話では断る (上のとおり断っても状態の食い違いは同じで、選択の画面が出ないだけになる)

決定: 自動フローの会話では、issue がその会話の段階にあるときだけ、SDK が始めた番の質問と許可の確認を受け付ける
理由: 停止中の issue は、開発者の指示・回答・再開で戻る (`features/issue-flow.md`「停止中から戻る」)。ただし CI の失敗と merge 前の確認の停止中は、回答では戻らず、指示で戻る (`features/pr-review.md`「指示を送ったときの移り変わり」)。受け付けると、AI が回答を受けて直して報告しても、issue が停止中のまま報告が断られる。断れば、AI が文で質問し、開発者の指示でいまの決まりのとおりに戻る。停止の理由ごとに分けると、回答で戻る停止中と戻らない停止中の区別を、会話のモジュールが持つことになる
採らなかった案: issue の状態を問わず受け付ける (上の理由)。回答で戻る停止中 (`question`・`failed`・`usage_limit`) だけで受け付ける (上の区別を会話のモジュールが持つ)

決定: SDK が始めた番で割り込みに失敗したときは、止まった記録を書かず、割り込みを受けた印を割り込む前の値に戻す
理由: ランナーは、割り込みで止めようとした番を、指示を送った番の印で見分けて止まった記録を書く。同じ印は、再開と作業場所の開き直しの判定も使う。SDK が始めた番にこの印を広げると、止まった会話で SDK が始めた番が動いているときの再開まで変わる。保留は割り込みの前に解いているので、番はそのまま終わる。割り込みを受けた印を残すと、番の終わりが割り込みとして扱われ、預けた指示が届かず、次の質問も断られる
採らなかった案: ランナーが指示を送った番と同じに、止まった記録を書く (上の理由)

### 届く前の指示と番の終わり

- 番が `success` で終わったとき、`queued_instructions` に行があれば、`position` の順に 1 通にまとめて届ける
- 画像を準備したあと、配達を確定するトランザクションの中で、控えた指示の ID・本文・画像 ID・順序・受付情報・相談コメント・ストック参照を照合する。一致したときだけ実行を開き、指示の削除と `user_message` の追加、`stock_items.sent_seq` の更新を行う。変わっていれば確定せずにトランザクションを抜け、現在の作業場所と最新の指示・画像でやり直す (DESIGN.md「トランザクション境界」)
- 番が `stopped` で終わったときは届けない (BR-088)。開発者が `queue/deliver` か、指示の送信で届ける
- 発言の取り消しで中断した番の後も届けない。`stopped` と同じに扱う (本書「送った発言の取り消し」)
- SDK の `priority` は使わない。届けるのは番の終わりを受けてからだけにする (FEASIBILITY.md「PoC 結果 > agent-sdk-interrupt」)

### バックグラウンドのタスクの数

ランナーは会話ごとに、バックグラウンドのタスクを 1 件ずつ持つ。そこから、待っている数を `conversations.background_tasks` に、内訳を `conversations.background_wait` に書く。AI がサブエージェント・Monitor・バックグラウンドのコマンドの終わりを待って番を終えた会話を、作業の無い会話と区別するためである。数は本書「ランナーの再起動」、`features/issue-flow.md`「番の終わりで報告が無いとき」、`features/inbox.md`「番を終えた会話の裏の作業」が読む。内訳は `features/work-monitor.md`「裏の作業を待つ会話の表示」と `features/inbox.md` が読む。

#### タスクの持ち方

最後に受けた `background_tasks` の集合 (SDK の `background_tasks_changed`) の各タスクを、次の値で持つ。集合は受けるたびに置き換える。

| 値 | 取り方 |
| --- | --- |
| ID | 集合の `task_id` |
| 種類 | 集合の `task_type` と `subagent_type` |
| 親 | 集合の `parent_task_id`。集合に無い ID は、`task_started` の `parent_task_id` でさらにたどり、いまの集合にある祖先が見つかれば、その祖先を親とする。見つからなければ親が無いものとして扱う (SDK の型の説明が、終わった親や前景の親を指すことがあるとしているため)。例: 裏のサブエージェントが前景で動かした入れ子のサブエージェントが、コマンドを裏へ移したとき、そのコマンドの親は裏のサブエージェントである |
| 起動の時刻 | そのタスクが集合に入ったときのランナーの時計。集合から外れて入り直したタスク (続きを頼んだサブエージェント) は、入り直した時刻にする |
| 最後の活動の時刻 | 起動の時刻から始め、下の「活動」を受けるたびにいまの時刻にする |
| 生きているか | 下の「生きているかの判定」で決める |

- `ambient` が真のタスクは持たない。Agent SDK が活動ではないとするタスクで、AI はその終わりを待たない。集合に残ったまま `ambient` が真に変わったタスクは、集合から外れたタスクと同じに扱う
- 親があるタスクは、数にも内訳にも入れない。そのタスクの活動は、そのタスク自身と、親をたどったすべての祖先の活動にする。例: 裏で動くサブエージェントが、自分の中で Bash を裏へ移したとき、その Bash はサブエージェントの一部として扱う。親が先に集合から外れると、子は親の無いタスクになり、自分の最後の活動の時刻で判定される
- 親をたどるときは、集合の `parent_task_id` に加えて、`task_started` の `parent_task_id` (`background_task` の `parentTaskId`) も使う。前景で動く入れ子のサブエージェントは集合に入らないので、その出力を裏の祖先へ届けるためである
- 停止で止めたタスクの ID は、集合から外れるか、ランナーが次の指示か再開の文を送るまで覚え、そのあいだは集合に残っていても持たない (下の「数の変わり方」)。止めたあとも少しのあいだ集合に残るタスクを、持ち直さないためである。次の指示か再開の文で忘れるのは、AI が同じ ID のサブエージェントに続きを頼めるようにするためである

活動として受ける出力と、どのタスクの活動にするかは次のとおりである。

| 出力 | タスクの決め方 |
| --- | --- |
| サブエージェントの出力 (`parentToolUseId` がある出力。いまの設定で届くのはツールの実行と結果で、発言は届かない。DESIGN.md「既知の制約」) | `parentToolUseId` を引いたタスク (下の箇条書き) |
| `task_activity` (SDK の `task_progress`・`task_updated`・`tool_progress`) | `taskId` があればそのタスク。無ければ `parentToolUseId` を上と同じに引く |

- `parentToolUseId` は、`background_task` (`task_started` から写したもの) の `toolUseId` と、本書「サブエージェントの記録」が引く `agent_tool_use_id` の両方で引く。続きを頼んだ回の出力は、最初の起動の `tool_use_id` を持つためである
- `task_started` の `tool_use_id` と `parent_task_id` は、この引き当てと親をたどることにだけ使う。数は集合から数え、`task_started` からは数えない (下の決定)
- `task_activity` は `taskId` を先に見る。`taskId` があれば、会話の AI の `tool_progress` でもそのタスクの活動にする
- 引けない出力は、どのタスクの活動にもしない。`taskId` も `parentToolUseId` も無い出力 (会話の AI の出力) も活動にしない
- 活動の時刻はメモリーにだけ持ち、毎回は書かない。書く時期は下の「待っている内訳」に従う

#### 生きているかの判定

| 種類 (`task_type`) | 生きているとみなす条件 | 理由 |
| --- | --- | --- |
| `local_agent` / `local_workflow` | 最後の活動から 15 分以内 | 必ず終わる作業で、動いていれば出力か進み具合の知らせが届く |
| そのほか (`local_bash`、`monitor`、`mcp_task`、知らない値) | 反応なしにしていない。番の終わりと最後の活動の遅いほうから、番が動かない状態が 30 分続いたら反応なしにする | 開発サーバーや watch は終わらず、進み具合の知らせも届かない |

- 反応なしにしたタスクも、活動を受けたら生きているに戻す。`local_agent` と `local_workflow` は、活動を受けると最後の活動から 15 分以内に戻る
- そのほかの種類は、反応なしにしたあとは、番が動いても戻さない。戻すのは、そのタスクの `task_activity` を受けたときだけである。戻したタスクは、その活動の時刻から、番が動かないまま 30 分で再び反応なしにする
- 裏のサブエージェントが、自分の中で裏へ移したコマンドの終わりを、ツールを呼ばずに待つことがある。コマンドは活動を出さないので、このサブエージェントは 15 分を超えると反応なしになる。親が子のコマンドを待つあいだも数え続ける規則は設けない。サブエージェントが待つ道具 (Monitor や結果を読むツール) は活動として届くので、黙って待つ形はまれだからである
- 番が動いているかは、下の「番が動いている」の 2 つの間で決める

決定: サブエージェントとワークフローは、最後の活動から 15 分で反応なしにし、時間の上限を設けない
理由: Claude Code の Bash は、前景で 10 分まで動く。サブエージェントがその長さのコマンドを流すと、そのあいだ記録に残る出力が無い。#23 の実装のレビューでは、記録に残った出力の間隔は最長 605 秒だった。15 分は、この 10 分に API の応答の時間を足しても届かない長さである。終わらないサブエージェントは、開発者が待っている表示を見て止めれば足りる
採らなかった案: 10 分 (上の 605 秒の間隔で反応なしになる)。サブエージェントにも 30 分の待ちを当てる (動き続けていても 30 分で催促が届き、#23 の停止がそのまま残る)。時間の上限を設ける (長いレビューが、動いているのに止まる)

決定: 反応なしにしたコマンドと Monitor は、番が動いても生きているに戻さない
理由: 戻すと、開発サーバーを残したまま番を終えた会話では、番の終わりのたびに 30 分の待ちがやり直しになる。催促の後の番が報告なしで終わっても、停止中になるまで 30 分かかる
採らなかった案: 番の終わりで戻す (上の理由で、止め忘れの知らせが 30 分ずつ遅れる)

#### 数の変わり方

`conversations.background_tasks` には、次の 2 つの数の和を書く。

- 生きているタスク: 持っているタスクのうち、親が無く、生きているもの
- 終わったタスク: 持っていた親の無いタスクのうち、集合から外れたもの。外れたより後に始まった番が終わるまで数える。反応なしのタスクが外れたときも数える

反応なしのタスクは数えない。報告の判定は、数が 0 のときに走るためである (`features/issue-flow.md`「番の終わりで報告が無いとき」)。

番が動いているのは、次の 2 つの間である。

- ランナーが指示を送ってから、その番の `turn_end` まで
- 指示を送っていない会話に `message_start`・`assistant_text`・`tool_use` のどれかが届いてから、`turn_end` まで。タスクの終わりで SDK が始めた番で、`run_state` は AI が質問か許可の確認を出すまで `idle` のままである (本書「エッジケースの決定」の 8)。サブエージェントの出力 (`parentToolUseId` があるもの) は、番の始まりに数えない。裏で動くサブエージェントの出力で、コマンドの 30 分の待ちが延びないようにするためである

| きっかけ | 数の変わり方 |
| --- | --- |
| 集合に、持っていないタスクが入った | 持つ。生きているタスクとして足す。終わったタスクとして数えていた ID なら、終わったタスクからは外す (続きを頼んだサブエージェント、`ambient` が偽に戻ったタスク) |
| 持っているタスクが集合から外れた | 終わったタスクとして数える |
| 活動を受けた | 反応なしのタスクが生きているに戻れば足す |
| `local_agent` / `local_workflow` の最後の活動から 15 分たった | そのタスクを反応なしにし、数から外す |
| そのほかの種類のタスクで、番の終わりと最後の活動の遅いほうから、番が動かない状態が 30 分続いた | そのタスクを反応なしにし、数から外す。タスクごとに判定する |
| `turn_end` を保存した | その番が始まる前に終わったタスクを外す。番の途中で終わったタスクは残す。`turn_end` と同じトランザクションで書く |
| 終わったタスクだけが残り、番が動いていない状態が 60 秒続いた | 終わったタスクを外す。反応なしのタスクがあっても、この待ちは同じに数える |
| 自動フローの会話 (`triage` / `design` / `impl`) で `stopped` を書いた (`restarted` を除く) | 持っているタスクがあれば、反応なしのタスクも含めて Port の `stopBackgroundTasks` で止め、すべて手放して 0 にする。止めたタスクの ID は覚える |
| 開発者の停止の操作と割り込み (会話の種類を問わない) | Port の停止がタスクも止める。すべて手放して 0 にする |
| 実行を閉じた (手放す、作業場所やモデルの切り替えで開き直す、出力の読み取りの失敗、会話を閉じる・削除する) | すべて手放して 0 にする |
| ランナーの終了の合図で実行を閉じた | 変えない。次の起動で、本書「ランナーの再起動」が読む |
| ランナーの再起動 | 0 にする (本書「ランナーの再起動」) |

- `stopped` を書くときに、バックグラウンドのタスクも止まるなら、止める前に持っていた親の無いタスクと終わったタスクの数を `stopped` の `background_tasks` に入れる。反応なしのタスクも数える。0 なら省く。続きの指示と再開の文に足す文を決めるためである (本書「ランナーの再起動」)
- タスクも止まる `stopped` には、数によらず `tasks_stopped: true` を入れる。前景のサブエージェントは数に入らないので、数だけでは止まったかを画面が決められないためである
- タスクも止まるのは、自動フローの会話の `stopped`、`reason` が `user` の `stopped`、実行を閉じたあとに書く `stopped`、割り込みでタスクを止めたあとに書く `stopped` である。最後のものは、割り込みが成功してから次の指示を受理できなかったときに書く。割り込み自体が失敗したときはタスクが動き続けるので、入れない。開発者が始めた会話の失敗と利用枠切れでは、タスクが動き続けるので入れない。動いているタスクを、止まったと AI に伝えないためである
- 数が変わったら、合図 `backgroundTasksChanged` を出す (本書「ランナーの中の合図」)
- 数を書き換えたら、`conversation_parts` (`background_tasks`) を知らせる (本書「ランナーからの知らせ」)。内訳も同じに書き換えたときは、1 件の知らせの `parts` に `background_tasks` と `background_wait` を並べる。画面のサーバーは、`conversation:<id>` の `changed` と、`inbox` の `changed` を配信する
- 15 分・30 分・60 秒の待ちと活動の時刻は、メモリーにだけ持つ。再起動では数を 0 にするので、待ちを引き継がない

決定: 数を書き換えたときも、画面のサーバーへ知らせる
理由: 一覧は、数が 1 以上の `idle` の会話を作業中に置く (`features/inbox.md`「番を終えた会話の裏の作業」)。終わったタスクだけが残って 60 秒たったときは、数だけが変わり、内訳もタスクの集合の記録も変わらない。知らせないと、画面のサーバーは一覧を読み直さず、その会話は作業中に残り、指示待ちの通知も出ない
採らなかった案: 画面のサーバーが時計で一覧を読み直す (60 秒の待ちの起点は、ランナーのメモリーにしかない)

決定: 持っているタスクは `background_tasks_changed` の集合から決め、`task_started` からは数えない
理由: `task_started` は、呼び出したツールが終わりを待つ前景のタスクでも届く。前景のタスクには終わりの知らせが来ないことがあり、数が 0 に戻らなくなる。SDK は、始まりと終わりの知らせを組にせず、集合を置き換えて数えるよう求めている
採らなかった案: `task_started` の `is_backgrounded` で前景を外す (あとで裏へ移ったタスクを `task_updated` でも追う必要があり、知らせの順も決まっていない)

決定: 終わったタスクは、外れたより後に始まった番が終わるまで数える
理由: タスクが終わると、Agent SDK は指示を待たずに AI の番を始める (DESIGN.md「既知の制約」)。この番はランナーの指示から始まらないので、`run_state` は AI が質問か許可の確認を出すまで `idle` のままになる。外れた時点で数から外すと、この番のあいだの会話が作業の無い会話に見え、再起動で止まった扱いにならず、報告の判定も番の途中で走る。番の途中で終わったタスクの知らせが、次の番で扱われることもあるので、その番の終わりでも外さない
採らなかった案: SDK が始めた番の始まりを記録に書き、`run_state` を `working` にする (記録の種類と会話の行が増える。タスクの終わりから番の始まりが届くまでの間は、やはり作業の無い会話に見える)

決定: 終わったタスクだけが残って 60 秒、番が動かなければ数から外す
理由: 数が 0 に戻らないと、自動フローの issue は報告の判定を受けず、いまの段階のまま誰にも知らされずに残る。60 秒は、SDK が番を始めなかったときの取りこぼしを拾う。番の途中で終わり、同じ番で知らせも扱われたタスクは、番の終わりから 60 秒は数に残る。そのあいだの再起動では、動いている作業が無くても止まった扱いになり、続きの指示に 1 文が足される
採らなかった案: 外さない (issue がいまの段階のまま残る)

決定: 反応なしのタスクは、手放さずに持ち続ける
理由: 反応なしにしたサブエージェントが、長いコマンドのあとで出力を再び出すことがある。手放すと、そのサブエージェントが動いていても数えられず、終わりを待つ AI に催促が届いたあと、催促の番の終わりで issue が停止中になる
採らなかった案: 反応なしにしたタスクの ID を覚え、二度と数えない (上の理由で、動いている作業を待つ issue が停止中になる)

決定: 自動フローの会話が失敗・利用枠切れで止まったときは、バックグラウンドのタスクも止める。開発者が始めた会話では止めない
理由: 止まった会話でタスクが終わると、SDK が番を始め、成功すると会話が `idle` に戻る。issue は停止中のままなので、その番で AI が報告しても受け付けられない。開発者が始めた会話には issue が無く、一時的な API のエラーで、裏で流していた長いビルドまで止める理由が無い
採らなかった案: タスクを残し、SDK が始めた番を停止中から戻すきっかけにする (戻すきっかけは開発者の指示・回答・再開に限っており、`features/issue-flow.md`「停止中から戻る」の決まりが広がる)

#### 会話の待ちの状態

番が動いていない会話は、持っているタスクで次の 3 つに分かれる。番が動いている会話は「作業中」である。

| 状態 | 条件 | 数 (`background_tasks`) |
| --- | --- | --- |
| 裏の作業を待っている | 生きているタスクがある | 1 以上 |
| 裏の作業が反応しない | 親の無いタスクを持っているが、どれも生きていない | 0 (終わったタスクがあれば 1 以上) |
| 番を終えた | 親の無いタスクを持っていない | 0 (終わったタスクがあれば 1 以上) |

`features/issue-flow.md` は、後ろの 2 つの状態で、数が 0 のときに報告を判定する。画面は、前の 2 つの状態で待っている内訳を出す (`features/work-monitor.md`「裏の作業を待つ会話の表示」)。画面は `run_state` と内訳だけで分けるので、SDK がタスクの終わりで始めた番のあいだも、`run_state` が `idle` でほかのタスクが残っていれば、待っている内訳を出す。

#### 待っている内訳

ランナーは、親の無い持っているタスクの内訳を `conversations.background_wait` に JSON の文字列で書く。持っているタスクが無ければ null にする。

```ts
type BackgroundWait = {
  tasks: {
    kind: "subagent" | "workflow" | "command" | "monitor" | "other"; // task_type が local_agent / local_workflow / local_bash / monitor / そのほか
    alive: boolean; // 生きているか
    started_at: number; // 起動の時刻 (Unix ミリ秒)
    last_activity_at: number | null; // 最後の活動の時刻 (Unix ミリ秒)。subagent と workflow だけ。ほかは null
  }[]; // 起動の時刻の順
};
```

- 書くのは、持っているタスク・種類・生きているかのどれかが変わったときと、どれかのタスクの最後の活動の時刻が、前に書いた値から 60 秒以上進んだときである。数と同じに変わるときは、数と同じトランザクションで書く
- 書いたら、`parts` に `background_wait` を含む `conversation_parts` を知らせる (本書「ランナーからの知らせ」)。数も同じに書き換えたときの知らせ方は、本書「数の変わり方」に従う。画面のサーバーは、`conversation:<id>` の `changed` と、`inbox` の `changed` を配信する
- 停止・実行を閉じる・再起動で数を 0 にするときは、null にする
- 終わったタスクは内訳に入れない。終わったタスクだけが残る会話の内訳は null である

決定: 最後の活動の時刻は、前に書いた値から 60 秒以上進んだときだけ書く
理由: サブエージェントのツールの実行と結果、進み具合の知らせは、多いときは 1 秒に何度も届く。そのたびに書くと、書き込みと一覧の読み直しが出力の数だけ起きる。画面は経過を分の単位で出すので、60 秒の遅れは表示に出ない
採らなかった案: 出力のたびに書く (上の理由で、一覧の読み直しが絶えず起きる)

#### タスクの集合の記録

ランナーは、持っているタスクか、そのどれかの生きているかが変わったときに、会話の記録 `background_tasks` を書く。集合と判定の結果を後から確かめるためである。この記録は会話の本文と未読には使わない (`features/recap.md`)。

```ts
type BackgroundTasksRecord = {
  tasks: {
    task_id: string;
    task_type: string;
    subagent_type: string | null;
    parent_task_id: string | null; // 集合の parent_task_id。無ければ null
    description: string;
    counted: "alive" | "unresponsive" | "child" | "ambient" | "stopped"; // 生きている / 反応なし / 親がある / ambient / 停止で止めた
    started_at: number | null; // 持たないタスク (ambient・停止で止めた) は null
    last_activity_at: number | null; // 同上
  }[]; // 受けた集合の全体
};
```

- SDK の `background_tasks_changed` を受けたときは、変わらなくても書く。受けた集合を残すためである
- 活動の時刻が進んだだけでは書かない
- この記録の保存では、`conversations.last_activity_at` を変えない。一覧の並びと経過 (`features/inbox.md`) は開発者が見る更新で決めるので、タスクの判定が変わっただけで会話を上へ動かさないためである。`last_seq` は進める

### 配信 (`/ws`)

画面のサーバーは、ランナーの知らせと自分の書き込みを受けて、購読している接続へ配信する。1 件の形と接続範囲は DESIGN.md「横断規約 > 配信」参照。メッセージの形は `src/shared/ws.ts` の Zod のスキーマが正本である。

画面から送るメッセージは次の 4 つである。

```ts
type ClientMessage =
  | { op: "subscribe"; topic: string; after?: number; ack?: true } // after は最後に受け取った seq
  | { op: "unsubscribe"; topic: string }
  | { op: "shown"; topics: string[] } // 主のウィンドウか右のウィンドウに出している対象の topic をすべて
  | { op: "visibility"; visible: boolean }; // ページが見えているか (document.visibilityState)
```

`topic` の一覧と、つなぎ直したときの扱いは次のとおりである。

| `topic` | 配信する `type` | `seq` の意味 | つなぎ直したとき |
| --- | --- | --- | --- |
| `inbox` | `subscribed` (購読の受付)、`changed` (`conversation_ids`、`issue_ids`、`project_ids`) | 画面のサーバーの中の通し番号 | 画面が API で読み直す |
| `conversation:<id>` | `event` (記録の 1 行)、`delta`、`output_tokens` (`tokens`)、`state` (`run_state`、`stop_reason`、`resets_at`)、`changed` (`parts`)、`resync` (`last_seq`) | `event` は記録の `seq`。ほかはその時点の `last_seq` | `after` より後の `event` を順に再送する。`state` と `changed` の分は画面が API で読み直す |
| `issue:<id>` | `event` (`issue_events` の 1 行)、`changed` | `event` は `issue_events.seq` | `after` より後の `event` を再送する。ほかは画面が API で読み直す |
| `app` | `notification` (通知)、`notification_dismissed` (消した通知)、`runner` (`connected`)、`settings_changed`、`usage_windows` (payload は [GET `/api/usage/windows`](status-line.md#get-apiusagewindows) と同じ)、`ping` (死活確認) | 画面のサーバーの中の通し番号 | 画面が API で読み直す |

`conversation:<id>` の `changed` の `parts` は、次の値の配列である。

| `parts` の値 | 変わったもの | 出すプロセス |
| --- | --- | --- |
| `queue` | 届く前の指示 | ランナー、画面のサーバー (編集と取り消し) |
| `answers` | 送る前の回答 | ランナー、画面のサーバー (保存) |
| `draft` | 書きかけの入力 (`features/conversation.md`) | 画面のサーバー、復帰の書き換えを確定したランナー |
| `recap` | 直近と質問の一覧 (`features/recap.md`) | ランナー (質問を足したとき)、画面のサーバー (質問を判断済みにしたとき) |
| `stock` / `threads` | ストック、スレッド (`features/stock-thread.md`) | ランナー、画面のサーバー |
| `timeline` | 計画・タスクの履歴・相談・定期レポート (`features/work-monitor.md`「タイムラインの更新」) | ランナー、画面のサーバー (ランナーとの再接続) |
| `status_line` | ステータスラインの値 (`features/status-line.md`) | ランナー |
| `background_tasks` | バックグラウンドのタスクの数 (本書「数の変わり方」) | ランナー |
| `background_wait` | 待っている内訳 (本書「待っている内訳」) | ランナー |
| `title` | 要約した会話の題名 (`features/conversation.md`「会話の題名」) | ランナー |
| `stage` | 開発者が始めた会話の工程 (`features/work-monitor.md`「開発者が始めた会話の工程」) | ランナー、画面のサーバー (開き直しで工程を空にしたとき) |

`app` の `notification` と `notification_dismissed` の `payload` の形は `features/notices.md`「配信」が正本である。

- 一覧、ツリー、プロジェクトの画面は `inbox` を購読する。`changed` を受けたら、表示している一覧を API で読み直す
- `inbox` の購読要求に `ack: true` があれば、サーバーは購読を登録してから、要求した接続だけに `subscribed` を返す。`payload` は `{}` とする。受付の確認と所属変更の扱いは `features/workspaces.md`「読み込みと配信の順」に従う
- 画面のサーバーは、ランナーの `conversation`・`conversation_parts`・`issue`・`project` の知らせを受けるたびに、`inbox` へ `changed` を出す。`run_state` が変わらない記録の保存でも出す。作業中の行の「最後にしたこと」が変わるためである (`features/work-monitor.md`)
- 画面のサーバーが自分で一覧の行を変える書き込み (既読の位置、閉じる・開き直す・削除、プロジェクトの設定、worktree の削除、質問を判断済みにする) をしたときも、`inbox` へ `changed` を出す。プロジェクトの設定を書いたときと worktree を消したときは `project_ids` を付ける
- 画面のサーバーは、ターミナルの新しいシェルを開いたときと、シェルが終わったときも、`inbox` へ `project_ids` 付きの `changed` を出す。ツリーのターミナルの行が変わるためである (`features/worktree-terminal.md`「ターミナルの持ち方」)
- 再送は 1 回の購読で 1,000 件までとする。超えるときは再送せずに `resync` (`last_seq`) を送り、画面は API で記録を読み直す
- 画面は `event` の `seq` が飛んだら (受け取った最大の `seq` + 1 でない)、間の分を API で読み直す
- 画面は `delta` の文字を、会話の末尾の書きかけの発言として逐次出す (`features/buffer-ui.md`「末尾の区画」)
- `delta` は再送しない。画面は、その会話の次の `assistant_text` (`parent_tool_use_id` が空のもの) か `turn_end` の `event` が届いたら、書きかけの表示を消す。サブエージェントの発言では消さない。会話の AI が書いている途中に、裏のサブエージェントの発言が届くためである。ランナーが持つ書きかけの文も同じ規則で捨てる
- `output_tokens` も再送しない。画面は、会話を開いたときとつなぎ直したときは、次の `output_tokens` が届くまでトークンの数を出さない (`features/work-monitor.md`「作業中の会話の表示」)
- 接続範囲を通った端末に、購読した対象の変更を配信する。対象が存在しない購読には何も配信しない
- 画面のサーバーは 20 秒ごとに `{ topic: "app", seq: <通し番号>, type: "ping", payload: {} }` を全接続へ送る。購読が無い接続にも送る。`seq` はほかの `app` の配信と同じ通し番号を使う。画面は受信時刻だけを更新し、通知の表示・API の読み直し・保存は行わない。最後の受信から 45 秒何も届かなければ接続を閉じてつなぎ直す
- 送り待ちが 8 MiB を超えた接続は、画面のサーバーが閉じる。画面はつなぎ直し、続きから受け取る
- 画面のつなぎ直しの間隔は、0.5 秒から倍にして 8 秒までとし、つながったら 0.5 秒に戻す
- 切れてから 3 秒つながらないとき、画面はつながらないことを表示する (表示は DESIGN.md「アプリシェル」)

ランナーとのつながりが切れていたあいだの分は、つなぎ直したときに、画面のサーバーが購読中の `conversation:<id>` と `issue:<id>` を SQLite から読み、最後に配信した `seq` の続きを配信する。`inbox` には `changed` を、`app` には `runner` を送る。
画面との接続を保ったままランナーとつなぎ直した場合も、サーバーは購読中の会話へ `changed` (`timeline`) を送る。定期レポートは会話の記録の再送では届かないためである。

画面は購読を送る前に、つなぎ先のデータベースを `GET /api/me` で確かめる。復元で置き換わったときの扱いは `features/operations.md`「復元」に従う。

#### いま見ているもの

画面は、次の対象を開いているあいだだけ、その `topic` を購読する。

- 主のウィンドウか右のウィンドウに出している会話・スレッド・issue (`conversation:<id>`、`issue:<id>`)。右のウィンドウのスレッドとタイムラインを含む (`features/stock-thread.md`、`features/work-monitor.md`)
- ファイルの表示を開いている会話と、そのスレッド (`features/files.md`)

画面は、購読のうち主のウィンドウか右のウィンドウに出しているものの `topic` を、出すものが変わるたびに `shown` で送る。つなぎ直したときも、購読と一緒に送り直す。ファイルの表示のためだけの購読は `shown` に入れない。

画面のサーバーは、`visibility` が `true` の接続が `shown` で送った `conversation:<id>` と `issue:<id>` を「いま見ているもの」とする。`features/inbox.md` は、通知を出さない判定 (BR-086) にこれを使う。

### Agent SDK を包む Port

AI の実行は `AgentPort` で受け、組み立ての場所で実物か偽物を渡す。実物は、呼び出しの `provider` で Claude Code の実物 (本節の `ClaudeAgentSdk`) と Codex の実物を選ぶ振り分けの `AgentPort` である。どの呼び出しにどのプロバイダーとモデルを使うかと、Codex の実物の作りは `features/provider.md` が正本である。Claude Code の実物は、FEASIBILITY.md「PoC 結果」の 4 項 (`agent-sdk-conversation`、`agent-sdk-resume`、`agent-sdk-interrupt`、`agent-sdk-thread`) の推奨アプローチに従う。

```ts
interface AgentPort {
  open(params: OpenParams): AgentSession; // 新しい会話も再開も open で行う
  fork(sessionId: string, opts: { dir: string; provider: Provider }): Promise<Result<{ sessionId: string }, AgentError>>;
  complete(params: CompleteParams): Promise<Result<{ text: string; inputTokens: number; outputTokens: number }, AgentError>>; // ツールを持たない 1 回きりの呼び出し
  commands(params: { cwd: string; provider: Provider; harness?: { path: string } }): Promise<Result<Command[], AgentError>>; // 指示を送らずに、スキルとコマンドの一覧だけを取る
  models(provider: Provider): Promise<Result<ModelInfo[], AgentError>>; // 設定の画面のモデルの選択肢 (features/provider.md「モデルの一覧」)
}
type Provider = "claude" | "codex";
type ModelInfo = { id: string; displayName: string; isDefault: boolean };
type CompleteParams = { provider: Provider; model: "small"; system: string; prompt: string; title: string; purpose: string; signal?: AbortSignal }; // small はプロバイダーの小さいモデル (features/provider.md「プロバイダーとモデルの選び方」)
type OpenParams = {
  provider: Provider; // conversations.provider
  sessionId: string; // Claude Code の新しい会話はランナーが作った UUID、再開は保存した session_id。Codex の新しい会話では使わない
  resume: boolean;
  resumeAt?: { sessionAt: string; dropsTurn: string; turnId?: string }; // 発言の取り消しで、会話を発言の手前から作り直す (本書「送った発言の取り消し」)。turnId は Codex の番の ID
  cwd: string;
  model: string | null; // features/provider.md「プロバイダーとモデルの選び方」で決めたモデル。null はプロバイダーの既定
  permissionMode: "bypassPermissions" | "default" | "acceptEdits" | "plan";
  appendSystemPrompt: string; // 追加の指示 (features/conversation.md「AI の実行の設定」)
  additionalDirectories?: string[];
  harness?: { path: string }; // 渡すハーネスの版のディレクトリ。無ければプラグインを渡さない (features/harness.md「実行に渡すもの」)
  appTools: AppTool[];
  context: { conversationId: string; projectId: string; issueId: string | null };
  onQuestion(req: QuestionRequest): Promise<Record<string, string>>; // 回答がそろうまで保留する
  onPermission(req: PermissionRequest): Promise<{ behavior: "allow" } | { behavior: "deny"; message: string }>;
};
interface AgentSession {
  readonly output: AsyncIterable<AgentOutput>;
  send(msg: { text: string; images: { data: Buffer; mediaType: string }[]; uuid?: string }): void; // uuid は SDK の発言の uuid にそのまま渡す
  initialized?(): Promise<Result<void, AgentError>>; // 開いた実行の初期化が通ったか。発言の手前からの作り直しを SDK が断ると、その文で失敗を返す。持たない実装は通ったものとして扱う
  interrupt(): Promise<void>; // 前景のツールを止め、番を終わらせる。バックグラウンドのタスクも止める
  stopBackgroundTasks(): Promise<void>; // 番を止めずに、動いているバックグラウンドのタスクだけを止める
  backgroundTerminals?(): Promise<Result<boolean, AgentError>>;
  hasActiveWork?(): boolean;
  commands(): Promise<Command[]>; // 開いている実行の supportedCommands()
  usageWindows(): Promise<Result<UsageWindowsAnswer, AgentError>>; // 利用量の問い合わせ (features/status-line.md「利用枠の取り方」)
  close(): void;
}
type UsageWindowsAnswer = { available: boolean; fiveHour: UsageWindowAnswer; sevenDay: UsageWindowAnswer }; // Codex の窓の写し方は features/provider.md「利用枠」
type UsageWindowAnswer = { percent: number | null; resetsAt: number | null } | null; // null は窓が無い (値を消す)。percent は 0〜100 で、null は窓があって使用率が無い (値を変えない)。resetsAt は Unix ミリ秒
type Command = { name: string; description: string }; // name は先頭の / を含まない (例: "dev-spec"、"codex:review")。Codex ではスキルの名前
type AgentOutput =
  | { kind: "init"; sessionId: string; model: string; modelDisplayName: string | null; thinking: boolean | null; fast: boolean; plugins: { name: string; path: string; version: string | null }[]; pluginErrors: { path: string | null; message: string }[] } // plugins と pluginErrors は init の plugins と plugin_errors
  | { kind: "text_delta"; text: string; parentToolUseId: string | null }
  | { kind: "message_start"; parentToolUseId: string | null }
  | { kind: "output_chars"; characters: number; parentToolUseId: string | null }
  | { kind: "message_usage"; outputTokens: number; parentToolUseId: string | null } // 1 つのメッセージの中の累計
  | { kind: "assistant_text"; uuid: string; text: string; parentToolUseId: string | null }
  | { kind: "context_usage"; model: string; tokens: number } // サブエージェントでない発言の入力・キャッシュの作成・キャッシュの読み取りの和
  | { kind: "effort"; level: string | null } // Stop のフックの入力
  | { kind: "usage_windows"; fiveHour: UsageWindowAnswer; sevenDay: UsageWindowAnswer } // Codex の通知から得た窓
  | { kind: "tool_use"; uuid: string; toolUseId: string; name: string; input: unknown; parentToolUseId: string | null }
  | { kind: "tool_result"; uuid: string; toolUseId: string; isError: boolean; content: string; images: { mediaType: string; data: Buffer }[]; omittedImages: number; diff: DiffOutput | null; parentToolUseId: string | null }
  | { kind: "assistant_error"; error: string }
  | { kind: "prompt_started"; uuid: string; turnId?: string } // uuid を付けて送った発言を SDK が処理し始めた (本書「送った発言の取り消し」)。turnId は Codex の番の ID
  | { kind: "rate_limit"; status: "allowed" | "allowed_warning" | "rejected"; resetsAt: number | null; overageStatus: string | null; errorCode: string | null; rateLimitType: string | null; utilization: number | null; raw: unknown } // utilization は 0〜1
  | { kind: "background_task"; taskId: string; running: boolean; toolUseId: string | null; parentTaskId: string | null } // toolUseId と parentTaskId は task_started の値。ほかは null
  | { kind: "background_tasks"; tasks: { taskId: string; taskType: string; subagentType: string | null; parentTaskId: string | null; description: string; ambient: boolean }[] } // background_tasks_changed の集合。ambient が無ければ false
  | { kind: "task_activity"; taskId: string | null; parentToolUseId: string | null } // task_progress・task_updated・tool_progress。tool_progress は task_id が無ければ null
  | { kind: "subagent_started"; uuid: string; taskId: string; runId: string | null; toolUseId: string | null; background: boolean; description: string; subagentType: string | null; prompt: string | null } // task_type が local_agent の task_started
  | { kind: "subagent_ended"; uuid: string; taskId: string; runId: string | null; status: "completed" | "failed" | "stopped"; summary: string; usage: { totalTokens: number; toolUses: number; durationMs: number } | null } // task_notification
  | { kind: "turn_end"; subtype: string; usage: TokenUsage; costUsd: number | null; durationMs: number; apiDurationMs: number; contextWindows: Record<string, number>; fast: boolean; permissionDenials: number; terminalReason: string | null }; // costUsd は total_cost_usd (Codex は null)、apiDurationMs は duration_api_ms (どちらも再開をまたいだ累計)
type TokenUsage = { inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number };
```

`backgroundTerminals()` は、同じ Codex の実行で動いている裏の端末があるかを返す。照会できない場合は失敗を返す。`hasActiveWork()` は、番、まだ届いていない指示、動いているサブエージェントの有無を同期で返す。切り替えの直前にも呼び出す。

Claude Code の実物 (`ClaudeAgentSdk`) の決まりは次のとおりである。Codex の実物の決まりは `features/provider.md`「Codex の実行」にある。

| 操作 | SDK での作り |
| --- | --- |
| 会話の開始 | `query({ prompt: <非同期の入力の流れ>, options })` で開く。`options.sessionId` に UUID を渡す。`conversations.session_id` は `init` を受けるまで空にし、受け取った識別子を保存する。`init` より前に失敗した実行は、新しい会話として開き直す |
| 再開 | `options.resume` に保存した `session_id`、`cwd` に `conversations.cwd` を渡す。許可の設定・アプリのツールは毎回同じものを渡す |
| 共通の `options` | `cwd`、`model` (`null` なら渡さない)、`permissionMode` (既定は `bypassPermissions` と `allowDangerouslySkipPermissions: true`)、`includePartialMessages: true`、`forwardSubagentText: true` (サブエージェントの発言を流させる。`features/subagent.md`)、`canUseTool`、`mcpServers`、`allowedTools` (`AppTool.autoAllow` が真のアプリのツール。`features/issue.md`「AI に渡すツール」)、`settings` (`cleanupPeriodDays: 36500` と「Claude Code の実行でタイムラインを渡す」の `enabledPlugins`)。`OpenParams.harness` があれば `plugins` も渡す (`features/harness.md`「実行に渡すもの」)。`settingSources` は渡さない (端末と同じ設定を読む) |
| 追加のディレクトリ | `OpenParams.additionalDirectories` があれば `options.additionalDirectories` に渡す。いまは渡す機能が無い。Port と登録の口は、ほかの機能が使えるように残す |
| 追加の指示 | `systemPrompt: { type: "preset", preset: "claude_code", append: <appendSystemPrompt> }` で、Claude Code のシステムプロンプトの末尾に足す。再開のたびに同じ文を渡す |
| 指示の送信 | `{ type: "user", message: { role: "user", content }, parent_tool_use_id: null, origin: { kind: "human" } }` を入力の流れへ足す。画像は base64 の `image` ブロックにする |
| 停止 | `Query.interrupt()` を呼ぶ。続けて、動いているバックグラウンドのタスクごとに `stopTask(taskId)` を呼ぶ |
| 発言の手前からの作り直し | `options.resume` に保存した `session_id`、`options.resumeSessionAt` に `resumeAt.sessionAt`、`options.resumeDropsTurn` に `resumeAt.dropsTurn` を渡して開く。`Query.initializationResult()` を待ち、失敗ならその文を返す。`session_id` は変わらない (同じ記録のファイルに枝分かれして追記される) |
| 発言の始まりの知らせ | `uuid` を付けて送った発言の `command_lifecycle` (`state` が `started`) を `prompt_started` にする |
| バックグラウンドのタスクだけを止める | 動いているバックグラウンドのタスク (最後に受けた `background_tasks_changed` の集合のうち、`ambient` が偽のもの) ごとに `stopTask(taskId)` を呼ぶ。`interrupt()` は呼ばない。番が終わったあとの会話で使うためである |
| 分岐 | `forkSession(元の session_id, { dir: 元の cwd })`。失敗したら `dir` を外して呼び直し、すべてのプロジェクトのフォルダから記録を探す。Claude Code は記録を、会話を始めた作業ディレクトリのフォルダに置く。作業場所を切り替えても、記録はそのフォルダに残るためである。呼び直しも失敗したら、その文で失敗を返す。元の会話の履歴が成立していなければ 409 にする。返った ID は成立済みとしてスレッドの会話の行に保存し、最初の指示から `resume` で送る |
| 質問への回答 | `canUseTool` の `AskUserQuestion` を `onQuestion` が返すまで保留し、`{ behavior: "allow", updatedInput: { questions, answers } }` を返す。`onQuestion` が断ったら、その文で `{ behavior: "deny" }` を返す |
| 許可の確認 | `AskUserQuestion` 以外の `canUseTool` は、許可の扱いに関係なく `onPermission` に回し、開発者に確かめる。`allowedTools` に入れたツールは、SDK が `canUseTool` を呼ばずに許可する |
| サブエージェントの要求 | `canUseTool` の `options.agentID` があれば、`onQuestion` と `onPermission` に渡す要求の `fromSubagent` を真にする。ランナーは、番が動いていないときのサブエージェントの要求を断る (本書「質問と許可の確認を受け付ける番」) |
| モデルの表示名と思考 | `init` を受けたら、開いている実行の `supportedModels()` で `init` のモデルの ID を表示名に直す (決まりは `features/status-line.md`「値の集め方」)。思考は、同じときに `resolveSettings({ cwd })` の有効な設定の `alwaysThinkingEnabled` から決める。どちらも失敗したら null にし、実行は止めない |
| effort | `options.hooks.Stop` にフックを 1 つ渡し、入力の `agent_id` が無ければ `effort.level` を `effort` の出力にする。フックは何も返さず、番の終わり方を変えない |
| 利用量の問い合わせ | `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })` を呼ぶ。関数が無いとき、例外のとき、10 秒で返らないときは失敗にする。`rate_limits_available` を `available` に、`rate_limits.five_hour` / `seven_day` の `utilization` と `resets_at` (ISO 8601 を Unix ミリ秒に直す) を写す |
| 候補の一覧 | 「候補の一覧の取り方」の表に従う |
| 一覧だけを取る呼び出し | `query` を、値を出さない入力の流れと、`cwd`、`permissionMode: "bypassPermissions"`、`allowDangerouslySkipPermissions: true` で開く。`params.harness` があれば、会話の実行と同じ `plugins` と `settings.enabledPlugins` も渡す (`features/harness.md`「実行に渡すもの」)。`supportedCommands()` を待ち、結果が返っても失敗しても `close()` する。指示を送らないので、AI の利用枠を使わず、会話の記録も作らない。30 秒で返らなければ `close()` して失敗にする。子プロセスは会話の実行と同じく `spawnClaudeCodeProcess` で起動し、PID を記録する (「ランナーの再起動」の後始末に入れるため)。PoC `agent-sdk-commands` |
| 1 回きりの呼び出し | `query` を `model: "haiku"` (`CompleteParams.model` の `small`)、`tools: []`、`settingSources: []`、`persistSession: false`、`maxTurns: 1`、`effort: "low"` と `title` を付けて呼び、最後の発言の文字を返す (FEASIBILITY.md「PoC 結果 > summary-ai-cost」)。題名の要約と定期レポートが使う |
| 1 回きりの呼び出しの中断 | `CompleteParams.signal` があれば SDK の `options.abortController` と結び付ける。期限は呼び出し元の設計に従う (`features/conversation.md`「会話の題名」、`features/work-monitor.md`「定期レポートの生成」) |

1 つの会話の実行 (`AgentSession`) は、最初の指示を送るときに開き、番が終わっても閉じない。会話を手放すときか、作業場所が変わったときに閉じる。作業場所が変わったときは、古い出力の消費を終えてから、保存した会話の識別子で現在の作業場所に開き直す。ランナーは会話ごとに操作を 1 列に並べて処理し、同じ会話の実行を 2 つ開かない。

ランナーは、配達と出力の記録の両方で worktree の共有排他を取る。共有排他の範囲は `features/worktree-terminal.md`「実装の配置」に従う。

- 配達: 作業場所を確かめる前に、worktree が消えた会話なら worktree を作り直す (`features/worktree-terminal.md`「消した worktree を作り直す」)。配達直前に、共有排他の中で作業場所を確かめ、検証で得た worktree の識別子を実行に使う。古い実行を閉じて出力の消費を待つ間は、共有排他を外す。待機後は作業場所と届く前の指示・画像を読み直し、終了中なら配達しない
- 出力の記録: worktree の片付けが共有排他を持っていて取れなければ、100 ms ごとに記録し直す。待つあいだは、その会話の出力を先へ読まない。完了を報告した AI は、片付けの最中も同じ番で出力を続けるためである (`features/implementation-flow.md`「完了」)
- 出力の読み取りの失敗: `stopped` (`error`) を記録して実行を閉じる。この記録にも失敗したときは、ログに残して実行を閉じ、ランナーは動かし続ける。1 つの会話の記録の失敗で、ほかの会話の AI まで止めないためである。その会話は `working` のまま残り、ランナーの次の起動で `stopped` (`restarted`) になる (「ランナーの再起動」)

#### Claude Code の実行でタイムラインを渡す

- 会話の新規起動・再開と候補の一覧取得で、実行と同じ `cwd` と設定元を `resolveSettings` に渡す。有効設定の `enabledPlugins` から `timeline@` に続くマーケットプレイス名を持つキーを集める
- 起動時の `settings.enabledPlugins` に、見つけた各キーと標準の `timeline@claude-timeline` を `false` で渡す。ハーネスを渡すときもその設定と合成する。端末の設定とプラグインのファイルは変更しない
- 設定を解決できないときは実行を開かず、既存の起動失敗の経路で理由を返す
- SDK の入力を空のまま開き、`mcpServerStatus()` を取る。タイムラインのプラグインの MCP サーバーが残っていれば、指示を送る前に閉じて起動失敗を返す
- 出どころが `plugin` で名前が `timeline` のサーバー、または名前が `plugin:timeline:timeline` のサーバーを確認する。無効の項目は除く。コマンドの名前は、プラグインを使わずに付けられるため、起動失敗の判定に使わない
- 判定が済むまで実行へ指示を流さない。設定の解決と状態の取得を合わせて 10 秒の期限を設ける。取得に失敗したか期限を過ぎたら実行を閉じ、従来の起動失敗の経路で知らせる
- 会話の実行には `features/provider.md`「プロバイダーごとのタイムラインの扱い」の `disallowedTools` を渡す。1 回きりの呼び出しはツールなしの設定で開く
- `AgentSession` は、主の AI のツール終了時に補足を返すための任意の窓口を受け持つ。ランナーが会話ごとの判定を渡し、Claude Code の `PostToolUse` はその判定で `additionalContext` を返す。フックの時点で分かるツール名・呼び出し ID と成否を判定にも渡す。フック内で会話への保存を待たない

| 外部の契約 | 確認元 |
| --- | --- |
| 起動前に設定元を合成し、実行に設定を渡す | [Claude Agent SDK TypeScript リファレンス](https://code.claude.com/docs/en/agent-sdk/typescript) の `resolveSettings` と `Options` |
| 端末用のプラグインを無効にした会話で、コマンドと MCP サーバーが初回入力前に消える | #98「タイムラインを Claude Code のプラグインに頼らず、アプリの機能として作れるかを調べる」の調査。Agent SDK 0.3.332 で確認 |
| ツール終了時の補足を次のモデル要求に届ける | [Claude Code Hooks リファレンス](https://code.claude.com/docs/en/hooks) の Add context for Claude |

#### 候補の一覧の取り方

ランナーは、`GET /conversations/:id/commands` に、待たずに応答する。一覧を取るのに時間がかかるときは裏で取り、応答の `loading` を真にする。画面のサーバーとランナーのあいだの応答待ちは 10 秒で、指示を送る前の会話では Claude Code を起動して一覧を取るので、それより長くかかることがあるためである。

ランナーは、会話と、その会話のプロジェクト・プロバイダーの組に対して一覧を覚える。待機中の呼び出しと直前の失敗も、同じ組で管理する。

表の上から順に、最初に当てはまる行を使う。

| 状況 | 応答 | ランナーが裏で行うこと |
| --- | --- | --- |
| その会話の実行が開いていて、`init` を受けている | 実行の `commands()` の一覧。`loading` は偽。`commands()` が失敗したら、この行を飛ばして次の行へ進む | 一覧を、その会話と、その組の一覧として覚える。ハーネスの版が替わったときは表の下の箇条に従う |
| その会話か同じ組の覚えた一覧がある | 覚えた一覧 (会話の一覧を先に使う)。`loading` は偽 | なし |
| 実行も覚えた一覧も無く、同じ組で直前の一覧取得が失敗していた | 500 `commands_failed` (`message` は「スキルの一覧を読み込めませんでした: <理由>」) | 失敗を忘れる。次の問い合わせで取り直す |
| 実行も覚えた一覧も無い | 空の一覧。`loading` は真 | 会話の `cwd` で、一覧だけを取る呼び出しを始める。同じ組からの問い合わせは、進行中の取得結果を共有する。取れたら、その会話と、その組の一覧として覚える。ハーネスの版が替わったときは表の下の箇条に従う |

- `init` を受ける前の実行では `commands()` を呼ばない。SDK の `supportedCommands()` は起動を待つので、応答待ちの 10 秒を超えることがあるためである
- 実行が `init` を受けたら、ランナーはその実行の `commands()` を呼び、結果をその会話と、その組の一覧として覚える。このとき、同じ組のほかの会話の一覧は消す。表の 1 行目で覚えるときも同じにする。ハーネスの版が替わる前に開いた実行の一覧は、次の箇条のとおり覚えない
- ハーネスの現在の版が替わったら、覚えた一覧をすべて消す (`features/harness.md`「実行に渡すもの」)。新しい版のスキルを補完に出すためである
  - 替わる前の版で開いた実行の一覧は、覚えない。その実行の会話には、表の 1 行目のとおり実行の一覧を返す。その会話の AI が使えるのは前の版のスキルだからである
  - 替わる前に始めた一覧だけを取る呼び出しの結果は、取れても失敗しても覚えずに捨てる。次の問い合わせで、新しい版で取り直す
- 覚えた一覧はランナーのメモリに置き、ランナーの再起動で消える。実行の無い会話には覚えた一覧を返し、取り直さない。スキルを足したプロジェクトの会話で実行が `init` を受けると、同じ組の会話でも新しい一覧を使う。ハーネスの版が替わる前に開いた実行の `init` では入らない
- 一覧には、Agent SDK が返すもの (プロジェクトとユーザーのスキル、プラグインのスキル、Claude Code の組み込みのコマンド) をすべて入れ、並べ替えない。内部用のコマンドを候補から外すことと、絞り方と並びは画面が決める (`features/conversation.md`「スキルの一覧」)
- 名前は Agent SDK のまま、先頭の `/` を含めない。画面のサーバーも足さずに渡す

#### アプリのツールの受け渡し

ランナーの各モジュールは、AI に渡すツールを `AppToolRegistry` に登録する。ツールの中身は `features/issue.md`「AI に渡すツール」が持つ。

```ts
type AppTool = {
  name: string; // Claude Code では mcp__sukuna__<name>。Codex の名前は features/provider.md「アプリのツール」に従う
  description: string;
  input: ZodRawShape;
  alwaysLoad: boolean;
  autoAllow?: boolean; // 真なら、実物は mcp__sukuna__<name> を options.allowedTools に入れ、許可の確認を出さずに使わせる
  handler(input: unknown, ctx: { conversationId: string; projectId: string; issueId: string | null }): Promise<{ text: string; isError: boolean }>;
};
```

Claude Code の実物は、会話ごとに `createSdkMcpServer({ name: "sukuna", tools })` で MCP サーバーを作り、`options.mcpServers` に渡す。
ツールの処理は、渡された会話と issue を使う。入力の最上位に余分なキーを付けた呼び出しは `z.strictObject` で断る (DESIGN.md「既知の制約」)。

計画ツールは、会話の種類を問わず登録する。各プロバイダーの実装はツールを渡し、実行と結果を同じ呼び出し ID で記録する。順序が逆でも、タイムラインは保存した両方から計画を求める。

#### 偽物 (`ScriptedAgent`)

テストと E2E は、台本どおりに `AgentOutput` を流す偽物を使う。

- ランナーは、環境変数 `SUKUNA_AGENT=fake` のときに偽物を使い、`SUKUNA_AGENT_SCRIPT` の台本のファイルを読む (「環境変数」)
- 台本は JSON で、`e2e/agent-scripts/` と各テストの近くに置く。形は `src/shared/agent-script.ts` の Zod のスキーマが正本である
- アプリのツールの呼び出しは、登録した処理を実際に通す。精査・設計・実装の報告で issue が移る流れを、結合のテストと E2E で確かめるためである
- 偽物は、実行を開いたときと、2 番目からの番 (指示で始める番と `after_background` の番) の始めに `init` を流す。Agent SDK が番ごとに `init` を流すのを写すためである (DESIGN.md「既知の制約」)
- 偽物は、受けた `OpenParams` を順に覚える。`OpenParams.harness` を受けたら、`init` の `plugins` にそのパスの行を入れる。行の `name` と `version` は、そのディレクトリの `.claude-plugin/plugin.json` から読む。台本の最上位の `plugin_load` が `"fail"` なら、`plugins` を空にし、`pluginErrors` にそのパスと「読み込みに失敗しました」の行を入れる (`features/harness.md`「使った版の記録」)

```json
{
  "rules": [
    {
      "match": "^/dev-spec",
      "after_background": [{ "text": "テストが終わりました。" }, { "end": "success" }],
      "steps": [
        { "text": "設計を始めます。" },
        { "tool": "Edit", "input": { "file_path": "src/a.ts" }, "result": "ok", "diff": { "path": "src/a.ts", "change": "edit", "hunks": [] } },
        { "shell": "git add -A && git commit -m 'design'" },
        { "ask": [{ "question": "どちらにしますか?", "header": "方針", "options": [{ "label": "A", "description": "" }], "multi_select": false }] },
        { "hold": true },
        { "background": "t1" },
        { "rate_limit": { "status": "rejected", "resetsAt": 1764000000 } },
        { "end": "success" }
      ]
    }
  ],
  "fallback": [{ "text": "了解しました。" }, { "end": "success" }],
  "completions": [{ "purpose": "title", "match": "", "text": "認証の修正" }],
  "commands": [{ "name": "dev-spec", "description": "設計ループ。..." }]
}
```

| 段 | 動き |
| --- | --- |
| `text` | `message_start`、`text_delta` を 1 件、`message_usage`、`assistant_text` の順に流す。`message_usage` の値は、段に `usage` (数) があればその値、無ければ文字数 ÷ 4 の切り上げとする |
| `tool` | `tool_use` と `tool_result` を流す。`diff` があれば結果に付ける。`images` (`{ "media_type", "data" }` の配列。`data` は base64) があれば、結果に画像として付ける。名前が `mcp__sukuna__` で始まるツールは、`AppToolRegistry` に登録した処理を実際に呼び、その戻り値を結果にする。台本の `result` は使わない |
| `shell` | 会話の `cwd` でコマンドを実際に実行し、`Bash` の `tool_use` と、標準出力と標準エラーをつないだ `tool_result` を流す。終了コードが 0 でなければ `is_error` を真にする |
| `ask` | `onQuestion` を呼び、回答が返るまで次へ進まない。断られたら、断りの文を覚えて次の段へ進む。実物のアダプタが、断りを AI に返して番を続けるのと同じである |
| `permission` | `onPermission` を呼び、答えが返るまで次へ進まない |
| `hold` | 停止の操作が来るまで次へ進まない。止まると `turn_end` (`error_during_execution`) を流す |
| `rate_limit` | `rate_limit` を流す。続けて `end` を書くと、その番が終わる |
| `end` | `turn_end` を流す。値は `subtype` に入る。API の失敗を表すときは `terminal_reason: "api_error"` を添える |
| `background` | 偽物の持つ集合にタスクを足し、`background_task` (`running: true`) と、集合の全体の `background_tasks` を流す。値はタスクの ID で、`{ "background": "t1", "ambient": true, "type": "monitor" }` のように `ambient` と `type` (`task_type`) を添えられる (無ければ偽と `local_bash`)。サブエージェントの `steps` の中の `background` の段は、そのサブエージェントのタスクを親 (`parentTaskId`) にする |
| `subagent` | サブエージェントの 1 回を流す。形は下の箇条書きにある |

ステータスラインの値 (`features/status-line.md`) を確かめるために、台本は次の項目も持てる。どれも省ける。

| 台本の項目 | 動き |
| --- | --- |
| 最上位の `session` (`{ "model": "claude-opus-5-5", "modelDisplayName": "Opus 5.5", "thinking": true, "fast": false }`) | `init` にこの値を載せる。無ければ `model` は `"fake"`、ほかは null と偽にする |
| `end` の段に添える `values` (例: `{ "end": "success", "values": { "apiDurationMs": 397000, "costUsd": 3.57, "contextTokens": 152000, "contextWindow": 1000000, "effort": "high" } }`) | `turn_end` の前に `context_usage` と `effort` を流し、`turn_end` の `apiDurationMs`・`costUsd`・`contextWindows` にこの値を入れる。無ければ `context_usage` と `effort` を流さず、`turn_end` の値は 0 と空にする。Codex の `costUsd` は台本の値にかかわらず null とする |
| `rate_limit` の段の `rateLimitType` と `utilization` | `rate_limit` の同じ項目に入れる |
| 最上位の `usage_windows` (`{ "available": true, "fiveHour": null, "sevenDay": { "percent": 78, "resetsAt": 1796540400000 } }` か `"fail"`) | `usageWindows()` の答えにする。`"fail"` なら失敗を返す。無ければ `available: false` を返す |

`subagent` の段は `{ "subagent": { "task": "a1", "description": "説明", "prompt": "依頼の文", "via": "Agent", "steps": [...], "end": { "status": "completed", "summary": "報告の文" } } }` の形にする。

- `via` が `Agent` なら、親の `tool_use` (名前 `Agent`、`input` に `description` と `prompt`) を流す。`SendMessage` なら、親の `tool_use` (名前 `SendMessage`、`input` に `to` と `message`) を流す。親の `tool_use` の `parentToolUseId` は、この段を流している文脈のもの (会話の AI なら `null`) にする
- 続けて `subagent_started` を流す。`toolUseId` は親の `tool_use` の ID、`taskId` は `task` の値にする
- `steps` の `text`・`tool`・`subagent` の段を、`parentToolUseId` をこのサブエージェントの起動の `tool_use` の ID にして流す。`via` が `SendMessage` の回では、同じ `task` の最初の回の `Agent` の `tool_use` の ID を使う。`steps` の中の `subagent` の段は、サブエージェントの中の起動になる
- `end` があれば、`subagent_ended` と、親の `tool_use` の `tool_result` (本文は `summary`) を流す。`end` が無ければ、そのサブエージェントは動作中のまま残り、テストは偽物の `finishSubagent(task, end)` で終わらせる
- `"background": true` を添えた段は、`background` の段と同じに、`task` の値を ID にして集合へ足し、終わりで外す。種類は `local_agent` にし、裏で動くサブエージェントの中の段なら、そのタスクを親にする。裏で動くサブエージェントで、タスクの数と会話の状態を本物と同じに動かすためである。`subagent_started` の `background` には、この値 (無ければ偽) を流す
- `end` に `"notify": false` を添えると、`subagent_ended` を流さず、起動の `tool_result` だけを流す。前景で終わりの知らせが来ない回を作るためである
- `end` の無い前景の段を流しているあいだに停止の操作が来たら、起動の `tool_result` を `is_error: true` で流してから番を終える
- `runId` は、段ごとに `<task>-<回の番号>` を流す

- 指示を受けるたびに、本文が `match` の正規表現に合う最初の規則の `steps` を流す。合う規則が無ければ `fallback` を流す
- テストは偽物の `progressBackground(taskId)` を呼んで、そのタスクの `task_activity` を流す。サブエージェントが進み具合の知らせを出したときの代わりで、時計を進めたテストで活動が戻ることを確かめるためである
- テストは偽物の `finishBackground(taskId)` を呼んで、バックグラウンドのタスクを終わらせる。偽物は、いま開いている実行の集合からタスクを外して `background_task` (`running: false`) と `background_tasks` を流す。続けて、そのタスクの `background` の段を流した規則の `after_background` の段を、指示を受けずに流す。SDK がタスクの終わりで始める番の代わりである。`after_background` が無い規則では、終わりの出力だけを流す
- 番が動いているあいだにタスクを終わらせたときは、`after_background` をその番の `turn_end` のあとに流す。その番を停止の操作で止めたときと、実行を閉じたときは流さない。SDK は番の途中に次の番を始めず、止めた会話と閉じた実行ではタスクの終わりで番を始めないためである
- 偽物の `stopBackgroundTasks` と停止は、集合にタスクがあれば、すべて外して `background_task` (`running: false`) と空の `background_tasks` を流す。`after_background` は流さない。止めたタスクの ID を覚え、テストから読める
- `after_background` には、`text`・`tool`・`shell` のどれかの段を入れる。ランナーは、指示を送っていない会話の番の始まりを `message_start`・`assistant_text`・`tool_use` で知る (本書「バックグラウンドのタスクの数」)。`end` だけの段では番の始まりが届かず、終わったタスクが 60 秒まで数に残る
- `after_background` の `ask` と `permission` の段は、`text`・`tool`・`shell` の段の後に置く。ランナーは、番の始まりを読むまで質問と許可の確認を待たせるので、前に無いと待ちが解けない (本書「質問と許可の確認を受け付ける番」)
- 停止の操作で `ask` か `permission` の段の保留が解けたときは、次の段へ進まずに `turn_end` (`error_during_execution`) を流す。ほかの段と同じく、停止は段の切れ目で見る
- 停止の操作を受けたときに、番の段を流し終えていて `end` の段が無かったときも、`turn_end` (`error_during_execution`) を流す。ランナーは止めた番の `turn_end` を待つので、流さないと止める操作が返らない
- `after_background` に `ask` か `permission` の段を置くテストは、前の番の `turn_end` が記録されてから `finishBackground` を呼ぶ。番が動いているあいだに終わらせると、`after_background` は前の番の `turn_end` の直後に流れる。そのため、ランナーが前の番の `turn_end` を読む前にコールバックが届き、前の番の質問として受け付けることがある
- 偽物は、番が動いているあいだに指示を受けたら、その指示に当たる規則の段を、いまの番の `end` の段の前に差し込んで同じ番で流す。差し込む段の `end` は流さない。いまの番に `end` の段が無ければ末尾に足す。SDK が始めた番の途中で届けた指示が、その番に入るのを写すためである (本書「番の始まりの番号」)。テストは、`after_background` の `shell` の段に登録した処理で番を止めておき、そのあいだに指示を送る
- 1 回きりの呼び出しには、`purpose` が同じで、`prompt` が `match` に合う最初の `completions` の `text` を返す。合うものが無ければ空の文字を返す。`text` の中身の形は、呼び出す機能が決める
- `commands` は、一覧だけを取る呼び出しと、開いた実行の `commands()` の両方が返す一覧である。無ければ空の一覧を返す。名前は実物と同じく先頭の `/` を含めない
- 時間を待つ段は持たない。作業中の状態は `hold` で作り、実時間を待たずにテストを進める
- `shell` は、偽物の AI に git の操作 (コミット、push、merge) やコマンドの実行をさせるためにある。E2E では `/bin/sh -c` で実行する。ユニットテストでは、テストが登録した処理が動く (「外界を使うテスト」)
- `fork` は新しい UUID を返し、元の会話の規則をそのまま使う。再開は同じ台本の続きを使う
- `uuid` を付けた指示を受けて番を始めるときは、段を流す前に、その `uuid` の `prompt_started` を流す。Codex では、指示の `uuid` とは別に番の ID を生成し、`turnId` に入れる
- `resumeAt` を受けて開いたときは、`init` の直後に空の `turn_end` (`success`) を流す。実物が作り直しの直後に出す空の `result` の代わりである
- 台本の最上位の `resume_drops_turn` が `"refuse"` なら、`resumeAt` を受けて開いた実行の `initialized()` は、`Resume rejected by --resume-drops-turn:` で始まる文で失敗を返す。このときは空の `turn_end` を流さない。SDK が作り直しを断ったときの扱いを確かめるためである
- 時計とタイマーは `Clock` の Port で受け、テストでは進められる偽物を渡す

#### `gh` の偽物

両方のプロセスは、`gh` の実行を共有の実行器 `GhRunner` で行う。各機能の GitHub の Port の実物 (`gh-cli.ts`) は、この実行器を使う。テストと E2E は、実行器を台本どおりに答える偽物に差し替え、本物の GitHub を呼ばない。

```ts
interface GhRunner {
  run(args: string[], opts: { cwd: string; stdin?: string; signal?: AbortSignal }): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}
```

```json
{
  "responses": [
    { "match": "^pr view ", "stdout": "{\"state\":\"OPEN\"}", "exit_code": 0 },
    { "match": "^pr review ", "stdout": "", "exit_code": 0 }
  ],
  "fallback": { "stdout": "", "stderr": "no response in script", "exit_code": 1 }
}
```

- 両方のプロセスは、`SUKUNA_GH` があると、そのファイルを台本として読む。形は `src/shared/gh-script.ts` の Zod のスキーマが正本である
- 引数を空白 1 つでつないだ文字列が `match` の正規表現に合う、最初の応答を返す。合うものが無ければ `fallback` を返す
- 偽物は受けた引数と `stdin` を順に覚え、テストが投稿の中身を確かめられるようにする
- 台本の中身 (どの `gh` の呼び出しに何を返すか) は、`gh` を呼ぶ機能が決める

#### 外界を使うテスト

ユニットテスト (`CI=1 vp test --run`) は、外界を偽物に差し替えて流す。外界とは、テストのプロセスの外で動くコマンドと擬似端末、OS のプロセスとシグナル、実時間の待ちである。一時ディレクトリのファイル、本物の SQLite、テストのプロセスの中で開くソケット・HTTP のサーバー・Worker は外界に数えず、そのまま使う。E2E は外界の実物を使う。

決定: 外界の実物を使ってよいのは、次の 3 つの場合だけにする
1. アダプタのテストで、本番のコードが外界を呼ぶ形のうち E2E が通らないものを、1 件ずつ確かめる
2. 確かめる振る舞いそのものがプロセスをまたぐ (2 つのプロセスの SQLite のロック、プロセスの再起動、開発用のコマンドの起動、シェルの中のプロセスをシグナルで止めること)
3. アプリが頼りにしている外界の振る舞いを、偽物では確かめられない (例: rg が .gitignore を読むこと)。確かめる項目を表に挙げたものに限る

理由: テストで確かめるのは、アプリが外界に何を頼み、返った結果をどう扱うかである。外界の挙動は外界自身が保証する。外界の実物は起動が遅く、実時間で待つテストは負荷で落ちる
採らなかった案: git だけを偽物にする (rg・端末・シェル・タイマーの実物が残り、同じ理由で遅く、落ちやすいままになる)

決定: 外界の実物を使うテストは、下の表の「実物で残すテスト」と「別のプロセスを使ってよいテスト」に挙げたものだけにする
理由: 表に無い起動を、子プロセスの起動の記録で機械的に見つけられるようにするため

外界ごとの扱いは次のとおりである。

| 外界 | ユニットテストでの扱い | 実物で残すテスト |
| --- | --- | --- |
| git | 下の「git の偽物」 | 「git の偽物」の「本物の git で確かめる呼び出し」の表 |
| Codex の app-server | Codex の実物は、プロセスの起動の口を受け取る。ユニットテストは、台本どおりに知らせと要求を流す偽物の JSON-RPC の相手を渡す (`features/provider.md`「テスト方針」) | なし。本物の Codex CLI はログインが要るので、テストから呼ばない。`@openai/codex` の版を上げるときは、手元の Codex CLI で `features/provider.md` の受け入れ基準をなぞって確かめる |
| 偽物の AI の台本の `shell` の段 (`/bin/sh -c`) | `ScriptedAgent` がコマンドの実行の口を受け取る。既定は `/bin/sh -c` で、E2E はこれを使う。ユニットテストは、コマンドの文字列ごとに処理を登録した口を渡し、登録の無いコマンドは失敗にする。`pwd` は作業ディレクトリを返す処理に、合図のファイルを待つループはテストが解く Promise を待つ処理に、git の操作は git の偽物を変える処理に替える。台本の形は変えない | `src/runner/modules/conversation/adapter/scripted-agent.test.ts` の 1 件 (shell の段がコマンドを実際に実行し、出力と終了コードを写す) |
| rg (ファイルの検索) | ファイルの API を通すテスト (`src/server/modules/workspace/adapter/http.test.ts`) は、検索の Port (`SearchPort` の `files` と `content`) の偽物を渡す。偽物は、テストが決めたパスの一覧と一致の行を返す | アプリが頼りにする rg の振る舞い 4 つを、`src/server/modules/workspace/adapter/http.test.ts` から `src/server/modules/workspace/adapter/rg.test.ts` へ移し、本物の rg で 1 件ずつ確かめる (決定の 3)。4 つは、.gitignore に書いたファイルを除くこと、`-e` で渡した `--pre` のような語を語として扱うこと、壊れた正規表現で rg のエラーの 1 行目を返すこと、`RIPGREP_CONFIG_PATH` の設定を読まないことである |
| 擬似端末 (`node-pty`) と、シェルの中のジョブを止める `ps` とシグナル | シェルの中のプロセスを止めることを確かめないターミナルのテスト (上限、オリジン、404、入力の大きさ、同じ場所の共有、`snapshot`、開き直し) は、`createPtySessions` の `spawn` に偽物の擬似端末を渡し、ジョブを止める処理 (`stopTerminalJobs`) にも偽物を渡す。偽物の擬似端末は入力を記録し、テストが出力と終了を流す。`terminal-jobs.ts` は変えない。このファイルは監視役のプロセスに文字列で読み込まれ、Node の組み込みだけを import できるためである | シェルの中のプロセスを止めることを確かめるテスト (worktree の削除や片付けでシェルとジョブが終わる、止められないときの結果) は、本物の擬似端末と `ps` を使う (決定の 2)。worktree のパスと環境でシェルが開き、`pwd` の出力が届くことも、本物の擬似端末で 1 件だけ確かめる。E2E は出力が出ることまでを見て、作業ディレクトリの値は見ないためである。これらのテストは `src/server/modules/workspace/adapter/terminal-process.test.ts` (新しく作る) に集め、`terminal.test.ts` には偽物の擬似端末のテストだけを残す。`src/server/modules/workspace/adapter/terminal-cleanup.test.ts` と `src/server/terminal-hmr.test.ts` も本物を使う |
| タイムラインの定期レポートと催促 | ランナーに偽物の時計とプロバイダーを渡す。報告の期限を進め、番の開始・ツール終了・停止の順を制御する | なし |
| テストのコードが起動するコマンド (`/bin/pwd`、`mkdir`) | Node の関数 (`realpathSync`、`mkdirSync`) に替える | なし |
| Mac に入った Anthy の辞書 (`anthy.dic`) | ユニットテストでは読まない。辞書を探す処理は環境変数と候補のパスの一覧を受け取り、テストは一時ディレクトリに置いたファイルを渡す。画面のテストは、Anthy を Port の偽物に差し替える (`features/prompt-ime.md`「テスト方針」) | なし (E2E が本物の辞書とビルドした WASM で、変換と学習を通す) |
| SQLite の書き込みのロック (別の接続が書き込み中で、書き込みが待たされるか `SQLITE_BUSY` で失敗する) | 書き込みの失敗の扱いを確かめるテストは、本物のロックで実時間を待たない。別のスレッドでロックを持たせることもしない。`src/test/sqlite-busy.ts` で、渡した接続の書き込みの文を `SQLITE_BUSY` の `SqliteError` で失敗させ、外したら元に戻す。失敗を投げた後に呼ばれる口で、呼び出しの期限などの次の出来事を偽物の時計で起こす。失敗するのは渡した接続だけで、その接続の `exec` は SQL を問わず失敗し、書き込む PRAGMA も失敗する (本物のロックでは `wal_checkpoint` は失敗せずに `busy=1` を返す)。データベースそのもの (一時ディレクトリの本物の SQLite) は、そのまま使う | 本物のロックを使ってよいのは、次の 2 つの形と、下の「別のプロセスを使ってよいテスト」の表に挙げたものに限る。1 つは、実時間を待たない形で、同じスレッドの別の接続で `BEGIN IMMEDIATE` を取り、待たされる接続の `busy_timeout` を 0 にしてすぐ失敗させる形で、`src/server/modules/workspace/adapter/project-routes.test.ts`、`src/server/modules/recap/adapter/http.test.ts`、`src/server/modules/stock/adapter/settle-send.test.ts` (本番のコードが `busy_timeout` を切り替えることを確かめる) がこれに当たる。もう 1 つは、短い実時間を待って、書き込みがロックを待っている最中であることそのものを確かめる `src/server/modules/stock/adapter/http.test.ts` の 1 か所 (待たされる接続の `busy_timeout` を 25 ms にし、待っている最中を 150 ms の実時間で確かめる) である |
| 別のプロセス | 上の決定の 2 に当たるテストだけが使う。SQLite の書き込みのロックを持ち続けるだけの相手は、別のプロセスではなく Worker (`node:worker_threads`) で作る (`src/server/modules/stock/adapter/http.test.ts` と同じ作り) | 下の一覧 |

別のプロセスを使ってよいテストは次のとおりである。どれも、プロセスをまたぐことが確かめる振る舞いの一部である。

| テストのファイル | 別のプロセスで作るもの |
| --- | --- |
| `src/shared/db/startup.test.ts`、`src/runner/backup-startup.integration.test.ts`、`src/shared/workspace/sqlite-worktree-activity.test.ts` | 2 つのプロセスが同じデータベースやファイルを同時に扱う場面 |
| `src/server/restart-update.test.ts`、`src/server/runtime-process.test.ts`、`src/server/runtime.test.ts`、`src/server/terminal-hmr.test.ts`、`src/runner/app.test.ts`、`src/runner/modules/conversation/adapter/child-processes.test.ts`、`src/runner/modules/conversation/adapter/ipc-socket.test.ts` | 起動・再起動・終了するプロセスと、そのソケット |
| `src/runner/dev.test.ts`、`src/server/dev-startup.test.ts` | 開発用のコマンド。`dev.test.ts` は、`vp run dev:runner` が動かす `node src/runner/dev.mjs` を `vp` を通さずに直接起動する (DESIGN.md「既知の制約」の `vp` の同時起動)。`dev-startup.test.ts` は `vp dev` を起動する。確かめる振る舞いが `vp dev` の起動そのものだからである |
| `src/server/modules/conversation/adapter/http.test.ts` の待ち行列の競合のテスト | 指示を届ける途中に割り込む、別の接続の編集。テストのプロセスは `curl` の同期の呼び出しで止まるので、編集を受けるサーバーは別のプロセスに置く。サーバーはテストのファイルで 1 つだけ起動し、データベースのパスと HOME のディレクトリを要求ごとに渡す。テストのケースごとにサーバーを起動し直さない。要求を送る `curl` も、この表の起動に含める |
| `scripts/mutation-changed.test.ts` | 確かめる対象のシェルのスクリプト。スクリプトが呼ぶ `git` は、`git diff` の見本を出す偽の実行ファイルを `PATH` の先頭に置いて差し替える |

- ユニットテストが外界の実物を使っていないかは、子プロセスの起動を記録する仕組みを付けてテスト全体を流して確かめる。たとえば、`node:child_process` の起動の関数を包み、テストのファイルの名前と起動したコマンドを書き出す。この表と各節の「実物で残すテスト」に無い起動が出たら、偽物に替えるか、表に足す
- 上の表のテストが別のプロセスとして起動した画面のサーバーやランナーは、その中でさらにコマンドを起動する (ビルドの ID の `git rev-parse`、`tailscale`、`ps`、偽物の AI の `shell` の段)。これらは、そのプロセスを起動したテストのファイルの起動として数える
- 擬似端末は `node:child_process` を通らないので、子プロセスの起動の記録には出ない。`terminal.test.ts` では、`createPtySessions` を呼ぶすべての箇所が `spawn` に偽物を渡し、`node-pty` の値を import しない (`import type` はよい)
- 本番のコードに外界の呼び出しを足したら、E2E が通るかを見る。通らなければ、実物で残すテストを 1 件足す

#### git の偽物

git は、外界の中でテストが最も多く起動するもの (1 回の実行で約 13,700 回) で、テスト全体の時間の大半を占める。決まりは「外界を使うテスト」のとおりで、この節は git の偽物の形を決める。

決定: 確かめる層ごとに、Port の偽物と実行器の偽物の 2 つを使い分ける
理由: ルートや結合のテストは、ブランチや worktree の状態の移り変わりを確かめたい。アダプタのテストは、git の引数と出力の文字列を確かめたい
採らなかった案: テストのリポジトリを使い回して起動の回数を減らす (テストどうしが状態を共有し、順序で結果が変わる)。結合のテストも git の実行器の層で差し替える (git の出力の文字列で状態を真似ることになり、テストが壊れやすい)

偽物は、テストが確かめる層に合わせて 2 つ使う。

| 確かめる層 | 差し替えるもの | 偽物 |
| --- | --- | --- |
| ルート・ユースケース・結合のテスト | `domain` の git の Port (`WorktreeGitPort`、`PrGitPort`、`ProjectGit`、画面のサーバーの `DesignDependencies` の `git`、`LifecycleDependencies` の `git`、`DesignGit`、`DesignWorkspaceGit`、`ImplementationGit`) | Port の偽物 (`src/test/fake-git.ts`)。状態をメモリに持つ |
| アダプタのテスト (git の引数の組み立てと出力の読み取り) | git の実行器 `GitRunner` | 実行器の偽物 (`src/test/scripted-git.ts`)。git の出力の文字列を台本で返す |

**Port の偽物**: 1 つのテストの中で、画面のサーバーとランナーの Port の偽物は 1 つの状態を共有する。片方が作った worktree やコミットを、もう片方が読むためである。 例外はハーネスの取得の Port (`src/runner/modules/settings/domain/harness-git.ts`) で、偽物をテストの中で作り、この状態を使わない。プロジェクトの worktree やブランチと関わらないためである (`features/harness.md`「テスト方針」)

- 状態に持つもの: リポジトリのパスごとの既定ブランチ、ブランチとその先頭のコミット、コミット (親、メッセージ、時刻、変えたファイルとその中身)、worktree (パス、ブランチか detached、未コミットのファイル、未 push のコミット)、リモートのブランチ、リモートがあるか
- worktree は上流のブランチを持たない。閉じる前の確認は、上流の無い状態として答える。上流があるときの未 push の数え方 (`rev-list --count @{u}..HEAD`) は、本物の git で確かめる (下の「本物の git で確かめる呼び出し」の表の、画面のサーバーの `git-cli.ts` の行)
- worktree を作ると、偽物はそのパスにディレクトリを作る。消すと、そのディレクトリを消す。ターミナルとファイルの API は、本物のディレクトリを読むためである
- 状態から決まらない結果は、テストが台本で渡す。例: merge したときに衝突するか、衝突した中身、push と fetch の失敗、`ls-remote` の答え、直接の反映の失敗
- テストは、Port のメソッドごとに、呼ばれる前と後に動く処理を登録できる。Port の呼び出しのあいだに worktree が動かされたり消されたりする競合を、この処理で作る
- 偽物は、受けた呼び出しを順に覚える。テストは、アプリが何を頼んだかをこの記録で確かめる
- 台本に無い呼び出しを受けたら、偽物は例外を投げてテストを落とす。黙って成功を返すと、頼んでいない操作に気づけないためである

**実行器の偽物**: アダプタのテストは、git の出力の文字列を台本で渡し、アダプタが組み立てた引数と、出力を読んだ結果を確かめる。git の出力の見本は、本物の git が出す形をそのまま書く。

- 台本の応答は、引数の正規表現と出力の組である。合う応答を上から順に 1 回ずつ使う。同じ引数の 2 回目に別の出力を返すためである (例: worktree の一覧を 2 回読み、あいだで worktree が動いた場合)
- 応答には、返す前と後に動く処理を添えられる。アダプタの中の git の呼び出しのあいだで worktree を差し替える競合を、この処理で作る
- 台本に合う応答が無ければ、例外を投げてテストを落とす
- 受けた引数・作業ディレクトリ・標準入力を順に覚える

決定: 実行器の偽物は `ScriptedGh` を使わずに作る
理由: `ScriptedGh` は合った応答を何度でも返し、合わなければ `fallback` を返す。順番に違う出力を返す場面と、台本に無い呼び出しで落とす決まりを表せない。`ScriptedGh` は E2E と共有する `gh` の台本の形に縛られている

**git を直接起動している処理と、`GitRunner` を直接受け取る部品**: 次のとおりに扱う。本番のコードの変更は、差し替えの口と、git の操作を Port のメソッドへ移すことに限る。

| 処理 | 扱い |
| --- | --- |
| ファイルの検索が、シンボリックリンクを探す `ls-files` と `check-ignore` (`src/server/modules/workspace/adapter/rg.ts`) | `GitRunner` を受け取る。既定は本物 |
| 設計の直接の反映 (`src/runner/modules/workspace/adapter/local-design-update.ts` の `updateLocalDesign` と `startRefUpdate`) | 口を足さない。`startRefUpdate` は `update-ref --stdin` を起動し、標準入力でやりとりを続けるので、実行器の偽物で表せない。ユニットテストは `DesignGit` の Port の偽物で通る。成功の経路は E2E (`e2e/design-review.spec.ts`) が通す。失敗の経路は「本物の git で確かめる呼び出し」に入れる |
| 実装の worktree の片付け (`src/runner/modules/workspace/adapter/owned-cleanup.ts`) | git の操作を `ImplementationGit` のメソッドに移す。片付ける worktree は、結合のテストでは `ImplementationGit` の偽物が作るためである |
| worktree の削除の記録 (`src/server/modules/workspace/adapter/worktree-removal-storage.ts`) | `rev-parse --git-common-dir` を `WorktreeGitPort` のメソッドに移す。理由は上と同じである |
| 組み立ての部品 (`src/server/modules/workspace/adapter/project-dependencies.ts`、`src/runner/modules/flow/adapter/impl-flow.ts`、`src/runner/modules/flow/adapter/stage-flow.ts`) | `GitRunner` の代わりに Port を受け取れるようにする。既定は本物の Port |

画面のサーバーとランナーの組み立て (`createApp` とランナーの `startRunnerApp`、各 `*-dependencies.ts`) も、git の Port を外から受け取れるようにする。既定は本物である。

**本物の git で確かめる呼び出し**: 本番のコードが呼び、E2E が通らない git の呼び出しは、その呼び出しを持つアダプタのテストに、本物の git で 1 件ずつ残す。git の版が変わって引数や出力の形が変わったことに気づくためである。E2E が通る呼び出しは、E2E が本物の git で確かめるので、ユニットテストに残さない。

- E2E が通るかは、git を記録するラッパーを、`e2e/start-server.sh` が起動する画面のサーバーとランナーの `PATH` の先頭にだけ置いて `vp run e2e` を流し、記録に出たサブコマンドと引数の形で決める。E2E のテスト自身が前提を作るために起動する git は記録しない。本番のコードの git の呼び出しのうち、記録に出ないものが対象である
- E2E が成功の経路だけを通る処理の失敗の経路は、記録では決めずに、表に手で入れる。呼び出しは記録に出るが、失敗の扱いは E2E で確かめられないためである (例: 直接の反映の失敗)
- ハーネスの手動更新では、再取得の `config --get remote.origin.url` と `fetch --prune origin` を E2E で通す。呼び出しの記録で確認し、通常の再取得をアダプタで重ねて検査しない。取得元の URL の書き換えと取得失敗の扱いは下表に従う
- 同じ関数の本物のテスト 1 件で一緒に通る呼び出しは、まとめて 1 件にしてよい (例: `isolatedMergeTree` の `init --bare` と `merge-tree`)
- ビルドの ID を取る `vite.config.ts` の `git rev-parse` は、テストの設定を読むたびに起動する。テストのコードではないので対象の外とする

表の最後の 5 行は、E2E が通る呼び出しのうち、アプリが頼りにする git の振る舞いを確かめるもの (「外界を使うテスト」の決定の 3) である。

| アダプタ | 呼び出し | テストのファイル |
| --- | --- | --- |
| `src/server/modules/workspace/adapter/git-cli.ts` | `fetch`、`worktree prune`、会話を閉じる前の確認の `rev-list --count @{u}..HEAD` と `remote` (同じ関数が呼ぶ `status --untracked-files=all`、`rev-parse --verify --quiet`、`rev-list --count HEAD --not --remotes` も一緒に通る)、PR の手元の差分の `diff <既定ブランチ>...<HEAD>`、プロジェクトのブランチの有無を確かめる `rev-parse --verify --quiet <参照>^{commit}` | `src/server/modules/workspace/adapter/git-cli.test.ts` |
| `src/server/modules/workspace/adapter/git-cli.ts` | 未 push の数え方 (`features/worktree-terminal.md`「消す」の 1〜4) の `cherry` と `merge-tree --write-tree`。merge は利用者の merge driver・属性・`merge.default` の設定を使わない | `src/server/modules/workspace/adapter/git-cli.test.ts` |
| `src/server/modules/workspace/adapter/git-cli.ts` | ブランチを消す `update-ref -d <参照> <先端>` と `config --remove-section branch.<名前>` (`features/worktree-terminal.md`「ブランチを消す」)。ランナーの片付けも、この口でブランチを消す | `src/server/modules/workspace/adapter/git-cli.test.ts` |
| `src/server/modules/workspace/adapter/git-cli.ts` | 消した worktree を作り直すときに、リモートに同じ名前のブランチがあるかを読む `for-each-ref --count=1 refs/remotes/*/<名前>` (`features/worktree-terminal.md`「消した worktree を作り直す」) | `src/server/modules/workspace/adapter/git-cli.test.ts` |
| `src/server/modules/workspace/adapter/git-cli.ts` | 設計のブランチの先端を残す `update-ref refs/sukuna/design/<issue の id> <headCommit>`。ランナーの片付けも、この口で参照を作る | `src/server/modules/workspace/adapter/git-cli.test.ts` |
| `src/server/modules/workspace/adapter/rg.ts` | `check-ignore --no-index` | `src/server/modules/workspace/adapter/rg.test.ts` |
| `src/server/modules/workspace/adapter/git-cli.ts` | 入力欄の `@` の候補のディレクトリの API が、作業ディレクトリの中で .gitignore で除く名前を判定する `check-ignore -z --stdin` | `src/server/modules/workspace/adapter/directory-routes.test.ts` |
| `src/runner/modules/workspace/adapter/git-cli.ts` | `init --bare` と `merge-tree`、`commit-tree`、`fetch`、`ls-remote`、`push` (2 か所)、`remote get-url --push --all`、`update-ref -d`、`diff-tree`、`ls-tree`、`cat-file`、`.worktreeinclude` の複製の `ls-files --others --ignored --exclude-from` と `check-ignore --quiet`、実装の worktree を元の場所へ戻す `worktree move`、許可した差分の照合 (`sameChange`) の、オブジェクトを一時の置き場に書く `merge-tree`、実装のブランチの先頭を守る (`protectTip`) `symbolic-ref --quiet refs/heads/<ブランチ>` と `rev-parse --path-format=absolute --git-path <参照>` | `src/runner/modules/workspace/adapter/git-cli.test.ts` |
| `src/runner/modules/workspace/adapter/git-cli.ts` | 実装の worktree の名前を決めるときに、GitHub に同じ名前のブランチがあるかを問い合わせる `ls-remote -- origin refs/heads/<名前>` (`features/implementation-flow.md`「worktree を作る」)。手元の追跡ブランチが残っていても、GitHub に無ければ無いと読む。打ち切りの指定を渡す | `src/runner/modules/workspace/adapter/git-cli.test.ts` |
| `src/runner/modules/settings/adapter/harness-git.ts` | 取得元の読み取りは `url.<base>.insteadOf` の書き換えを受けない。取得できない取得元で `clone --mirror` が失敗し、出力の 1 行目を理由として返す | `src/runner/modules/settings/adapter/harness-git.test.ts` |
| `src/runner/modules/workspace/adapter/local-design-update.ts` | 直接の反映の失敗: 未コミットの変更で `read-tree` が失敗する | `src/runner/modules/workspace/adapter/git-cli.test.ts` |
| `src/runner/modules/workspace/adapter/local-design-update.ts` | 直接の反映の失敗: 途中で既定ブランチを開く worktree が切り替わる | `src/runner/modules/workspace/adapter/git-cli.test.ts` |
| `src/runner/modules/workspace/adapter/git-cli.ts` | 承認のあいだ設計のブランチの先頭を守る処理 (`protectHead`) の失敗: 先頭が承認した版から進んでいれば断る | `src/runner/modules/workspace/adapter/git-cli.test.ts` |
| `src/runner/modules/workspace/adapter/local-design-update.ts` | 直接の反映のあいだ、既定ブランチの作業場所の HEAD とインデックスのロックで、別ブランチへの切り替えを止める | `src/runner/modules/workspace/adapter/git-cli.test.ts` |
| `src/runner/modules/workspace/adapter/local-design-update.ts` | 手元の既定ブランチへの反映は、`rebase.updateRefs` の設定にかかわらず、ほかのブランチの参照を動かさない | `src/runner/modules/workspace/adapter/git-cli.test.ts` |
| `src/runner/modules/workspace/adapter/git-cli.ts` | 承認した版の合成 (`merge-tree`) は、利用者の merge driver・`merge=union` の属性・`merge.default` の設定を使わず、同じ行の変更を衝突にする | `src/runner/modules/workspace/adapter/git-cli.test.ts` |
| `src/runner/modules/workspace/adapter/git-cli.ts` | 承認した版の先頭が merge のコミットのとき、merge の途中で足した変更を、早送り・既定ブランチとの合成・作り直しのどの経路でも既定ブランチへ入れる | `src/runner/modules/workspace/adapter/git-cli.test.ts` |
| `src/runner/modules/workspace/adapter/owned-cleanup.ts` | 実装の worktree の片付けで隔離先へ動かした worktree は、git の登録が元のパスを指したままなので、`worktree list` に出ず、`worktree move` の対象にならない | `src/runner/modules/workspace/adapter/git-cli.test.ts` |

- この 5 つのテストのファイルは、本物のリポジトリを一時ディレクトリに作る。リポジトリを用意する `init`・`add`・`commit` などの起動も、このファイルの中だけにある
- `commit-tree` の本物のテストは、AI が既定ブランチを merge し、merge の途中で設計書を変えた設計 (先頭が merge のコミット) を、衝突を解いたあとの作り直しで反映する。既定ブランチに両方の変更が入り、先頭のコミットの親が 1 つであることを確かめる (`features/design-review.md`「テスト方針」の衝突を解いて反映の行)

**git を使っていたテストの手段**: テストのコードが git を起動して状態を作ったり確かめたりしていた箇所は、次の手段に替える。

- 前提の状態 (未コミットのファイル、未 push のコミット、既定ブランチに先に入ったコミット) は、Port の偽物の状態として作る
- git の呼び出しの前後に割り込む競合のテストは、割り込む場所で分ける。アダプタの中の git の呼び出しのあいだに割り込むものは、実行器の偽物の前後の処理でアダプタのテストに移す。Port の呼び出しのあいだに割り込むものは、Port の偽物の前後の処理で結合のテストに残す
- 「リポジトリにファイルが増えない」のような確かめは、`git status --porcelain` の代わりに、プロジェクトのディレクトリのファイルの一覧を前後で比べる
- rg が `.gitignore` を読むには、ディレクトリに `.git` があればよい。`git init` の代わりに `.git` のディレクトリを作る
- `scripts/mutation-changed.test.ts` は、`git diff` の見本を出す偽の `git` の実行ファイルを `PATH` の先頭に置いて、`scripts/mutation-changed.sh` を流す

### ランナーの再起動

規則は DESIGN.md「横断規約 > ランナーの再起動」参照。ランナーは起動時に次を行う。

**残った子プロセスを止める**: ランナーは、Claude Code の子プロセスを SDK の `spawnClaudeCodeProcess` で起動し、PID を状態のディレクトリの `runner/children` に 1 行ずつ書く。Codex の app-server のプロセスの PID も同じファイルに書く (`features/provider.md`「Codex の実行」)。起動時はこのファイルの PID のうち、生きていてコマンドが Claude Code か Codex の app-server のものに SIGTERM を送る。5 秒たっても残るものには SIGKILL を送り、ファイルを空にする。`spawnClaudeCodeProcess` で PID を取れないときは、`ps` の一覧から、引数に保存済みの `session_id` を含む Claude Code のプロセスを探して止める。

子プロセスの PID は `spawnClaudeCodeProcess` の戻り値から取得する。この方法で止めた会話も、保存した識別子で再開する (PoC `runner-child-cleanup`)。

**会話の状態を直す**: 子プロセスを止めたあと、会話ごとに次のように扱う。会話の種類で扱いを分けない。

| 再起動の前の状態 | 扱い |
| --- | --- |
| `working` / `waiting_answer` / `waiting_permission` | `stopped` (`restarted`、`previous_run_state` に前の状態) を書き、指示が届くまで動かさない |
| `idle` で、`background_tasks` が 1 以上 | 同上。`previous_run_state` は `idle` になる |
| `usage_limited` | `resets_at` の 1 分後にタイマーを張り直す。閉じた会話と、そのスレッドには張らない |
| `idle` で `background_tasks` が 0 / `stopped` / `failed` | 何もしない |

- `stopped` (`restarted`) には、再起動の前の `background_tasks` を `background_tasks` に入れる。0 なら省く。書いたあと、すべての会話の `background_tasks` を 0 に、`background_wait` を null にする。子プロセスを止めると、バックグラウンドのタスクも終わっているためである
- 最後の `stopped` が `background_tasks` を持つ会話では、続きの指示と再開の文の後ろに次の文を足す。`background_tasks` を持つのは、再起動の `stopped` と、本書「バックグラウンドのタスクの数」がタスクも止まるとした `stopped` である。AI がもう届かない結果を待ち続けないためである。開発者が自分で書いた指示には足さない

  ```text
  裏で動かしていた作業 (サブエージェント、Monitor、バックグラウンドのコマンド) も止まり、その結果は届きません。必要なら起動し直してください。
  ```

- 自動フローの会話 (`triage`、`design`、`impl`) の続きの指示は、`flow` が送る。`flow` は `stopped` の記録の `previous_run_state` で、前に何をしていたかを知る (`features/issue-flow.md`「ランナーの再起動のあと」)
- 開発者が始めた会話 (`chat`、`thread`) の扱いは `features/conversation.md`「停止・割り込み・再開」に従う
- 再起動と停止で、保留していた質問の待ちは消える。待ちの消えた質問に回答が届いたら、ランナーは回答を指示の文にして送る。受付時に `answer` (`as_message: true`) を記録する。その場で届けるときは `user_message` (`origin: "answer_text"`) も書く。預かったときは、ほかの指示と同じく配達時に `user_message` を書く
- 指示の文は、質問ごとに「Q: <質問の文>」と「A: <回答>」を並べ、質問の間に空行を入れる。秘密の回答の伏せ字は `features/provider.md`「質問と許可の確認」に従う
- 待ちの消えた許可の確認に答えると、409 を返す。`message` は「AI を動かすプロセスが再起動したため、この確認は無効になりました。指示を送って続けてください。」とする
- 再開は、保存した `session_id` と `cwd` で `open` し、「再開」の文を送る (「再開と利用枠の戻り」)
- 届く前の指示は、再起動では消さない。止まった会話の分は、開発者が届けるまで残す

### 送った発言の取り消し

`features/conversation.md`「送った発言の取り消し」の、ランナーでの作りを決める。作りは PoC `agent-sdk-retract` (FEASIBILITY.md「PoC 結果」) で確かめた。

- 発言を届けるとき、取り消せる発言 (同書の表の条件に当たるもの) には、ランナーが UUID を作って `AgentSession.send` の `uuid` に渡す。SDK はこの UUID を会話の記録の発言の uuid にそのまま使う。`user_message` の `retract` に次を書く
  - `sdk_uuid`: 渡した UUID
  - `resume_at`: 作り直しの位置。最新の `provider_changed` より後で対象の発言より前の記録から、最後の主の会話の記録を探す。対象は `parent_tool_use_id` を持たない `assistant_text`・`tool_use`・`tool_result` である。その元の uuid (`sdk_uuid` の `:text:0` などを付ける前の値) を使う。`turn_end`、サブエージェントの記録、`subagent_started`・`subagent_ended` の uuid は、SDK の会話の鎖に無いので使わない。記録から求めるので、ランナーを再起動しても変わらない
  - `turn_id`: Codex の会話で、発言の始まりの知らせ (`prompt_started`) が持つ番の ID。届いたときに書き足す。Claude Code の会話では書かない
  - `first`: 届ける前の `session_id` が空だったか (現在のセッションの最初の発言か)
  - `before`: 届ける前の `run_state`・`stop_reason`・`resets_at`
- 次の発言は取り消せない種類に入れ、`retract` を書かない
  - SDK が始めた番の途中に届けた発言 (本書「番の始まりの番号」)
  - `first` が偽で `resume_at` を求められない発言
  - 届けたときに、動いているバックグラウンドのタスクがある会話への発言。作り直しで実行を閉じると、SDK がタスクを止めるためである
  - `client_id` を持たない発言。取り消しの操作は `client_id` で発言を指すので、取り消せない

取り消しの操作を受けたら、ランナーは会話の操作の列の中で、次の順に行う。

1. 判定: `seq` があれば、`client_id` と `seq` が一致する発言を選ぶ。番号が無ければ、その送信 ID の最新の発言を選ぶ。対象の発言が無いか取り消し済みなら 404 にする。対象に `retract` があり、最新の `provider_changed` より後にあることを確かめる。受付から 5 秒以内で、以後に AI の最初の記録 (`assistant_text`・`tool_use`・`question`・`permission_request`) が無ければ進む。条件を満たさなければ 409 にする
2. 中断: その発言の始まりの知らせ (`AgentOutput` の `prompt_started`) が届くのを待ってから、`interrupt()` を呼び、番の出力が終わるのを待つ。知らせの前に中断を呼んでも、SDK は番を止めないためである。中断のあいだの出力は、ふだんどおり記録する。ただし、AI の最初の記録が無いまま届いた `turn_end` は記録しない。取り消した番の料金と経過は数えない
3. 判定し直し: 中断を待つあいだに 1 の記録を保存していたら、取り消さない。そのあとの `turn_end` と `stopped` は、止める操作と同じに記録し、会話を `stopped` (`user`) にする。409 (「AI が応答を始めたので、取り消せません。AI を止めました」) にする
4. 作り直し: 実行を閉じる。`first` が偽なら、`resumeAt` に `{ sessionAt: resume_at, dropsTurn: sdk_uuid }` (Codex の会話では `turnId: turn_id` も) を渡して開き直し、`initializationResult()` を待って作り直しが通ったかを確かめる。`first` が真なら、`session_id` を空にし、次の発言で新しい会話として開く
5. 作り直しが断られたら (`Resume rejected by --resume-drops-turn:` か `No message found with message.uuid of:` で始まる失敗。Codex の会話では作り直しの失敗のすべて)、`resume` だけで開き直し、会話を `stopped` (`user`) にして `stopped` を書き、409 にする
6. 記録: `retracted` を書き、`run_state`・`stop_reason`・`resets_at` を `before` に戻す。`before` が利用枠切れで、戻る時刻が先なら、利用枠の戻りのタイマーを付け直す。`first` が真でプロバイダーの変更を記録していない場合は、最初の指示から付けた題名を空に戻す (次に届いた発言から付け直す)
7. 書きかけへの戻し: 取り消した発言の文と画像を書きかけに戻す。戻し方は、預けた指示を取り消したときと同じにする (`features/conversation.md`「指示を届ける規則」)

2 で番を中断したら、7 まで途中で抜けない。中断した番の `turn_end` は記録しないので、途中で抜けると会話が `working` のまま、動く番の無い状態で残るためである。

- 中断のあとに取り消しの要求の呼び出し側が切れても (IPC の期限切れや要求の中断)、取り消しは最後まで行う。戻した書きかけは配信で画面に届く
- 4 から 7 のあいだで失敗したら (実行を開けないなど)、5 と同じに会話を `stopped` (`user`) にして `stopped` を書き、操作の失敗を返す

- 作り直しは、次の発言を届けるまで SDK の記録に残らない。そのため、最後の `retracted` が存在し、`provider_changed` があればそれより後にあり、さらにそれ以降に届けた `user_message` が無いあいだは、実行を開くたびに (ランナーの再起動や手放したあとも) 同じ `resumeAt` を渡す
- 作り直した直後に SDK が出す、空の `result` (`success`) は番の終わりとして扱わず、記録しない。扱うと、6 で戻した `run_state` が崩れる
- `retracted` を書いた `client_id` に、同じ `client_id` の送信が届いたら、初回の結果を返さずに 409 にする (`features/conversation.md`「POST /api/conversations/:id/messages」)
- 取り消したあいだに預けられた指示 (ほかのタブからの送信) は届けずに残す。番が `stopped` で終わったときと同じに、開発者が届ける (本書「届く前の指示と番の終わり」)
- `retracted` が指す `user_message` は、記録を読むすべての処理で無いものとして扱う。画面の表示、最初の指示と題名 (`features/conversation.md`「会話の題名」)、会話を開いたときの位置 (`features/recap.md`)、番の始まりの番号 (本書「番の始まりの番号」)、一覧のセクション分け (`features/inbox.md`) が当たる
- 題名の要約は、題名を書く前に、その `user_message` に `retracted` が書かれていないかを確かめる。書かれていれば題名を書かない。次に届いた発言が、新しい最初の指示になる
- 中断した番の `turn_end` を書かないので、会話の料金と経過時間は取り消す前の値のままである。SDK の累計 (`total_cost_usd`) が取り消した番の分を含めば、次の番の終わりの値に含まれる
- 一覧の行と通知は、戻した `run_state` から計算し直す。取り消した発言で一覧が作業中に移っていれば、元のセクションに戻る

### 再開と利用枠の戻り

- 再開の操作は、`resumed` を書き、アプリが決めた文「中断したところから続けてください。」だけを `user_message` (`origin: "resume"`) として送る。最後の `stopped` が `background_tasks` を持つときは、本書「ランナーの再起動」の文を後ろに足す。利用枠の戻りの自動の再開でも同じである。届く前の指示は残し、再開した番が正常に終わってから届ける
- `usage_limited` の会話は、`resets_at` の 1 分後にタイマーで再開する (`resumed` の `by: "usage_limit"`)。その時刻が過ぎていたら、起動の直後に再開する
- 自動フローの会話 (`triage`、`design`、`impl`) は、再開の前に、再開してよいかを `flow` に問う。一時停止のときと、その段階を自動で処理する段階から外しているときは、`flow` が断り、再開しない。解除か段階を戻したあとの評価が再開を呼ぶ (`features/issue-flow.md`「AI が止まったとき」)
- `resets_at` が無いときは、15 分ごとに再開を試みる。再開して再び利用枠切れになったら、新しい `resets_at` でタイマーを張り直す
- 開発者の再開を受け付けた番が開き直しの前に利用枠切れになった場合も、その停止にタイマーを張る。期限に達したら、同じ停止の会話が開いていることを確かめてから再開する
- 枠が戻っても閉じたままなら、再開の受付から 15 秒まで開き直しを待つ。15 秒は、IPC の応答待ち 10 秒と SQLite の更新待ち 5 秒を合わせた時間である
- ストックで受け付けた指示は、受付から 30 秒まで開き直しを待つ。IPC の応答待ち 10 秒とストック送信結果の照合待ち 20 秒を合わせた時間である
- `credits_required` で止まった会話は、自動では再開しない
- 自動で再開したときは、`notice` を出さない。作業中の表示に戻ることで分かるためである (`features/notices.md`「出さない知らせ」)
- 実行を手放す操作 (`release`) は、その会話の利用枠の戻りを待つタイマーも外す。閉じる・削除する操作で予約を使う場合は、予約中だけタイマーを止める。閉鎖や削除が確定せず、会話も親も開いたままなら、解除後に同じ予定時刻から待ち直す。期限を過ぎていれば解除後に試す (`features/conversation-lifecycle.md`)
- ランナーは書き込みトランザクションで同じトークンの予約を削除する。削除に失敗したら、同じトランザクションで期限を確認する。予約が有効な場合やロックを取れない場合は削除を再試行する。削除か期限切れを確かめるまで、会話の直列処理とタイマーの一時停止を保つ
- 閉鎖を確定したとき、画面のサーバーは利用枠切れの会話とスレッドの最後の記録番号を保存する。ランナーは、番号が一致する間は予約の解除や再起動で古いタイマーを張り直さない

### マイグレーション

- Drizzle Kit で SQL を生成し、`src/shared/db/migrations/` に置く。テーブルの定義は `src/shared/db/schema.ts` に置く
- 両方のプロセスは、起動時にデータベースを開き、`PRAGMA journal_mode = WAL`、`PRAGMA busy_timeout = 5000`、`PRAGMA foreign_keys = ON` を設定する
- 当てるあいだだけ、状態のディレクトリの `db.lock` の排他のロックを取る。当て終えたらすぐに外し、動いているあいだはロックを持たない (DESIGN.md「データスキーマ」)
- ロックの取り方と、取れないときに起動を失敗させるまでの時間は `features/operations.md`「データベースのロック」が持つ
- 未適用の分は、ロックの中の `BEGIN IMMEDIATE` のトランザクションで当てる。当て済みの記録を見て、当てる分が無ければ何もしない
- 当てるのに失敗したら、ロールバックしてロックを外し、プロセスの起動を失敗させる。理由はログに出す
- 動いているプロセスはロックを持たないので、画面のサーバーの入れ替えは、動いているランナーを待たない (BR-069)
- バックアップからの復元は、2 つのプロセスを止めてから行う。手順は `features/operations.md` が持つ
- 画面のサーバーだけを入れ替える更新のマイグレーションは、テーブルと列を足す変更に限る。古いランナーが新しいスキーマのまま動けるようにするためである (DESIGN.md「インフラ」)
- 列の削除や型の変更は、ランナーも入れ替える更新に入れる。手順は `features/operations.md` が持つ

### ログ

項目と出さないものは DESIGN.md「横断規約 > ログ」参照。本書は書き方と出す場面を決める。

- ロガーは `src/shared/log.ts` に 1 つ作り、両方のプロセスが使う。出力は標準出力に 1 行 1 件の JSON とする
- 項目は `time` (ISO 8601)、`level` (`debug` / `info` / `warn` / `error`)、`component`、`message` と、`conversation_id`、`issue_id`、`error` に限る。ほかの項目を足せない形の関数にして、本文が紛れ込まないようにする
- `error` は、エラーの名前とメッセージにする。スタックは `debug` のときだけ出す
- 出す水準は環境変数 `SUKUNA_LOG_LEVEL` で決める (`features/operations.md`「環境変数」)
- `component` は `server.api`、`server.ws`、`server.runner-link`、`runner.ipc`、`runner.agent`、`runner.flow`、`runner.recovery`、`db.migrate` とし、ほかの機能が足すときは `<プロセス>.<コンテキスト>` の形にする

| 場面 | `level` | `component` |
| --- | --- | --- |
| 起動と終了、待ち受けの開始 | `info` | 各プロセスの入口 |
| ランナーへの操作の受け付けと結果 (本文は出さない) | `info` | `runner.ipc` |
| 番の終わり (`subtype`、費用、時間) | `info` | `runner.agent` |
| 利用枠の知らせ (受け取ったままの形) | `info` | `runner.agent` |
| 利用量の問い合わせ、モデルの一覧、設定の読み取りの失敗 (`features/status-line.md`) | `warn` | `runner.agent` |
| 止まった理由 | `warn` | `runner.agent` |
| 再起動のときに止めた子プロセスと、直した会話 | `info` | `runner.recovery` |
| ランナーとのつながりの切断と回復 | `warn` | `server.runner-link` |
| 例外を境界で捕まえたとき | `error` | 捕まえた場所 |

## API

利用者向けの API (`/api`) は持たない。会話の API は `features/conversation.md`、配信の `/ws` は「配信」節と DESIGN.md「横断規約 > 配信」が正本である。プロセスの間の口は「画面のサーバーからランナーへの操作」と「ランナーからの知らせ」に書いた。

## 実装の配置

| 処理 | 層 | 実装先ファイル | 作る / 足す |
| --- | --- | --- | --- |
| 記録・操作・知らせ・配信の形 | 共有のスキーマ | `src/shared/events.ts`、`src/shared/ipc.ts`、`src/shared/ws.ts` | 足す |
| 偽物の台本の形 | 共有のスキーマ | `src/shared/agent-script.ts` | 足す |
| テーブルの定義、接続の設定、マイグレーションの当て方 (ロックを取って呼ぶのは `features/operations.md` の `startup.ts`)。生成した SQL はマイグレーションのディレクトリに置く (上の「マイグレーション」) → 全テーブル | 共有 (インフラ) | `src/shared/db/schema.ts`、`src/shared/db/open.ts`、`src/shared/db/migrate.ts` | 足す |
| 環境変数の読み取りと、起動を失敗させる検査 (`features/operations.md`「環境変数」) | 共有 | `src/shared/env.ts` | 足す |
| `gh` の実行器と、その偽物の台本の形 | 共有 (インフラ) | `src/shared/gh/gh-runner.ts`、`src/shared/gh/scripted-gh.ts`、`src/shared/gh-script.ts` | 足す |
| git と `gh` を実行する口の土台。実行の口と偽物への差し替えだけを持ち、各機能が自分の関数を足す | インフラ | `src/server/modules/workspace/adapter/git-cli.ts`、`src/runner/modules/workspace/adapter/git-cli.ts`、`src/runner/modules/flow/adapter/gh-cli.ts` | 足す |
| ロガー | 共有 | `src/shared/log.ts` | 足す |
| ランナーの起動の順序と組み立て | ランナーの入口 | `src/runner/main.ts`、`src/runner/app.ts` | 足す |
| ソケットの待ち受け、`GET /changes` の受け付け、終了時に新しい操作を断る処理 | インフラ (ランナー) | `src/runner/modules/conversation/adapter/ipc-socket.ts` | 足す |
| 操作の振り分け | インフラ (ランナー) | `src/runner/modules/conversation/adapter/ipc-routes.ts` | 足す |
| 知らせの流れ | インフラ (ランナー) | `src/runner/modules/conversation/adapter/change-feed.ts` | 足す |
| AI の Port と出力の型 | ドメイン | `src/runner/modules/conversation/domain/agent-port.ts` | 足す |
| 画像を読み書きする Port と画像の型 | ドメイン | `src/runner/modules/conversation/domain/image-port.ts` | 足す |
| 会話専用ディレクトリの画像の読み取りと、ツールの結果の画像の書き込み | インフラ | `src/runner/modules/conversation/adapter/image-files.ts` | 足す |
| 出力から記録への写し、状態の移り変わり、止まった理由の判定 | ドメイン | `src/runner/modules/conversation/domain/event-mapping.ts`、`src/runner/modules/conversation/domain/run-state.ts`、`src/runner/modules/conversation/domain/stop-reason.ts` | 足す |
| 開始・送信・停止・再開・分岐・回答・許可・手放す → `conversations`、`conversation_events`、`queued_instructions`、`pending_answers`、`questions` | ユースケース | `src/runner/modules/conversation/usecase/start.ts`、`src/runner/modules/conversation/usecase/send.ts`、`src/runner/modules/conversation/usecase/stop.ts`、`src/runner/modules/conversation/usecase/resume.ts`、`src/runner/modules/conversation/usecase/fork.ts`、`src/runner/modules/conversation/usecase/answers.ts`、`src/runner/modules/conversation/usecase/permissions.ts`、`src/runner/modules/conversation/usecase/release.ts`、`src/runner/modules/conversation/usecase/deliver-queue.ts` | 足す |
| 再起動のときの直し → `conversations`、`conversation_events` | ユースケース | `src/runner/modules/conversation/usecase/recover.ts` | 足す |
| バックグラウンドのタスクの数え方 (受けた集合・活動・番の終わり・時計から、持っているタスク、生きているか、終わったタスク、数、待っている内訳を返す純粋な関数) | ドメイン | `src/runner/modules/conversation/domain/background-tasks.ts` | 作る |
| 数と内訳を会話ごとに当てて書き、15 分・30 分・60 秒の待ちと合図 `backgroundTasksChanged` を持つ。活動をタスクに引き当て、記録 `background_tasks` を書く。自動フローの会話が止まったときにタスクを止める → `conversations` (`background_tasks`、`background_wait`)、`conversation_events` | ユースケース | `src/runner/modules/conversation/usecase/runtime.ts`、`src/runner/modules/conversation/adapter/sqlite-conversation-store.ts` | 足す |
| `conversations.background_wait` の列を足すマイグレーション (`drizzle-kit` が作る次の番号のファイル) とスキーマ、記録 `background_tasks` と内訳の形、知らせと配信の `background_tasks` と `background_wait` | 共有のスキーマ | `src/shared/db/schema.ts`、`src/shared/events.ts`、`src/shared/ipc.ts`、`src/shared/ws.ts` | 足す |
| SDK の `background_tasks_changed` の種類と親、`task_started` の `tool_use_id`、`task_progress`・`task_updated`・`tool_progress` の写し | インフラ | `src/runner/modules/conversation/domain/agent-port.ts`、`src/runner/modules/conversation/adapter/sdk-message-mapping.ts` | 足す |
| 偽物の台本の `background` の段の `type` と親、`progressBackground` | 共有のスキーマとインフラ | `src/shared/agent-script.ts`、`src/runner/modules/conversation/adapter/scripted-agent.ts` | 足す |
| 再起動のときに内訳を null にする → `conversations` (`background_wait`) | ユースケース | `src/runner/modules/conversation/usecase/recover.ts` | 足す |
| 番の始まりの番号 (本書「番の始まりの番号」)。SDK が始めた番の番号を持ち、指示を届けたら指示の番号に替え、報告の判定に返す | ユースケース | `src/runner/modules/conversation/usecase/runtime.ts` | 足す |
| 質問と許可の確認を受け付ける番 (本書「質問と許可の確認を受け付ける番」)。`question()` と `askPermission()` の受け付けの条件に SDK が始めた番を足す。番が動いていないときの会話の AI の要求を、番が動き出すまで待たせ、出力の流れの終わりと実行の替わりで断る。SDK が始めた番で割り込みに失敗したら、割り込みを受けた印を戻す (`deliver` の割り込みの失敗の処理) | ユースケース | `src/runner/modules/conversation/usecase/runtime.ts` | 足す |
| SDK が始めた番で質問と許可の確認を受け付けてよいかを `flow` に問う口 (`registerStartGuard` と同じ形の登録) | ユースケース | `src/runner/modules/conversation/usecase/run-options.ts` | 足す |
| 自動フローの会話で、issue がその会話の段階にあるかの判定を登録する | インフラ (ランナー) | `src/runner/modules/flow/adapter/stage-flow.ts` | 足す |
| 質問と許可の確認の要求の `fromSubagent` と、`canUseTool` の `agentID` からの写し | ドメインとインフラ | `src/runner/modules/conversation/domain/agent-port.ts`、`src/runner/modules/conversation/adapter/claude-agent-sdk.ts` | 足す |
| 偽物の `ask` の段が断られたときに、断りの文を覚えて次の段へ進む | インフラ | `src/runner/modules/conversation/adapter/scripted-agent.ts` | 足す |
| 偽物の AI が、番の途中で受けた指示の段を同じ番に差し込む (本書「偽物 (`ScriptedAgent`)」) | インフラ | `src/runner/modules/conversation/adapter/scripted-agent.ts` | 足す |
| 利用枠の戻りを待つタイマー | ユースケース | `src/runner/modules/conversation/usecase/usage-limit-timer.ts` | 足す |
| 利用枠の状態の保存 → `settings` (`usage.rate_limit`) | ユースケース | `src/runner/modules/conversation/usecase/record-rate-limit.ts` | 足す |
| 記録の保存 → `conversation_events`、`conversations` | インフラ (Repository) | `src/runner/modules/conversation/adapter/sqlite-conversation-store.ts` | 足す |
| SDK の実物と、SDK のメッセージからの写し | インフラ | `src/runner/modules/conversation/adapter/claude-agent-sdk.ts`、`src/runner/modules/conversation/adapter/sdk-message-mapping.ts` | 足す |
| 分岐で、`dir` を付けた `forkSession` が失敗したら `dir` を外して呼び直す | インフラ | `src/runner/modules/conversation/adapter/claude-agent-sdk.ts` | 足す |
| サブエージェントの記録の写しと、`agent_tool_use_id` を記録から引く処理 (「サブエージェントの記録」) → `conversation_events` (`subagent_started`、`subagent_ended`) | ドメインとユースケースと Repository | `src/runner/modules/conversation/domain/event-mapping.ts`、`src/runner/modules/conversation/usecase/runtime.ts`、`src/runner/modules/conversation/adapter/sqlite-conversation-store.ts` | 足す |
| 書きかけを消す記録の判定 (`parent_tool_use_id` が空の発言と番の終わり)。ランナーと画面が同じ判定を使う | 共有 | `src/shared/events.ts` | 足す |
| 書きかけを消す合図と、会話の AI の発言を読む処理を、`parent_tool_use_id` が空の発言に限る | ランナーの入口とドメインと UI | `src/runner/app.ts`、`src/runner/modules/flow/domain/design-pr-activity.ts`、`src/front/lib/conversation/session.ts` | 足す |
| 偽物の台本の `subagent` の段と `finishSubagent` | 共有のスキーマとインフラ | `src/shared/agent-script.ts`、`src/runner/modules/conversation/adapter/scripted-agent.ts` | 足す |
| 偽物 | インフラ | `src/runner/modules/conversation/adapter/scripted-agent.ts` | 足す |
| 偽物の `shell` の段のコマンドの実行の口 (既定は `/bin/sh -c`) | インフラ | `src/runner/modules/conversation/adapter/scripted-agent.ts` | 足す |
| git の Port の偽物 (画面のサーバーとランナーの Port が共有する状態、台本、前後の処理、呼び出しの記録) | テストの補助 | `src/test/fake-git.ts` | 作る |
| git の実行器の偽物 (順に使う応答、前後の処理、呼び出しの記録) | テストの補助 | `src/test/scripted-git.ts` | 作る |
| 実装の worktree の片付けと、worktree の削除の記録の git の操作を、Port のメソッドに移す | インフラ | `src/runner/modules/workspace/adapter/owned-cleanup.ts`、`src/server/modules/workspace/adapter/worktree-removal-storage.ts`、`src/runner/modules/flow/domain/impl-ports.ts`、`src/server/modules/workspace/domain/worktree-ports.ts` | 足す |
| git の Port を外から受け取る口。ランナーは 3 つの Port (worktree、設計、実装) を 1 組にして受け取る (`RunnerGitPorts`) | 画面のサーバーとランナーの組み立て | `src/server/app.ts`、`src/runner/app.ts`、`src/runner/modules/flow/adapter/runner-git.ts`、`src/server/modules/workspace/adapter/worktree-dependencies.ts`、`src/server/modules/workspace/adapter/project-dependencies.ts`、`src/server/modules/flow/adapter/design-dependencies.ts`、`src/server/modules/flow/adapter/pr-dependencies.ts`、`src/server/modules/conversation/adapter/lifecycle-dependencies.ts`、`src/server/modules/issue/adapter/github-import-routes.ts`、`src/server/modules/workspace/adapter/dependencies.ts`、`src/runner/modules/flow/adapter/design-dependencies.ts`、`src/runner/modules/flow/adapter/impl-flow.ts`、`src/runner/modules/flow/adapter/stage-flow.ts` | 足す |
| ファイルの検索の `ls-files` と `check-ignore` を `GitRunner` で起動する | インフラ | `src/server/modules/workspace/adapter/rg.ts` | 足す |
| ターミナルのジョブを止める処理 (`stopTerminalJobs`) を外から受け取る口 | インフラ | `src/server/modules/workspace/adapter/pty-session.ts` | 足す |
| タイムラインの知らせの型と配信、ファイル監視の配線の削除 | アダプター・共有 | `src/server/runtime.ts`, `src/server/ws-hub.ts`, `src/shared/ipc.ts` | 足す |
| Claude Code の設定の解決・計画ツールの除外・番の途中の催促を届ける口 | アダプター・ドメイン | `src/runner/modules/conversation/adapter/claude-agent-sdk.ts`, `src/runner/modules/conversation/domain/agent-port.ts` | 足す |
| 一覧だけを取る呼び出し (Port の `commands`、実物と偽物)。`init` の出力からスキルとコマンドの一覧を外す | ドメインとインフラ | `src/runner/modules/conversation/domain/agent-port.ts`、`src/runner/modules/conversation/adapter/claude-agent-sdk.ts`、`src/runner/modules/conversation/adapter/sdk-message-mapping.ts`、`src/runner/modules/conversation/adapter/scripted-agent.ts`、`src/shared/agent-script.ts` | 足す |
| 候補の一覧の取り方 (実行の一覧、覚えた一覧、裏で取る呼び出しを同じプロジェクトで 1 本にまとめる、失敗を 1 回だけ返す) と、その操作の応答の形 | ユースケースとインフラ (ランナー) | `src/runner/modules/conversation/usecase/runtime.ts`、`src/runner/modules/conversation/adapter/command-cache.ts`、`src/runner/modules/conversation/adapter/ipc-routes.ts` | 足す |
| アプリのツールの登録 | ユースケース | `src/runner/modules/conversation/usecase/app-tool-registry.ts` | 足す |
| 子プロセスの記録と停止 | インフラ | `src/runner/modules/conversation/adapter/child-processes.ts` | 足す |
| 時計とタイマー | ドメインの Port と実物 | `src/runner/modules/conversation/domain/clock.ts`、`src/runner/modules/conversation/adapter/system-clock.ts` | 足す |
| データベース・配信・ランナーとのつながりを 1 つ持つ場所 | 画面のサーバーの組み立て | `src/server/runtime.ts` | 足す |
| ランナーへの操作の呼び出しと、知らせの受け取り | 画面のサーバーの組み立て (インフラ) | `src/server/runner-link.ts` | 足す |
| `/ws` の受け口、購読、再送、いま見ているもの → `conversation_events`、`issue_events` (読み取り) | 画面のサーバーの組み立て (インフラ) | `src/server/ws-hub.ts` | 足す |
| 画面の `/ws` の接続、購読、つなぎ直し | UI | `src/front/lib/realtime.ts` | 足す |

作業場所の切り替えは `features/worktree-terminal.md` の処理を使う。ランナーの組み立てで `startRunnerApp` の `ipc.workspace` に渡し、`ipc-routes.ts` が入力と結果を振り分ける。

## エッジケースの決定

1. **空・最小データ**: 最初の指示なしで会話を始めると、行だけを作り、記録は 0 件で `run_state` は `idle` にする。記録の無い会話の購読は、再送を 0 件にする。偽物の台本に合う規則も `fallback` も無いときは、`turn_end` (`success`) だけを流す
2. **上限・境界値**: ツールの結果は 64 KiB、差分は 5,000 行、ツールの入力は値ごとに 16 KiB までを保存する。ツールの結果の画像は 1 枚 5 MB、1 件の結果に 20 枚までをファイルに書く。再送は 1 回の購読で 1,000 件まで、送り待ちは接続ごとに 8 MiB までとする。ソケットのパスは 103 バイトまでとする。一覧だけを取る呼び出しは 30 秒で打ち切る。バックグラウンドのタスクは、サブエージェントとワークフローなら最後の活動から 15 分で反応なしにする。そのほかの種類は、番の終わりと最後の活動の遅いほうから、番が動かないまま 30 分たつと反応なしにする。終わったタスクだけが残るときは、番が動かないまま 60 秒で数から外す。15 分ちょうどは生きているとみなす
3. **エラー時に利用者へ見えるもの**: ランナーにつながらないときは、操作の応答規則に従って画面にエラーのメッセージを出す。状態の合わない操作は 409 になる。AI の開始に失敗したとき (ログインの切れなど) は、`stopped` (`error`) にエラーの文を入れ、会話の末尾に止まった理由として出る
4. **並行操作・二重実行**: ランナーは会話ごとに操作を 1 列に並べて処理する。同じ会話で 10 分以内に届いた同じ `client_id` の送信は、1 回だけ届けるか預ける。2 つ目のランナーは起動を失敗させる。一覧だけを取る呼び出しの並行実行は「候補の一覧の取り方」に従う。マイグレーションは `db.lock` の排他のロックの中で当て、2 つ目のプロセスは当て済みの記録を見て何もしない。ランナーが前の番の `turn_end` を読む前に次の番の質問か許可の確認のコールバックが届くと、前の番の要求として受け付ける。前の番の終わりで `run_state` は `idle` に移るが、保留は残り、回答は AI に届く。ランナーの読み取りが、AI が次の番でツールを呼ぶまでの時間より遅れたときだけ起きる。そのあいだに開発者が普通に指示を送ると、会話は `idle` なので指示はすぐ届き、AI の応答の始まりで保留中の質問は回答済みになる。回答の操作は 409 になり、AI は止める操作まで答えを待つ。読み取りが遅れているあいだは、SDK が始めた番で前景のサブエージェントが出した要求も、番が動いていないときの要求として断る
5. **再表示時の整合**: 画面はつなぎ直すと、`after` で続きの記録を受け取り、記録以外は API で読み直す。画面のサーバーが再起動したときも同じで、ランナーの AI は動き続ける。ランナーとのつながりが戻ったら、購読中の対象を SQLite から読み直して配信する
6. **表示の寿命**: AI の書きかけの発言は、会話の末尾に逐次出し、同じ発言の保存か番の終わりで消える。保存しないので、画面を開き直すと書きかけは出ず、保存した発言から表示する
7. **送る前のデータ**: 届く前の指示はランナーが SQLite に置き、ランナーの再起動でも消えない。番が正常に終わるまで届けない。待ちの消えた質問への回答は、送る前の回答のまま残り、開発者が送ると指示の文として届く。回答以外の指示を届けて AI が次の応答を始めると、その質問は回答済みになり、送る前の回答は消える
8. **状態の移り変わり**: 「会話の状態の移り変わり」と「番の終わりの理由」の表のとおりにする。再起動のときは「ランナーの再起動」の表のとおりにする。SDK がタスクの終わりで始めた番では、AI が質問か許可の確認を出すまで `run_state` を変えず、`idle` のままにする。この番のあいだも、終わったタスクを数え続けるので、作業の無い会話とは区別できる (「バックグラウンドのタスクの数」)。`idle` のあいだに開発者が送った指示は、`idle` の会話への指示として、預けずに届ける。質問か許可の確認を受け付けたあとは、ランナーが指示を送った番と同じに移り、送った指示は預ける (「質問と許可の確認を受け付ける番」)
9. **自動で進むこと**: 番の終わりに届く前の指示を届ける。利用枠切れは戻る時刻の 1 分後か 15 分ごとに再開する。自動フローの会話は、一時停止のあいだと、その段階を自動で処理しないあいだは再開しない。自動フローの会話は、再起動のあとに `flow` が続きの指示を送る。画面のサーバーはランナーへ 1 秒ごとにつなぎ直す。画面は `/ws` へ 0.5〜8 秒の間隔でつなぎ直す。開発者が書いた文を自動で送ることはしない
10. **端末と画面をまたぐこと**: 同じ会話を購読するすべてのタブとすべての端末に、同じ記録を配信する。「いま見ているもの」は、ページが見えているタブが主のウィンドウか右のウィンドウに出している対象だけから決める
11. **並びと数え方**: 記録は SDK から届いた順に保存し、`seq` は会話ごとに 1 から振る。質問と許可の確認は、受け付けた時点で保存するので、同じ番の直前の発言より先に並ぶことがある。`created_at` と `last_activity_at` はランナーの時計で付ける。1 通にまとめる届く前の指示は `position` の順に並べる。バックグラウンドのタスクは、親の無いタスクだけを 1 つずつ数え、サブエージェントの中で起動したタスクは数えない。15 分の待ちは、そのタスクの最後の活動の時刻から数える。30 分の待ちは、タスクごとに、番が動いていない状態になった時刻とそのタスクの最後の活動の時刻の遅いほうから数える。60 秒の待ちは、番が動いていない状態になった時刻から数える。それより後に、生きているタスクが無くなったときと、タスクが集合から外れて終わったタスクに加わったときは、その時刻から数え直す。待っている内訳のタスクは起動の時刻の順に並べる

## テスト方針

| 確かめること (タスク説明から起こした) | レベル |
| --- | --- |
| SDK の発言・ツールの実行・ツールの結果・Edit と Write の差分・番の終わりの見本を写すと、決めた種類と形の出力になり、知らない種類は読み飛ばされる | 単体 |
| SDK の `background_tasks_changed` の見本を写すと、集合の全体と、各タスクの `task_type`・`subagent_type`・`parent_task_id`・`ambient` が出力に入る。`task_started` は集合の出力を出さず、`tool_use_id` を持つ | 単体 |
| SDK の `task_progress`・`task_updated`・`tool_progress` の見本を写すと、タスクの ID か親のツールの実行の ID を持つ活動の出力になる。タスクの ID も親のツールの実行の ID も無い `tool_progress` は活動の出力にならない | 単体 |
| 利用枠の知らせが「上限に達した」で、超過分の利用が許されていないとき、番の終わりは利用枠切れと判定され、戻る時刻が入る。超過分が許されているときと、クレジットの購入が要るときは利用枠切れにならない | 単体 |
| 出力を記録に写すと、記録の追加と会話の状態・最後の番号の更新が 1 つのトランザクションで行われ、状態が表のとおりに移る | 結合 |
| worktree の片付けが共有排他を持つ間に AI が発言すると、その発言は排他が解けてから記録される | 結合 |
| 出力の読み取りの失敗で `stopped` を記録できないときも、ランナーは動き続け、記録できなかったことがログに残る | 結合 |
| 大きなツールの結果と差分を保存すると、上限で切られ、切ったことと元の大きさが記録に残る | 単体 |
| 画面のサーバーから指示を送ると、ランナーが記録を保存して知らせ、その会話を購読している接続に記録が届く | 結合 |
| 作業中の会話にツールの実行が保存されると、会話の状態が変わらなくても、一覧の購読に変化の知らせが届く | 結合 |
| 作業中に指示を送ると預けられ、番が正常に終わると書いた順に 1 通で届く。止めて終わったときは届かずに残る | 結合 |
| 作業中に割り込みで送ると、AI が止まり、届く前の指示のあとに新しい指示を付けた 1 通が届き、止まった理由の記録は書かれない | 結合 |
| 同じ送信の番号で 10 分以内に 2 回送っても、指示は 1 回だけ届くか預けられ、2 回目には 1 回目の結果が返る。預けた指示が届いたあとでも同じになる | 結合 |
| 選択式の質問が出ると会話は回答待ちになり、回答を送ると質問ごとの回答をまとめた形で AI に渡って続きが動く | 結合 |
| 許可の確認に許可か拒否で答えると、AI はその答えで続ける | 結合 |
| 分岐すると、新しい会話の行が元の会話を親として先に作られ、最初の指示がその会話に届く | 結合 |
| ランナーが止まっているときに画面のサーバーへ操作を送ると、503 と runner_unavailable が返る | 結合 |
| 購読を最後の番号つきでつなぎ直すと、その後の記録だけが順に届き、1,000 件を超えるときは読み直しの合図が届く | 結合 |
| 画面のサーバーを作り直しても、ランナーの作業は続き、つなぎ直した画面に途中の記録が届く | 結合 |
| ランナーが再起動すると、作業中・回答待ち・許可待ちだった会話は、前の状態を記録に残して止まった扱いになり、指示が届くまで動かない | 結合 |
| AI がバックグラウンドのタスクを起動したまま番を終えると、会話にタスクの数が残る。タスクが終わって SDK が始めた番が終わると 0 になる。SDK が活動でないとするタスクは数えない | 結合 |
| タスクの終わりで SDK が始めた番の始まりの番号は、番の始まりを知った時点の最後の記録の番号になる。その番の途中で指示を届けると、指示の記録の番号に替わる。番が終わると番号を持たない | 結合 |
| タスクの終わりで SDK が始めた番から選択式の質問を出すと、質問が記録されて会話が回答待ちになり、回答を送ると AI に届いて続きが動き、番が終わると `idle` に戻る | 結合 |
| タスクの終わりで SDK が始めた番で許可の確認が要るツールを呼ぶと、会話が許可待ちになり、許可か拒否で答えると AI はその答えで続ける | 結合 |
| タスクの終わりで SDK が始めた番の回答待ちか許可待ちのあいだに止めると、質問か許可の確認は「開発者が割り込んだ」で取り下げられ、AI が止まって `stopped` (`user`) が記録される | 結合 |
| タスクの終わりで SDK が始めた番の回答待ちのあいだに普通に送った指示は預けられ、回答してその番が正常に終わると届く | 結合 |
| タスクの終わりで SDK が始めた番の回答待ちのあいだに割り込みで送ると、質問が取り下げられて AI が止まり、新しい指示が届く | 結合 |
| 失敗で止まった開発者の会話でも、タスクの終わりで SDK が始めた番から選択式の質問を出すと、会話が回答待ちになり、回答が AI に届く | 結合 |
| 停止中の issue の段階の会話で、タスクの終わりで SDK が始めた番から選択式の質問を出すと、質問は記録されず、AI には「この番は終了しました。」の断りが返る | 結合 |
| 番が動いていないときにサブエージェントの許可の確認が届くと、記録されずに「この番は終了しました。」の拒否が返る | 結合 |
| 番の始まりを読む前に会話の AI の質問が届くと、番の始まりを読むまで記録されず、読むと回答待ちになる。読む前に出力の流れが終わると断られる。読む前にランナーが指示を届けると、指示を送った番の質問として受け付けられる | 結合 |
| SDK の `canUseTool` に `agentID` があると、質問と許可の確認の要求の `fromSubagent` が真になる | 単体 |
| 終わったタスクだけが残り、番が動かないまま 60 秒たつと、タスクの数が 0 になり、合図と `conversation_parts` (`background_tasks`) の知らせが出る | 結合 |
| 裏のコマンドか Monitor だけが残り、番が動かないまま 30 分たつと、タスクの数が 0 になり、内訳ではそのタスクが反応なしになる。そのあと番が動いて終わっても、数は 0 のままである | 結合 |
| 裏で動くサブエージェントは、番が動かないまま 30 分を超えても、15 分以内に活動が届き続ければ数に残る。活動が 15 分を超えて途絶えると数から外れて反応なしになり、活動が戻ると数に戻る。続きを頼んだ回の出力も、最初の起動のツールの実行から引いて活動になる | 結合 |
| 反応しないタスクだけを持つ自動フローの会話が失敗で止まると、そのタスクも止められ、止める前の数が `stopped` に残る。止めたタスクと同じ ID のサブエージェントに、次の指示のあとで続きを頼むと、数に入る | 結合 |
| サブエージェントの中で裏へ移したコマンドは数にも内訳にも入らず、その活動は親のサブエージェントの活動になる | 結合 |
| 待っている内訳には、親の無いタスクの種類・生きているか・起動の時刻・最後の活動の時刻が入る。最後の活動の時刻は、前に書いた値から 60 秒以上進んだときだけ書き直され、そのたびに知らせが出る | 結合 |
| SDK の `background_tasks_changed` を受けるたびと、タスクが反応なしになるか戻るたびに、受けた集合と判定の結果が記録 `background_tasks` に残る | 結合 |
| タスクの数え方の関数に、集合・活動・番の始まりと終わり・時計の進みを任意の順で渡しても、数は親の無い生きているタスクと終わったタスクの和になり、最後の活動から 15 分以内のサブエージェントは生きているに入る | 単体 |
| ランナーの終了の合図で実行を閉じても、バックグラウンドのタスクの数は変わらず、次の起動でその会話が止まった扱いになる | 結合 |
| 自動フローの会話が失敗か利用枠切れで番を止めると、動いているバックグラウンドのタスクが止められ、数が 0 になり、止める前の数が `stopped` に残る。開発者が始めた会話ではタスクを止めない | 結合 |
| バックグラウンドのタスクが残る `idle` の会話は、ランナーが再起動すると、残っていた数を記録に残して止まった扱いになる。再開すると、タスクが止まったことを伝える文が足されて届く | 結合 |
| 偽物の台本の `background` の段でタスクが始まり、`finishBackground` でタスクが終わって、指示を受けずに `after_background` の段が流れる | 単体 |
| SDK の `task_started` (`local_agent`) と `task_notification` の見本を写すと、サブエージェントの始まり (`is_backgrounded` と `tool_use_id` を含む) と終わりの出力になる。`local_bash` の `task_started` は始まりの出力にならない | 単体 |
| サブエージェントのツールの結果と差分を記録すると `parent_tool_use_id` が入り、会話の AI のツールの結果と差分には入らない | 単体 |
| サブエージェントを起動して終わり、`SendMessage` で続きを頼むと、続きの回の始まりと終わりの記録も、最初の起動の `tool_use_id` に結びつく。ランナーを作り直したあとの続きの回でも同じになる | 結合 |
| サブエージェントの始まりを書いていないタスクの `task_notification` を受けても、終わりの記録は書かれない | 結合 |
| 会話の AI が書いている途中にサブエージェントの発言が届いても、書きかけの表示は消えない | 単体 |
| タスクも止まる `stopped` には、バックグラウンドのタスクが 0 でも `tasks_stopped` が入り、開発者が始めた会話の失敗と利用枠切れの `stopped` には入らない。割り込みのあとに次の指示を受理できなかった `stopped` には入り、割り込み自体が失敗した `stopped` には入らない | 結合 |
| 作業中の会話があるランナーに終了の合図を送ると、届いた出力を保存して 20 秒以内に終わり、次の起動でその会話が止まった扱いになる | 結合 |
| 停止か再起動で待ちの消えた質問に回答を送ると、回答が指示の文として届く | 結合 |
| 利用枠切れで止まった会話は、時計を戻る時刻の 1 分後まで進めると再開し、時刻が無いときは 15 分ごとに再開を試みる | 結合 |
| 一時停止のプロジェクトの自動フローの会話は、時計を戻る時刻の 1 分後まで進めても再開しない | 結合 |
| 利用枠切れで止まった会話の実行を手放すと、時計を戻る時刻まで進めても再開しない | 結合 |
| 利用枠の知らせを受けると、`settings` の `usage.rate_limit` が最後の知らせの形で書かれる | 結合 |
| ランナーの起動時に、記録した子プロセスが生きていれば止められ、ファイルが空になる | 結合 |
| ソケットに別のランナーが待ち受けているときにランナーを起動すると、起動が失敗する | 結合 |
| 2 つのプロセスが同時に起動しても、マイグレーションは 1 回だけ当たる | 結合 |
| マイグレーションを当て終えたランナーが動いているあいだも、画面のサーバーはロックを待たずに起動できる | 結合 |
| 偽物は、台本の規則に合う指示に台本の出力を流し、止めるまで作業中のままでいられ、1 回きりの呼び出しには台本の文字を返す | 単体 |
| 実行も覚えた一覧も無い会話で候補の一覧を問い合わせると、空の一覧と読み込み中が返る。続けて同じプロジェクトの別の会話で問い合わせても、一覧だけを取る呼び出しは 1 回だけ始まる。取れた後の問い合わせには、台本の一覧が先頭の `/` の無い名前のまま返る | 結合 |
| 一覧だけを取る呼び出しが失敗すると、次の問い合わせに 500 `commands_failed` が 1 回だけ返り、その次の問い合わせで取り直しが始まる | 結合 |
| SDK の実物の一覧だけを取る呼び出しは、`query` の `cwd` に渡された作業ディレクトリを入れ、`supportedCommands()` の結果を名前と説明の一覧で返し、結果が返ったときも 30 秒で返らないときも `close()` を呼ぶ (SDK の `query` を偽物に差し替える) | 単体 |
| 偽物の台本で名前が mcp__sukuna__ で始まるツールを呼ぶと、登録した処理が呼ばれ、その戻り値がツールの結果になる | 結合 |
| 偽物の台本の shell の段は、会話の作業ディレクトリでコマンドを実際に実行し、出力と終了コードをツールの結果に写す | 結合 |
| 偽物の台本の shell の段は、テストが登録したコマンドでは登録した処理を呼んでその戻り値をツールの結果にし、登録の無いコマンドではツールの結果を失敗にする | 単体 |
| 本番のコードが外界を呼ぶ形のうち E2E が通らないもの (「外界を使うテスト」の「実物で残すテスト」) は、外界の実物でアダプタが組み立てた呼び出しが受け付けられ、返った結果を読んだ値が期待どおりになる | 結合 |
| 計画・相談・報告を保存してからタイムラインの更新を知らせ、購読の開始と再接続で保存済みの計画と報告を読める | 結合 |
| git の Port の偽物は、画面のサーバーの Port で作った worktree とコミットをランナーの Port から読め、worktree を作ると消すまでそのディレクトリがあり、台本に無い呼び出しを受けると失敗する | 単体 |
| git の実行器の偽物は、合う応答を上から順に 1 回ずつ返し、応答の前後の処理を呼び、合う応答が無ければ失敗する | 単体 |
| gh の偽物は、引数が台本に合う最初の応答を返し、合わなければ fallback を返し、受けた引数を覚える | 単体 |
| 本番の起動で AI か gh の偽物が指定されていると、そのプロセスの起動が失敗する | 単体 |
| ランナーへの操作をログに出しても、指示の本文はログに出ない | 単体 |
| 見ているページの接続が主のウィンドウか右のウィンドウに出している会話は「いま見ているもの」になり、ページが隠れると外れる。ファイルの表示のためだけに購読している会話は入らない | 単体 |

- タスクの数え方の行は、`src/runner/modules/conversation/domain/background-tasks.prop.test.ts` の property テストで確かめる。正の性質は次の 2 つである。いまの集合にあり、`ambient` が偽で、親が無く、停止で止めていないサブエージェントは、最後の活動から 15 分以内なら数に入る。集合から外れたタスクは、同じ ID で入り直さず、停止も実行を閉じることも無く、番が動かない状態が 60 秒続かない限り、外れたより後に始まった番が終わるまで数に入る
