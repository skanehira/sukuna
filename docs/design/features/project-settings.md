# プロジェクトと自動フローの設定

- 種別: 機能設計書
- 対象 UC: UC-014 (docs/design/USECASES.md)

## 何を作るか

リポジトリをプロジェクトとして登録・解除し、AI の動かし方と自動フローをプロジェクトごとに設定し、GitHub の issue の取り込みと利用量の確認を行う機能である。

**使う人**: 開発者

**流れ**:

1. 設定の画面で「プロジェクトを登録する」を選び、Mac Studio の上のリポジトリのパスを書く。Tab を押すと、書きかけに続くディレクトリの名前が補われる。登録すると、プロジェクトがツリーに加わる
2. モデル、許可の扱い、自動で処理する段階、実装の同時実行、merge、設計書の反映のしかたなどを設定する。値は行で直接書くか、選択肢から選ぶ。次に始まる AI からその設定で動く
3. 必要なら、全体かプロジェクトごとに自動フローを一時停止し、後で再開する
4. GitHub の open の issue から選んで、下書きとして取り込む
5. 利用量の画面で、利用枠の状態と、プロジェクトと issue ごとの利用量を見る

**主な決まり**:

- Git のリポジトリではないパスは登録しない
- 設定を変えても、動いている AI はそのまま動く。新しい設定は、次に AI を始めるか再開するときから使う
- 一時停止のあいだも、動いている AI は止めない。issue の状態をきっかけに AI を始めることと、自動の再開をしない (BR-064)
- 取り込んだ GitHub の issue は下書きにし、確定するまで AI は動かない。GitHub の issue は変えない (BR-065)
- 解除しても、リポジトリのファイルとアプリの記録は消さない。同じパスをもう一度登録すると、記録と設定が戻る (BR-066)
- 解除するときは、そのプロジェクトの会話の AI を止める。y / n の確認で、止める会話の件数を知らせる
- 利用量は、AI の実行が知らせる利用枠の状態と、AI の番ごとの使用トークン数から出す

## 入出力と振る舞い

### この機能の前提

- 自動フローが状態ごとに AI を始める規則、拾う順、同時に実装する件数の数え方は `features/issue-flow.md` と `features/implementation-flow.md` に従う。本書は、その規則が読む設定の値と、設定が変わったときの知らせ方を書く
- AI の実行の始め方 (Agent SDK に渡すモデルと許可の扱い) は `features/runtime.md` と `features/conversation.md` に従う。本書は、渡す値をどこから読むかを決める
- 下書きの issue の作り方と、題名・本文の長さの上限は `features/issue.md` に従う
- アプリ全体の設定の画面 (バックアップ、キーの割り当て) は `features/operations.md` が持つ。本書は、同じ設定の画面の「全体」の自動フローと、プロジェクトの節を持つ
- 画面の作り (部品のウィンドウ、値の欄、メニューの行、y / n の確認、入力欄) は `features/buffer-ui.md` に従う
- 設定の画面のプロジェクトの節、取り込みの画面、利用量の画面は、部品のウィンドウで作る (`features/buffer-ui.md`「ウィンドウの作り分け」)。行番号と文字の上のカーソルは出さない

### 設定の項目

プロジェクトの設定は `projects` の列に持つ。表の項目の名前は、設定の画面の行の名前である。設定の値は、その行の値の欄で直接書くか、選択肢から選ぶ (BR-108)。

| 項目 | 列 | 書ける値 | 値の欄 (`type` と範囲) | 画面に出す値の例 | 既定 |
| --- | --- | --- | --- | --- | --- |
| モデル | `model` | `opus` / `sonnet` / `haiku` / 空 (Claude Code の既定) | `choice`。選択肢は `Claude Code の既定`・`opus`・`sonnet`・`haiku` の順 | `opus`。未指定なら `Claude Code の既定` | 空 |
| 許可の扱い | `permission_mode` | `bypassPermissions` / `acceptEdits` / `default` | `choice`。選択肢は `確認しない (bypassPermissions)`、`編集だけ確認しない (acceptEdits)`、`毎回確認する (default)` の順 | `確認しない (bypassPermissions)` | `bypassPermissions` (BR-007) |
| 自動で処理する段階 | `auto_stages` | `triage`・`design`・`impl` から 0〜3 個 | `multi`。選択肢は `精査` (`triage`)、`設計` (`design`)、`実装` (`impl`) の順 | `精査 / 設計 / 実装`。0 個なら `なし` | 3 つとも |
| 実装の同時実行 | `impl_concurrency` | 1〜20 の整数 | `number`。`min` 1、`max` 20、`unit` `件まで` | `5 件まで` | 5 (BR-042) |
| merge | `confirm_before_merge_default` | 偽 / 真 | `choice`。選択肢は `自動` (偽)、`確認する` (真) の順 | `自動` | `自動` (BR-049) |
| 設計書の反映のしかた | `design_merge_mode` | `direct` (既定ブランチへ直接入れる) / `pr` (PR で入れる。GitHub を使うときだけ) | `choice`。選択肢は `直接` (`direct`)、`PR` (`pr`) の順 | `直接` | `直接` |
| このプロジェクトの自動フロー | `flow_paused` | 書けない。メニューの行で切り替える (「一時停止」の節) | 値の欄にしない。「全体」の節の自動フローの行と同じく、項目と値の行 (`pair`) で出す | `動作中` / `停止中` | 動作中 |
| 名前 | `name` | 1〜40 字。空白と `/` を含まない。登録中のプロジェクトの中で重ならない | `text`。空にできない | `shop-api` | パスの最後のディレクトリ名 |
| パス | `path` | 書けない。登録した時点で決まる | `text`。書き換えられない | `/Users/me/src/shop-api` | — |
| GitHub を使う | `uses_github` | 真 / 偽 | `toggle`。真を `使う`、偽を `使わない` と出す | `使う` | 登録のときに判定する |
| 既定ブランチ | `default_branch` | 手元のブランチ名。GitHub を使う場合は `origin` にあるブランチ名も指定できる | `text`。空にできない | `main` | 登録のときに判定する |

全体の自動フローの一時停止は、`settings` の `flow_paused` に `true` / `false` で持つ。既定は `false` である。

