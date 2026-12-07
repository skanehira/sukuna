# worktree とターミナル

- 種別: 機能設計書
- 対象 UC: UC-013 (docs/design/USECASES.md)

## 何を作るか

プロジェクトの worktree を一覧・作成・削除し、会話の作業場所か選んだ worktree でターミナルを開いてコマンドを実行する機能である。

**使う人**: 開発者

**流れ**:

1. Space k で、いまのプロジェクトの worktree の一覧を右のウィンドウに開く。ブランチ、使っている会話と issue が並ぶ
2. 名前を付けて worktree を作る。一覧の行で Enter を押すと、作業場所がその worktree に切り替わる
3. Space g で作業場所のターミナルを開き、コマンドを実行して出力を見る
4. Ctrl+] で Normal モードに移り、色の付いた出力のまま Vim と同じキーで読む。箇所を選んで質問か指示をストックできる。i で入力に戻る
5. 要らなくなった worktree を選んで消す

**主な決まり**:

- 開発者が作った worktree は、開発者が消すまで残す。ただし、使う会話がすべて閉じたときに、変更が残っていなければ消える。消す条件は、会話の締めくくりの機能が決める (BR-059、BR-032)
- 未コミットの変更か、未 push のコミットがある worktree は消さない。何が残っているかを表示する
- 自動フローが issue のために作った worktree は、その issue が閉じるまで開発者も消せない
- ターミナルは、会話が動いているディレクトリか、選んだ worktree で開く (BR-060)
- 開発者が始めた会話の作業場所は、worktree の一覧で切り替えられる。AI が動いているあいだは切り替えない
- ターミナルの入力中は、キーを中のプログラムへ送る。Ctrl+] (割り当てを変えられる) で Normal モードに戻り、Ctrl+[ は Esc としてプログラムへ送る (BR-061、BR-062)
- 画面を閉じても、ターミナルのプログラムは動き続ける。開き直すと続きが出る。ただし、アプリの更新などで画面のサーバーを入れ替えると、ターミナルは終わる
- ターミナルには、画面のサーバーの接続範囲とオリジンの規則を適用する

## 入出力と振る舞い

### この機能の前提

- worktree の作成と削除、ターミナルは、画面のサーバーが行う。自動フローが issue のために作る worktree の作成と片付けは、ランナーの `flow` が行う (`features/implementation-flow.md`、`features/design-review.md`)。どちらも、下の「作る場所と名前」と「消す」の規則に従う
- 擬似端末は `node-pty`、画面の端末は xterm.js で作る。`node-pty` はビルドの成果物に入れず、`node_modules` から読み込む。導入のあとの実行権限の付与は DESIGN.md「既知の制約」参照
- 右のウィンドウ、メニューの行、y / n の確認と、キーの割り当ての変え方は `features/buffer-ui.md` に従う
- worktree の一覧は、行を選んで操作するだけなので、部品のウィンドウで作る。ターミナルの Normal モードは、入力のモードと同じ端末の表示の上で、Vim と同じキーで操作する (`features/buffer-ui.md`「ウィンドウの作り分け」)。キー・カーソル・選択の決まりは `features/buffer-ui.md`「ターミナルの Normal モード」が正本である
- ストックの持ち方と送り方は `features/stock-thread.md` に従う

### 作る場所と名前

- worktree は `<プロジェクトのパス>/.claude/worktrees/<名前>` に作る。Claude Code が worktree を置く場所と同じにする
- 作る前に、リポジトリの `.git/info/exclude` に `.claude/worktrees/` が無ければ足す。プロジェクトの `.gitignore` は変えない

名前とブランチ:

| 作るもの | 名前 | ブランチ | 正本 |
| --- | --- | --- | --- |
| 開発者が名前を付けて作る worktree | 開発者が書いた名前 | 名前と同じ | 本書 |
| 会話を始めるときに名前を省いて作る worktree (`features/conversation.md` の `new_worktree`) | `chat-<YYYYMMDD-HHMM>` (作った時刻)。同じ名前の worktree かブランチがあれば、`-<k>` (k は 2 から、空いている最小の数) を付ける | 名前と同じ | 本書 |
| 設計の worktree | `design-<issue 番号>`。重なれば `design-<issue 番号>-<k>` | `sukuna/design-<issue 番号>`。名前に `-<k>` を付けたときは同じものを付ける | `features/design-review.md`「設計の作業場所」 |
| 実装の worktree | `issue-<番号>`。重なれば `issue-<番号>-<k>` | `sukuna/issue-<番号>`。名前に `-<k>` を付けたときは同じものを付ける | `features/implementation-flow.md`「worktree を作る」 |

- 開発者が書く名前は 1〜60 字で、英数字と `.`、`_`、`-` だけを使う。先頭は英数字とし、`.lock` で終わる名前と `main` は使えない
- `design-` と `issue-` で始まる名前は、自動フローの worktree のために取っておき、開発者は使えない
- `sukuna` も使えない。自動フローのブランチ (`sukuna/issue-<番号>` など) と同じ名前のブランチは、git が作れないためである
- 元にするのは既定ブランチの最新である。GitHub を使うプロジェクトは `git fetch origin <既定ブランチ>` のあと `origin/<既定ブランチ>` から作る。取得に失敗したら手元の既定ブランチから作り、メッセージ「GitHub から取得できなかったので、手元の既定ブランチから作りました」を出す。GitHub を使わないプロジェクトは手元の既定ブランチから作る。指定できる既定ブランチは `features/project-settings.md`「設定の項目」に従う
- 同じ名前のブランチがあり、どの worktree でも開かれていなければ、そのブランチで作る。このとき `worktrees.branch_created` を偽にし、ブランチはアプリが作ったものとして扱わない。ブランチを新しく作ったときは真にする。既存のブランチを使うときは fetch を行わず、`notice` は `null` にする
- 本書の作る処理は、作った後に依存の導入などのコマンドを実行しない。実装の worktree に固有の準備は `features/implementation-flow.md` に従う

### 消す

消す要求を受けたら、次の順に確かめ、1 つでも当てはまれば消さずに理由を返す。

| 順 | 当てはまるもの | 返す文の例 |
| --- | --- | --- |
| 1 | プロジェクトのディレクトリそのもの | 「プロジェクトのディレクトリは消せません」 |
| 2 | 自動フローが作り、その issue が完了か取り下げになっていない | 「issue #42 の自動フローが使っています。issue が閉じると片付けられます」 |
| 3 | この worktree で会話の AI が動いている (作業中、質問か許可の確認を待っている) | 「会話: 予約 API の壁打ち の AI が動いています。止めてから消してください」 |
| 4 | git でロックされている | 「この worktree はロックされています: <理由>」 |
| 5 | 未コミットの変更がある (追跡していないファイルを含む。無視するファイルは数えない) | 「未コミットの変更があるため消していません (src/a.ts ほか 2 件)」 |
| 6 | 未 push のコミットがある | 「未 push のコミットがあるため消していません」 |

未 push のコミットは、worktree の HEAD から辿れるコミットのうち、変更がまだ既定ブランチにもリモートのブランチにも入っていないものとする。次の順に数える。

1. HEAD から辿れて、どのリモートのブランチにも、手元の既定ブランチにも含まれないコミットを集める (`git rev-list HEAD --not --remotes refs/heads/<既定ブランチ>`)。リモートの無いプロジェクトでは、既定ブランチに入っていないコミットになる
2. 1 のうち、同じ変更のコミットが既定ブランチにあるものを除く (`git cherry <既定ブランチ> HEAD` で先頭が `-` の行)。rebase してから push したときと、設計を直接入れる反映で既定ブランチが先に進んでいたときに当たる
3. 2 で残ったコミットがあっても、HEAD を既定ブランチへ merge した結果の tree が既定ブランチの tree と同じなら、0 とする (`git merge-tree --write-tree <既定ブランチ> HEAD`)。複数のコミットを squash で merge したときに当たる
4. 3 で 0 にならなければ、2 で残ったコミットの数を未 push の数とする

- 2 と 3 で比べる既定ブランチは、手元の `refs/heads/<既定ブランチ>` と、GitHub を使うプロジェクトではあわせて `refs/remotes/origin/<既定ブランチ>` とする。どちらかに入っていれば、入ったとみなす
- 比べる前に fetch はしない。取得していない変更は入っていないとみなすので、消さない側に倒れる
- 3 の merge は、承認した版の合成と同じく、利用者の merge driver・属性・merge の設定を使わずに行う (DESIGN.md「既知の制約」の `git merge-tree`)。衝突したら、入っていないとみなす

決定: 変更が既定ブランチに入ったコミットは、ハッシュが違っても未 push と数えない
理由: rebase してからの push、設計を直接入れる反映、squash の merge は、同じ変更を別のコミットとして既定ブランチに入れる。ハッシュだけで数えると、作業を終えた worktree を、開発者の `dd` も自動の片付けも消せない
採らなかった案: 消すときに強制の指定を使う (本当に入っていない変更も消える)

- issue の worktree で、HEAD がその issue のどれかの merge 済みの PR の先頭のコミットと同じなら、上の 1〜4 によらず、未 push のコミットは無いとする。squash で merge したあとに既定ブランチが同じ行を変えると、3 の merge が衝突して入ったと分からないためである
- 照合する PR は、その issue の全部の PR とする。`issues.pr_url` と、`issue_events` の `design_pr_created` の `prUrl`、`reopened_for_fix` の `previousPrUrl` が当たる
- PR ごとに `gh pr view <URL> --json state,headRefOid` で状態と先頭を取り、`state` が `MERGED` のものだけを使う
- 表の 1〜6 の判定と、merge 済みの PR の先頭の例外は、`src/shared` の 1 つの関数に置き、画面のサーバーとランナーの `flow` の両方が使う (`features/implementation-flow.md`「worktree の片付け」)
- この関数は入出力を持たず、表の 1〜6 の材料と、HEAD がその issue のどれかの merge 済みの PR の先頭と同じかを受け取る。返すのは、消してよいかと理由である。git と `gh` で材料を集めるのは、それぞれのプロセスの Port である
- 未 push の数 (上の 1〜4) は、画面のサーバーの git の Port が数える。ランナーの `flow` も、作業場所の状態を同じ Port で読む (`src/runner/modules/flow/adapter/runner-git.ts`)
- 消せるときは、その worktree で開いているターミナルを終わらせ、`git worktree remove <パス>` で消す。強制の指定は使わない
- 画面のサーバーが消すのは、worktree のフォルダと Git の worktree 登録である。アプリが作ったブランチも、既存のブランチも残す。ランナーの自動フローによる片付けは `features/implementation-flow.md` に従う
- 画面のサーバーは、worktree 単位の共有排他を取得してから、会話と issue の状態を最終検査する。物理削除と会話の移動が終わるまで排他を保ち、会話の開始・再開・作業場所の切替と flow の状態更新も同じ排他を使う
- 画面のサーバーは、現在の HEAD と、その HEAD が指すブランチの参照をロックする。検査した先端とブランチが変わっていないことを確かめてから worktree を消す。状態が変わっていれば消さず、一覧の取り直しを促す
- worktree のフォルダを消したら、`worktrees.removed_at` の記入と会話の移動を同じトランザクションで行う。その worktree を作業ディレクトリにしていた会話は、プロジェクトのディレクトリへ移し、`worktree_id` を空にする。トランザクションは、組み立て時に渡す Unit of Work をユースケースが呼び出す
- 画面のサーバーは、削除の途中経過を `.git/sukuna-worktree-removals/<worktree の id>.json` に置く。フォルダが無くても Git の管理ディレクトリの識別情報を保存する。物理削除が済んだ記録は、DB 更新の成否にかかわらず保存する。フォルダを消した後の DB 更新に失敗しても、この記録を読んで同じ削除要求を再試行できる
- 再試行では、既に消えた Git の記録を処理済みとして扱う。同じパスに作り直された別の worktree やフォルダがあれば触らずに拒否する。全て終わったら途中経過の記録を消す
- フォルダが外で消されて git の記録だけが残る worktree は、一覧に「フォルダがありません」と出す。消すと、git の記録だけを片付ける (`git worktree prune`)

### 書くプロセス

`worktrees` の行を作るプロセスは、`origin` で決まる。開発者の worktree と、一覧でアプリの外で作ったと分かった worktree (`origin = user`) は画面のサーバーが、自動フローの worktree (`origin = flow`) はランナーの `flow` が作る。

- `flow` は、`git worktree add` の前に `worktrees` の行を足す。add に失敗したら、その行の `removed_at` に時刻を入れる。一覧が、作っている途中の worktree を `user` として記録しないためである
- 一覧は、記録に無い worktree のうち、名前が `issue-` か `design-` で始まるものを記録に足さず、一覧にも出さない。自動フローの名前の worktree を `user` として記録すると、自動フローの記録と重なるためである
- 行を足すときは、一意の制約 `worktrees (project_id, path)` (`removed_at` が空の行だけ。DESIGN.md「データスキーマ」) に頼る。一覧を 2 つの端末から同時に開いても、同じ worktree の行は 1 つになる

- `removed_at` は消したプロセスが書く。閉じた issue の残した worktree は、開発者が消すと画面のサーバーが、片付けるとランナーが書く。どちらも `removed_at` が空のときだけ書く条件で更新する (DESIGN.md「データスキーマ」)
- 消した worktree を作業ディレクトリにしていた会話の `cwd` と `worktree_id` は、画面のサーバーが書く。ランナーも書く列なので、`cwd` が消した worktree のパスのときだけ書く条件で更新する

### worktree の一覧の画面

右のウィンドウ「worktree」である (UI_SKETCH.html の `pc-conv--worktree`)。部品のウィンドウで作り、カーソルは行の単位で動く。列は「名前 / ブランチ / 使っているもの」とし、ウィンドウの見出しに列の見出しを置く。

- 先頭の行は「main」(プロジェクトのディレクトリ) とし、その後に作った順に並べる
- 「使っているもの」には、使っている issue (`#42`)、会話の件数 (`会話 2 件`)、どちらも無ければ「会話なし」を書く。未コミットの変更か未 push のコミットがあれば、「未コミット 3」「未 push 2」を添える
- いまの作業場所の行には、印 ● を付ける。作業場所は「作業場所の切り替え」の節で決まる
- worktree の行の後に、メニュー「worktree を作る」(説明は「名前を付けて作る」) を置く
- 最後に、説明の行「● は、いま開いている会話か issue が動いている場所です。」と「main はプロジェクトのディレクトリで、worktree を作らない会話はここで動きます。」を置く

| 操作 | 画面に起きること |
| --- | --- |
| Space k | いまのプロジェクトの一覧を右のウィンドウに開く。プロジェクトが決まらない画面 (一覧、ヘルプ) では、エラーのメッセージ「プロジェクトを開いてから使えます」を出す |
| 行で Enter | 作業場所をその worktree に切り替える。印 ● がその行へ移る (「作業場所の切り替え」) |
| 行で dd | 確認「この worktree を消しますか? (y / n)」を出す。使っている会話かターミナルがあれば「会話 n 件はプロジェクトのディレクトリで続きます。開いているターミナルは終わります」を添える |
| 確認で y、消せた | その行を外して一覧を取り直す。選んだ worktree がその worktree なら解除する (「作業場所の切り替え」) |
| 確認で y、もう無い (404) | 応答の `message` (ふつうは「worktree がありません」) をエラーのメッセージに出し、その行を外して一覧を取り直す。選んだ worktree がその worktree なら解除する (「作業場所の切り替え」) |
| 確認で y、消せない (409 など) | 理由をエラーのメッセージに出す。選んだ worktree と印 ● は変えず、一覧も取り直さない |
| メニュー「worktree を作る」 | 1 行の入力欄を開く。Normal モードの Enter で作る。成功したら、一覧を取り直して、作った worktree の行にカーソルを置く。失敗したら理由をエラーのメッセージに出し、入力欄と書いた名前を残す |

### 作業場所の切り替え

worktree の一覧の行で Enter を押すと、いま主のウィンドウに開いている画面の作業場所を、その worktree に切り替える。main の行は、プロジェクトのディレクトリに切り替える。

| 開いている画面 | 切り替えるもの | 印 ● を付ける行 |
| --- | --- | --- |
| 開発者が始めた会話 (`chat`) | 会話の作業ディレクトリ (`conversations.cwd` と `worktree_id`)。サーバーに保存し、どの端末でも同じになる | 会話の作業ディレクトリ |
| issue (会話・設計・差分の表示) | 切り替えない。メッセージ「issue の作業場所は自動フローが決めます」を出す | issue の担当の会話の作業ディレクトリ |
| そのほか (プロジェクトの画面など) | ブラウザのタブが覚える「選んだ worktree」。プロジェクトの画面の Space g が使う (方針 P3) | 選んだ worktree。選んでいなければ main |

- プロジェクトの画面から開いた一覧を取り終えたとき、タブの「選んだ worktree」が一覧に無ければ、選んだ worktree を解除する。印 ● と Space g は、どちらも main になる
- 解除するのは、ほかのタブの `dd` や自動フローの片付け (`features/implementation-flow.md`「worktree の片付け」) で消えた worktree を、Space g が開こうとしないためである
- 一覧を読み込んでいる間と、取るのに失敗したときは、解除しない
- 一覧の `dd` で、消せたときと、消す worktree がもう無かった (404) ときも、タブの「選んだ worktree」がその worktree なら解除する。会話や issue の画面から開いた一覧でも解除する。プロジェクトの画面の Space g は、どの画面で消したかによらず、選んだ worktree を使うからである。プロジェクトの画面から開いた一覧では、印 ● が main に移る
- 404 は、ほかのタブが先に消し終えたか、記録が無いときに返る
- `dd` の後の解除は、一覧を取り直した結果を待たずに行う。取り直しに失敗したときや、取り直した一覧にまだその worktree があるときは、上の決まりでは解除されないからである
- `dd` で消せなかった (409 など) ときは解除しない。409 の多くは、worktree が残っている場合である。ほかのタブが削除している最中で 409 になったときは、一覧を開き直すと、取り終えたときの決まりで解除される
- 一覧と比べるのは、取り終えた時点の選んだ worktree である。取り始めたあとに選び直した worktree が一覧にあれば、解除しない
- 取得を始めたあとに作った worktree は、その取得の結果では解除しない。作る前に始めた取得の一覧には、作った worktree が無いからである。作ったあとに取り直した一覧で判定する
- 会話の切り替えは、`PUT /api/conversations/:id/workspace` で行う。AI が動いているとき (`working` / `waiting_answer` / `waiting_permission`) は切り替えず、エラーのメッセージに `message` を出す
- 新しい作業ディレクトリは、次に会話の実行を開くときから効く。ランナーは開いている実行を閉じ、次の指示を、保存した `session_id` と新しい作業ディレクトリで再開して届ける (`features/runtime.md`「Agent SDK を包む Port」の再開)。会話の文脈は保つ
- 指示をまだ送っていない会話も切り替えられる。会話を始めてから最初の指示を送る前に切り替えると、既存の worktree で会話を始めたのと同じになる
- スレッドは切り替えられない。スレッドの作業ディレクトリは、分岐したときの元の会話のものである
- 会話の画面の見出しの右に、作業場所を「worktree: <名前>」か「worktree なし」で出す

### ターミナルの画面

主のウィンドウ「ターミナル」である (UI_SKETCH.html の `pc-terminal`)。見出しは「ターミナル  <プロジェクト> / <プロジェクトのディレクトリ | worktree: 名前>」とする。入力のモードのあいだは、見出しの右に「<今のキー> Normal へ」(既定は「Ctrl+] Normal へ」) を出す。入力のモードでは `:h` も Space もプログラムへ送るので、Normal へ戻るキーをアプリの中で調べられないためである。

