# ハーネスの読み込みと版の記録

- 種別: 機能設計書
- 対象 UC: UC-014 (docs/design/USECASES.md)

## 何を作るか

精査・設計・実装の AI と開発者が始めた会話に、設定したハーネスのリポジトリをプラグインとして渡し、AI がどの版のハーネスで動いたかを記録する機能である。ハーネスは、開発の流れに使うスキル・サブエージェント・規約の一式で、Claude Code のプラグインの形のリポジトリ (例: skanehira/harness) にある。

**使う人**: 開発者

**流れ**:

1. 設定の画面の「全体」の節で、ハーネスのリポジトリを書く。GitHub のリポジトリの名前 (例: skanehira/harness)、git の URL、Mac Studio の上の clone の絶対パスのどれでもよい
2. アプリがそのリポジトリを取得し、設定の画面に取得した版とコミットを出す
3. 以後に AI を始めるたびに、アプリはそのときの最新の版をプラグインとして渡し、そのプラグインのスキル (例: harness:dev-impl) を使うよう AI に伝える
4. AI の番が終わるたびに、その番で使った版とコミットを会話の記録に残す
5. ハーネスを直す PR が merge されると、10 分ほどで取り込み、次に始まる AI から新しい版で動く

**主な決まり**:

- ハーネスのリポジトリは、アプリ全体に 1 つだけ設定する。どのプロジェクトの AI にも同じものを渡す (BR-123)
- 設定しないときと、まだ 1 度も取得できていないときは、プラグインを渡さない。AI は端末の Claude Code と同じスキルで動く (BR-123)
- 端末用に入れたハーネスのプラグインは、アプリの AI の実行の中でだけ止める。ユーザーの CLAUDE.md とほかの設定は、これまでどおり読み込ませる
- 動いている AI が使う版は、新しい版を取得しても変えない。新しい版は、次に実行を開くときから使う (BR-124)
- 取得に失敗したら、同じリポジトリで前に取得した版があれば使い続け、設定の画面に失敗の理由を出す
- 使った版は、プラグインが実際に読み込まれたかと合わせて記録する。読み込めなかったときは、その会話の知らせを出す

## 部品と設計手法

| 部品 | 選んだ手法 | 選ばなかった手法と理由 |
| --- | --- | --- |
| ハーネスの取得 (clone・取得・版の展開・片付け) | シーケンス | 状態機械: 取得の状態 (`none`・`preparing`・`ready`・`failed`) は手順の結果を画面に写す値で、次に何をするかを決めない。取得は、どの状態からでも毎回同じ手順を最初からたどり、リポジトリの変更と失敗の分岐は手順の中で決める |
| 実行に渡すもの (プラグイン、端末用のプラグインを止める設定、ハーネスの追加の指示、issue の型の指し方) | デシジョンテーブル | 状態機械: 渡すものは、現在の版の有無と呼び出しの種類だけで決まり、移り変わる状態を持たない |
| 展開した版のディレクトリ | 不変条件 | シーケンス: 消してよいかは、そのときの現在の版と借りている実行だけで決まる |
| 使った版の記録 | 契約 | 不変条件: 記録は番の終わりの記録に足す項目で、守り続ける約束を持たない |
| ハーネスの設定の API と、設定の画面の 2 行 | 契約 | 状態機械: 値の欄の状態は `features/buffer-ui.md`「値の欄」が持ち、本書は値の写し方だけを決める |

## 入出力と振る舞い

### この機能の前提

- 会話の実行を開く手順と、Agent SDK に渡す共通の `options` は `features/runtime.md`「Agent SDK を包む Port」に従う。本書は、ハーネスについて足すものだけを決める
- 精査・設計・実装の AI の最初の指示の文は、`features/issue-flow.md`「精査の AI」「設計の AI」と `features/implementation-flow.md`「実装の AI の最初の指示」が正本である。最初の指示はスキルを接頭辞の無い名前 (`dev-triage` など) で指し、ハーネスによって変えない
- issue の扱いの追加の指示の文は `features/issue.md`「issue の扱いの追加の指示」が正本である。本書は、その中の issue の型のファイルの指し方を持つ
- 設定の画面の作り (`:set`、「全体」の節の行の並び) は `features/operations.md`「設定の画面」に従う。本書は、ハーネスの 2 行の中身を持つ
- ハーネスのリポジトリの形 (`.claude-plugin/plugin.json` の `name` と `version`、スキルの置き場所 `skills/<スキル名>/SKILL.md`) は、ハーネスの側の決まりに従う。sukuna は、この形に合うリポジトリなら fork でも手元の clone でも読む
- 版を選んで固定する画面、プロジェクトごとにスキルを選ぶこと、使った版を画面に出すことは、この機能に含めない

### ハーネスの設定