- 「書ける値」は API と列が受ける値である。値の欄の操作と、欄の値から API の値への写し方は「設定の行の変え方」にある
- 許可の扱いの値は、Agent SDK の `permissionMode` の値をそのまま持ち、会話の実行を開くときにそのまま渡す (`features/runtime.md`「Agent SDK を包む Port」)。`plan` は選べない。AI がファイルを変えられず、自動フローが進まないためである
- 許可の扱いの API は、日本語の名前 (`確認しない` / `編集だけ確認しない` / `毎回確認する`) も受け、括弧の中の値に直して持つ
- 許可の扱いごとに、どの操作で許可の確認が出るかは `features/conversation.md` に従う
- merge は、このプロジェクトで新しく作る issue の「merge 前の確認」の初めの値を決める。`自動` ならしない、`確認する` ならする。開発者が作る issue、AI が作る issue、取り込んだ issue のどれにも当てる
- 作った issue の merge 前の確認は、issue ごとに直せる (`features/issue.md`)。プロジェクトの merge を変えても、作った issue の値は変わらない (BR-049)

設定の画面のプロジェクトの節は、上から次の順に並べる。

1. 見出し「プロジェクト <名前>」
2. 値の欄の行と、このプロジェクトの自動フローの行。モデル、許可の扱い、自動で処理する段階、実装の同時実行、merge、設計書の反映のしかた、このプロジェクトの自動フロー、名前、パス、GitHub を使う、既定ブランチの順にする
3. メニューの行。「このプロジェクトの自動フローを一時停止する」(停止中なら「このプロジェクトの自動フローを再開する」)、「GitHub の issue を下書きとして取り込む」、「利用量を見る」、「プロジェクトを登録する」、「このプロジェクトの登録を解除する」の順にする

**設定の行の変え方**:

値の欄のキー、保存、お知らせ、失敗したときの戻し方は `features/buffer-ui.md`「値の欄」に従う。本書は、欄ごとの値の写し方と、その欄だけの決まりを持つ。

- 保存は、欄ごとに `PATCH /api/projects/:id` へ、その項目だけを API の値で送る。選択肢の欄は、選んだ選択肢の `value` を送る
- モデルの欄で `Claude Code の既定` を選ぶと `null` を送り、ほかの選択肢はその名前を送る
- 実装の同時実行の欄は、Enter か `i` で書き始めると数だけの欄になる (`件まで` は付けない)。全角の数字は半角に直してから読む (BR-108)
- 自動で処理する段階の欄は、選択肢の Enter で 1 つを切り替えるたびに、選んでいる段階の全体を選択肢の順 (精査・設計・実装) の配列で送る。全部を外すと空の配列を送る
- 設計書の反映のしかたは、GitHub を使わないプロジェクトでも `PR` を選択肢に出す。選ぶと API が断り、エラーのお知らせ「設計書を PR で反映するには、GitHub を使う設定にしてください。」を出して `直接` に戻す
- GitHub を使うの欄は、Enter で切り替えて送る。断られたときは、`message` をエラーのお知らせに出し、保存する前の値に戻す。複数の選択肢の欄も、断られたら保存する前の値に戻す
- 名前と既定ブランチの欄は、書いた値を API が検査する。断られたら `message` をエラーのお知らせに出し、書いた値のまま欄を書いているままにする
- パスの欄は書き換えられない。このプロジェクトの自動フローは、メニューの行で切り替える
- 設定は、次に開く実行から効く。新しく始める会話と、止まった会話の再開が当たる。動いている AI には、その実行を開いたときの設定が効き続ける

決定: モデルは選択肢の欄にし、未指定を選択肢 `Claude Code の既定` で選ぶ。
理由: API が受ける値は 3 つの名前と未指定だけなので、選ぶだけにすれば書き誤りが起きない。
採らなかった案: 文字の欄にし、空を未指定と読む (書き誤りが API に断られるまで分からない)。

決定: 登録するパスは、値の欄ではなく入力欄で書く (「登録のパスの補完」)。
理由: 登録には書き換える今の値の行が無い。Tab で 1 階層ずつ補う動きは、入力欄の補完の仕組み (`features/buffer-ui.md`「入力欄の補完」) が持っている。
採らなかった案: 値の欄に補完を足す (補完の候補の段を、値の欄にも作ることになる)。

**値の使われ方**:

- ランナーは会話の種類を問わず、AI の実行を開くたびにプロジェクトのモデルと許可の扱いを読む。停止・失敗・利用枠切れから会話を再開するときも、その時点の設定を使う。設定が変わっていれば前の実行を閉じて、同じ会話を開き直す。動いている実行には開始時の設定を使い続ける
- 自動で処理する段階から外した段階の issue には、自動フローは AI を始めない。issue はその状態のまま待つ。開発者は会話で `/dev-triage`、`/dev-feat-spec`、`/dev-impl` を自分で呼び出せる。開発者が始めた会話で手で呼び出しても、issue の状態は変わらない。issue の状態を移すのは、自動フローの会話の報告だけである (`features/issue.md`「AI に渡すツール」)。手で実装を終えた issue は、開発者が取り下げて閉じる
- 設計書の反映のしかたは、承認したときに読む (`features/design-review.md`)
- 同時に実装する件数を減らしても、動いている実装は止めない。件数が上限を下回るまで、新しい実装を始めない。増やしたときは、すぐに待っている issue を拾う

### 一時停止

| 一時停止したとき止めること | 止めないこと |
| --- | --- |
| issue の状態の変化をきっかけに、精査・設計・実装の AI を始めること | 動いている AI (BR-064) |
| 自動フローの会話の自動の再開 (利用枠が戻ったとき、ランナーの再起動のあと) | 開発者が会話に送った指示で AI が動くこと (差し戻しと、PR への指示を含む) |
| 承認のあと、設計書の PR を merge させる AI を始めること | 承認のあとの、アプリによる設計書の反映 (直接入れるとき) |
| 承認のあと、既定ブランチとの衝突を解かせる AI を始めること (`features/design-review.md`「既定ブランチとの衝突を解く」) | 衝突を解いた版に承認を引き継いだあとの、アプリによる設計書の反映 |

- 全体の一時停止とプロジェクトの一時停止は、どちらかが一時停止なら止まる
- 再開すると、ランナーの `flow` が、待っていた issue と、再開を待っていた自動フローの会話を、ふだんの規則で拾い直す。拾う順と件数の上限は `features/issue-flow.md` に従う
- 一時停止のあいだも、issue の状態は移る (例: 承認すると実装待ちになる)。AI が始まらないだけである
- 一覧は、一時停止で AI の開始を待つ issue を作業中に置き、状況を「自動フローを一時停止しています」にする (`features/inbox.md`)
- バックアップから復元すると、全体の自動フローが一時停止になる (`features/operations.md`「復元」)