**開く場所** (BR-060):

| 開いたところ | 作業ディレクトリ | ストックの送り先 |
| --- | --- | --- |
| 会話 (Space g) | その会話の作業ディレクトリ | その会話 |
| issue (Space g) | その issue の実装の会話の作業ディレクトリ。無ければ設計の会話、それも無ければプロジェクトのディレクトリ | その会話 |
| プロジェクトの画面 (Space g) | タブで選んだ worktree (「作業場所の切り替え」)。選んでいなければプロジェクトのディレクトリ | 前に同じ場所で開いたときの送り先。初めてなら無し |

- 同じ作業ディレクトリで動いているターミナルがあれば、新しく作らずにそれを開く。ターミナルは作業ディレクトリごとに 1 つとする
- 同じパスに作り直したディレクトリには、新しいターミナルを開く。パスの表記が異なっても同じディレクトリを指すときは、同じターミナルを開く
- 別の会話から同じ場所のターミナルを開いたときは、送り先をその会話に替える
- シェルは環境変数 `SHELL` (無ければ `/bin/zsh`) をログインシェルとして起動する。環境変数は画面のサーバーのものを引き継ぎ、`SUKUNA_` で始まるものを除き、`TERM=xterm-256color` を設定する

**モード**:

| モード | キーの行き先 | 表示 |
| --- | --- | --- |
| 入力 (ステータス行は TERMINAL) | すべてのキーを中のプログラムへ送る。例外は 2 つある。Ctrl+] (既定。`:tmap` で変えられる。`features/buffer-ui.md`「キーの割り当て」) は Normal モードへ移る。Cmd を押したキーはブラウザに渡す。Ctrl+[ は Esc (`\x1b`) としてプログラムへ送る | xterm.js の端末 |
| Normal | Vim の移動・検索・選択と、Space q / Space c / Space g などのアプリのキー (`features/buffer-ui.md`「ターミナルの Normal モード」)。プログラムへは送らない | 入力のモードと同じ xterm.js の端末に、Normal モードのカーソルのブロックを重ねる |

- 端末の表示の下に、1 行の案内の行を置く。出すのは、シェルが終わったとき、ターミナルが終わっていたとき (画面のサーバーの入れ替え)、つながらないときの 3 つで、出すときはモードを Normal にする。つながらないときは「ターミナルにつながりません」と「再読み込み」のボタンを出し、Normal モードの Enter かボタンのクリックでつなぎ直す。案内の行にはカーソルを置かない
- Normal モードへ移っても、表示は替えない。色も折り返しも入力のモードのまま残し、Normal モードのカーソルを端末のカーソルの位置 (例: プロンプトの次の文字) に置く
- 出力のある最後の行は、端末のカーソルの行か、それより下で文字のある最後の行とする。`G` はこの行へ移る
- Normal モードのあいだに届いた出力も、そのまま端末に書く。表示のスクロールは xterm.js に任せ、表示が末尾にあれば末尾へ動く。選択していないときに限り、カーソルが出力のある最後の行にあれば、カーソルを新しい最後の行へ移す (BR-093 と同じ)。ほかのときは、カーソルを同じ文字に残す。カーソルが表示の外へ出ても表示は戻さず、次の移動のキーでカーソルが見える位置へスクロールする
- スクロールバックの上限を超えて古い行が消えると、カーソルと選択の始まりは同じ文字に付いて行く。消えた行の数は、カーソルと選択の始まりの行に置いた xterm.js の印 (`registerMarker`) の行の変化で知る。公開の API に、古い行が消えたことの通知は無いためである。カーソルの行が消えたら (印が破棄されたら)、残る最初の行へ移る。選択の始まりの行が消えたら、選択を抜ける。代替バッファには古い行が消えることが無いので、印を使わない
- つなぎ直して画面のサーバーから端末の状態を受け取り直すと、選択を抜け、カーソルを端末のカーソルの位置へ移す
- Normal モードに移るときは、端末からフォーカスを外してアプリのキーの受け口へ移し、xterm.js の `disableStdin` を有効にする。キー、マウスの報告、代替バッファでホイールを変えた矢印のキーは、どれもプログラムへ送られない。xterm.js が入力を受けたときに選択を消すことと、表示を末尾へ送ること (`scrollOnUserInput`) も起きない。入力のモードに戻すと `disableStdin` を外し、端末にフォーカスを戻す
- プログラムがマウスの報告を使っているあいだは、クリックとドラッグでカーソルを置けず、選べない。Option を押したドラッグでは選べ、`v` の選択として扱う。そのため Normal モードのあいだだけ xterm.js の `macOptionClickForcesSelection` を有効にし、入力のモードでは Option を押したクリックをプログラムへ渡すよう無効に戻す
- Normal モードのあいだは、xterm.js 自身のカーソルを隠す。端末はフォーカスを持たないので、`cursorInactiveStyle` を `none` にすれば消える。入力のモードに戻すと元に戻す
- Normal モードで i を押すと、選択を抜けて入力のモードに戻り、端末の末尾を表示する
- 箇所を選んで Space q / Space c を押すと、選んだ出力の文を引用にしてストックに入れる。選ばずに押すと、カーソルのある出力の 1 行 (折り返された行のまとまり全体) を引用にする。引用の文は、アプリが端末の行から作る。折り返された行は空白を削らずにつなぎ、全角の文字の折り返しで足された詰め物を除き、つないだ行の末尾の空白だけを削る。引用の種類は `terminal` で、文だけを持ち、出力の位置は持たない。形は `features/stock-thread.md`「引用の持ち方」に従う。送り先が無いときは、エラーのメッセージ「送り先の会話がありません。会話か issue を開いてから押してください」を出す

**画面を閉じたとき** (UC-013 C):

- 画面を閉じるか別の画面へ移ると、WebSocket だけを閉じる。プログラムは動き続け、出力は画面のサーバーが受け取り続ける
- 開き直すと、画面のサーバーが保持する端末の状態 (スクロールバック 10,000 行と画面) を最初に送り、続けて新しい出力を送る
- ブラウザのタブは、開いていたターミナルの id を覚える (方針 P3)。再読み込みしても同じターミナルにつなぐ
- シェルが終わると、そのターミナルに残るジョブを止めてから、案内の行に「[終了しました (コード 0)]」を出す。i を押すと、同じ場所で新しいシェルを開く
- worktree の削除や画面のサーバーの終了では、シェルとそのターミナルで動く前景・バックグラウンドジョブを終了する
- 画面のサーバーを入れ替えると、ターミナルのプログラムは終わる。つなぎ直したときに id が無ければ、案内の行に「ターミナルは終了しています (画面のサーバーが再起動しました)。i で新しく開きます」を出す。AI を止めないこと (BR-069) は、ターミナルには当てはめない

### ターミナルの持ち方

ターミナルは、データベースに記録せず、画面のサーバーのプロセスの中に持つ。プロセスが終わればプログラムも終わるので、記録しても開き直せないためである。

| 持つもの | 中身 |
| --- | --- |
| id | ULID |
| プロジェクト、作業ディレクトリ、送り先の会話 | 開いたときに決めたもの |
| 擬似端末 | `node-pty` で開く。監視役のプロセスが端末のセッションを持ち、シェルの終了後もジョブを止めるまで動く |
| 端末の状態 | `@xterm/headless` の端末。擬似端末の出力をすべて流し込み、つなぎ直したときに `@xterm/addon-serialize` で書き出して送る。スクロールバックは 10,000 行 |
| つないでいる WebSocket | 0 個以上 |
| 終わったときのコードとシグナル | 終わるまでは無し |

- 同時に動かせるターミナルは 20 個までとする。超えると開けず、「ターミナルが 20 個動いています。使わないシェルを exit で終えてください」を返す
- 終わったターミナルは、同じ作業ディレクトリで新しく開くまで残し、最後の出力を読めるようにする。20 個の数には入れない

## API

共通のエラー応答と接続範囲は DESIGN.md「横断規約 > エラー応答」「横断規約 > 接続範囲」参照。この機能だけのコードとして、`worktree_failed` (500。git が worktree を作れなかった) を使う。`features/conversation.md` の会話を始める操作も、同じコードと状態コードを使う。

ブラウザが `Origin` を送るとき、ターミナルを開く API と WebSocket はアプリのオリジンからの接続を受け付ける。異なる場合は 401 `unauthorized` を返す。

### GET `/api/projects/:id/worktrees`

`git worktree list --porcelain` の結果を `worktrees` の記録と合わせて返す。git が知っていて記録に無い worktree (アプリの外で作ったもの) は、`origin = user` で記録に足してから返す。

```json
{
  "worktrees": [
    {
      "id": null, "name": "main", "path": "/Users/me/src/shop-api", "branch": "main", "origin": "main",
      "issue": null, "conversations": [{ "id": "01J...", "title": "予約 API の壁打ち", "runState": "idle" }],
      "uncommittedCount": 0, "uncommittedSample": [], "unpushedCount": 0, "locked": null, "missing": false, "terminalId": "01J..."
    },
    {
      "id": "01J...", "name": "try-cache", "path": "/Users/me/src/shop-api/.claude/worktrees/try-cache", "branch": "try-cache", "origin": "user",
      "issue": null, "conversations": [],
      "uncommittedCount": 3, "uncommittedSample": ["src/a.ts", "src/b.ts", "README.md"], "unpushedCount": 0, "locked": null, "missing": false, "terminalId": null
    }
  ]
}
```

- `origin` は `main` / `user` / `flow` とする。`issue` は `{ "id", "number", "title", "state" }` か `null` とする
- `branch` は、HEAD がブランチを指していなければ `null` とする
- `uncommittedSample` は、未コミットの変更のパスを先頭から 5 件まで返す
- `conversations` は、閉じていない会話のうち、作業ディレクトリがその worktree のものを並べる
- プロジェクトが無いか解除されていれば 404 `not_found`

### POST `/api/projects/:id/worktrees`

- リクエスト: `{ "name": "try-2" }`
- 応答: 201 で、一覧の 1 件と同じ形に `notice` を足す。`notice` は、fetch に失敗して手元の既定ブランチから作ったときの文「GitHub から取得できなかったので、手元の既定ブランチから作りました」で、それ以外は `null` にする。画面は `notice` をメッセージに出す
- 400 `invalid_input`: 名前が規則に合わないか、`design-` か `issue-` で始まるか、`main` か `sukuna` である。`message` に規則を書く
- 409 `conflict`: 同じ名前の worktree かフォルダがある / 同じ名前のブランチがほかの worktree で開かれている
- 500 `worktree_failed`: git が失敗した。`message` に git の出力の最初のエラーの 1 行を入れる

### DELETE `/api/worktrees/:id`

呼ぶのは、worktree の一覧の `dd` と、一覧とプロジェクトの画面の、完了のカラムの issue のカードの `dd` (`features/inbox.md`「閉じた issue のカードの dd」) である。

- 応答: 200 `{ "removedBranch": false, "movedConversationIds": ["01J..."] }`
- 消し終えたら、`inbox` に `changed` を出し、`project_ids` に worktree のプロジェクトを入れる。完了のカラムのカードの補足が、残した worktree を出さなくなるためである (`features/runtime.md`「配信」)
- `removedBranch` は常に `false` とする (「消す」)
- 409 `conflict`: 「消す」の表の 1〜6 に当てはまる。`message` に表の文を入れ、`error.details` に `{ "reason": "uncommitted" | "unpushed" | "flow" | "running" | "locked" | "main", "count": 3, "sample": ["src/a.ts"] }` を入れる
- 404 `not_found`: 記録が無いか、削除とその後の片付けが全て終わっている

### PUT `/api/conversations/:id/workspace`

開発者が始めた会話の作業場所を切り替える (「作業場所の切り替え」)。画面のサーバーは、worktree を確かめてから、ランナーの `POST /conversations/:id/workspace` に渡す。

- リクエスト: `{ "worktreeId": "01J..." | null }`。`null` はプロジェクトのディレクトリである
- 応答: 200 で切り替えが確定した時点の `{ "conversation": <会話の状態> }` (`features/conversation.md` の `GET /api/conversations/:id` と同じ形)
- 404 `not_found`: 会話か worktree が無い / worktree を消してある / worktree のフォルダが無い / worktree が会話と別のプロジェクトのもの
- 409 `conflict`: 会話が `chat` ではない (「worktree を切り替えられるのは、開発者が始めた会話です」) / AI が動いている (「AI が動いているあいだは切り替えられません。止めてから切り替えてください」)
- 503 `runner_unavailable`: ランナーとの接続や返信を失い、この要求の切り替えが確定していない。処理が残っていても、この要求で作業場所が変わることはない
- 500 `internal`: SQLite の障害などで確定を確認できないときは、会話を読み直して作業場所を確認するように `message` で案内する

画面のサーバーは切り替えの要求ごとに UUID を発行し、有効期限と一緒にランナーへ送る。IPC の返信を失っても、共有 SQLite に同じ要求の確定結果があれば 200 を返す。結果がなければ、書き込み用のトランザクション内で再確認してから取消しを記録し、503 を返す。ランナーは取消し済みの要求を確定しない。

ランナーは、会話ごとの 1 列の処理の中で次を行う。

1. AI が `working` / `waiting_answer` / `waiting_permission` なら 409 を返す
2. 開いている実行があれば閉じる。利用枠の戻りを待つタイマーは外さない。戻ったときの再開は、新しい作業ディレクトリで開く
3. 読み取った `cwd` を条件にして `conversations.cwd` と `worktree_id` を更新する。この間に worktree が消されて更新できなければ 409 を返す。要求 ID がある更新では、同じトランザクションで確定時の会話の状態を記録する。コミットの直前に IPC の期限と切断を確認し、コミットが済んだら会話の変化を配信する

結果と取消しは `settings` の `runner-workspace-switch:<要求の UUID>` に保存する。先に記録した結果か取消しを使う。記録は発行から 60 秒間参照できる。期限切れの記録は、次に結果や取消しを書くときに削除する。書き手と排他は `features/runtime.md`「書くプロセスの分担」に従う。

### POST `/api/terminals`

- リクエスト: `{ "projectId": "01J...", "worktreeId": "01J..." | null, "conversationId": "01J..." | null, "cols": 120, "rows": 40 }`。作業ディレクトリは、`worktreeId`、`conversationId`、プロジェクトの順で決める。issue から開くときは、画面が実装の会話の id を渡す。無ければ設計の会話の id を渡し、どちらも無ければ `null` にする (「開く場所」の表)
- 応答: 201 (新しく開いた) か 200 (動いているものを開いた) で `{ "id": "01J...", "cwd": "/Users/...", "label": "worktree: try-2", "conversationId": "01J..." | null, "reused": true }`
- 400 `invalid_input`: `cols` が 2〜500、`rows` が 1〜200 の外
- 404 `not_found`: プロジェクト、worktree、会話のどれかが無い / worktree のフォルダが無い
- 409 `conflict`: 動いているターミナルが 20 個ある

### HEAD `/api/terminals/:id`

WebSocket の接続に失敗したとき、画面はこの API で ID の有無を確かめる。ブラウザの WebSocket API からは、接続を拒んだときの HTTP 状態を取得できないためである。

- `204`: 稼働中か、終了して出力を保持している ID
- `404`: ターミナルの ID が無い
- `401`: オリジンの照合に通らない

レスポンスに本文は無い。サーバーは照合結果をキャッシュさせず、シェルの起動や端末への接続も行わない。

### WebSocket `/ws/terminals/:id`

HTTP と同じ接続範囲を適用する。オリジンの照合に通らなければ upgrade を 401 で断る。id のターミナルが無ければ upgrade を 404 で断る。

フレームはテキストの JSON とする。

| 向き | 形 | 意味 |
| --- | --- | --- |
| 画面 → サーバー | `{ "type": "input", "data": "ls -la\r" }` | キーの入力と貼り付け。`data` は 64 KiB まで。超える貼り付けは画面が分けて送る |
| 画面 → サーバー | `{ "type": "resize", "cols": 120, "rows": 40 }` | 端末の大きさ。最後に届いた大きさを擬似端末に当てる |
| サーバー → 画面 | `{ "type": "snapshot", "data": "<書き出した端末の状態>", "cols": 120, "rows": 40 }` | つないだ直後に 1 回だけ送る |
| サーバー → 画面 | `{ "type": "output", "data": "..." }` | 擬似端末の出力 |
| サーバー → 画面 | `{ "type": "exit", "code": 0, "signal": null }` | プログラムが終わった |
| サーバー → 画面 | `{ "type": "error", "message": "..." }` | 受け付けなかったフレーム (64 KiB を超える入力、形の誤り) |

- 同じターミナルに複数の画面がつながってもよい。出力はすべての画面に送り、どの画面の入力も受け付ける
- 終わったターミナルにつなぐと、`snapshot` と `exit` を続けて送る
- 入力と出力は、ログに出さない (DESIGN.md「横断規約 > ログ」の、会話の本文とファイルの中身と同じ扱い)

## 実装の配置

| 処理 | 層 | 実装先ファイル | 作る / 足す |
| --- | --- | --- | --- |
| 名前の規則と既定の名前 | ドメイン | `src/server/modules/workspace/domain/worktree-rules.ts` | 足す |
| 消してよいかの判定 (「消す」の表の 1〜6、未 push の数え方と merge 済みの PR の例外) | 共有 (純粋な関数) | `src/shared/workspace/worktree-safety.ts` | 足す |
| 一覧 → worktrees, conversations, issues | ユースケース | `src/server/modules/workspace/usecase/list-worktrees.ts` | 足す |
| 作る → worktrees | ユースケース | `src/server/modules/workspace/usecase/create-worktree.ts` | 足す |
| 消す → worktrees, conversations, issues, issue_events。消し終えたあとの `inbox` の `changed` | ユースケース | `src/server/modules/workspace/usecase/remove-worktree.ts` | 足す |
| git の実行 (`worktree list / add / remove / prune`、`status`、`rev-list`、`cherry`、`merge-tree`、`fetch`、現在の HEAD と参照のロック) と、merge 済みの PR の先頭を取る `gh pr view`。未 push の数え方 (「消す」の 1〜4) | インフラ (git と GitHub の Port) | `src/server/modules/workspace/adapter/git-cli.ts` | 足す |
| 利用者の merge driver・属性・merge の設定を使わない `merge-tree` (承認した版の合成と未 push の数え方が使う)。ランナーの `src/runner/modules/workspace/adapter/git-cli.ts` の `isolatedMergeTree` をここへ移し、両方の git の Port が使う | インフラ | `src/shared/workspace/isolated-merge-tree.ts` | 作る |
| 消し終えたことを `inbox` に知らせる口 (`src/server/ws-hub.ts` の `inbox`) を、組み立てで渡す | 組み立て | `src/server/modules/workspace/domain/worktree-ports.ts`、`src/server/modules/workspace/adapter/worktree-dependencies.ts`、`src/server/main.ts`、`src/server/dev.ts` | 足す |
| 画面のサーバーの worktree 削除の途中経過と、Git の管理ディレクトリの識別情報 | インフラ | `src/server/modules/workspace/adapter/worktree-removal-storage.ts` | 足す |
| ターミナルを開く、作業ディレクトリと送り先を決める、数の上限 | ユースケース | `src/server/modules/workspace/usecase/open-terminal.ts` | 足す |
| ターミナルの持ち方 (擬似端末と端末の状態) | インフラ (擬似端末の Port) | `src/server/modules/workspace/adapter/pty-session.ts` | 足す |
| `/ws/terminals/:id` の upgrade とフレームの処理 | API ハンドラ | `src/server/modules/workspace/adapter/terminal-ws.ts` | 足す |
| API ハンドラ (worktree の 3 本とターミナルの作成・照会) | API ハンドラ | `src/server/modules/workspace/adapter/worktree-routes.ts` | 足す |
| 会話の作業場所の切り替え (確かめてランナーに渡す) と、その API ハンドラ | ユースケース、API ハンドラ | `src/server/modules/conversation/usecase/switch-workspace.ts`、`src/server/modules/conversation/adapter/http.ts` | 足す |
| 開いている実行を閉じ、作業ディレクトリを書く → conversations | ユースケース (ランナー) | `src/runner/modules/conversation/usecase/switch-workspace.ts` | 足す |
| 入出力とフレームの Zod のスキーマ | 共有 | `src/shared/api/worktree.ts`、`src/shared/api/terminal.ts` | 足す |
| 右のウィンドウ「worktree」と作業場所の切り替え。部品のウィンドウ (`src/front/items/` の `ItemWindow`) で描く。タブで選んだ worktree。一覧の `dd` の後の解除と取り直し (消せたときと 404 のとき) | UI | `src/front/components/worktree-window.tsx` | 足す |
| ターミナルの画面 (xterm.js、モードの切り替え、つなぎ直し)。Normal モードでは端末の表示を残し、カーソルのブロックの要素を重ね、出力が届いたときに末尾へついて行くかを決め、Space q / Space c で選んだ文を引用にする | UI | `src/front/pages/terminal/terminal-page.tsx` | 足す |
| 端末の口 (`TerminalSurface`) に、行の文字と折り返しの印、端末のカーソルの位置、表示の先頭の行、代替バッファかどうかの読み取り、`scrollToLine`、`select`・`selectLines`・`clearSelection`・`getSelectionPosition`・`onSelectionChange`、フォーカスを外す・戻す、`disableStdin`・`cursorInactiveStyle`・`macOptionClickForcesSelection` の切り替え、セルの大きさ、大きさの変化と代替バッファの出入りと古い行が消えたことの通知を足す。端末のテーマの `selectionBackground` を sel にし、`macOptionClickForcesSelection` を有効にする | UI | `src/front/pages/terminal/terminal-surface.ts`、`src/front/pages/terminal/terminal-client.ts` | 足す |
| 選んだ範囲 (文字の単位か、折り返された行のまとまりの単位) から、引用とコピーの文を端末の行で作る (折り返しのつなぎ方、全角の詰め物、末尾の空白)。入出力を持たない関数 | UI | `src/front/pages/terminal/terminal-lines.ts` | 足す |

- 共有排他の口は `src/shared/workspace/worktree-activity.ts` の `WorktreeActivity` とする。実物は `src/shared/workspace/sqlite-worktree-activity.ts` の `createWorktreeActivity` が作り、両プロセスが状態のディレクトリのパス (`features/operations.md`「データの置き場所」) を渡す。排他には状態のディレクトリの `worktree-leases/<id>.db` を使い、接続を閉じるかプロセスが終わると解除される
- 会話の作成は `SqliteConversationStore.create`、実行は `withWorkspace` で排他を保つ。状態更新の排他はトランザクションのコミットまで保つ。作業場所を切り替える実装は、共有排他の `run` 内で `acquire` に移動元と移動先の worktree の id を渡し、最新の状態確認と条件付き更新まで保つ
- `/ws/terminals/:id` の upgrade は、`/ws` と同じ `ws` の受け口に、パスで分けて足す (DESIGN.md「既知の制約」の `vp dev` の項)
- 使う列 (`worktrees` の `branch_created`・`port_slot`) の定義は DESIGN.md「データスキーマ」参照。`port_slot` は実装の worktree だけが使い、決め方は `features/implementation-flow.md` に従う

## エッジケースの決定

1. **空・最小データ**: worktree を作っていないプロジェクトの一覧は「main」の行とメニューだけになる。出力が空のターミナルで Normal モードへ移ると、カーソルはプロンプトの行に置かれ、`j`・`G` で動ける先はその行だけになる
2. **上限・境界値**: 名前は 1〜60 字。ターミナルは同時に 20 個まで。スクロールバックは 10,000 行で、超えた古い行は Normal モードでも読めない。入力のフレームは 64 KiB まで。端末の大きさは 2〜500 列、1〜200 行
3. **エラー時に利用者へ見えるもの**: 作れないときと消せないときは、理由をエラーのメッセージに出す (「消す」の表と API の節の文)。ターミナルにつながらないときは、端末の表示の下の案内の行に「ターミナルにつながりません」と「再読み込み」を出す (「ターミナルの画面」)。擬似端末は画面のサーバーと同じ OS ユーザーで動き、開発者と同じ権限を持つ。接続には「API」の接続範囲とオリジンの条件を適用する
4. **並行操作・二重実行**: 同じ名前の worktree を 2 つの端末から同時に作ると、git か `worktrees (project_id, path)` の一意の制約が後の方を断り、`conflict` を返す。同じ作業ディレクトリのターミナルを 2 か所から同時に開くと、プロジェクトの中で作業ディレクトリごとに 1 つの処理だけが作り、もう一方は同じターミナルを受け取る。消す確認の後に会話の AI が動き始めていれば、消すときの検査で断る。同じ worktree を 2 つのタブの一覧から続けて消すと、後のタブは、先の削除が終わった後なら 404 を受け取り、消し終えたときと同じく行を外して選んだ worktree を解除する。先の削除の最中なら 409 を受け取り、選んだ worktree は残る (「作業場所の切り替え」)
5. **再表示時の整合**: worktree の一覧は、右のウィンドウを開くたびと、消せたとき、消す worktree がもう無かったとき、作ったあとに取り直す。取り直した行はウィンドウの行を丸ごと置き換え、カーソルは同じ worktree の行へ移す (BR-083、`features/buffer-ui.md`「追記と行の書き換え」の `replaceAll`)。作ったあとだけは、作った worktree の行にカーソルを置く。git の状態はアプリの外でも変わるので、一覧の数は取り直した時点のものとし、消すときは必ず検査し直す
6. **表示の寿命**: 「未コミット 3」などの添え書きは、一覧を取り直したときに入れ替える。「[終了しました]」の案内の行は、同じ場所で新しいシェルを開くまで残す
7. **送る前のデータ**: 作る名前の入力欄は、作るのに失敗しても書いた名前を残す。この入力は会話の書きかけの入力ではないので、サーバーには置かず、閉じると消える。ターミナルに打った文字は、中のプログラムが持つ
8. **状態の移り変わり**: worktree は 作った → (消す) → 消した の 2 つだけを持つ。ターミナルは 動いている → 終わった の 2 つを持つ。開発者が作った worktree は、使う会話を閉じたときに消えることがある (BR-059)
9. **自動で進むこと**: アプリが開発者の worktree を自動で消すのは、会話を閉じたときと削除したときだけである (`features/conversation-lifecycle.md`「閉じた会話の worktree を消す」)。終わったシェルを自動で開き直さない。git の記録だけが残った worktree の片付け (`git worktree prune`) も、開発者が消すときだけ行う
10. **端末と画面をまたぐこと**: worktree の記録は、どの端末でも同じである。ターミナルは画面のサーバーに 1 つあり、どの端末からつないでも同じ出力と入力を共有する。大きさは最後に送った画面のものになる。開いていたターミナルの id とモード、会話を開いていない画面で選んだ worktree は、ブラウザのタブごとに持つ。会話の作業場所はサーバーに置き、どの端末でも同じにする
11. **並びと数え方**: API は main を先頭に、`git worktree list` の出力順で返す。画面の表示順は「worktree の一覧の画面」に従う。未コミットの変更は `git status --porcelain` の 1 行を 1 件と数える。未 push のコミットは「消す」の節の 1〜4 で数える

## テスト方針

| 受け入れ基準 (docs/design/USECASES.md) | レベル |
| --- | --- |
| （US-065）worktree の一覧を開くと、worktree がブランチ、紐づく会話と issue とともに並ぶ | 結合 |
| （US-065）名前を付けて worktree を作ると、新しい worktree ができ、そこで会話かターミナルを始められる | E2E |
| （US-065）未コミットの変更と未 push のコミットが無い worktree を消すと、worktree が消える | 結合 |
| （US-065）未コミットの変更か未 push のコミットがある worktree を消そうとすると、あることが表示され、消されない | 結合 |
| （US-065）コミットが rebase や squash の merge で別のコミットとして既定ブランチに入った worktree は、未 push のコミットがあるとされずに消せる | 結合 |
| （US-065）ほかのタブで消し終えた worktree を一覧で消そうとすると、もう無いことが表示され、そのタブで選んだ worktree が解除される | 単体 |
| （US-068）worktree でターミナルを開いてコマンドを実行すると、出力が表示される | 結合 |
| （US-065）worktree を作れないと、失敗した理由が表示される | 結合 |
| （US-068）ターミナルの入力中に `Ctrl+]` を押すと、Normal モードへ移る | 単体 |
| （US-068）ターミナルの入力中に Normal モードへ移ると、色の付いた出力のまま Vim と同じキーで読め、箇所を選んでストックできる | E2E |
| （US-068）ターミナルを開いたまま画面を閉じても、プログラムは動き続け、開き直すと続きが表示される | 結合 |
| （US-024）ターミナルの入力中に `Ctrl+[` を押すと、`Esc` としてターミナルの中のプログラムへ送られる | 単体 |

- 結合: 画面のサーバーを、本物の SQLite と、git の Port の偽物 (リモートのブランチを状態に持つ。`features/runtime.md`「git の偽物」) で動かす。worktree の一覧・作成・削除は API から確かめる。消せない場合は、未コミットのファイルを持つもの、未 push のコミットを持つもの (どちらも偽物の状態で作る)、自動フローの issue が開いているものの 3 つで、応答の `error.details` 全体を比べる
- 結合 (削除): アプリが作ったブランチも、既存のブランチも、worktree の削除後に残ることを確かめる。配信の `inbox` は購読を偽物にして、消せたときだけ `changed` が `project_ids` 付きで出ることを確かめる。別のブランチや detached HEAD に切り替えていた場合は、現在の HEAD の安全性で判定する。保存してあるブランチの未 push、ロック、ほかの worktree での利用は削除を妨げない
- 結合 (未 push の数え方): git の Port の実物 (`src/server/modules/workspace/adapter/git-cli.ts`) を、本物の git で作った一時のリポジトリで確かめる。HEAD のコミットを rebase して既定ブランチに入れた場合と、2 つのコミットを squash して入れた場合は、未 push の数が 0 になる。2 つのコミットを squash した後に既定ブランチが同じ行を変えた場合は 2 になる。この場合は、利用者の設定に既定ブランチの側を残す merge driver (`merge.<名前>.driver` の設定と `merge=<名前>` の属性) を置いて確かめる。入れていない場合は、入れていないコミットの数になる。この確かめに `merge=union` の属性は使わない。両方の行を残すので merge の結果が既定ブランチと同じにならず、利用者の設定を読む誤りがあっても 0 にならないためである。この呼び出しは E2E が通らないので、`features/runtime.md`「本物の git で確かめる呼び出し」の表に足す
- 結合 (ターミナル): シェルの中のプロセスを止めることを確かめないテストは、擬似端末と、ターミナルのジョブを止める処理を偽物にする (`features/runtime.md`「外界を使うテスト」)。`/ws/terminals/:id` に `pwd` を送ると、偽物の擬似端末がその入力を受け、テストが流した出力が出力のフレームに出ることを確かめる。画面を閉じる行は、WebSocket を切ったあとに偽物の擬似端末から出力を流し、つなぎ直した `snapshot` にその出力があることを確かめる。worktree の削除や片付けでシェルとジョブが終わるテストは、本物の `node-pty` と `ps` を使う。worktree のパスと環境でシェルが開き、`pwd` の出力が届くことは、本物の `node-pty` で 1 件だけ確かめる
- 単体: 入力のモードのキーの扱い (Ctrl+] でモードが変わり、プログラムへは送らない。Ctrl+[ は `\x1b` を送る) を、xterm.js を偽物に替えて確かめる。Normal モードの出力の受け取りを確かめる。末尾の行にいるときだけついて行くことと、古い行が消えたときにカーソルが付いて行くことである。選んだ範囲と、選ばないときのカーソルの行からストックに入る引用の文も確かめる。折り返しの境目の空白が残ることを含める。ほかに次を確かめる。案内の行の 3 つの場面で Normal に移り、Enter とボタンでつなぎ直し、`i` で新しいシェルを開くこと。Normal のあいだプログラムへ何も送らないこと (`disableStdin` とフォーカス)。つなぎ直したときに選択を抜けること。選択のあいだは出力が届いてもカーソルが末尾へついて行かないこと。xterm.js 自身のカーソルを隠し、入力のモードで戻すこと
- 単体 (一覧の `dd`): 右のウィンドウ「worktree」を、API を偽物に替えて描画する。プロジェクトの画面から開いた一覧で、選んだ worktree を `dd` で消し、削除が 404 を返すようにする。偽の一覧は、取り直したあともその worktree を返す (取り直しの結果ではなく `dd` の後の解除で外れることを確かめるため)。エラーのメッセージ「worktree がありません」が出ること、選んだ worktree が解除されて印 ● が main に移ること、一覧を取り直すことを確かめる。409 を返したときは、選んだ worktree と印 ● が変わらないことを確かめる
- E2E: プロジェクトの画面で worktree を作り、一覧のその行で Enter を押して切り替え、Space g でターミナルを開いて `pwd` を実行し、ターミナルに出力が出るまでを確かめる。作業ディレクトリが正しいことは、本物の `node-pty` の 1 件で確かめる

E2E 対象動線: （US-065）名前を付けて worktree を作ると、新しい worktree ができ、そこで会話かターミナルを始められる

E2E 対象動線: （US-068）ターミナルの入力中に Normal モードへ移ると、色の付いた出力のまま Vim と同じキーで読め、箇所を選んでストックできる

`e2e/worktree-terminal.spec.ts` に足す。会話からターミナルを開き、色を付けた 2 行を出すコマンド (`printf`) を実行する。Ctrl+] で Normal モードへ移り、出力の色が残ること (xterm.js の行の文字の色) と、ステータス行が NORMAL になることを確かめる。`k` を 2 回押して出力の 1 行目へ移り、`^` で行の頭へ移って、`v` と `e` で最初の語を選ぶ。Space c で指示を書き、Esc で入力欄を Normal にして Enter でストックに入れる。Space l のストックの一覧に「ターミナル」の件が選んだ語の引用で出ることを確かめる。選んだ状態の画面を撮影する