ハーネスのリポジトリは `settings` のキー `harness_repository` に文字列で持つ。設定していなければキーを持たない。

| 書ける値 | 例 | 取得に使う場所 |
| --- | --- | --- |
| GitHub の `owner/repo` | `skanehira/harness` | `https://github.com/<owner>/<repo>.git` |
| git の URL (`https://`・`ssh://`・`git@<ホスト>:<パス>` で始まる) | `git@github.com:me/harness.git` | 書いたまま |
| 絶対パス (`/` か `~/` で始まる) | `~/dev/github.com/me/harness` | `~/` を開発者のホームディレクトリに直したパス |

- 前後の空白は除く。空にすると、設定を外す
- 上の 3 つの形のどれにも合わないか、500 字を超えると、保存しない
- `owner/repo` の `owner` は英数字と `-`、`repo` は英数字と `.`・`_`・`-` だけを受ける
- 書いた値を Mac Studio の git が取得できるかは、保存のときには確かめない。取得の結果を「ハーネスの版」の行に出す
- 使うのは、取得元の HEAD が指すブランチの先頭のコミットである。GitHub では既定ブランチになる。手元の clone では、取得したときに開いているブランチになる

決定: ハーネスのリポジトリは、アプリ全体に 1 つだけ持つ
理由: ハーネスは開発者の開発の流れそのもので、どのプロジェクトでも同じものを使う。プロジェクトごとに選べるようにする件は、別の issue で扱う
採らなかった案: プロジェクトごとに持つ (登録するたびに同じ値を書くことになり、ハーネスを直したときに全プロジェクトの値を揃える手間が増える)

決定: 取得元が手元の clone でも、そのディレクトリをそのまま渡さず、コミット済みの中身を取得して展開した版を渡す
理由: 手元の clone は、開発者が編集中の未コミットの変更を含むことがある。コミットに無い中身で動かすと、記録したコミットと AI が読んだ中身が食い違う
採らなかった案: 絶対パスのときだけ、そのディレクトリを渡す (版の記録が当てにならなくなる)

### 設定の画面

設定の画面の「全体」の節に、次の 2 行を置く (UI_SKETCH.html の `pc-settings`)。並びは `features/operations.md`「設定の画面」の表に従う。

| 行 | 行の種類 | 値 |
| --- | --- | --- |
| ハーネス | 値の欄。`text`、`allowEmpty` は真 | 設定した値。設定していなければ `未設定` |
| ハーネスの版 | 項目と値の行 (`pair`)。書き換えられない | 下の表 |

「ハーネスの版」の行の値は、`GET /api/settings` の `harness` から次のとおりに作る。`<版>` は `version` で、無ければ `版なし` と出す。`<コミット>` はコミットの先頭の 7 文字である。日時の書き方は、バックアップの行と同じにする (`features/operations.md`「設定の画面」)。

| `status` | `current` | 値 |
| --- | --- | --- |
| `none` | どれでも | `未設定 (端末の Claude Code と同じスキルを使う)` |
| `preparing` | 無い | `取得中` |
| `ready` | ある | `<版> (<コミット>、<preparedAt の日時> から使用)` |
| `failed` | 無い | `取得に失敗: <理由> (<日時>)` |
| `failed` | ある | `<版> (<コミット>)  取得に失敗: <理由> (<日時>)` |

- `preparing` は、そのリポジトリの版がまだ無いときだけ書く (下の「取得の手順」)。そのため `preparing` と版のある組は起きない

| 操作 | 画面に起きること |
| --- | --- |
| ハーネスの行で Enter か `i` を押して書き、Enter | `PUT /api/settings/harness` に書いた値を送る。空なら `null` を送る。成功すると、ハーネスの行に新しい値が出る。値を変えたときは、ハーネスの版の行に `取得中` が出る |
| 書ける形に合わない値で Enter | 応答の `message` をエラーのメッセージに出し、欄を書いているままにする |
| 同じ値のまま Enter | 保存し、すぐに取得し直す。認証を直したあとなどに、10 分を待たずに取り直せる |
| 取得が終わる | 配信の `app` の `settings_changed` を受けて `GET /api/settings` を読み直し、ハーネスの版の行を新しい値に替える |

- 値の欄のキー、保存、失敗の戻し方は `features/buffer-ui.md`「値の欄」に従う
- スマホの画面には出さない。設定は PC だけで行う (BR-080)

### ハーネスの取得

ランナーが、設定したリポジトリを状態のディレクトリの下に取得し、コミットごとに中身を展開する。展開した 1 つのディレクトリを「版のディレクトリ」と呼び、AI の実行にはこのパスを渡す。