一時停止の操作:

| 操作 | 画面に起きること |
| --- | --- |
| `:pause` / `:resume` | 全体の自動フローを一時停止する / 再開する (`PUT /api/settings/flow-paused`)。お知らせに「自動フローを一時停止しました」か「自動フローを再開しました」を出す |
| 設定の画面の「全体」の節のメニューの行「自動フローを一時停止する」/「自動フローを再開する」 | 同じ。メニューの行の説明は「全プロジェクトに効く」とする |
| 設定の画面のプロジェクトの節のメニューの行「このプロジェクトの自動フローを一時停止する」/「このプロジェクトの自動フローを再開する」 | そのプロジェクトの一時停止を切り替える (`PATCH /api/projects/:id` の `flowPaused`)。お知らせは全体と同じ文にする |

- 設定の画面の「全体」の節には、`自動フロー  動作中` か `自動フロー  停止中` の行と、上のメニューの行を 1 つ出す。値は `GET /api/settings` の `flowPaused` から読む (`features/operations.md`)

### 設定が変わったときの知らせ方

設定は画面のサーバーが `projects` と `settings` に書く。書いたら、次の 2 つを送る。

- ランナーのソケットの `POST /flow/notify` (`features/runtime.md`「画面のサーバーからランナーへの操作」)。`projects` に書いたとき (登録、戻す、設定の変更、一時停止、解除) は `project_id` を付け、全体の一時停止では何も付けない
- 配信の `inbox` の `changed` (`features/runtime.md`「配信」)。`projects` に書いたときは `project_ids` にそのプロジェクトを入れる。ツリー、一覧、プロジェクトの画面、設定の画面は、これを受けて読み直す

ランナーの `flow` は、知らせを受けたら、待っている issue を拾い直す (`features/issue-flow.md`「段階の AI を始める」)。登録で戻したプロジェクトも、この拾い直しで、まだ AI を始めていない issue を始める。知らせが届かなくても、`flow` は issue を拾う前に毎回 `projects` と `settings` を読む。そのため、知らせが落ちても次の拾い直しで追いつく。

### 登録

1. パスは、絶対パス、`~`、または `~/` で始まるものを受け付ける。`~` はホームディレクトリに置き換え、シンボリックリンクを解いた実際のパスにする
2. パスが無ければ、「パスがありません: <パス>」を返す
3. `git -C <パス> rev-parse --show-toplevel` が失敗すれば、「Git のリポジトリではありません: <パス>。リポジトリのパスを指定してください」を返して登録しない
4. リポジトリの中のディレクトリを指したときは、リポジトリの最上位のパスで登録し、応答でそのことを知らせる
5. 別のリポジトリの worktree を指したとき (`--git-dir` と `--git-common-dir` が違う) は、「これは worktree です。リポジトリ本体のパス <パス> を指定してください」を返す
6. 同じパスのプロジェクトが登録中なら `conflict` を返す。解除したプロジェクトなら、`removed_at` を消して戻す。名前、設定、issue、会話はそのまま戻る。元の名前を別の登録中のプロジェクトが使っていれば `conflict` を返す
7. `origin` が GitHub を指し、`gh repo view` が成功したら、GitHub を「使う」で登録する。GitHub の確認に失敗したら、「使わない」で登録し、応答の `notes` に理由を入れる
8. GitHub を使う場合は、`origin/HEAD` が指す実在のブランチを既定にする。その参照先が無い場合と GitHub を使わない場合は、リポジトリ本体で開いているブランチを使う。初回コミット前も `HEAD` の名前で登録できる。既定を決められなければ、リポジトリ本体でブランチを開くよう案内する
9. 登録したら、ツリーにプロジェクトを加え、設定の画面のそのプロジェクトの節を開く

### 登録のパスの補完

登録の入力欄は、Mac Studio の上のディレクトリを、入力欄の Tab で問い合わせる候補に出す (`features/buffer-ui.md`「入力欄の補完」)。開発者がパスを最後まで覚えて打たなくても、Tab で 1 階層ずつ補いながらリポジトリまで進めるようにするためである。候補は画面のサーバーが `GET /api/path-candidates` で返す。

| 入力欄に渡すもの | 値 |
| --- | --- |
| 補完の動詞 (下の段のヒント) | 「パスを補う」 |
| 候補の後ろの説明 | 「濃い字は Git のリポジトリ」 |
| 候補の表示名 | ディレクトリの名前と `/` (例: `shop-api/`) |
| 強調する候補 | Git のリポジトリ (直下に `.git` のディレクトリがあるもの)。`.git` がファイルの worktree は強調しない。「登録」の 5 で断るためである |

書きかけの本文は、空と `~` を `~/` と読み替えてから、最後の `/` までを探すディレクトリ、その後ろを名前の先頭として読む。

| 本文 | 探すディレクトリ | 名前の先頭 | 候補の文の例 |
| --- | --- | --- | --- |
| 空、または `~` | `~/` (ホームディレクトリ) | 空 | `~/src/` |
| `~/src/sh` | `~/src/` | `sh` | `~/src/shop-api/` |
| `/Users/me/` | `/Users/me/` | 空 | `/Users/me/src/` |
| `src/sh`、`~me/src` (空・`~`・`/` で始まるもの・`~/` で始まるもののどれでもない) | 探さない | — | 「パスは / または ~/ で始まる形で指定してください。」をエラーのお知らせに出す |

- 候補の文は、読み替えた本文の探すディレクトリの部分を書いたままにして (`~` を展開しない)、名前と `/` を足したものとする。候補を入れた本文で続けて Tab を押すと、そのディレクトリの中が候補になる
- 候補は、探すディレクトリの直下のディレクトリと、ディレクトリを指すシンボリックリンクだけにする。ファイルは出さない
- 名前の先頭との前方一致で絞り、大文字と小文字を区別する
- `.` で始まる名前は、名前の先頭が `.` で始まるときだけ出す (例: `~/.c` なら `~/.config/` が出る)
- 並びは名前の文字コードの順 (大文字で始まる名前が先) とし、200 件で切る
- サーバーは、探すディレクトリの一覧を読み、各候補がディレクトリか (リンクの先を含む) と `.git` の有無を確かめるまでを、合わせて 3 秒で終えられなければ、読む権限がないときと同じ案内を返す。応答しないボリュームを読んで Tab が効かないままになるのを防ぐためである
- 候補が 0 件のときの案内は、次のとおりにする。`<探すディレクトリ>` には、読み替えた本文に書いたままの形 (例: `~/work/`) を入れる
  - 探すディレクトリが無いか、ディレクトリでない: 「ディレクトリがありません: <探すディレクトリ>」
  - 読む権限がないか、3 秒で読み切れない: 「ディレクトリを読めません: <探すディレクトリ>」。macOS のプライバシー保護で、`~/Documents` などは読めないことがある
  - 一致する名前がない: 「一致するディレクトリはありません」
- 末尾が `/` のままの本文で登録しても、「登録」の 1 で実際のパスに直すので、`/` の無い本文と同じプロジェクトになる

この API は、登録したプロジェクトの外のディレクトリも読む。返すのはディレクトリの名前と、Git のリポジトリかどうかだけで、ファイルの名前と中身は返さない。接続できる相手は、ターミナルと同じく DESIGN.md「横断規約 > 接続範囲」で絞られる。

### 解除

停止の対象を決めてから解除を書き込むまで、新しい会話と番の開始を断る。解除が完了したあとに、停止の対象から漏れた AI が動き続けるのを防ぐ。解除に失敗したとき、同じ利用枠待ちの会話は自動再開の対象に残る。

設計の承認と解除が重なったときは、先に予約を取った操作を進める。対象の期間は `features/design-review.md`「承認と反映」に従う。

1. 確認「このプロジェクトの登録を解除しますか? (y / n)」を出す。止める会話があれば「AI を止める会話 <件数> 件があります」を添える。件数は 2 の対象の会話の数で、`GET /api/projects/:id` の `stopTargetCount` から読む。リポジトリのファイルは消さないことも添える
2. y で答えると、ランナーがそのプロジェクトの会話を止める (下の「ランナーへの操作」)。対象は、作業中、質問か許可の確認を待っている、利用枠の戻りを待っている、ランナーの再起動で止まった (`stopped` (`restarted`)) 会話である。バックグラウンドのタスクの数 (`background_tasks`) が 1 以上の `idle` の会話も止める。反応しないタスクだけが残る会話は数が 0 なので対象にしない (`features/runtime.md`「バックグラウンドのタスクの数」)。止め方は会話の停止と同じで、作業は保存する。止めた理由は `user` とし、利用枠の戻りを待つタイマーも外す
3. `projects.removed_at` に時刻を入れる。ツリー、一覧、プロジェクトの画面から外し、そのプロジェクトの会話と issue の通知を取り下げる。取り下げは `features/inbox.md`「ほかの端末の通知を消す」の口を呼ぶ
4. issue の状態、会話、worktree、ストックは変えない。開いているターミナルも終わらせない
5. 同じパスをもう一度登録しても、止めた会話は自動では続かない。自動フローの会話も、開発者が issue の会話に指示を送ると続く (`features/issue-flow.md`「ランナーの再起動のあと」)。まだ AI を始めていない issue は、登録し直したあとの評価で始まる

### GitHub の issue の取り込み

1. 設定の画面のメニュー「GitHub の issue を下書きとして取り込む」で、主のウィンドウに取り込みの画面を開く
2. `gh issue list --state open --limit 200 --json number,title,labels,createdAt,url` に、`--repo` で `origin` のリポジトリを指定する。結果を番号の大きい順に並べる。列は「番号と題名 / ラベル / 作った日 / 取り込み」とする。取り込み済みの行は「取り込み済み」と出し、薄くする。200 件あれば「新しい 200 件だけを並べています」を出す
3. カーソルの行か、V で選んだ範囲の行を、メニュー「選んだ issue を下書きとして取り込む」で取り込む。V で行を選んだまま、メニューの行の番号 + Enter を押すと、選んだ範囲の行を取り込む。この動作は、行単位の選択の範囲を受け取る動作である (`features/buffer-ui.md`「部品のウィンドウの操作」)
4. 選んだ番号ごとに `gh issue view <番号> --json number,title,body,state,url` に同じ `--repo` を付けて最新の内容を取り、open のものだけを下書きの issue として作る。本文の末尾に「GitHub から取り込んだ issue: <URL>」を足し、`issues.github_number` に番号を記録する
5. 結果を「3 件を下書きとして取り込みました (取り込み済みの 1 件は飛ばしました)」のお知らせに出し、一覧を取り直す

- 取り込み済みとは、そのプロジェクトに同じ `github_number` の issue があることを指す
- 題名か本文 (末尾に足す 1 行を含む) が `features/issue.md` の上限を超える issue は、取り込まずに飛ばす。理由は `too_long` とする
- 結果のお知らせでは、飛ばした件を理由ごとの件数で添える (例: 「上限を超えた 1 件は飛ばしました」)
- 取り込んだ issue を取り下げると、`flow` が `github_number` を空にする。同じ GitHub の issue を取り込み直せるようにするためである (一意の制約 `issues (project_id, github_number)`)
- 取り込むのは題名と本文だけで、コメント、ラベル、担当者は取り込まない
- GitHub の issue は閉じず、コメントも付けない (DESIGN.md「横断規約 > 自動フローと既存のスキル」)

### 利用量

利用量の画面は、設定の画面のメニュー「利用量を見る」か、コマンド `:usage` で主のウィンドウに開く。

| 部分 | 中身 |
| --- | --- |
| 利用枠 | 「余裕があります」「残りが少なくなっています」「上限に達しました。15:00 に戻ります」「超過分の利用で続けています」のどれかと、確かめた時刻。まだ記録が無ければ「まだ分かりません。AI が動くと分かります」 |
| プロジェクトと issue ごとの利用量 | 列は「名前 / 直近 5 時間のトークン / 直近 7 日のトークン / 直近 7 日の料金の目安」。プロジェクトの行の下に、issue の行と「issue の無い会話」の行を字下げして並べる |
| 注記 | 「料金の目安は API の料金に換算した値で、サブスクリプションの請求額ではありません」「質問の一覧の更新などに使った分は含みません」 |

**利用枠の状態**:

- ランナーは、AI の実行が知らせる利用枠の状態のイベント (`rate_limit_event`) を受けるたびに、その `rate_limit_info` を `settings` の `usage.rate_limit` に保存する。形は `{ "status": "allowed" | "allowed_warning" | "rejected", "resetsAt": <Unix ミリ秒 | null>, "overageStatus": <文字列 | null>, "observedAt": <Unix ミリ秒> }` とする。`resetsAt` は、イベントの Unix 秒を 1000 倍して入れる
- 画面の文は `status` から決める。`rejected` でも、`overageStatus` が `allowed` か `allowed_warning` なら「超過分の利用で続けています」とする (DESIGN.md「既知の制約」の利用枠切れの判定と同じ規則)
- `resetsAt` を過ぎていれば「戻る時刻を過ぎました。次に AI が動くと更新されます」を添える
- 利用量の画面では、利用枠の割合などを示す実験的な情報 (`usage_EXPERIMENTAL` で始まるもの) と、型の定義に無い項目を使わない。実験的な問い合わせを使うのは、ステータス行の利用枠の使用率だけである (`features/status-line.md`「利用枠の取り方」)

**プロジェクトと issue ごとの利用量**:

- 番の終わりの記録 (`conversation_events` の `turn_end`) を集計する。番ごとの更新 (`features/recap.md`「番ごとの更新」) など、会話の番に記録しない処理の利用量は含めない
- トークン数は各番の入力、出力、キャッシュの作成、キャッシュの読み取りの合計とする
- 料金は、同じ会話で前の番が返した累計との差を数える。最初の番か、累計が減ってリセットされた番では、その番の値を使う
- 利用量の期間には、イベントの `created_at` が「今の時刻 − 5 時間」か「今の時刻 − 7 日」ちょうどを含む。直前の番が期間外でも、料金の差を出す基準には使う
- スレッドの利用量は、元の会話を辿り、いちばん上の会話の issue とプロジェクトに数える。料金の差は各スレッドで求める