| パス (状態のディレクトリから) | 中身 |
| --- | --- |
| `harness/repo.git` | 設定したリポジトリの `git clone --mirror` |
| `harness/versions/<コミット>/` | そのコミットの中身を `git archive` で展開したもの。git の管理のファイルを持たない |
| `harness/versions/<コミット>.tmp-<UUID>/` | 展開の途中のディレクトリ。展開し終えたら `<コミット>/` へ名前を付け替える |

- 現在の版は、いまの設定のリポジトリから最後に展開した版のディレクトリである。ランナーは現在の版を `settings` のキー `harness_state` に書く (下の「取得の状態の記録」)
- 置き場所を状態のディレクトリにするのは、消えてもリポジトリから作り直せるためである。バックアップには含めない

決定: 取得のたびに、コミットごとの版のディレクトリを作り、clone の作業ツリーを書き換えない
理由: AI は、実行のあいだずっと、スキルの本文と規約のファイルを必要になったときに読む。渡したディレクトリを取得で書き換えると、1 つの実行が 2 つの版を混ぜて読み、記録した版と食い違う
採らなかった案: 1 つの clone を取得のたびに更新して渡す (動いている AI の読むファイルが途中で変わる)。版のディレクトリを `git worktree` で作る (clone を作り直すと、残った版のディレクトリの git の管理が壊れる。AI は中身を読むだけなので、git の管理は要らない)

**取得する時機**:

| きっかけ | すること |
| --- | --- |
| ランナーの起動 | 起動の後始末の中で、`harness_state` の現在の版が、いまの設定と同じリポジトリで、そのディレクトリがあれば、それを現在の版として使い始める。片付けをしてから、待たずに取得を始める |
| 前の取得の終わりから 10 分たった | 取得する |
| 画面のサーバーから `POST /harness/refresh` を受けた (設定を保存したとき) | すぐに取得する |

- 取得と片付けは、ランナーの中の 1 つの列で 1 つずつ行う。取得の途中に次の取得のきっかけが来たら、終わってからもう 1 回だけ取得する
- 10 分の間隔は、偽物の時計で進めて確かめる

決定: 取得は、ランナーの起動・10 分ごと・設定の保存のときに裏で行い、AI の実行を開くときには取得しない
理由: 実行を開くたびにネットワークの取得を待つと、AI の開始が取得の時間だけ遅れ、取得の失敗で開始が止まる。ハーネスの変更は PR の merge で入るので、10 分ほどの遅れで足りる
採らなかった案: 段階の AI を始めるたびに取得する (開始が遅れ、開発者が始めた会話と再開には効かない)。ランナーの起動のときだけ取得する (ランナーはコードが変わったときしか入れ替えないので、ハーネスの変更が何日も入らない)

**取得の手順** (シーケンス。送り手はランナー、受け手は git とファイルシステム):

1. 設定に `harness_repository` が無ければ、現在の版を無しにして `harness_state` を `none` で書き、終える
2. 現在の版が、いまの設定と違うリポジトリのものなら、現在の版を無しにする。現在の版が無く、前の状態が同じリポジトリの `failed` でなければ、`harness_state` を `preparing` で書く。それ以外は、ここでは書かない
3. `harness/repo.git` があり、その取得元 (`git -C harness/repo.git config --get remote.origin.url`) が、いまの設定の「取得に使う場所」と違えば、`repo.git` を消す
4. `repo.git` が無ければ `git clone --mirror <取得に使う場所> harness/repo.git` を実行する。あれば `git -C harness/repo.git fetch --prune origin` を実行する
5. `git -C harness/repo.git ls-remote --symref origin HEAD` で、取得元の HEAD が指すブランチを得る。`git -C harness/repo.git rev-parse refs/heads/<ブランチ>^{commit}` で、その先頭のコミットを得る
6. `harness/versions/<コミット>/` が無ければ、`.tmp-<UUID>/` に `git archive <コミット>` を展開し、`<コミット>/` へ名前を付け替える
7. `<コミット>/.claude-plugin/plugin.json` を読む。JSON として読めて、`name` が空でない文字列なら、`version` (文字列でなければ無し) と合わせて、その版を現在の版にする
8. `harness_state` を `ready` にする。現在の版が替わったら、片付けをする (下の「展開した版のディレクトリ」)

- git は、環境変数 `GIT_TERMINAL_PROMPT=0` を付けて起動する。認証の入力を待って止まらないためである。認証は Mac Studio の git の設定 (`gh` の認証の手伝いなど) に任せる
- 1 つの git のコマンドが 120 秒で終わらなければ止め、失敗として扱う
- 3〜7 のどこかで失敗したら、`harness_state` を `failed` にし、現在の版は変えない。理由は次のとおりに書く
  - git のコマンドが失敗したら、git の出力の 1 行目
  - 5 で取得元の HEAD がブランチを指さない (手元の clone が detached HEAD の) ときは、「取得元の HEAD がブランチを指していません」
  - 7 で `plugin.json` を読めないか、読めても形が違うときは、「.claude-plugin/plugin.json を読めません」
  - ファイルの操作 (消す・名前の付け替え・ディレクトリの作成) が例外を投げたら、例外の文の 1 行目。7 の読み取りの例外は、上の 7 の理由にする。どちらの例外も、ランナーのログに出す
- 前と同じリポジトリで同じ理由の失敗なら書き直さず、`error.at` は最初に失敗した時刻のまま残す
- 3〜5 で失敗したら、`repo.git` を消す。次の取得は clone からやり直す。途中で止めた clone や壊れた clone を残さないためである
- 失敗のあとも、10 分の間隔の取得は続ける
- `harness_state` は、中身が前と変わるときだけ書く。書いたら、ランナーの知らせ `harness` を出す。中身の変わらない 10 分ごとの取得では、書き込みも知らせも起きない
- `harness_state` が無いことは、`none` を書いたのと同じ中身として扱う。一度も設定していないランナーは、起動のたびに書き込みも知らせも出さない

**取得の状態の記録**: ランナーは `settings` のキー `harness_state` に次の JSON を書く。形は `src/shared/settings/harness.ts` の Zod のスキーマが正本である。

```ts
type HarnessState = {
  repository: string | null; // 取得に使った設定の値 (harness_repository のまま)
  status: "none" | "preparing" | "ready" | "failed";
  current: { name: string; version: string | null; commit: string; path: string; preparedAt: number } | null; // commit は 40 文字、path は版のディレクトリの絶対パス、preparedAt はその版を現在の版にした時刻
  error: { message: string; at: number } | null; // status が failed のときだけ値を持つ
};
```

- `harness_state` の `repository` が、いまの `harness_repository` と違うあいだは、まだ新しい設定で取得していない。画面のサーバーはこのとき `status` を `preparing`、`current` を無しとして返す。ランナーも、設定を保存してから手順 2 を終えるまでのあいだ、前のリポジトリの版を実行に渡さない

### 実行に渡すもの

ランナーは、AI の実行を呼ぶたびに、そのときの現在の版から次の表のとおりに渡すものを決める。表の `options` の列は Claude Code の会話の渡し方である。Codex の会話は、同じ行で「渡す」とした版を、`features/provider.md`「ハーネスの渡し方」の作りで渡す。会話の実行は、開くときに決めたものを閉じるまで使う。再開のたびに決め直す (DESIGN.md「既知の制約」の、再開で設定が戻らない項と同じ扱い)。

| 現在の版 | 呼び出しの種類 | `options.plugins` | `options.settings.enabledPlugins` | ハーネスの追加の指示 | issue の型のファイル |
| --- | --- | --- | --- | --- | --- |
| ある | 会話の実行 (開発者が始めた会話、スレッド、精査・設計・実装) | `[{ type: "local", path: <版のディレクトリ> }]` | `{ "harness@harness": false }` | 版があるときの文 | `<版のディレクトリ>/skills/dev-spec/references/issue-template.md` |
| ある | 一覧だけを取る呼び出し (`features/runtime.md`「候補の一覧の取り方」) | 会話の実行と同じ | 会話の実行と同じ | (使わない) | (使わない) |
| 無い | 会話の実行 | 渡さない | 渡さない | 版が無いときの文 | 文「dev-spec のスキル (接頭辞の無い名前で見つからなければ harness:dev-spec) のディレクトリにある references/issue-template.md」 |
| 無い | 一覧だけを取る呼び出し | 渡さない | 渡さない | (使わない) | (使わない) |
| どれでも | 1 回きりの呼び出し (要約と題名) | 渡さない | 渡さない | (使わない) | (使わない) |

- `options.settings` は、`cleanupPeriodDays` (`features/runtime.md`) と同じオブジェクトに入れる。`settingSources` は渡さないままにし、ユーザーの設定を読ませる
- `plugins` で渡したプラグインと同じ名前のプラグインが端末用に入っていれば、渡した方だけが読み込まれる。`enabledPlugins` で `harness@harness` を止めるのは、取得したリポジトリの `name` が `harness` と違うとき (名前を変えた fork など) にも、端末用のハーネスが並んで読み込まれないようにするためである。止めても、渡したプラグインは読み込まれる (FEASIBILITY.md「PoC 結果 > agent-sdk-harness-plugin」)
- 現在の版が無いときに `enabledPlugins` を渡さないのは、端末用に入れたハーネスのプラグインが、そのときの唯一のスキルの置き場所になりうるためである
- 現在の版が替わったら、ランナーは覚えたスキルの一覧をすべて消す (`features/runtime.md`「候補の一覧の取り方」)。入力欄の補完に、新しい版のスキルが出るようにするためである