トークンと料金の値の意味は [FEASIBILITY.md「PoC 結果 > usage-per-turn」](../FEASIBILITY.md#usage-per-turn--verified-confidence-095) に従う。記録する値の形は `features/runtime.md`「Agent SDK のメッセージからの写し方」を参照する。

## API

共通のエラー応答と接続範囲は DESIGN.md「横断規約 > エラー応答」「横断規約 > 接続範囲」参照。この機能だけのコードとして、`not_a_repository` (400。Git のリポジトリではない) と `github_unavailable` (502。`gh` が失敗した) を使う。

### POST `/api/projects`

- リクエスト: `{ "path": "~/src/shop-api", "name": "shop-api" }`。`name` は省略できる
- 応答: 201 (新しく登録) か 200 (解除したものを戻した)

```json
{
  "project": { "id": "01J...", "name": "shop-api", "path": "/Users/me/src/shop-api", "usesGithub": true, "defaultBranch": "main" },
  "restored": false,
  "notes": ["リポジトリの最上位のパスで登録しました"]
}
```

- 400 `invalid_input` — 「登録」のパス規則に合わない、パスが無い、worktree を指した、名前が規則に合わない、既定ブランチを決められない
- 400 `not_a_repository`: Git のリポジトリではない
- 409 `conflict`: 同じパスが登録中 / 名前が登録中のほかのプロジェクトと重なる

### GET `/api/path-candidates`

登録の入力欄の補完の候補を返す (「登録のパスの補完」)。

- リクエスト: クエリの `text` に書きかけの本文を渡す (例: `/api/path-candidates?text=~/src/sh`)。省略は空と同じに扱う
- 応答: 200

```json
{
  "candidates": [ { "name": "shop-api", "text": "~/src/shop-api/", "repository": true } ],
  "truncated": false,
  "note": null
}
```

- `candidates` は「登録のパスの補完」の並びで、200 件までとする。`truncated` は、200 件で切ったとき `true` にする。`repository` は、強調する候補 (直下に `.git` のディレクトリがある) のとき `true` にする
- `note` は、候補が 0 件のときの案内の文とする。候補があるときは `null` にする。探すディレクトリが無いときと読めないときも 200 で返す
- 400 `invalid_input` — `text` が「登録のパスの補完」の表で探さない形のとき (`message` は「パスは / または ~/ で始まる形で指定してください。」)。`text` が NUL か改行を含むとき (`message` は「パスに改行と NUL は書けません。」)

### GET `/api/projects/:id`

設定の画面が読む。

```json
{
  "id": "01J...", "name": "shop-api", "path": "/Users/me/src/shop-api",
  "usesGithub": true, "defaultBranch": "main", "model": null, "permissionMode": "bypassPermissions",
  "autoStages": ["triage", "design", "impl"], "designMergeMode": "direct", "implConcurrency": 5,
  "confirmBeforeMergeDefault": false, "flowPaused": false, "globalFlowPaused": false, "stopTargetCount": 2
}
```

- `stopTargetCount` は、解除で止める会話の数である。対象は「解除」の 2 と同じで、`run_state` が `working` / `waiting_answer` / `waiting_permission` / `usage_limited` の会話と、`stopped` (`restarted`) の会話と、`idle` で `background_tasks` が 1 以上の会話である
- 解除したプロジェクトは 404 `not_found`

### PATCH `/api/projects/:id`

- リクエスト: 変える項目だけを送る。`{ "name"?, "usesGithub"?, "defaultBranch"?, "model"?, "permissionMode"?, "autoStages"?, "designMergeMode"?, "implConcurrency"?, "confirmBeforeMergeDefault"?, "flowPaused"? }`
- 応答: 200 で GET `/api/projects/:id` と同じ形
- 400 `invalid_input` — 値が「設定の項目」の範囲外か、その規則で指定できる既定ブランチが無い場合。GitHub を使わずに PR で反映するときや、GitHub を使うための `gh repo view` が失敗したときも返す。`message` に理由を書く
- 409 `conflict`: 名前が重なる
- 1 回の要求の項目をまとめて検査し、すべて通れば保存する。GitHub を使わない設定に変えるとき、既定ブランチが `origin` にしか無ければ、同じ要求で手元のブランチを指定する

### DELETE `/api/projects/:id`

- 応答: 200 `{ "stoppedConversationIds": ["01J..."] }`
- 404 `not_found`: 無いか、もう解除してある
- 409 `conflict`: 同じプロジェクトの解除、番の開始、設計の承認・反映と重なった。状態を確かめてから、もう一度操作できる
- 503 `runner_unavailable`: ランナーにつながらず、AI を止められない。解除しない

### ランナーへの操作

`src/shared/ipc.ts` に次を足す (`features/runtime.md`「画面のサーバーからランナーへの操作」)。

| メソッド | パス | 用途 | 主な入力 | 主な出力 |
| --- | --- | --- | --- | --- |
| POST | `/flow/projects/:id/stop` | 解除の前に、そのプロジェクトの会話を止める (「解除」の 2) | なし | `stopped_conversation_ids` |

- 画面のサーバーは、この操作が成功してから `projects.removed_at` を書く。失敗したら解除しない
- 止める会話が 0 件でも成功にする

### PUT `/api/settings/flow-paused`

全体の自動フローを一時停止するか、再開する。`settings` の `flow_paused` に書き、`/flow/notify` で知らせ、配信の `app` の `settings_changed` と `inbox` の `changed` を送る。

- リクエスト: `{ "paused": true }`。自動フローを再開するときは `false` を送る
- 応答: 200 `{ "paused": true }`。値は保存した真偽値
- 400 `invalid_input`: `paused` が無いか、真偽値でない

### GET `/api/projects/:id/github-issues`

取り込みの候補を返す。

```json
{
  "issues": [ { "number": 12, "title": "ログの保存期間", "labels": ["enhancement"], "createdAt": 1764000000000, "url": "https://github.com/o/r/issues/12", "imported": false } ],
  "truncated": false
}
```

- 409 `conflict`: GitHub を使わないプロジェクト
- 502 `github_unavailable`: `gh` が失敗した。`message` に `gh` の出力の最初のエラーの 1 行と、ログインの手順を書く

### POST `/api/projects/:id/github-import`

- リクエスト: `{ "numbers": [12, 13] }`。1〜100 件
- 応答: 200

```json
{
  "imported": [ { "githubNumber": 12, "issueId": "01J...", "issueNumber": 47 } ],
  "skipped": [ { "githubNumber": 13, "reason": "already_imported" } ]
}
```

- `skipped[].reason` は `already_imported` / `not_open` / `not_found` / `too_long` とする
- 400 `invalid_input`: 件数が範囲の外
- 409 `conflict`: GitHub を使わないプロジェクト
- 502 `github_unavailable`: 1 件も取得できなかった。取り込めた分があれば 200 で返し、取れなかった番号を `not_found` にする

### GET `/api/usage`

```json
{
  "rateLimit": { "status": "allowed_warning", "resetsAt": 1764118800000, "usingOverage": false, "observedAt": 1764110000000 },
  "now": 1764111000000,
  "projects": [
    {
      "projectId": "01J...", "name": "shop-api",
      "total": { "tokens5h": 1200000, "tokens7d": 8400000, "costUsd7d": 31.2 },
      "issues": [ { "issueId": "01J...", "number": 43, "title": "注文 CSV の文字化けを直す", "tokens5h": 900000, "tokens7d": 2100000, "costUsd7d": 8.4 } ],
      "withoutIssue": { "tokens5h": 300000, "tokens7d": 1500000, "costUsd7d": 5.1 }
    }
  ]
}
```

- `rateLimit` は、記録が無ければ `null` とする
- `usingOverage` は、保存した `overageStatus` が `allowed` か `allowed_warning` のとき `true` とする
- 直近 7 日に使った量が 0 のプロジェクトと issue は返さない。解除したプロジェクトも返さない

## 実装の配置

| 処理 | 層 | 実装先ファイル | 作る / 足す |
| --- | --- | --- | --- |
| 設定の項目の検査と既定値、パスの受け付けの規則 | ドメイン | `src/server/modules/workspace/domain/project-settings.ts` | 足す |
| 登録のパスの補完の規則 (書きかけの分解、名前の絞り込みと並び、200 件の上限、候補の文の組み立て) | ドメイン | `src/server/modules/workspace/domain/path-candidates.ts` | 作る |
| 登録・戻す → projects | ユースケース | `src/server/modules/workspace/usecase/register-project.ts` | 足す |
| 登録のパスの候補を返す (探すディレクトリを読み、規則に当てる) | ユースケース | `src/server/modules/workspace/usecase/list-path-candidates.ts` | 作る |
| 設定を読む、変える → projects | ユースケース | `src/server/modules/workspace/usecase/get-project.ts`、`src/server/modules/workspace/usecase/update-project.ts` | 足す |
| 解除 → projects (通知の取り下げは `features/inbox.md` の口を呼ぶ) | ユースケース | `src/server/modules/workspace/usecase/unregister-project.ts` | 足す |
| 全体の一時停止 → settings | ユースケース | `src/server/modules/settings/usecase/set-flow-paused.ts` | 足す |
| 取り込みの候補と取り込み → issues | ユースケース | `src/server/modules/issue/usecase/github-import.ts` | 足す |
| git の実行 (最上位のパス、既定ブランチ、ブランチの有無) | インフラ (git の Port) | `src/server/modules/workspace/adapter/git-cli.ts` | 足す |
| ディレクトリの直下の名前と種類、`.git` の有無を読む。一覧と確かめを合わせて 3 秒で打ち切る (ホームディレクトリの置き換えは登録のパスと共有する)。直下を読む処理と 3 秒の打ち切りは、会話の入力欄の `@` の候補と共有する `directory-reader.ts` を使い、ディレクトリだけを残す (`features/conversation.md`「実装の配置」) | インフラ (`ProjectDependencies` の口) | `src/server/modules/workspace/domain/project-settings.ts`、`src/server/modules/workspace/adapter/project-dependencies.ts` | 足す |
| `gh` の実行 (リポジトリの確かめ、issue の一覧と取得) | インフラ (GitHub の Port) | `src/server/modules/issue/adapter/gh-cli.ts` | 足す |
| 利用量の集計 (期間、スレッドの付け替え) → conversation_events, conversations, issues, projects, settings | ドメイン / ユースケース | `src/server/modules/conversation/domain/usage.ts`、`src/server/modules/conversation/usecase/get-usage.ts` | 足す |
| API ハンドラ (プロジェクト、登録のパスの候補、取り込み、利用量) | API ハンドラ | `src/server/modules/workspace/adapter/project-routes.ts`、`src/server/modules/issue/adapter/github-import-routes.ts`、`src/server/modules/conversation/adapter/usage-routes.ts` | 足す |
| `PUT /api/settings/flow-paused` のハンドラ (`features/operations.md` の設定の API ハンドラに足す) | API ハンドラ | `src/server/modules/settings/adapter/routes.ts` | 足す |
| 設定の変化を受けて issue を拾い直す。一時停止と段階の検査 | ユースケース | `src/runner/modules/flow/usecase/flow-gate.ts` | 足す |
| 解除の前に会話を止める (`/flow/projects/:id/stop`) → conversations, conversation_events | ユースケース | `src/runner/modules/flow/usecase/stop-project.ts` | 足す |
| 解除で止める会話の条件 (`stopTargetCount` と `/flow/projects/:id/stop` が使う) → conversations | 共有 | `src/shared/project/stop-targets.ts` | 足す |
| 利用枠の状態を保存する → settings (`features/runtime.md` のランナーの会話の実行が作る。本機能は保存した値を読む) | ユースケース | `src/runner/modules/conversation/usecase/record-rate-limit.ts` | 足す |
| 入出力の Zod のスキーマ (登録のパスの候補を含む) | 共有 | `src/shared/api/project.ts`、`src/shared/api/usage.ts` | 足す |
| 登録のパスの候補を問い合わせる | UI | `src/front/lib/project-settings-api.ts` | 足す |
| 設定の画面の「全体」の自動フローの行と、プロジェクトの節 (値の欄の行と、欄ごとの保存を `onFieldSave` で受けて `PATCH /api/projects/:id` を呼ぶ処理)。登録の入力欄に補完の候補の出し方を渡す (`features/operations.md` の設定の画面が並べる行で、部品のウィンドウ `ItemWindow` と値の欄 `FieldRow` で描く) | UI | `src/front/components/settings/project-section.tsx` | 足す |
| 設定の項目ごとの値の欄の定義 (`type`・選択肢・`min`・`max`・`unit`・`editable`・`allowEmpty`) と、欄の値と API の値の写し合い | UI | `src/front/components/settings/project-setting-values.ts` | 足す |
| 取り込みの画面、利用量の画面 (部品のウィンドウ `ItemWindow` で描く) | UI | `src/front/pages/github-import.tsx`、`src/front/pages/usage.tsx` | 足す |

- 使う列 (`projects` の `model`・`auto_stages`・`confirm_before_merge_default`、`issues` の `github_number`) と一意の制約の定義は DESIGN.md「データスキーマ」参照

## エッジケースの決定

1. **空・最小データ**: プロジェクトが 0 件のとき、設定の画面はプロジェクトの節の代わりに「プロジェクトはまだありません」とメニュー「プロジェクトを登録する」を出す。GitHub の open の issue が 0 件なら「open の issue はありません」を出す。利用量が 0 なら「直近 7 日に AI は動いていません」を出す。登録の入力欄で本文が空のまま Tab を押すと、ホームディレクトリの直下を候補に出す。自動で処理する段階を 0 個にしてもよく、そのときは自動フローの AI がそのプロジェクトで始まらない
2. **上限・境界値**: 名前は 1〜40 字、同時に実装する件数は 1〜20、取り込みの候補は 200 件まで、1 回の取り込みは 100 件までとする。登録のパスの候補は 200 件まで返し、入力欄に並べるのは 30 件までとする (`features/buffer-ui.md`「入力欄の補完」)。期間の境目は「今の時刻 − 5 時間」「今の時刻 − 7 日」ちょうどを含む。実装の同時実行の欄は、Ctrl+a / Ctrl+x では 1 と 20 の外へ出ず、書いた値が外なら保存しない (`features/buffer-ui.md`「値の欄」)
3. **エラー時に利用者へ見えるもの**: 登録・設定・取り込みの失敗は、`message` をエラーのお知らせに出す。登録の入力欄は書いた値を残す。設定の欄の戻し方は「設定の行の変え方」と `features/buffer-ui.md`「値の欄」に従う。`gh` にログインしていないときは「gh にログインしていません。ターミナルで gh auth login を実行してください」を出す。登録のパスの補完で、探すディレクトリが無いときと読めないときは、エラーのお知らせではなく、入力欄の候補の段に案内を出す。「登録のパスの補完」の表で探さない形の本文で Tab を押したときは、エラーのお知らせを出す。接続範囲は DESIGN.md「横断規約 > 接続範囲」参照
4. **並行操作・二重実行**: 同じパスを 2 つの端末から同時に登録すると、`projects.path` の一意の制約で後の方が `conflict` になる。同じ GitHub の issue を同時に取り込むと、`issues (project_id, github_number)` の一意の制約で後の方を `already_imported` にする。設定を 2 つの端末で同時に変えると、項目ごとに後から書いた値が残る。書いている欄の値は、配信で読み直しても書き換えない (`features/buffer-ui.md`「値の欄」)。登録のパスの補完は読むだけなので、ほかの操作と重なっても互いに影響しない。応答を待つあいだの Tab と古い応答の扱いは `features/buffer-ui.md`「入力欄の補完」に従う
5. **再表示時の整合**: 設定の画面は、開くたびと、配信の `inbox` の `changed` の `project_ids` に開いているプロジェクトがあるたびに、GET `/api/projects/:id` を読み直す。全体の一時停止は `app` の `settings_changed` で読み直す。利用量の画面は開くたびに集計し、開いたままでは自動で更新しない。取り込みの画面は、取り込みの後に候補を取り直す。登録のパスの候補は覚えておかず、Tab を押すたびにディレクトリを読み直す
6. **表示の寿命**: 設定を変えたお知らせ「許可の扱いを書き換えました」は 4 秒で消える。一時停止のあいだは、ツリーのプロジェクト名に「(自動フロー停止中)」を出し続ける (`features/inbox.md`「左のツリー」)。全体の一時停止は、設定の画面の自動フローの行と、ツリーのすべてのプロジェクト名に出す (`features/inbox.md`「左のツリー」)。利用枠の状態は、次のイベントを受けるまで同じ表示を残す。登録のパスの候補と案内の寿命は `features/buffer-ui.md`「入力欄の補完」に従う
7. **送る前のデータ**: 値の欄で書きかけた値はサーバーに置かず、Esc で捨てる。保存に失敗した文字の欄は、書いた値のまま書いているままにする。登録の入力欄の本文も会話の書きかけではないので、サーバーには置かず、閉じると消える。選択肢、複数の選択肢、切り替え、一時停止は、選んだ時点で保存する
8. **状態の移り変わり**: プロジェクトは 登録中 → (解除) → 解除済み → (同じパスで登録) → 登録中 と移る。自動フローは 動作中 ⇄ 一時停止 を、全体とプロジェクトのそれぞれで持つ
9. **自動で進むこと**: 再開と、段階を戻したときと、同時に実装する件数を増やしたときは、待っていた issue の AI を開発者の操作なしに始める (方針 P2)。取り込みも、利用枠の状態の保存も、開発者の操作か AI の実行のイベントだけをきっかけにし、GitHub を定期的には読まない。登録のパスの補完も、Tab を押したときだけディレクトリを読み、打つたびには読まない
10. **端末と画面をまたぐこと**: 設定と一時停止はサーバーに置き、どの端末でも同じにする。設定の画面でどのプロジェクトの節を開いているか、カーソルの位置は、ブラウザのタブごとに持つ (方針 P3)
11. **並びと数え方**: 設定の画面は「全体」の節の後に、いまのプロジェクトの節を出す。いまのプロジェクトが決まらない画面から開いたときは、ツリーの先頭のプロジェクトを出し、`:set <名前>` でほかのプロジェクトを開く。利用量は、プロジェクトも issue も直近 7 日のトークンの多い順に並べ、同じなら名前と番号の順とする。issue の無い会話の行は、プロジェクトの中の最後に置く。取り込みの候補は GitHub の番号の大きい順に並べる。登録のパスの候補は名前の文字コードの順に並べる

## テスト方針

| 受け入れ基準 (docs/design/USECASES.md) | レベル |
| --- | --- |
| （US-001）リポジトリのパスを指定して登録すると、プロジェクトがプロジェクトの一覧に加わる | E2E |
| （US-001）登録するパスを書きかけて Tab を押すと、続くディレクトリの名前が補われ、候補が複数あれば入力欄の上に並ぶ | 単体 |
| （US-001）Git のリポジトリではないパスを指定すると、リポジトリではないことが表示され、登録されない | 結合 |
| （US-001）プロジェクトを解除すると、プロジェクトの一覧から外れ、リポジトリのファイルは消えない | 結合 |
| （US-043）プロジェクトのモデル、許可の扱い、自動で処理する段階を設定すると、次に始まる AI からその設定で動く | 結合 |
| （US-043）設定の画面で実装の同時実行の行に移って Ctrl+a を押すと値が 1 増えて保存され、行で Enter を押して全角の数字を書いて Enter を押すと、その数で保存される | E2E |
| （US-043）設定の画面で許可の扱いの行で Enter を押すと選択肢が開き、選ぶとその値で保存される | 単体 |
| （US-043）自動で処理する段階から実装を外すと、実装待ちの issue に AI は始まらず、自分で `/dev-impl` を呼び出せる | 結合 |
| （US-042）自動フローを一時停止すると、動いている AI は続き、新しい AI は始まらない | 結合 |
| （US-042）一時停止を再開すると、待っていた issue の AI が始まる | 結合 |
| （US-035）取り込みで GitHub の issue を選ぶと、選んだ issue が下書きとして登録される | 結合 |
| （US-061）利用量を開くと、issue とプロジェクトごとの利用量が表示される | 結合 |

- 登録のパスの補完の行は、入力欄の問い合わせを偽物に差し替えて確かめる。サーバーが返す候補は、一時ディレクトリを読む API のテストで、「登録のパスの補完」の表を 1 行ずつ確かめる
- 結合: 画面のサーバーとランナーを、本物の SQLite と、git の Port の偽物 (`features/runtime.md`「git の偽物」) で動かす。Agent SDK は台本どおりにイベントを流す偽物、GitHub の Port は決めた issue の一覧を返す偽物に差し替える
- 設定の行は、偽物の Agent SDK が受け取った実行の設定 (モデルと許可の扱い) の全体を比べる。設定を変える前に始めた会話には、前の値が渡り続けることも確かめる
- 実装を外す行は、実装待ちの issue に AI が始まらないことを、同じ時点で精査待ちの issue には AI が始まることと対にして確かめる。開発者の会話で `/dev-impl` を送ると、その指示が AI に届き、issue の状態は変わらないことも確かめる
- 一時停止の行は、動いている会話の実行が止められていないことと、精査待ちに移した issue に AI が始まらないことを確かめる。再開の行は、再開したあとにその issue の AI が始まることを確かめる
- 利用量の行は、`turn_end` の記録を前提データで入れ、スレッドの分が元の issue に数えられること、5 時間と 7 日の境目の内と外を確かめる。画面の数の書式 (桁の区切り、料金の小数 2 桁) は単体で確かめる
- 解除の行は、解除の後にプロジェクトの一覧に出ないことと、リポジトリのファイルが残っていることを確かめる。作業中の自動フローの会話が `stopped` (`user`) になり、同じパスを登録し直しても動かないことも確かめる
- 許可の扱いの行は、プロジェクトの節の画面の単体テストで、選択肢の番号 + Enter を押すと、API の偽物に選択肢の `value` (例: `acceptEdits`) が送られることを確かめる。「設定の項目」の表の欄の定義と API の値の写し合いは、表を 1 行ずつ単体で確かめる
- E2E: 画面の設定の画面から「プロジェクトを登録する」を選び、一時ディレクトリに作ったリポジトリのパスの途中まで (例: 最後のディレクトリ名の先頭の数文字) を書き、Tab で補って登録し、ツリーにプロジェクトが加わるまでをキーボードで行う
- E2E: 登録したプロジェクトの設定の画面で、`/同時` と Enter で実装の同時実行の行へ移り、Ctrl+a を押す。`PATCH /api/projects/:id` の応答を待ってから再読み込みし、値が 1 増えていることを確かめる。続けて Enter を押し、欄の値を消して全角の「７」を書いて Enter を押す。保存の応答を待ってから再読み込みし、`7 件まで` と出ることを確かめる (BR-108)

E2E 対象動線: （US-001）リポジトリのパスを指定して登録すると、プロジェクトがプロジェクトの一覧に加わる

E2E 対象動線: （US-043）設定の画面で実装の同時実行の行に移って Ctrl+a を押すと値が 1 増えて保存され、行で Enter を押して全角の数字を書いて Enter を押すと、その数で保存される