決定: issue の型のファイルは、現在の版があるときは版のディレクトリの絶対パスで指す
理由: 追加の指示は、実行を開くたびに作り直すので、その実行に渡した版のパスを書ける。AI は、スキルを起動していなくてもそのファイルを読める
採らなかった案: スキルの名前で指す (スキルを起動していない AI は、プラグインのスキルのディレクトリを知らない)

### ハーネスの追加の指示

ランナーは、会話の実行を開くたびに、次の文を追加の指示として渡す (`features/conversation.md`「AI の実行の設定」)。`<name>` は現在の版の `plugin.json` の `name` である (例: `harness`)。

版があるとき:

```text
このセッションには、ハーネスのプラグイン <name> を読み込んでいます。
- 指示や手順が、スキルやサブエージェントを接頭辞の無い名前 (dev-triage、dev-impl、review-impl など) で指していても、<name>: の付いた同じ名前のもの (<name>:dev-triage など) を使ってください。
- <name>: の付いたものが無いときだけ、接頭辞の無い名前のものを使ってください。
```

版が無いとき:

```text
指示や手順が指すスキル (dev-triage、dev-impl など) が接頭辞の無い名前で見つからないときは、名前の前にプラグインの名前の付いた同じ名前のスキル (harness:dev-triage など) を使ってください。
```

- 最初の指示はスキルを接頭辞の無い名前で指し、ハーネスの有無で変えない。どのスキルを使うかは、この追加の指示が実行ごとに決める
- 版が無いときの文は、端末用のハーネスのプラグインだけにスキルがある環境 (手元のスキルを外したあと) でも、最初の指示のスキルを見つけさせるためにある

決定: どのスキルを使うかは、最初の指示ではなく、実行を開くたびに渡す追加の指示で伝える
理由: 最初の指示は会話の記録に残り、再開したあとも同じ文が読まれる。一方、渡す版は実行を開くたびに決まる。最初の指示にプラグインの名前を書くと、設定を外したときや名前の違う fork に替えたときに、再開した会話が無いスキルを指す。手元のスキルが残る環境では、接頭辞の無い名前は手元のスキルを指すことがあるので、渡した版のスキルを使うよう実行ごとに伝える (FEASIBILITY.md「PoC 結果 > agent-sdk-harness-plugin」)
採らなかった案: 最初の指示でスキルをプラグインの名前の付いた名前で指す (再開したあとに、渡した版と指示の名前が食い違う)。接頭辞の無い名前だけで指し、追加の指示を渡さない (手元のスキルが残る環境で、記録した版と使ったスキルが食い違う)

### 使った版の記録

AI の番が終わるたびに、その番の実行に渡した版を、会話の記録 `turn_end` の `payload` の `harness` に書く。現在の版が無いまま開いた実行の番では、`harness` を書かない。

```ts
type TurnEndHarness = {
  name: string; // plugin.json の name
  version: string | null; // plugin.json の version
  commit: string; // 40 文字のコミット
  loaded: boolean; // その番の init の plugins に、渡した版のディレクトリのパスがあった
};
```

- `loaded` は、その番の `init` で受けたプラグインの一覧 (`features/runtime.md` の `AgentOutput` の `init` の `plugins`) に、渡したパスと同じパスの行があれば真にする。パスは、両方を実体のパス (`realpath`) に直して比べる (DESIGN.md「既知の制約」の `/var` と `/private/var` の項)。`init` を受ける前に終わった番では偽にする
- 実行を開いて最初に受けた `init` に渡したパスが無ければ、ランナーはその会話の知らせ (`notice`、`level` は `error`) を 1 回だけ出す。文は「ハーネスのプラグインを読み込めませんでした: <理由>」とし、理由は `init` の `plugin_errors` のうちそのパスの行の `message`、無ければ「理由は分かりません」とする
- 記録は会話の記録だけに置き、issue の記録 (`issue_events`) には写さない。issue の段階の AI がどの版で動いたかは、その issue の会話の `turn_end` から読む。自動フローの指標も、この記録を読んで段階の取り組みの版を決める (`features/flow-metrics.md`「版の帰属」)

決定: 使った版は、番の終わりの記録 `turn_end` に書く
理由: 実行は再開のたびに開き直すので、1 つの会話の中でも番ごとに版が替わりうる。番の終わりに書けば、開発者が始めた会話を含むどの会話でも、どの結果がどの版で出たかを番の単位で辿れる。記録の種類を増やさないので、会話の本文と一覧の決まりも変わらない
採らなかった案: `issue_events` の `ai_started` に書く (開発者が始めた会話に記録が無い。指示を送った時点の版で、実行が開いたときの版と食い違うことがある)。`conversations` に列を足す (最後の版しか残らない)

### 展開した版のディレクトリ

版のディレクトリは、次の約束を守って消す。約束はランナーの取得の処理 (`src/runner/modules/settings/usecase/harness.ts`) が守る。

| 約束 | 崩れうる操作 | 守り方 |
| --- | --- | --- |
| 現在の版のディレクトリは消さない | 片付け | 片付けは現在の版を除いて消す |
| 開いている実行 (会話の実行と一覧だけを取る呼び出し) が使う版のディレクトリは消さない | 片付け | 実行を開くときに版を借り、閉じるときに返す。借りている数が 1 以上の版は消さない |
| 展開の途中のディレクトリと、現在の版にする前のディレクトリは消さない | 片付け | 片付けは取得と同じ列で行い、取得の途中には走らない |
| 現在の版でも借りてもいない版のディレクトリは残さない | 取得、実行を閉じる、ランナーの起動 | 現在の版が替わったあと、実行を閉じて借りている数が 0 になったあと、ランナーの起動の後始末で、`harness/versions/` の下を片付ける。`.tmp-` を含む展開の途中のディレクトリも、このときに消す |

- ランナーの起動の後始末では、開いている実行が無いので、現在の版のほかはすべて消す
- 借りている数はランナーのメモリに持つ。ランナーの再起動で実行はすべて閉じるので、残す必要が無い
- 止まった会話を再開すると、そのときの現在の版で開き直す。前に使った版のディレクトリが消えていても、再開には影響しない。最初の指示も追加の指示も、版のディレクトリのパスを再開をまたいで持ち越さないためである

## API

`/api/settings` の下の API は `src/server/modules/settings/adapter/routes.ts` に置く (`features/operations.md`「実装の配置」)。エラーの形と共通のコードは DESIGN.md「横断規約 > エラー応答」に従う。

### `GET /api/settings` の `harness`

`features/operations.md`「GET /api/settings」の応答に、次の `harness` を足す。

```json
{
  "harness": {
    "repository": "skanehira/harness",
    "status": "ready",
    "current": { "name": "harness", "version": "0.1.0", "commit": "40c3e04f0d6a2b1c9e8f7a6b5c4d3e2f1a0b9c8d", "preparedAt": 1796800863953 },
    "error": null
  }
}
```

- `repository` は `harness_repository` の値で、設定していなければ `null` である
- `status`・`current`・`error` は `harness_state` から写す。`current` の `path` は返さない
- `repository` が `null` なら、`status` を `none`、`current` と `error` を `null` にする
- `harness_state` の `repository` が `harness_repository` と違うか、`harness_state` が無ければ、`status` を `preparing`、`current` と `error` を `null` にする

### `PUT /api/settings/harness`

ハーネスのリポジトリを設定する。

```json
{ "repository": "skanehira/harness" }
```

- `repository` は文字列か `null` である。前後の空白を除いて空なら `null` と同じに扱い、設定を外す
- 200: `settings` の `harness_repository` を書き (`null` ならキーを消し)、上の `GET /api/settings` の `harness` の形を `{ "harness": ... }` で返す。値が前と同じでも、ランナーのソケットの `POST /harness/refresh` を送り、配信の `app` の `settings_changed` を送る
- 400 `invalid_input`: 書ける形に合わないか 500 字を超える。`message` は「ハーネスのリポジトリは、owner/repo、git の URL、/ か ~/ で始まる絶対パスのどれかで書いてください。」とする
- ランナーに `POST /harness/refresh` が届かなくても 200 を返す。ランナーは次の 10 分の取得か起動のときに、新しい設定で取得する

### ランナーとのやりとり

- 画面のサーバーからランナーへ `POST /harness/refresh` (入力も出力も無し) を送る。ランナーは「取得する時機」の表のとおりに取得を始め、取得の終わりを待たずに 204 を返す
- ランナーは `harness_state` を書いたら、ランナーの知らせ `{ "kind": "harness" }` を出す。画面のサーバーは、受けたら配信の `app` の `settings_changed` を送る

## 実装の配置

| 処理 | 層 | 実装先ファイル | 作る / 足す |
| --- | --- | --- | --- |
| ハーネスの設定の値の検査と取得に使う場所への直し方、`HarnessState` の Zod のスキーマ、「ハーネスの版」の行の値の作り方 → settings | 共有 | `src/shared/settings/harness.ts` | 作る |
| `GET /api/settings` の応答のスキーマに `harness` を足す | 共有 | `src/shared/settings/settings-schema.ts` | 足す |
| `GET /api/settings` の `harness` と `PUT /api/settings/harness` のハンドラ | API ハンドラ | `src/server/modules/settings/adapter/routes.ts` | 足す |
| `harness` の組み立て (`harness_repository` と `harness_state` から) → settings | ユースケース | `src/server/modules/settings/usecase/get-settings.ts` | 足す |
| ハーネスの設定の保存、ランナーへの知らせ、`settings_changed` の配信 → settings | ユースケース | `src/server/modules/settings/usecase/save-harness.ts` | 作る |
| ランナーの知らせ `harness` を受けて `settings_changed` を配る | インフラ | `src/server/ws-hub.ts` | 足す |
| `POST /harness/refresh` と知らせ `harness` のスキーマ | 共有 | `src/shared/ipc.ts` | 足す |
| 取得の git の Port (`clone --mirror`、`fetch --prune`、`config --get remote.origin.url`、`ls-remote --symref`、`rev-parse`、`archive` の展開) | ドメイン | `src/runner/modules/settings/domain/harness-git.ts` | 作る |
| 取得の git の実物 (`GIT_TERMINAL_PROMPT=0`、120 秒の期限) | アダプター | `src/runner/modules/settings/adapter/harness-git.ts` | 作る |
| 取得の手順、10 分の間隔、取得と片付けの列、現在の版、版の貸し借り、片付け → settings (`harness_state`) | ユースケース | `src/runner/modules/settings/usecase/harness.ts` | 作る |
| 取得のファイルの操作 (版のディレクトリの一覧・名前の付け替え・削除、`plugin.json` の読み取り)、`settings` の `harness_repository` と `harness_state` の読み書き、`init` のパスとの実体のパスでの比べ方 | アダプター | `src/runner/modules/settings/adapter/harness-files.ts` | 作る |
| ハーネスの追加の指示の文 (版があるとき・無いとき) | ドメイン | `src/runner/modules/settings/domain/harness-instructions.ts` | 作る |
| ランナーの組み立てで、取得の処理を起動の後始末とつなぎ、追加の指示を登録し、`POST /harness/refresh` を受ける | インフラ | `src/runner/app.ts` | 足す |
| 実行を開くときに現在の版を 1 回だけ借り、その版から `OpenParams.harness`、ハーネスの追加の指示、issue の型のファイルの指し方を作る (追加の指示を作る処理にも借りた版を渡す)。閉じるときに返す。`turn_end` の `harness` と読み込めなかった知らせ。版が替わったら覚えたスキルの一覧を消す | ユースケース | `src/runner/modules/conversation/usecase/run-options.ts`、`src/runner/modules/conversation/usecase/runtime.ts` | 足す |
| `OpenParams.harness` と `init` の `plugins`・`pluginErrors` の型 | ドメイン | `src/runner/modules/conversation/domain/agent-port.ts` | 足す |
| `options.plugins` と `options.settings.enabledPlugins` を渡す (会話の実行と一覧だけを取る呼び出し) | アダプター | `src/runner/modules/conversation/adapter/claude-agent-sdk.ts` | 足す |
| `init` の `plugins` と `plugin_errors` を写す | アダプター | `src/runner/modules/conversation/adapter/sdk-message-mapping.ts` | 足す |
| `turn_end` の `payload` の `harness` のスキーマ | 共有 | `src/shared/events.ts` | 足す |
| 偽物の AI の `init` の `plugins` と台本の `plugin_load` (`features/runtime.md`「偽物 (`ScriptedAgent`)」) | 共有のスキーマとインフラ | `src/shared/agent-script.ts`、`src/runner/modules/conversation/adapter/scripted-agent.ts` | 足す |
| 精査・設計・実装の最初の指示から、スキルのファイルのパスを外す | ドメイン | `src/runner/modules/flow/domain/instructions.ts`、`src/runner/modules/flow/domain/impl-instructions.ts` | 足す |
| issue の扱いの追加の指示の issue の型のファイルの指し方 | ドメイン | `src/runner/modules/issue/domain/issue-instructions.ts` | 足す |
| 設定の画面のハーネスの 2 行 | UI | `src/front/pages/settings.tsx` | 足す |

## エッジケースの決定

1. 空・最小データ: 設定していなければ、プラグインを渡さず、記録も書かない。「ハーネスの版」の行は `未設定 (端末の Claude Code と同じスキルを使う)` と出す。`plugin.json` に `version` が無ければ版を無しとし、行に `版なし` と出す。`plugin.json` が無いか `name` が無いリポジトリは、取得の失敗として扱う
2. 上限・境界値: 設定の値は 500 字まで。git の 1 つのコマンドは 120 秒まで。取得の間隔は、前の取得の終わりからちょうど 10 分で次を始める。版のディレクトリは、現在の版と借りている版の数だけ残る
3. エラー時に利用者へ見えるもの: 書ける形に合わない値は 400 で、エラーのメッセージに出す。取得の失敗は「ハーネスの版」の行に理由と日時を出す。同じリポジトリの版があれば、それを使い続ける。プラグインを読み込めなかった実行は、その会話の AI 側の知らせ (`features/notices.md`「AI 側の知らせ」) に出す。取得の失敗は特定の会話に結び付かないので、通知には出さない
4. 並行操作・二重実行: 取得と片付けは 1 つの列で 1 つずつ行い、取得の途中のきっかけはまとめて 1 回にする。取得の途中に実行を開くと、その時点の現在の版を借りる。展開は途中のディレクトリに書いてから名前を付け替えるので、借りた版のディレクトリが書きかけになることは無い。同じコミットの版のディレクトリが既にあれば、展開し直さない。設定を 2 つの端末から続けて保存したら、後の値を残し、取得は後の値で行う
5. 再表示時の整合: 設定の画面は `settings_changed` を受けるたびと、開き直すたびに `GET /api/settings` を読み直す。ハーネスの行を書いているあいだは、その欄の値を書き換えない (`features/buffer-ui.md`「値の欄」)
6. 表示の寿命: 「ハーネスの版」の行の `取得に失敗` は、次の取得が成功するまで出し続ける。プラグインを読み込めなかった知らせは、AI 側の知らせの寿命に従う
7. 送る前のデータ: 書いているハーネスの欄の値は、Enter で送るまでタブの中だけにある。Esc で捨てる (`features/buffer-ui.md`「値の欄」)
8. 状態の移り変わり: 取得の状態は「取得の手順」の順に移る。設定を外すと次の取得で `none` になり、以後に開く実行にはプラグインを渡さない。リポジトリを替えると、新しいリポジトリの版ができるまでプラグインを渡さない。動いている実行は、開いたときの版のまま動き続ける (BR-124)
9. 自動で進むこと: ランナーの起動、前の取得の終わりから 10 分ごと、設定の保存のときに、開発者の操作なしに取得する。現在の版が替わったとき、実行を閉じたとき、ランナーの起動のときに、版のディレクトリを片付ける。取得に失敗した clone は消し、次の取得で clone し直す
10. 端末と画面をまたぐこと: ハーネスの設定と取得の状態はサーバーに持ち、どの端末の設定の画面にも同じに出る。端末の Claude Code に入れたハーネスのプラグインは、sukuna の AI の実行の中でだけ止め、端末では止めない
11. 並びと数え方: 取得の間隔は、前の取得が終わった時刻から数える。「ハーネスの版」の行の日時は、その版を現在の版にした時刻 (`preparedAt`) と、同じ理由で失敗し始めた時刻 (`error.at`) である。中身の変わらない取得では、どちらの時刻も変えない

## テスト方針

| 受け入れ基準 (docs/design/USECASES.md) | レベル |
| --- | --- |
| （US-086）設定の画面のハーネスの行にリポジトリを書いて Enter を押すと、ハーネスの版の行に取得した版とコミットが出る | E2E |
| （US-086）ハーネスを設定すると、次に始まる精査・設計・実装の AI と開発者が始めた会話に、そのリポジトリの最新の版がプラグインとして渡り、端末用に入れたハーネスのプラグインは止められる | 結合 |
| （US-086）ハーネスを設定すると、AI の実行に、プラグインの名前の付いたスキル (例: harness:dev-impl) を使うよう指示が渡る | 単体 |
| （US-086）AI の番が終わるたびに、その番で使ったハーネスの版とコミットと、プラグインを読み込めたかが会話の記録に残る | 結合 |
| （US-086）ハーネスを設定していないときは、AI にプラグインを渡さず、スキルが接頭辞の無い名前で見つからなければプラグインの名前の付いたスキルを使うよう指示が渡る | 単体 |
| （US-086）ハーネスのリポジトリを取得できないときは、ハーネスの版の行に失敗の理由が出て、同じリポジトリで前に取得した版があればそれを使い続ける | 単体 |
| （US-086）ハーネスの新しい版を取得しても、動いている AI は開いたときの版のまま動き、次に開く実行から新しい版を使う | 単体 |

E2E 対象動線: （US-086）設定の画面のハーネスの行にリポジトリを書いて Enter を押すと、ハーネスの版の行に取得した版とコミットが出る

- E2E は、テストが一時ディレクトリに作った git のリポジトリ (`.claude-plugin/plugin.json` を持つ) の絶対パスを書く。取得は本物の git で行う
- 結合は、本物の SQLite と Agent SDK の偽物 (`ScriptedAgent`) で確かめる。偽物が `OpenParams` を覚え、`init` の `plugins` を返す決まりは `features/runtime.md`「偽物 (`ScriptedAgent`)」に従う。取得の git は Port の偽物にする
- `options.plugins` と `options.settings.enabledPlugins` の組み立ては、Agent SDK の `query` を偽物にした `claude-agent-sdk.ts` のアダプタのテストで確かめる。結合のテストは `OpenParams` までしか見ないためである
- 取得の処理の単体は、取得の git の Port の偽物と偽物の時計で確かめる。この偽物はテストの中で作り、`src/test/fake-git.ts` の状態は使わない (`features/runtime.md`「git の偽物」の例外)
