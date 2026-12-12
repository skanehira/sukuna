<!-- product-mode: webapp -->
# sukuna 設計書

- 種別: 設計書

## 目的とスコープ

Claude Code と Codex のエージェントを、プロジェクト・issue・会話の単位で動かして見張るための Web アプリを作る。プロジェクトの既定は設定で選び、開発者が始めた会話では途中でも切り替えられる (`features/provider.md`)。Mac Studio に常駐させ、Tailscale につないだ PC のブラウザから、Vim と同じ操作感で使う。スマホやタブレットなど、タッチで操作する端末のブラウザからは、スマホ専用の画面で使う。使うのは開発者 1 人である。

作るもの:

- 会話で AI に作業を頼み、発言・ツールの実行・差分を読み、質問に答える (UC-002〜UC-006)
- PC ではワークスペースを選び、そこに所属するプロジェクトの会話と issue をボードで見る (UC-001、UC-014)
- issue を作ると、精査・設計・設計レビュー・実装・merge までを AI が進める自動フロー (UC-007〜UC-012)
- worktree、ターミナル、プロジェクトの設定、アプリの導入と保守 (UC-013〜UC-015)
- スマホの画面で、自分待ちの会話と issue を見つけ、返事・承認・停止・issue の作成をする (UC-016、`features/phone.md`)。設定・利用量・ターミナル・worktree・GitHub の取り込み・確定した issue の編集・サブエージェントの表示は PC だけで行う (BR-080)

初期版でやらないこと:

- ブラウザの通知 (Web Push と Service Worker)。アプリは `http://macstudio:<port>` で開き、対応が要る変化は、画面の右上の通知の領域とタブの題名の件数で知らせる (`features/notices.md`)。通知を出す判定と記録は作るので、HTTPS で開く構成にしたときは、通知の送信と購読だけを足す
- iPhone への通知
- タブレット専用の画面。iPad などのタブレットには、スマホの画面を画面の幅いっぱいに出す (`features/phone.md`「端末の判定」)。スマホより大きい画面に合わせた画面は、別に設計する
- ダークテーマ (アプリ全体の明暗の切り替え)。ターミナルの画面だけは暗い配色に固定する (`features/worktree-terminal.md`「ターミナルの画面」)
- 複数人での利用

## アーキテクチャと技術選定

### 全体構成

プロセスは 2 つに分ける。画面のサーバーを入れ替えても AI を止めないためである (BR-069)。

```mermaid
flowchart LR
  B[ブラウザ<br>React の SPA] -- HTTP / WebSocket --> S[画面のサーバー<br>Hono]
  S -- Unix ドメインソケット --> R[ランナー<br>Agent SDK と Codex app-server]
  S --- D[(SQLite)]
  R --- D
  R -- 子プロセス --> C[Claude Code]
  R -- 子プロセス --> X[Codex CLI]
  R -- gh / git --> G[GitHub とリポジトリ]
  S -->|MagicDNS 名の取得| T[Tailscale CLI]
```

| プロセス | 役割 |
| --- | --- |
| 画面のサーバー | SPA の配信、API、WebSocket での配信、接続範囲の制御、ファイルの読み取りと検索、ターミナル、Web Push の送信。開発者の操作で行う `git` と `gh` の実行 (worktree の一覧・作成・削除、設計の差分、PR の取得と投稿、issue の取り込み) |
| ランナー | 会話ごとの AI の実行 (Claude Code は Agent SDK、Codex は `codex app-server`)、会話のイベントの保存、自動フローの進行、AI がツールで渡した質問の受け取り (`features/recap.md`「質問の受け取り」)、利用枠の戻りを待つタイマー |

- 2 つのプロセスは同じリポジトリの別の入口から起動する。データは同じ SQLite のファイルを共有する
- 画面のサーバーからランナーへの操作 (指示の送信、停止、分岐など) は、Unix ドメインソケットの上の HTTP で送る
- ランナーから画面のサーバーへは、同じソケットの上の配信 (改行区切りの JSON) で「どの会話・issue が変わったか」を知らせる。中身は SQLite から読む。画面のサーバーが再起動しても、保存済みの通し番号から読み直せる
- ランナーが再起動したときの扱いは「横断規約 > ランナーの再起動」に書く

### 層と依存の向き

`fullstack-worker-template` の構成に、ランナーを足す。

| ディレクトリ | 中身 |
| --- | --- |
| `src/front` | SPA。`pages`、`components`、`buffer` (画面の土台のうち Vim のバッファ、キー、ウィンドウの並び)、`items` (画面の土台のうち部品のウィンドウと値の欄)、`phone` (スマホの画面。`buffer` のキーとウィンドウ、`items` を使わない)、`lib` (API・配信・状態と、会話の行の組み立て。PC とスマホが共有する) |
| `src/server` | 画面のサーバー。`main.ts` (入口)、`app.ts` (組み立て)、`modules/<コンテキスト>/{domain,usecase,adapter}`。プロセスに 1 つだけ置く部品として `runtime.ts` (データベースの接続と WebSocket の受け口)、`ws-hub.ts` (配信)、`runner-link.ts` (ランナーとの接続) |
| `src/runner` | ランナー。`main.ts` (入口)、`app.ts` (組み立て)、`modules/<コンテキスト>/{domain,usecase,adapter}` |
| `src/shared` | 画面・サーバー・ランナーが共有する型と Zod のスキーマ (API の入出力、イベント、プロセスの間のやりとり、データベースのスキーマ)。入出力を持たないドメインの関数 (例: 依存の循環の検査) も置く |

- `domain` はフレームワークにも外側の層にも依存しない。`usecase` は `domain` だけに依存する。`src/front` は `src/server` と `src/runner` を import しない。境界は lint で強制する (PoC `vite-plus-node-stack`)
- 外界 (Agent SDK、Codex の app-server、`git`、`gh`、時計、乱数、Tailscale、Web Push) は `domain` の Port で受け、組み立ての場所で実物を渡す。テストでは偽物に差し替える
- コンテキストは次の 8 つとする: `conversation`、`recap`、`stock`、`issue`、`flow`、`workspace` (ワークスペース・プロジェクト・worktree・ファイル・ターミナル)、`inbox` (一覧・未読・通知)、`settings`
- 3 つの層は、コンテキストが使う分だけ置く。画面のサーバーの `issue` は `domain` を持たず、Port を `src/shared/issue/ports.ts` に置く。画面のサーバーとランナーの両方が使うためである
- `src/server/modules/identity` はコンテキストではない。テストで接続元を組み立てる補助 (`test-support.ts`) だけを置く

### 技術選定

| 層 | 技術 | 選定理由 |
| --- | --- | --- |
| ツール | Vite+ (`vp`)、pnpm、lefthook | テンプレートと同じ。開発・テスト・lint・ビルドを `vp` に揃える。1 つのプロジェクトで SPA とサーバーを開発・テスト・ビルドできた (PoC `vite-plus-node-stack`) |
| 画面 | React 19、SWR、Tailwind CSS v4 | テンプレートと同じ。ルーティングのライブラリは使わず、URL の解析と今の画面の保持を `src/front/lib/routes.ts` と `src/front/shell/navigation.ts` で持つ |
| 画面のバッファ | CodeMirror 6、`@replit/codemirror-vim` | 会話・スレッド・ファイルなど、文字の位置で選んで引用するウィンドウと入力欄に使う。1 万行に追記しながら操作しても、描画まで最大 21 ミリ秒だった (PoC `codemirror-vim-buffer`) |
| 部品のウィンドウ | React 19 の部品、`@lezer/markdown` | ツリー・設定・操作のウィンドウと、一覧とプロジェクトの画面のボードと、行を選んで引用する設計と差分の表示に使う。Vim と同じキーの操作はアプリのキーの受け口で作り、ライブラリを足さない。Markdown は構文木から React の要素を作って描く (`features/buffer-ui.md`「部品のウィンドウの操作」) |
| 入力欄の日本語入力 | anthy-unicode を emscripten で WASM にしたもの | OS の IME を使わずに、入力欄の中でかな漢字変換する。ブラウザの中で動くので、どの PC のブラウザから開いても同じに使える。変換 1 回は 2ms ほどで、メインスレッドから同期に呼べる (PoC `anthy-wasm`、`features/prompt-ime.md`) |
| 図 | Mermaid (`mermaid`) | Markdown として描く文 (会話、タイムラインの定期レポート、設計の表示、issue の本文など。どの行かは `features/buffer-ui.md`「行の種類と装飾の持ち方」) と Markdown のファイルの `mermaid` のコードブロックを図にする。図を描くときだけ読み込むので、最初に読む画面のファイルは大きくならない (`features/files.md`「Mermaid の図」) |
| サーバー | Node.js、Hono (`@hono/node-server`) | テンプレートの Hono を Node.js で動かす。Mac Studio に常駐させるため Cloudflare には依存しない |
| AI の実行 | Claude Agent SDK (TypeScript) と、Codex CLI の `codex app-server` (`@openai/codex` 0.172.0 に固定して入れる) | Agent SDK では、会話、skills、選択式の質問、再開、停止、分岐がすべて成立した (PoC `agent-sdk-conversation`、`agent-sdk-resume`、`agent-sdk-interrupt`、`agent-sdk-thread`)。app-server では、同じ機能に加えて、アプリのツールと発言の手前からの作り直しが成立した (PoC `codex-app-server`) |
| データ | SQLite (`better-sqlite3`)、Drizzle ORM | 1 台で動かすので別のデータベースのサーバーが要らない。Drizzle ORM の安定版には Node.js 組み込みの SQLite のドライバが無い (PoC `vite-plus-node-stack`) |
| 画面との通信 | REST の API と WebSocket (`ws`) | 操作は API、AI の出力と状態の変化の配信は WebSocket に分ける |
| 検証と型 | Zod、neverthrow、ulid | テンプレートと同じ |
| テスト | Vitest (`vp test`)、Testing Library、Playwright、fast-check (`@fast-check/vitest`)、Stryker | 画面 (jsdom) とサーバー (本物の SQLite) を 1 つの設定で流せた (PoC `vite-plus-node-stack`)。fast-check と Stryker は、Vitest と Vite+ の設定を変えずに、2 つの project の両方で動く |
| 接続範囲 | ループバックと Tailscale IPv4 | TCP の接続元で判定する |
| 通知 | Web Push (`web-push`、VAPID)、Service Worker | 購読・送信・ページを閉じた状態での受信・取り下げが通った (PoC `web-push-tailscale`) |
| ターミナル | `node-pty`、xterm.js | 擬似端末がビルドの成果物から動いた (PoC `vite-plus-node-stack`)。Normal モードも xterm.js の表示の上で、選択とスクロールの API を使って作る (`features/buffer-ui.md`「ターミナルの Normal モード」) |

却下した案:

| 却下した案 | 採用した案 | 理由 |
| --- | --- | --- |
| Tailscale の HTTPS (`tailscale serve`) で配信して Web Push を使う | サーバーが 0.0.0.0 で待ち受け、`http://macstudio:<port>` で開く。通知は、ページが安全なオリジンとして開かれているときだけ有効にする | `tailscale serve` を使わないと決めたため。`http://macstudio:<port>` では Chrome が Service Worker と通知を使わせない。Chrome の例外指定をするか HTTPS で開くと使える (PoC `web-push-tailscale`)。有効にする手段は「未解決の論点」に書く |
| 追記のたびにエディターの状態を作り直す (UI スケッチの作り) | 追記を transaction の dispatch で行う | 作り直すと、入力途中の回数の指定・ビジュアルモード・検索の入力欄が消え、スクロールの位置も飛ぶ (PoC `codemirror-vim-buffer`) |
| 既存のスキルを、GitHub の issue とラベルのまま動かす | issue の読み書きを、アプリが AI に渡すツールに読み替えさせる | issue をアプリで管理するため (BR-033)。既存のスキルは `gh` で GitHub の issue を読み書きする。アプリのツールを AI が呼べることは確かめた (PoC `agent-sdk-conversation`) |
| サーバーを Bun で動かす | Node.js | Agent SDK と擬似端末の部品を Bun で確かめる手間が増える |
| Codex を `@openai/codex-sdk` で動かす | `codex app-server` | SDK は非対話の `codex exec` を番ごとに起動するだけで、許可の確認・選択式の質問・番の途中への入力・分岐・利用枠を扱えない。`codex exec` は承認の要求をすぐに断る (PoC `codex-app-server`) |

### AI の実行の作り

- 会話で使うプロバイダーとモデルは `features/provider.md`「プロバイダーとモデルの選び方」に従う。実行は共通の Port (`AgentPort`) の後ろで選ぶ
- 1 つの会話は、ランナーの中の 1 本の実行として動かす。開発者の指示は、開いたままの入力の流れに足して送る。Codex では、番が動いていなければ新しい番として、動いていればその番に足して送る
- ユーザーのスキル、プラグイン、指示ファイル、フックは、端末の Claude Code と Codex と同じ設定から読む
- ハーネスを渡す実行では、端末用のハーネスを止める。Claude Code の会話では、端末用のタイムラインプラグインも止める (`features/runtime.md`「Claude Code の実行でタイムラインを渡す」)
- 設定したハーネスのリポジトリ (開発の流れのスキル・サブエージェント・規約の一式) は、ランナーが取得してコミットごとに展開し、どの会話の実行にもプラグインとして渡す。端末用に入れた同じプラグインは、その実行の中でだけ止める。どの版を使ったかは番ごとに記録する (`features/harness.md`)
- 選択式の質問と許可の確認は、ランナーが受け取って保存し、開発者の回答が届くまで待たせる
- スレッドは、元の会話の分岐として作る。分岐は会話の履歴だけを分け、ファイルは元の会話と共有する
- 精査・設計・実装の AI も、それぞれ 1 つの会話として動かす。会話の最初の指示で、既存のスキル (`dev-triage`、`dev-feat-spec`、`dev-impl`) の手順を使うことと、issue の読み書きをアプリのツールで行うことを伝える (「横断規約 > 自動フローと既存のスキル」)。スキルは名前で指し、ファイルのパスでは指さない
- 会話の AI は、判断を求めるときにアプリのツールで質問を 1 件ずつ渡す。スレッドの AI だけは、判断を求める文を発言に書く。ランナーは、成功したツールの結果を記録するときに、渡された文をそのまま質問の一覧に足す。発言の文章から質問を拾う処理は持たない (`features/recap.md`「質問の受け取り」)
- どの会話の実行にも、判断の求め方の指示をシステムプロンプトの追記で渡す。指示は、会話の種類に合う質問の渡し方を示す (`features/recap.md`「判断の求め方の指示」)
- ランナーはどの会話でも、開始時と再開時に履歴ツールと共通の指示を AI に渡す。過去の決定やその理由、作業の流れが分からないときは、推測したり開発者に聞き直したりする前に履歴を調べるよう指示する。AI は `history_search` で同じ会話の発言を探し、`history_read` でその発言と前後のやり取りを読める (BR-131、`features/issue.md`「AI に渡すツール」)
- 開発者が始めた会話の題名は、最初の指示を、ツールを持たない小さいモデルの別の実行で要約して付ける (`features/conversation.md`「会話の題名」)。小さいモデルは、その会話のプロバイダーのものを使う (`features/provider.md`「プロバイダーとモデルの選び方」)。タイムラインの定期レポートも、作業の記録を同じプロバイダーの小さいモデルに渡して作る (`features/work-monitor.md`「定期レポートの生成」)

## 開発・検証コマンド

| 用途 | コマンド |
| --- | --- |
| 依存の導入 | `vp install` |
| 開発 (画面のサーバーとランナー) | `vp dev --port <port> --strictPort` |
| 開発 (ランナーだけ) | `vp run dev:runner` |
| テスト (画面とサーバーとランナー) | `CI=1 vp test --run` |
| 型・lint・フォーマットの検査 | `vp check` |
| ビルド | `vp build` |
| ビルド済みサーバーの結合テスト (`scripts/test-built-server.ts`) | `vp build && vp run test:built-server` |
| マイグレーションの生成 | `vp exec drizzle-kit generate --dialect sqlite --schema ./src/shared/db/schema.ts --out ./src/shared/db/migrations --breakpoints` |
| E2E | `vp run e2e` |
| 変異テスト (全体) | `vp run mutation` |
| 変異テスト (ファイルを指定) | `vp run mutation --mutate <パス>[,<パス>]` |
| 変異テスト (基準から変えた行) | `vp run mutation:changed [<基準の ref>]` (既定は `origin/main`) |
| 本番の起動 | `PORT=<port> node dist/server/main.js` と `node dist/runner/main.js` |

- コマンドは `vp` に揃え、`pnpm`・`vite`・`vitest` を直接実行しない
- `vp dev` は画面サーバーとランナーを起動する。ランナーのソケットに接続できれば、そのランナーを使う。`vp dev` の終了や全体の再起動では、自分が起動したランナーを止める
- `vp dev` は、Vite の依存の事前変換 (dependency pre-bundling) の結果を `node_modules/.vite-dev` に置く。`vite.config.ts` のルートの `cacheDir` で決める
  - 理由: 一部のテストは、設定ファイルを使わない Vite のサーバーを作る (`configFile: false`)。そのサーバーは、既定の置き場所 `node_modules/.vite` を自分の設定で作り直す。開発サーバーが同じ場所を使うと、動いている間に事前変換したファイルが消える。消えたファイルを初めて読むと、開発サーバーは 504 (Outdated Optimize Dep) を返し、Mermaid の図などが描けなくなる
  - 採らなかった案: Vite のサーバーを作るテストごとに、別の `cacheDir` を渡す。テストを足すときに渡し忘れると、同じことが起きる
- 入出力を持たない関数で入力の組み合わせが多いものは、fast-check の property テストで性質を確かめる。ファイルは対象の隣に `<対象>.prop.test.ts` の名前で置く。性質には、対象を何もしない処理に置き換えると落ちる正の性質を 1 つ以上入れる。不変条件だけでは、何もしない処理でも通るためである
- property テストの seed は、いつものテストでは実行のたびに変わり、落ちたテストの名前に出る。Stryker が流すときだけ、`src/test/fast-check.ts` が seed を固定する。変異ごとに入力が変わると、同じ変異でも、捕まえたかどうかが実行のたびに変わるためである
- 変異テストの設定は `stryker.config.json` に置き、レポートは `reports/mutation/mutation.html` に出る。`mutation:changed` は `scripts/mutation-changed.sh` を呼び、基準から変えた `src` のソース (テスト・`.d.ts`・`src/test/` を除く) の、変えた行だけを対象にする。行の範囲は、Stryker の `--mutate` に `<パス>:<開始行>-<終了行>` の形で渡す。数行だけ変えたファイルでも、変えていない行は変異させない。対象の行が無ければ流さずに終わる
- worktree のセットアップ: チェックアウトの直後に `vp install` を実行する。`.env` 系のファイルは使わず、設定は環境変数で渡す
- Playwright のセットアップ: 初回だけ `vp exec playwright install chromium` を実行してブラウザを入れる。`vp run e2e` は `e2e/start-server.sh` で `vp dev` を起動し、既に動いているサーバーには相乗りしない (`reuseExistingServer: false`)。`XDG_DATA_HOME`・`XDG_STATE_HOME`・`XDG_RUNTIME_DIR` には実行ごとの一時ディレクトリの下を渡し、終了時に消す。並列で流すときは `PORT=5190 vp run e2e` のようにポートをずらす
- E2E は Playwright の project を 2 つ持つ。PC の画面は `Desktop Chrome`、スマホの画面は `iPhone 13` の端末設定 (タッチ、画面 390 × 844px) のブラウザを Chromium に差し替えて流す。スマホの spec は `e2e/phone.spec.ts` に置き、スマホの project だけが流す (`features/phone.md`「テスト方針」)
- ポートは `--port` (開発) と環境変数 `PORT` (本番と E2E) で外から指定する。指定したポートで起動できなければ失敗させる (`--strictPort`)。並列の検証で使う基準のポートは 5180 とし、worktree ごとに 10 ずつずらして使う (5180、5190、5200)
- データの置き場所は XDG Base Directory の決まりに従い、環境変数 `XDG_DATA_HOME`・`XDG_STATE_HOME`・`XDG_RUNTIME_DIR` で決まる (`features/operations.md`「データの置き場所」)。テストと E2E は、実行ごとに作った一時ディレクトリの下を 3 つに指定する。ソケットのパスが 103 バイトを超えないよう、テストと E2E は `SUKUNA_RUNNER_SOCKET` も短いパスで指定する
- テストと E2E は、本物の Claude も Codex も GitHub も呼ばない。AI の実行と `gh` は Port の偽物に差し替える。AI の実行の偽物は、どちらのプロバイダーの会話にも使い、台本どおりにイベントを流し、アプリのツールの呼び出しでは登録した処理を実際に呼ぶ。E2E は、偽物を使う設定で画面のサーバーとランナーを起動する
- ユニットテスト (`CI=1 vp test --run`) は、ほかの外界 (`git`、rg、擬似端末、`ps`、シェル、実時間の待ち) も偽物に差し替える。外界の実物を使ってよい場合は 3 つに限る。E2E が通らない呼び出しの形を、アダプタのテストで 1 件ずつ確かめる場合。プロセスをまたぐ振る舞いを確かめる場合。偽物では確かめられない外界の振る舞いにアプリが頼る場合 (例: rg が .gitignore を読む) である。一時ディレクトリのファイルと本物の SQLite はそのまま使う。E2E は外界の実物を使う。外界ごとの扱いと実物で残すテストの一覧は `features/runtime.md`「外界を使うテスト」が正本である
- 1 回のテスト (`vp test`) が使うワーカーの数の上限は、`vite.config.ts` のルートの `test.maxWorkers` で決める。値は「CPU のコア数 × 0.5 ÷ 5」の小数を切り捨てた数で、1 を下回らない (28 コアのマシンで 2)。0.5 はテストに使ってよいマシンの CPU の割合、5 は同時に流れる全体テストの本数の見込みである
  - 理由: 実装の AI は同時に複数の issue を実装し (同時に実装する件数の設定。いまは 5)、それぞれが全体テストを流す。vitest の既定の上限はコア数 − 1 で、5 本が重なるとマシンの CPU を使い切り、テストが時間切れで落ちる。28 コアのマシンで 5 本を同時に流すと、マシン全体の CPU の使用率は、上限 2 で平均 41%、上限 3 で平均 62% だった。上限を 9 より上げても 1 本の経過時間はほとんど縮まず、CPU だけが増える (上限 9 で 44.9 s・CPU 305 s、27 で 43.1 s・CPU 452 s)
  - コアが 20 より少ないマシンでは、上限は 1 になる。8 コアなら、1 本の上限は既定の 7 から 1 に下がる。上限 1 の 5 本同時は約 5 コアを使う見込みなので (推定)、10 コアより少ないマシンでは CPU の半分に収まらない
  - GitHub の CI は 1 本だけで流れるので、テストのコマンドに `--maxWorkers=100%` を渡し、上限をコアの数と同じにする (4 コアで 4)。コマンドの引数は設定より優先される
  - 採らなかった案: 割合で決める (例: `50%`)。1 本ならコアの半分だが、5 本が重なるとコアの 2.5 倍のワーカーが動く
  - 採らなかった案: アプリの「同時に実装する件数」の設定を読んで、本数の見込みを決める。テストの設定がアプリのデータベースに頼ることになり、開発者が手で流すテストにも効いてしまう
- 環境変数は次のとおりとする。値の形、既定の値、読むプロセスは `features/operations.md`「環境変数」が正本である

| 環境変数 | 用途 |
| --- | --- |
| `XDG_DATA_HOME`、`XDG_STATE_HOME`、`XDG_RUNTIME_DIR` | データ・状態・実行時のディレクトリの親 |
| `PORT` | 画面のサーバーが待ち受けるポート |
| `CLAUDE_CONFIG_DIR` | Claude Code の設定の置き場所 |
| `SUKUNA_RUNNER_SOCKET` | ランナーのソケットのパス |
| `SUKUNA_AGENT`、`SUKUNA_AGENT_SCRIPT` | AI の実行 (Claude Code と Codex の両方) を偽物に差し替える指定と、その台本 |
| `SUKUNA_GH` | `gh` を偽物に差し替える指定 |
| `SUKUNA_ANTHY_DIC` | 入力欄の日本語入力の辞書のファイルのパス。無ければ決まった場所を探す |
| `SUKUNA_LOG_LEVEL` | ログの細かさ |
| `NODE_ENV` | `production` のときを本番の起動とする。本番の起動では、偽物の指定があると起動を失敗させる |

- `.gitignore` に `.claude/worktrees/` を入れる

## データスキーマ

SQLite のファイルを 1 つ使う。識別子は ULID の文字列、時刻は Unix ミリ秒の整数とする。JSON の列は Zod のスキーマで読み書きする。

| テーブル | 主な列 | 役割 |
| --- | --- | --- |
| `workspaces` | `id`、`name`、`created_at` | プロジェクトの表示をまとめる単位。名前は一意で、作成時刻を持つ |
| `projects` | `id`、`workspace_id`、`name`、`path`、`uses_github`、`default_branch`、`provider`、`permission_mode`、`model`、`design_merge_mode`、`auto_stages`、`impl_concurrency`、`confirm_before_merge_default`、`flow_paused`、`settings_revision`、`removed_at` | 登録したプロジェクトと、自動フローの設定。`provider` は AI のプロバイダー (`claude` / `codex`)。`model` はそのプロバイダーのモデル。`auto_stages` は自動で処理する段階 (`triage` / `design` / `impl`) の配列。`confirm_before_merge_default` は新しい issue の merge 前の確認の初めの値。`settings_revision` は設定の取得と保存の順を比べる値 (`features/project-settings.md`「GET `/api/projects/:id`」) |
| `conversations` | `id`、`project_id`、`kind`、`issue_id`、`parent_conversation_id`、`title`、`provider`、`session_id`、`codex_import_tools`、`previous_import_cwd`、`cwd`、`worktree_id`、`removed_worktree_id`、`run_state`、`stop_reason`、`resets_at`、`last_seq`、`last_read_seq`、`last_position`、`no_question_turn_at`、`last_activity_at`、`background_tasks`、`background_wait`、`status_line`、`stage`、`stage_changed_at`、`closed_at`、`timeline_seed` | 会話。`kind` は `chat` / `triage` / `design` / `impl` / `thread`。`provider` は現在のプロバイダー。設定から変更できる条件は `features/provider.md` に従う。`session_id` はそのプロバイダーの会話の識別子 (Codex ではスレッドの ID) である。`stage` と `stage_changed_at` は、開発者が始めた会話の工程と、それを AI が知らせた時刻である (`features/work-monitor.md`「開発者が始めた会話の工程」)。`no_question_turn_at` は判断待ちの質問なしで終わった最後の番の時刻で、issue を作った会話を自動で閉じる判定に使う (`features/conversation-lifecycle.md`)。`removed_worktree_id` は、作業ディレクトリにしていた開発者の worktree を消したときの、その worktree の id である。次に指示を届けるときに同じパスへ作り直すために使い、作り直すと空に戻る (`features/worktree-terminal.md`「消した worktree を作り直す」)。`previous_import_cwd` は CLI 履歴から移ったときの元の作業ディレクトリ。変更を添えた指示の番が成功すると空に戻る |
| `cli_session_imports` | `id`、`project_id`、`provider`、`source_session_id`、`fork_session_id`、`conversation_id`、`state`、`fork_workspace` | CLI 履歴の引き継ぎの試行と結果。分岐を要求する前に、使う作業場所と元の履歴の所属を `fork_workspace` に保存する。再試行の扱いは `features/conversation-resume.md` に従う |
| `cli_session_workspaces` | `project_id`、`provider`、`source_session_id`、`worktree_id`、`branch`、`existing_registration`、`creation` | CLI 履歴から作る worktree の予約。Git を操作する前に `creation` へディレクトリの実体、開始コミット、予約固有のロック理由を保存する。引き継ぎが確定すると予約を削除する |
| `conversation_events` | `conversation_id`、`seq`、`type`、`payload`、`sdk_uuid`、`created_at` | 会話のイベントの記録。画面はこの記録を表示する |
| `timeline_reports` | `conversation_id`、`through_seq`、`created_at`、`text` | 定期レポート。末尾の記録番号、保存時刻 (Unix 時刻のミリ秒)、Markdown の本文を持つ |
| `timeline_imports` | `conversation_id`、`journal`、`reports`、`comments` | 旧版から移行した計画の操作・報告・相談。3 列には JSON の配列を保存する |
| `drafts` | `conversation_id`、`text`、`images`、`updated_at`、`updated_by`、`timeline_anchors` | 書きかけの入力。会話ごとに 1 つ |
| `queued_instructions` | `id`、`conversation_id`、`text`、`images`、`position`、`stock_item_id`、`client_id`、`created_at`、`timeline_comments`、`timeline_anchors`、`delivery_context` | 届く前の指示。`client_id` は二重の送信を見分ける値。ストックから送った指示は、元のストックを指す。相談の配列の扱いは `features/work-monitor.md`「相談コメントの保存と抽出」に従う |
| `pending_answers` | `conversation_id`、`question_seq`、`answers`、`updated_at`、`revision` | 送る前の回答。同じ質問の回答が変わったときに版を進める。SQLite に保つ回答は `features/provider.md`「質問と許可の確認」に従う |
| `stock_items` | `id`、`conversation_id`、`kind`、`text`、`quote`、`state`、`sent_at`、`sent_seq`、`thread_conversation_id`、`github_comment_url` | 質問と指示のストック。`kind` は `question` / `instruction`、`state` は `stocked` / `sent` / `cancelled` |
| `questions` | `id`、`conversation_id`、`seq`、`kind`、`text`、`answered` | AI が判断を求めている質問の一覧。`kind` は `choice` (選択式) / `text` (文章) |
| `issues` | `id`、`project_id`、`number`、`title`、`body`、`kind`、`state`、`stop_reason`、`parent_id`、`priority`、`designed`、`confirm_before_merge`、`pr_url`、`github_number`、`created_conversation_id`、`created_at`、`updated_at`、`closed_at` | issue。`state` は BR-039 の 9 つ |
| `issue_dependencies` | `issue_id`、`depends_on_id` | 依存 |
| `issue_events` | `issue_id`、`seq`、`type`、`payload`、`created_at` | issue に起きたことの記録。状態の移り変わり、段階の変化、コメント、AI の報告 |
| `worktrees` | `id`、`project_id`、`path`、`branch`、`branch_created`、`origin`、`issue_id`、`port_slot`、`removed_at`、`keep_after_conversation` | worktree。`origin` は `user` / `flow`。`port_slot` は検証のポートを issue ごとに分ける番号。worktree の名前は、`path` の最後のディレクトリの名前とする。`keep_after_conversation` は会話を閉じたり削除したりしたときに worktree を残す値。既定は偽 |
| `pr_snapshots` | `issue_id`、`pr_url`、`payload`、`fetched_at` | 最後に GitHub から取得した PR。取得できないときの表示に使う |
| `notifications` | `id`、`target_kind`、`target_id`、`reason`、`title`、`body`、`created_at`、`dismissed_at` | 出した通知。判断待ち・指示待ちの通知と、`reason` が `alert_error` か `alert_info` の AI 側の知らせの通知を持つ (`features/notices.md`) |
| `push_subscriptions` | `id`、`endpoint`、`keys`、`user_agent`、`created_at` | Web Push の購読 |
| `settings` | `key`、`value` | アプリ全体の設定。キーの割り当てと共通のプレフィックス、全体の一時停止、ハーネスのリポジトリと取得の状態、最後に受け取った利用枠の状態と使用率など |

- `cli_session_imports` の `id` は試行の ULID。元の会話と分岐先の識別子はプロバイダーが発行する。状態は `preparing` / `forked` / `unknown` / `imported` / `failed` / `detached`。末尾の 2 状態を除き、同じプロジェクト・プロバイダー・元の会話の組に 1 行だけ持つ。会話を削除したら、対応行を `detached` にし、`conversation_id` を空にする。
- `conversations.codex_import_tools` は Codex の会話で引き継ぎ用の MCP を使う値。既定は偽 (`features/provider.md`「アプリのツール」)。
- 会話の記録は、Agent SDK と Codex が持つ記録とは別に、`conversation_events` に保存する。画面の表示、未読の位置、引用の位置は `seq` で指す。Agent SDK と Codex の記録は、AI の文脈を続けるためだけに使う
- `conversations.stop_reason` は `user` / `restarted` / `api_error` / `error` / `credits_required` / `usage_limit` とする。`run_state` との対応は `features/conversation.md` が正本である
- `conversations.last_position` は、前回読んでいた行のイベントの `seq` とする
- 会話の画像 (貼り付けた画像とツールの結果の画像) はデータのディレクトリ (`features/operations.md`「データの置き場所」) の下のファイルで持つ。`drafts.images`、`queued_instructions.images`、`tool_result` の記録の `images` は画像の識別子で指す
- どの列をどちらのプロセスが書くかは `features/runtime.md`「書くプロセスの分担」が正本である。同じ列を 2 つのプロセスが書くのは、分担の表に挙げた列だけとし、その更新は元の値を条件にして、前の変化を上書きしないようにする
- `conversations.run_state` は `idle` / `working` / `waiting_answer` / `waiting_permission` / `stopped` / `failed` / `usage_limited` とする。一覧のセクション (判断待ち・指示待ち・作業中) は、この値と `questions`、裏のタスクの数 (`background_tasks`) と待っている内訳 (`background_wait`)、issue の状態から求める (決まりは `features/inbox.md`)
- `conversations.stage` は、空か `reply` / `design` / `implement` / `review` / `pr` / `ci` / `merge` とする。開発者が始めた会話のカードのカラムは、この値から求める (決まりは `features/inbox.md`「ボードのカラム」)
- `conversations.background_tasks` は、生きているか、終わってその後の番の終わりをまだ迎えていないバックグラウンドのタスクの数 (0 以上の整数、既定は 0) とする。反応しないタスクは数えない。数え方は `features/runtime.md`「バックグラウンドのタスクの数」が正本である
- `conversations.background_wait` は、待っているバックグラウンドのタスクの内訳 (JSON の文字列。持っているタスクが無ければ null) とする。形は `features/runtime.md`「待っている内訳」が正本である
- タイムラインの計画は `conversation_events` の呼び出しと結果に、移行した操作か分岐時に写した操作を合わせて求める。分岐先に写す操作は `conversations.timeline_seed` に JSON で持つ。値が NULL なら分岐時に引き継いだ操作は無い
- `timeline_imports` は `conversation_id` を主キーとし、会話への外部キーに `ON DELETE CASCADE` を付ける。移行したデータが無い会話には行を作らない
- 移行先の `journal` の要素は `{ at, toolUseId, agentId?, ops }`。操作の形は `features/work-monitor.md`「タイムラインの読み方」に従う
- 移行先の `reports` は `{ at, text }`、`comments` は `{ at, taskId, text }` の配列である。各 `at` は元の Unix 時刻のミリ秒で、本文は元の文字列を保存する。元のファイルに相談が無ければ空の配列を保存する
- `timeline_reports` は `(conversation_id, through_seq)` を主キーにする。同じ末尾の番号を二重に保存しない。会話 ID の外部キーに `ON DELETE CASCADE` を付ける。表示は `created_at`、同時刻なら `through_seq` の降順とする (`features/work-monitor.md`「定期レポートの生成」)
- 会話イベントの主キーは `conversation_events (conversation_id, seq)` とする。一覧と会話を開くときは、次のインデックスで絞り込む。
  - `conversation_events (conversation_id, type, seq)`
  - `conversations (project_id, closed_at)`、`conversations (issue_id)`、`conversations (parent_conversation_id)`
  - `issues (project_id, state)`、`stock_items (conversation_id, state)`
- ツールの呼び出しと結果を照合するときは、`conversation_events` の会話 ID、種類、ペイロード内の `tool_use_id`、通し番号を使う。`tool_use` と `tool_result` のうち、SQLite が JSON を解析できる行にインデックスを付ける。
- 指示は `queued_instructions (conversation_id, position)` で取得し、質問は `questions (conversation_id, seq)` で探す。
- `issues (parent_id)` で子 issue を探し、`issues (created_conversation_id)` で自動終了の判定に使う issue を探す。どちらも値がある行にインデックスを付ける。
- `issue_dependencies (depends_on_id, issue_id)` で、指定した issue に依存する issue を探す。`worktrees (project_id, path)` で、削除済みの worktree も検索する。
- 通知の重複を確認するときは `notifications (target_kind, target_id, created_at)` で絞り込む。未解除の通知は `notifications (created_at, id)` を逆順に読み、表示する件数まで取る。
- 一覧の状態や最後の発言を求めるために、会話のイベントのうち、種類ごとの最新の 1 件、`stopped` の全件、サブエージェントでない AI の発言 (`parent_tool_use_id` が無い `assistant_text`) の最新の 1 件だけを読む。種類ごとの最新の 1 件は、サブエージェントの記録 (`parent_tool_use_id` がある記録と、`subagent_started`・`subagent_ended`) を除いて選ぶ。会話の本文に出ない記録で、未読と最後にしたことが変わらないようにするためである (`features/subagent.md`「会話の本文での扱い」)。索引で新しい順に読み、サブエージェントの記録を飛ばした最初の 1 件を選ぶ。飛ばす行は、最後の会話の AI の記録より後のサブエージェントの記録だけである。一覧の決まり (`features/inbox.md`) が使うのはこれらだけだからである。全件を読むと、イベントの行数に比例して一覧の取得が遅くなる。`conversation_events (conversation_id, type, seq)` は、種類ごとの最新の 1 件と `stopped` を、会話ごとに索引で引くために使う
- 一覧に計画の進捗を出すときは、対象の会話の計画ツールの呼び出しと結果や、引き継いだ計画の操作も読む (`features/work-monitor.md`「タイムラインの読み方」)。
- 所属の移行では `workspaces` に「デフォルト」を 1 件作る。固定 ID は `00000000000000000000000000` とする。`projects.workspace_id` はこの ID を既定値とする NOT NULL の列で、解除済みを含む既存の全行がここに属する。既存の ID、パス、履歴は保つ。初期行の追加と列の追加は同じ移行で行う。所属先の削除は提供しない
- 一意の制約: `workspaces (name)`、`projects (path)`、`issues (project_id, number)`、`issues (project_id, github_number)` (値があるときだけ)、`worktrees (project_id, path)` (`removed_at` が空のときだけ)、`conversation_events (conversation_id, sdk_uuid)` (値があるときだけ。Agent SDK の同じメッセージを二重に保存しない)
- 外部キー: 親を消すと子も消す関係にだけ張り、`ON DELETE CASCADE` とする。会話とそのイベント・新しく生成した報告・移行したタイムラインの記録・書きかけ・届く前の指示・送る前の回答・ストック・質問、issue とその依存・記録が当たる。残す参照 (`issues.created_conversation_id`、`stock_items.thread_conversation_id`、`conversations.worktree_id`、`conversations.issue_id`、`issues.parent_id`) には張らない。指す先が無いときの表示は、各機能設計書が決める
- マイグレーション: Drizzle Kit で SQL を生成してリポジトリに置き、両方のプロセスが起動時に未適用の分を当てる。当てるあいだだけ排他のロックを取り、動いているあいだはロックを持たない。画面のサーバーの入れ替えを、動いているランナーが待たせないためである (BR-069)

### トランザクション境界

| 操作 | 1 つのトランザクションに入れる書き込み |
| --- | --- |
| プロジェクトの登録・復元・移動 | 所属先の存在を確認して登録する。復元と移動では所属と設定の版を同時に更新する。復元では解除時刻も空にする |
| 会話のイベントの保存 | `conversation_events` への追加、`conversations` の `last_seq`・`run_state`・`last_activity_at` の更新、`chat` の会話の最初の指示の仮の題名 (`title`) の書き込み (`features/conversation.md`「会話の題名」。タスクの集合の記録では `last_activity_at` を変えない。`features/runtime.md`「タスクの集合の記録」) |
| 回答をまとめて送る | `pending_answers` の削除、`questions` の `answered` の更新、送った回答の `conversation_events` への追加 |
| ストックの質問を送る (質問 1 件ごと) | スレッドの `conversations` の追加、最初の指示の `conversation_events` への追加、その `stock_items` の `state` の更新。1 件の失敗でほかの件を止めない |
| 届く前の指示を届ける | `queued_instructions` の削除、開発者の発言の `conversation_events` への追加、ストックから来た指示の `stock_items.sent_seq` の更新 |
| 指摘の投稿記録を保存する | 対象の `stock_items` 全件の `github_comment_url` の更新。GitHub との通信はトランザクションの外で行う |
| merge を許可する | `merge_allowed`・`state_changed`・`stage_changed` の `issue_events` への追加、`issues` の更新、指示の `conversation_events` への追加。会話の作業場所の同期と同じ worktree の排他の予約を使う |
| issue の状態を移す | `issues` の `state` の更新、`issue_events` への追加 |
| issue を確定する | `issues` の追加または更新、`issue_dependencies` の入れ替え、`issue_events` への追加 |
| CLI 履歴から作る worktree を予約する | 作る worktree の行を確保し、`cli_session_workspaces` に登録する |
| CLI 履歴を引き継ぐ | 会話と発言の追加、既存 worktree の保護、引き継ぎ試行の確定、作成した worktree の予約の解除 |
| worktree を消す | `worktrees.removed_at` の更新、その worktree を作業ディレクトリにしていた `conversations` の `cwd`・`worktree_id`・`removed_worktree_id` の更新 |
| 消した worktree を作り直した会話を戻す | 作り直した `worktrees` の行の `removed_at` が空であることの確認、`removed_worktree_id` が同じ会話の `cwd`・`worktree_id`・`removed_worktree_id` の更新 |

## API 一覧

パスは `/api` で始める。入出力は JSON とする。個別の詳細は各機能設計書の「API」節が正本である。

| メソッド | パス | 概要 | 機能設計書 |
| --- | --- | --- | --- |
| GET | `/api/me` | ビルドと復元世代 | `features/operations.md` |
| GET | `/api/workspaces` | ワークスペースと所属プロジェクトの ID の一覧 | `features/workspaces.md` |
| POST | `/api/workspaces` | 名前を付けてワークスペースを作る | `features/workspaces.md` |
| GET | `/api/workspaces/:id/contains` | 表示先に対象が属するかを確認する | `features/workspaces.md` |
| GET | `/api/inbox` | 一覧とプロジェクトの画面のボード (カラムとカード、未読、作業中の状況、進捗)。`project` で 1 つのプロジェクトに絞る | `features/inbox.md` |
| GET | `/api/projects` | ツリーの要対応の行と、プロジェクトとその会話・issue (記号と件数つき)・動いているターミナル | `features/inbox.md` |
| POST | `/api/push/subscriptions` | 通知の購読の登録 | `features/inbox.md` |
| DELETE | `/api/push/subscriptions/:id` | 通知の購読の解除 | `features/inbox.md` |
| GET | `/api/notifications` | 消していない通知の一覧 | `features/notices.md` |
| POST | `/api/notifications/dismiss` | 通知を消す (識別子を指定する) | `features/notices.md` |
| POST | `/api/conversations` | 会話を始める | `features/conversation.md` |
| GET | `/api/conversations/:id` | 会話の状態 | `features/conversation.md` |
| GET | `/api/conversations/:id/commands` | スキルとコマンドの候補の一覧 | `features/conversation.md` |
| GET | `/api/conversations/:id/directory` | 入力欄の `@` の候補のための、ディレクトリの直下の名前の一覧 (作業ディレクトリの外も読む) | `features/conversation.md` |
| GET | `/api/conversations/:id/events` | 会話のイベント (範囲の指定) | `features/conversation.md` |
| POST | `/api/conversations/:id/messages` | 指示を送る (預ける、割り込む) | `features/conversation.md` |
| POST | `/api/conversations/:id/messages/:clientMessageId/retract` | 送った直後の発言を取り消し、書きかけに戻す | `features/conversation.md` |
| POST | `/api/conversations/:id/stop` | AI を止める | `features/conversation.md` |
| POST | `/api/conversations/:id/resume` | 止まった作業を再開する | `features/conversation.md` |
| PUT | `/api/conversations/:id/draft` | 書きかけの入力を保存する | `features/conversation.md` |
| POST | `/api/conversations/:id/images` | 貼り付けた画像を保存する | `features/conversation.md` |
| GET | `/api/conversations/:id/images/:imageId` | 会話の画像 (貼り付けた画像とツールの結果の画像) を返す | `features/conversation.md` |
| PATCH | `/api/conversations/:id/queue/:itemId` | 届く前の指示を直す | `features/conversation.md` |
| DELETE | `/api/conversations/:id/queue/:itemId` | 届く前の指示を取り消す | `features/conversation.md` |
| PUT | `/api/conversations/:id/answers` | 送る前の回答を保存する | `features/conversation.md` |
| POST | `/api/conversations/:id/answers/send` | 回答をまとめて送る | `features/conversation.md` |
| POST | `/api/conversations/:id/permissions/:requestId` | 許可の確認に答える | `features/conversation.md` |
| POST | `/api/conversations/:id/read` | 既読の位置と読んでいた位置を保存する | `features/recap.md` |
| GET | `/api/conversations/:id/recap` | 直近 (判断待ちの質問の一覧、件数) | `features/recap.md` |
| POST | `/api/conversations/:id/questions/:questionId/dismiss` | 文章の質問を判断済みにする | `features/recap.md` |
| GET | `/api/conversations/:id/stock` | ストックの一覧 | `features/stock-thread.md` |
| POST | `/api/conversations/:id/stock` | ストックに入れる | `features/stock-thread.md` |
| PATCH | `/api/stock/:id` | ストックを直す | `features/stock-thread.md` |
| DELETE | `/api/stock/:id` | ストックを取り消す | `features/stock-thread.md` |
| POST | `/api/conversations/:id/stock/send` | ストックを送る (全部、質問だけ、指示だけ) | `features/stock-thread.md` |
| GET | `/api/conversations/:id/threads` | スレッドの一覧 | `features/stock-thread.md` |
| POST | `/api/threads/:id/finish` | スレッドを終える (確定事項を指示としてストックに入れる) | `features/stock-thread.md` |
| GET | `/api/conversations/:id/files` | ファイルツリー | `features/files.md` |
| GET | `/api/conversations/:id/files/content` | ファイルの中身 | `features/files.md` |
| GET | `/api/conversations/:id/files/image` | 作業ディレクトリの中の画像のファイル (Markdown の相対パスの画像) | `features/files.md` |
| GET | `/api/local-images` | ローカルの画像のファイル (Markdown の絶対パスの画像。置き場所を問わず、画像のファイルだけを返す) | `features/files.md` |
| GET | `/api/conversations/:id/search` | ファイルの中身と名前の検索 | `features/files.md` |
| GET | `/api/conversations/:id/changes` | AI が変えた箇所 | `features/files.md` |
| GET | `/api/projects/:id/files` | プロジェクトのディレクトリのファイルツリー | `features/files.md` |
| GET | `/api/projects/:id/files/content` | プロジェクトのディレクトリのファイルの中身 | `features/files.md` |
| GET | `/api/projects/:id/files/image` | プロジェクトのディレクトリの中の画像のファイル (Markdown の相対パスの画像) | `features/files.md` |
| GET | `/api/projects/:id/search` | プロジェクトのディレクトリのファイルの中身と名前の検索 | `features/files.md` |
| GET | `/api/conversations/:id/closing-summary` | 閉じる前に確かめる残り | `features/conversation-lifecycle.md` |
| POST | `/api/conversations/:id/close` | 会話を閉じる | `features/conversation-lifecycle.md` |
| DELETE | `/api/conversations/:id` | 会話を削除する | `features/conversation-lifecycle.md` |
| GET | `/api/projects/:id/conversations` | 会話とスレッドの一覧 (閉じたものを含む) | `features/conversation-lifecycle.md` |
| GET | `/api/projects/:id/cli-sessions/:source` | プロジェクトの CLI の会話を一覧にする | `features/conversation-resume.md` |
| GET | `/api/projects/:id/cli-sessions/:source/:sessionId` | CLI の会話を読む | `features/conversation-resume.md` |
| POST | `/api/projects/:id/cli-sessions/:source/:sessionId/open` | CLI の会話を引き継ぐ。消えた作業場所は復元するか、新しい worktree を用意する | `features/conversation-resume.md` |
| GET | `/api/search` | issue と会話の検索 | `features/conversation-lifecycle.md` |
| GET | `/api/projects/:id/issues` | issue の一覧 | `features/issue.md` |
| POST | `/api/projects/:id/issues` | issue を作る (下書き、確定) | `features/issue.md` |
| GET | `/api/issues/:id` | issue の内容 | `features/issue.md` |
| PATCH | `/api/issues/:id` | issue を直す (下書きの編集、優先度、親と依存) | `features/issue.md` |
| POST | `/api/issues/:id/confirm` | 下書きを確定する | `features/issue.md` |
| POST | `/api/issues/:id/withdraw` | 取り下げる | `features/issue.md` |
| POST | `/api/issues/:id/reopen` | 閉じた issue を再開する | `features/issue.md` |
| GET | `/api/issues/:id/design` | 設計レビューの内容 (修正方針、設計書の差分、確かめたい点) | `features/design-review.md` |
| POST | `/api/issues/:id/design/approve` | 設計を承認する | `features/design-review.md` |
| POST | `/api/issues/:id/design/reject` | 設計を差し戻す | `features/design-review.md` |
| GET | `/api/issues/:id/progress` | 工程、進捗、タスクの木、タイムライン | `features/work-monitor.md` |
| GET | `/api/conversations/:id/progress` | 会話の工程、進捗、タスクの木、タイムライン | `features/work-monitor.md` |
| GET | `/api/issues/:id/pr` | PR の差分、CI の状況、証跡 | `features/pr-review.md` |
| POST | `/api/issues/:id/pr/allow-merge` | merge を許可する | `features/pr-review.md` |
| POST | `/api/issues/:id/pr/comments/publish` | 選んだ指摘を GitHub に投稿する | `features/pr-review.md` |
| GET | `/api/projects/:id/worktrees` | worktree の一覧 | `features/worktree-terminal.md` |
| POST | `/api/projects/:id/worktrees` | worktree を作る | `features/worktree-terminal.md` |
| DELETE | `/api/worktrees/:id` | worktree を消す | `features/worktree-terminal.md` |
| PUT | `/api/conversations/:id/provider` | 会話で使うプロバイダーを切り替える | `features/provider.md` |
| PUT | `/api/conversations/:id/workspace` | 会話の作業場所を切り替える | `features/worktree-terminal.md` |
| POST | `/api/terminals` | ターミナルを開く | `features/worktree-terminal.md` |
| DELETE | `/api/terminals/:id` | ターミナルを終える | `features/worktree-terminal.md` |
| POST | `/api/projects` | プロジェクトを登録する | `features/project-settings.md` |
| GET | `/api/path-candidates` | 登録するパスの補完のための、ディレクトリの直下のディレクトリの一覧 (Mac Studio の上のディレクトリ) | `features/project-settings.md` |
| GET | `/api/projects/:id` | プロジェクトの設定と、解除すると止まる会話の数 | `features/project-settings.md` |
| GET | `/api/providers/:provider/models` | プロバイダーのモデルの一覧 (設定の画面のモデルの選択肢) | `features/provider.md` |
| GET | `/api/projects/:id/github-issues` | 取り込める GitHub の issue の一覧 | `features/project-settings.md` |
| PUT | `/api/settings/flow-paused` | 全プロジェクトの自動フローの一時停止 | `features/project-settings.md` |
| PATCH | `/api/projects/:id` | プロジェクトの設定を変える (一時停止を含む) | `features/project-settings.md` |
| DELETE | `/api/projects/:id` | プロジェクトを解除する | `features/project-settings.md` |
| POST | `/api/projects/:id/github-import` | GitHub の issue を取り込む | `features/project-settings.md` |
| GET | `/api/usage` | 利用量 | `features/project-settings.md` |
| GET | `/api/usage/windows` | ステータス行に出す利用枠の最後の値 | `features/status-line.md` |
| GET | `/api/ime/dictionary` | 入力欄の日本語入力の辞書 (Mac の anthy-unicode の辞書のファイル) | `features/prompt-ime.md` |
| GET | `/api/ime/learning` | 日本語入力の学習のファイル | `features/prompt-ime.md` |
| PUT | `/api/ime/learning` | 日本語入力の学習のファイルを保存する | `features/prompt-ime.md` |
| GET | `/api/settings` | アプリの設定 (キーの割り当てを含む) | `features/operations.md` |
| PUT | `/api/settings/keymap` | キーの割り当てと共通のプレフィックスを変える | `features/operations.md` |
| PUT | `/api/settings/harness` | ハーネスのリポジトリを設定する | `features/harness.md` |
| POST | `/api/settings/harness/refresh` | 設定済みのハーネスを手動で取得し、結果を返す | `features/harness.md` |
| GET | `/api/flow-metrics` | 自動フローの指標を、ハーネスの版ごとに数える | `features/flow-metrics.md` |
| POST | `/api/backup/restore` | バックアップから復元する | `features/operations.md` |
| GET | `/api/backup/restore/:requestId` | 依頼した復元の結果を確認する | `features/operations.md` |

WebSocket は 2 本とする。

| パス | 概要 | 機能設計書 |
| --- | --- | --- |
| `/ws` | サーバーから画面への配信 (会話のイベント、一覧の変化、issue の変化、通知)。形は「横断規約 > 配信」 | 横断規約 |
| `/ws/terminals/:id` | ターミナルの入出力 | `features/worktree-terminal.md` |

AI に渡すアプリのツールは、API とは別に `features/issue.md` の「AI に渡すツール」節に書く。

## 横断規約

### 挙動の方針

USECASES.md「挙動の方針」の写しである。機能設計書は、エッジケースの決定をここから導く。

| ID | 方針 |
|----|------|
| P1 | 送る前のもの（書きかけの入力、ストック、送る前の回答、届く前の指示）はサーバーに置き、端末の間で共有する。送るか自分で消すまで残す |
| P2 | 開発者が始めた作業の続きは自動で進める。開発者が書いた内容を送るのは、開発者の操作だけにする |
| P3 | 読んだ・決めたという事実は端末の間で共有する。画面の見え方（カーソル、開いている表示）はブラウザのタブごとに持つ |
| P4 | 対応が要る変化を記録し、PC では選択中のワークスペースの一覧と通知に出す。いま見ているものには通知を出さない |
| P5 | AI に直しを頼むと issue は作業中の状態に戻り、直し終えると元の確認に戻る |
| P6 | 取り返しのつかない操作は、PC では確認を挟む。スマホでは確認を挟まずにすぐ実行する |

P1 の例外が 1 つある。引用に質問か指示を書いている途中の文は、ストックに入れるまで、ブラウザのタブの中だけに持つ。短い文で、引用の位置と組で意味を持つためである。

### エラー応答

- 失敗した API は、HTTP の状態コードと `{ "error": { "code": "<コード>", "message": "<開発者に見せる文>" } }` を返す。`error` には、機能が決めた `details` を足してよい。中身は各機能設計書の「API」節で決める
- 共通のコード: `unauthorized` (401。ブラウザーのオリジンが一致しない)、`not_found` (404)、`invalid_input` (400。Zod の検査に落ちた)、`conflict` (409。状態が合わない操作)、`runner_unavailable` (503。ランナーにつながらない)、`github_unavailable` (502。GitHub から取得できない)、`internal` (500)
- 機能に固有のコードは、各機能設計書の「API」節で足してよい (例: `dependency_cycle`、`unanswered_questions`)。HTTP の状態コードは、上の共通のコードと同じ分け方に合わせる
- `message` は、何が起きたかと、次にできることを日本語で書く。画面は `message` をそのままエラーのメッセージに出す (`features/notices.md`「メッセージ行」)
- サーバーとランナーの内側では、失敗を neverthrow の `Result` で返し、例外は境界 (API のハンドラ、ランナーの実行の入口) でだけ捕まえる

### 接続範囲

- 開発サーバーと本番サーバーは、TCP の接続元がループバック (`127.0.0.1`、`::1`) または Tailscale IPv4 (`100.64.0.0/10`) のときに接続を受け付ける。範囲外の接続は HTTP の処理に渡す前に閉じる
- 同じ接続範囲を静的ファイル、API、WebSocket に適用する。Tailnet 内の端末やユーザーのアクセス制御は Tailscale に任せる (BR-067、BR-068)。
- 本番サーバーは IPv4 で待ち受ける。同じ Mac からは `127.0.0.1` で開く
- 開発・本番ともに、ループバック名、IP アドレス、端末のホスト名と MagicDNS 名を自動で受け付ける。開発サーバーは起動時に名前を取得し、本番は稼働中も定期的に取り直す。別端末から開くときは、`vp dev --host "$(tailscale ip -4)" --port 5173 --strictPort` で起動し、Tailscale の IP または MagicDNS 名で開く

### 配信

- `/ws` にも HTTP と同じ接続範囲とホスト名の検証を適用する。ブラウザーからの変更要求と WebSocket は、Origin があるときに接続先と一致することを確かめる。画面は、見ている対象 (一覧、会話、issue) を購読として送り、サーバーはその対象の変化だけを配信する。死活確認の `app` の `ping` は購読によらず全接続へ送る (`features/runtime.md`「配信」)
- 配信の 1 件は `{ "topic": "<対象>", "seq": <通し番号>, "type": "<種類>", "payload": { ... } }` とする。画面は、受け取った `seq` を覚え、つなぎ直したときに続きから受け取る
- 配信が途切れたあいだの分は、つなぎ直したときに API で読み直す。配信だけを頼りに画面の状態を作らない
- 画面の入力 (指示の送信、停止など) は WebSocket ではなく API で送る

### 自動フローと既存のスキル

- issue の状態を移すのは、ランナーの `flow` だけとする。AI は、アプリのツールで「精査の結果」「設計の完了」「実装の完了」を報告し、`flow` が状態を移す
- 精査・設計・実装の会話は、最初の指示で次を伝える: 使う手順 (`dev-triage`、`dev-feat-spec`、`dev-impl` のスキル。接頭辞の無い名前で指す。ハーネスの版のスキルを使わせる文は、実行ごとの追加の指示で渡す。`features/harness.md`「ハーネスの追加の指示」)、対象の issue の番号、issue の読み書きと状態の報告にアプリのツールを使うこと、GitHub の issue・ラベル・Project を操作しないこと
- PR・CI・merge は、GitHub を使うプロジェクトでは `gh` のまま行わせる (BR-052)
- worktree の作成と片付け、同時に実装する件数の制限は、AI ではなく `flow` が行う (BR-042、BR-048、BR-050)。実装の会話は、`flow` が用意した worktree の中で、issue 1 件だけを扱う
- 開発者が始めた会話にも、アプリのツールを渡す。`/dev-spec` が作る issue は、アプリのツールで登録させる

### ランナーの再起動

- ランナーは、起動時に、前回の起動で残った Claude Code の子プロセスを止めてから始める。止めないと、同じ会話の記録に 2 か所から書き込まれる
- 開発者が始めた会話は、再起動のあと「作業が止まった」と表示し、指示が送られるまで動かさない
- 自動フローの会話は、再起動のあとに自動で続きから始める
- AI がバックグラウンドのタスク (サブエージェント、Monitor、バックグラウンドのコマンド) の終わりを待って番を終えた会話も、作業中だった会話と同じに止まった扱いにする。タスクは子プロセスと一緒に止まり、結果が届かないためである。続きの指示と再開の文で、タスクが止まったことを AI に伝える。どの会話を止まった扱いにするかは、バックグラウンドのタスクの数 (`conversations.background_tasks`) で決め、反応しないタスクだけが残る会話は含めない (`features/runtime.md`「ランナーの再起動」)
- 利用枠切れで止まっていた会話は、保存してある戻る時刻から、待つタイマーを張り直す

### ログ

- 画面のサーバーとランナーは、1 行 1 件の JSON を標準出力に出す。項目は `time`、`level`、`component`、`message` と、関係する `conversation_id` / `issue_id` とする
- 会話の本文と、ファイルの中身はログに出さない
- 利用枠切れを知らせるイベントは、形の確認のため、受け取ったままの形で 1 件ずつログに残す (「既知の制約」)

### 画面の共通の作り

- 文字の位置で選んで引用するウィンドウ (会話、スレッド、ファイル) は、読み取り専用の Vim のバッファとして作る。行は本物の文字列で、列・印・枠は装飾で付ける
- ほかのウィンドウ (ツリー、一覧とプロジェクトの画面のボード、設定、右のウィンドウの一覧、設計の表示、差分の表示など) は React の部品で作り、Vim と同じキーで行を選んで操作する。設定の値と issue の項目は、その行の欄で書く
- PC・スマホで整えて出す Markdown 本文の折りたたみは、`features/markdown-fold.md`「入出力と振る舞い」に従う
- ターミナルの Normal モードは、xterm.js の端末の表示の上で、Vim と同じキーで文字か行を選ぶ
- 設計書のキー表記は、個別に指定がない限り既定の割り当てを示す。Space から始まる操作の先頭のキーをプレフィックスと呼ぶ。開発者は設定画面でプレフィックスと個々の割り当てを変えられる。キーの解釈は `features/buffer-ui.md`「キーの割り当て」、設定の保存は `features/operations.md`「キーの割り当ての設定」に従う
- どの作りも、キーの割り当てとステータス行を共有する。バッファと部品のウィンドウは、行の種類と位置の記憶も共有する。作り分けとそれぞれの作りは `features/buffer-ui.md` が正本である
- 取り返しのつかない操作 (承認、merge の許可、取り下げ、削除、worktree の削除、ターミナルの終了、プロジェクトの解除、復元) は、PC では実行の前に y / n の確認を挟む。スマホでは確認を挟まず、押したらすぐに実行する (P6)。AI の停止と送った返事は、5 秒のあいだ取り消せる (`features/phone.md`「状態機械: 取り消しの帯」)
- スマホの画面は Vim のキーとバッファを使わず、タッチで操作する。端末の判定、画面と URL、画面の作りは `features/phone.md` が正本である
- 会話を閉じたときの worktree の削除は、確認を挟まない。CLI の会話から引き継いで保護を付けた worktree は残す。削除の対象は未コミットの変更と未 push のコミットが無い worktree で、追跡しているファイルの変更はブランチと既定ブランチに残るためである。.gitignore で無視するファイルは消える (`features/conversation-lifecycle.md`「閉じた会話の worktree を消す」)
- 明るさはライトだけとする。例外はターミナルの画面で、いつも暗い配色で描く (`features/buffer-ui.md`「見た目の決まり」)

### アプリシェル

PC のプロジェクト情報は、タブで選んだワークスペースの範囲で表示する。先に所属を確かめ、キャッシュ、通知、エラーの表示にも適用する。範囲と復元は `features/workspaces.md`「表示する範囲」「画面の切り替えと復元」に従う。

| 項目 | 決定 |
| --- | --- |
| グローバルレイアウト | PC の画面のものである。スマホの画面は、上の帯、本文、下のタブか入力欄、状況の行で組む (`features/phone.md`)。PC はヘッダーを置かない。左にツリー、中央に主のウィンドウ、右のウィンドウは必要なときだけ出す。ツリーは `Space m` で閉じて開く (`features/buffer-ui.md`「左のツリーの開閉」)。下にステータス行を置く。ステータス行にはモードの札、ワークスペース名、接続状態、AI の値と作業中の表示を出す (`features/status-line.md`)。入力欄は `i` を押したときだけ出す。主のウィンドウの本文は、ウィンドウの幅いっぱいまで使う |
| 初回接続 | `/api/me` でサーバーの状態とデータベースの復元世代を確認してから開く |
| 404 / 権限なし / ネットワークエラー | 主のウィンドウの中に出し、「一覧へ戻る」と「再読み込み」を置く。ツリーは使えるまま残す。サーバーにつながらないあいだは、最後に取得した内容と、つながらないことを表示する |
| 通知 | 裏で起きた、開発者の対応が要る出来事 (判断待ち・指示待ち、AI 側の失敗、アプリの更新) は、画面の右上の通知の領域に出す。判断待ち・指示待ちは対応するか対象を見ると消え、AI 側の失敗は開くか消すまで残る。どちらも記録を共有し、PC では選択先の分を並べる。`Space u` で通知の領域へ移り、キーボードだけで選び、開き、消せる。中身は `features/notices.md` が正本である |
| メッセージ | 押したキーへの応答 (操作の失敗、使えない場面、検索で見つからない、取り消しの戻し方) は、ステータス行のすぐ上のメッセージ行に 1 行で出し、次のキーを押すと消す。メッセージ行は確認とコマンド行と同じ行で、出すものがあるときだけ場所を取る。結果が画面に見える操作には、通知もメッセージも出さない。中身は `features/notices.md` が正本である |
| ErrorBoundary | アプリ全体と、ウィンドウごとの 2 段に置く。1 つのウィンドウが壊れても、ほかのウィンドウは使える |
| loading 表示 | 一覧と会話は Skeleton、操作の実行中は Spinner を、ウィンドウごとに出す |

#### テスト方針

| 確かめること (アプリシェルの決定から起こした) | レベル |
| --- | --- |
| 範囲内から HTTP と WebSocket を開ける。範囲外の接続は閉じる | 結合 |
| 存在しない会話か issue を開くと、主のウィンドウに見つからないことが出て、「一覧へ戻る」を選ぶと一覧が開く | E2E |
| サーバーにつながらないあいだは、最後に取得した内容とつながらないことが出て、つながると自動で消える | 単体 |
| 届く前の指示を空にして保存すると、メッセージ行にエラーのメッセージが出て、入力欄で続けて書くと消える | E2E |
| 1 つのウィンドウの描画が失敗しても、ほかのウィンドウは操作でき、失敗したウィンドウに再読み込みが出る | 単体 |
| 一覧を開くと、読み込みのあいだ Skeleton が出る | なし (分岐の無い表示で、機能の E2E が一覧を開くたびに通る) |

E2E 対象動線: 存在しない会話か issue を開くと、主のウィンドウに見つからないことが出て、「一覧へ戻る」を選ぶと一覧が開く

E2E 対象動線: 届く前の指示を空にして保存すると、メッセージ行にエラーのメッセージが出て、入力欄で続けて書くと消える

## ドメインモデル

| 集約 | 持つもの | 不変条件 |
| --- | --- | --- |
| 会話 | イベントの記録、書きかけの入力、届く前の指示、送る前の回答、既読の位置 | 同じ会話を動かす実行は、同時に 1 つだけ。`seq` は会話の中で 1 ずつ増える |
| ストック | 質問と指示、引用 | 引用 1 つにつき 1 件。送ったあとは編集できない |
| issue | 内容、状態、親、依存、優先度 | 状態は BR-039 の 9 つ。同じ issue の AI は同時に 1 つだけ (BR-041)。依存は循環しない。親は実装の対象にしない (BR-036) |
| ワークスペース | 名前 | プロジェクトは必ず 1 つに所属する |
| プロジェクト | 設定、worktree | 同時に実装する issue は設定した件数まで (BR-042) |

issue の状態の移り変わりは `features/issue-flow.md` の表が正本である。実装から merge までの進め方は `features/implementation-flow.md`、プロセスの間のやりとりと配信の作りは `features/runtime.md` に書く。

## インフラ

- 動かす場所: Mac Studio。launchd で、画面のサーバーとランナーを別々のサービスとして常駐させる。Mac の再起動のあとも自動で起動する (UC-015 C)
- 画面のサーバーは 0.0.0.0 の指定したポートで待ち受け、`http://macstudio:<port>` (Tailscale の MagicDNS の名前) で開く
- ファイルは XDG Base Directory の決まりに従って置く。データのディレクトリ (既定は `~/.local/share/sukuna`) に SQLite のファイル、会話の画像 (貼り付けた画像とツールの結果の画像)、VAPID の鍵、バックアップを置く。状態のディレクトリ (既定は `~/.local/state/sukuna`) にログ、ロック、子プロセスの記録、ハーネスの取得と展開した版を置き、ランナーのソケットは実行時のディレクトリに置く。ディレクトリの決め方とファイルの名前は `features/operations.md`「データの置き場所」が正本である
- 配置先には `node_modules` が要る。SQLite のドライバと擬似端末の部品は、ビルドの成果物に同梱しない
- 更新: リポジトリを更新して `vp install` と `vp build` を行い、画面のサーバーだけを入れ替える。ランナーを入れ替えるのは、ランナーのコードが変わったときだけにする
- バックアップ: SQLite のデータベースを、SQLite のバックアップの機能で写す。会話の画像は含めない。復元は、2 つのプロセスを止めてから行う。手順は `features/operations.md` に書く
- CI では `vp check`、`CI=1 vp test --run`、`vp build`、`vp run test:built-server` を順に実行する。結合テストはビルド成果物を起動し、同じポートで画面、API、WebSocket に接続できることを確かめる。変異テストは CI で流さない。PR で変えたファイルを対象にすると、1 つの PR に数時間かかることがあるためである
- シークレット: アプリは API キーを持たない。AI の実行は、この Mac の Claude Code のログインを使う (「未解決の論点」)

## 既知の制約

- Git のコミット ID は SHA-1 で 40 桁、SHA-256 で 64 桁の 16 進数になる ([Git の規定](https://git-scm.com/docs/hash-function-transition))。ランナーはハーネスの展開前と起動時の復元前に、ID が 40 桁の 16 進数かを確かめる (`features/harness.md`「ハーネスの取得」)
- `git remote get-url` は `url.<base>.insteadOf` の書き換えを当てた URL を返す。取得元が設定と同じかを比べるときは、書き換えを当てない `git config --get remote.origin.url` で読む ([Git の規定](https://git-scm.com/docs/git-remote#Documentation/git-remote.txt-get-url))
- `git update-ref -d <参照> <旧い値>` は、参照が旧い値から変わっていたときも、ロックやほかの理由で失敗したときも、終了コード 1 で終わる。先端が変わったことは、エラーの文の `is at <コミット> but expected <コミット>` で見分ける
- `git config --remove-section <節>` は、節が無いと `no such section` を出して終了コード 128 で終わる。ブランチの設定の節を消すときは、失敗を無視する
- GitHub でブランチを消しても、手元の追跡ブランチ (`refs/remotes/origin/<名前>`) は残る。既定ブランチだけを取得する `git fetch --prune origin <既定ブランチ>` でも消えない。GitHub にいまブランチがあるかは、`git ls-remote -- origin refs/heads/<名前>` で問い合わせて読む
- Git の短い参照名は、同名のタグがあると曖昧になる。新規 worktree の開始点には `refs/heads/` か `refs/remotes/origin/` で始まる完全な参照名を使う
- `git worktree list` の出力順は作成順ではない。worktree の一覧 API は、main を先頭にした git の出力順を保つ ([Git の実装](https://github.com/git/git/blob/master/builtin/worktree.c#L1040-L1083))
- Claude Agent SDK 0.3.332 では、CLI 履歴から分岐した会話を `resume` すると `systemPrompt.append` で指定した文がモデルに届かない。再開後の最初の `UserPromptSubmit` で、履歴の調べ方を追加コンテキストに入れる。作業場所が変わったときは、その案内も一緒に渡す。テキストのブロックを増やすと、同 SDK はスラッシュコマンドを解釈できない
- Node.js の `existsSync` は、ファイルまでのディレクトリの探索権限がない場合も false を返す。読取りでは `readFileSync` を直接呼び、`ENOENT` だけを不存在とし、アクセス拒否はエラーにする
- `gh pr view --json files` のファイル一覧は 100 件までである。100 件返ったら、GraphQL の `files` を最後のページまで取得する ([GitHub CLI のクエリ](https://github.com/cli/cli/blob/trunk/api/query_builder.go))

- gh は未開始の CheckRun の日時をゼロ時刻として出す。ゼロ時刻は日時なしとして扱う。StatusContext の作成日時は `startedAt` に入る ([gh の出力](https://github.com/cli/cli/blob/v2.103.3/api/export_pr.go#L127-L155))
- Check runs API の `filter=latest` でも、同名の検査が複数返る。同じ表示名の検査が複数あり、CheckRun を含む場合は、開始・完了日時の有無によらず全ページを取り直す。CheckRun が 1 件でも、同名の StatusContext と比べるなら job の作成情報を取得する。開始・完了日時は所要時間の表示に使う。最新の判定には Actions の対応する job の `created_at` を使い、同じ workflow run の同時刻の候補は `run_attempt` で比べる。run・suite の ID の大小や配列順を新旧の根拠にしない。一般の App で日時が欠ける場合や、補足後も同時刻の候補が残る場合は、取得失敗として扱う ([Check runs API](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference)、[Workflow jobs API](https://docs.github.com/en/rest/actions/workflow-jobs#get-a-job-for-a-workflow-run)、[job の定義](https://github.com/github/rest-api-description/blob/main/descriptions/api.github.com/api.github.com.json))
- Git の引用されたパスには、C 形式のエスケープと UTF-8 の八進表記が入る。制御文字・引用符・バックスラッシュ・八進表記をすべて復号する ([Git の規定](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corequotePath))
- Codex の履歴一覧は作成時刻と更新時刻を秒で返す。UUIDv7 の発行秒が作成秒以前なら、識別子のミリ秒で作業場所を照合する。作成秒の方が早い場合や UUIDv7 を読めない場合は、作成秒より前の Git 登録とディレクトリを照合する。[Codex の Thread 定義](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/src/protocol/v2/thread_data.rs)と[識別子の生成](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/protocol/src/thread_id.rs#L13-L31)
- Git は `git worktree add --lock --reason` のロックを checkout が終わる前に置く。再送で作成結果を確かめるときは、理由に加えてインデックスまで作られたことを確認する。[Git の worktree 文書](https://git-scm.com/docs/git-worktree)、[作成処理](https://github.com/git/git/blob/v2.56.0/builtin/worktree.c)

- rg は `RIPGREP_CONFIG_PATH` の設定でリンクの追跡や無視の対象を変えられる。一覧と中身の検索では、子プロセスの環境からこの変数だけを除く ([公式ガイド](https://github.com/BurntSushi/ripgrep/blob/master/GUIDE.md#configuration-file))
- ファイル名には改行も含まれる。rg の一覧は `--null`、Git の一覧は `-z` で NUL 区切りにし、改行で分けない
- Git はファイルの種類が変わると、同じパスの削除と追加を別々のパッチとして出す。設計の差分 API は、両方を 1 ファイルにまとめる。行の役割を示す先頭の空白が省略されないように、`diff.suppressBlankEmpty=false` を指定する
- 直接の設計反映は、Git 2.43 以降の `git merge-tree --merge-base` で、承認した差分の起点を指定する。標準の merge を使うため、合成に使う Git の設定と属性は専用の Git ディレクトリに置く。既定ブランチを開いている作業場所では、Git の切り替え操作が `HEAD` より先にインデックスを変えるため、両方をロックする
- 専用の Git ディレクトリで `git merge-tree` を実行するときは、参照の名前ではなくコミットの ID を渡す。専用のディレクトリは参照を持たないので、`refs/heads/<既定ブランチ>` などの名前を解決できない
- `git merge-tree --write-tree -z` は、バイナリのファイルの衝突に `CONFLICT (binary)` と `CONFLICT (contents)` の両方の知らせを出す。名前の変更と削除の衝突は、1 つの知らせに 2 つのパスを並べる。内容の衝突として扱うのは、そのファイルの知らせの種類が `CONFLICT (contents)` と `Auto-merging` だけのときに限る ([Git の規定](https://git-scm.com/docs/git-merge-tree#IM))
- `git merge-tree` の衝突の印の後ろには、コマンドに渡したコミットの指定が付く。名前の変更を伴う衝突では、その後ろに `:<その側のパス>` が続く。改行が CRLF のファイルでは、印の行も CRLF で終わる。行の先頭の `<<<<<<<` と `>>>>>>>` だけで範囲を決めると、ファイルの本文にある印に見える行を範囲と取り違える。範囲は、渡したコミットの指定まで一致する行で決める
- macOS では `/var` と `/private/var` のように同じディレクトリに別の絶対表記がある。記録の差分を相対パスへ直すときは、作業ディレクトリの表記と実体の表記をともに照合する
- `realpath` の不存在エラーは、参照先が消えたシンボリックリンクにも返る。削除済みの差分の検査では、残るリンクを `lstat` で見分け、`readlink` の参照先と未解決の末尾も含めて作業ディレクトリ内かを判定する
- `rg --files` は、既定ではシンボリックリンクの名前も返さない。`git ls-files --cached --others --exclude-standard -z` の一覧から、実体をたどらず `lstat` でリンクを選ぶ。`git check-ignore --no-index -z --stdin` で無視の対象を除き、ファイルツリーと名前の検索の一覧に補う
- rg の JSON 出力では `--max-columns` が効かない。中身の検索の本文は、サーバーで先頭の 500 文字に切る。列番号は元の行の最初の一致を指す
- Zod 4.6.7 の `z.string().max()` は Unicode コードポイントを数える。履歴の検索語など、上限を UTF-16 コード単位で決めた入力は、JavaScript の文字列の `length` で検査する。例えば「𠮷」は 1 コードポイントで、UTF-16 では 2 コード単位になる
- CodeMirror の文字の位置は UTF-16 コード単位で数え、サロゲートペアは 2 単位になる。中身の検索の列も同じ単位で返す ([公式ガイド](https://codemirror.net/docs/guide/#data-structures))
- Vite+ は中継の出力に既定の拡張子を付ける。開発と本番で同じ相対パスを使うため、`vite.config.ts` で中継の出力名を `.mjs` に固定する
- Vite+ のテストのファイルキャッシュに、`import.meta.glob` が集めたマイグレーションの一覧が残ることがある。SQL ファイルを追加したあとに一覧が更新されなければ、`vp test --clearCache` を実行してからテストを流す
- Vite+ のテストは、`it.each` の題名の `$<列名>` に日本語が続くと、その日本語までを列名として読み、`undefined` と出す。`$label` の直後には空白か括弧を置く。`-t` に合うテストが 1 件も無くても終了コードは 0 なので、`-t` で選んだテストが走ったことを件数で確かめる
- `http://macstudio:<port>` は安全なオリジンではない。Service Worker、通知の許可、Web Push の購読、クリップボードの読み取り (Clipboard API の `read`) は使えない。使えるかは実行時に判定し、使えないときは通知の購読を試みない (PoC `web-push-tailscale`)。クリップボードの扱いは `features/conversation.md`「貼り付けた画像」に従う
- Playwright の `Desktop Chrome` は `navigator.userAgentData.platform` を `Windows` にする。macOS かの判定は `navigator.platform` で行い、E2E では `addInitScript` で `navigator.platform` を差し替える
- Playwright のテスト内で作る別のブラウザコンテキストは、テストの端末設定を継ぐ。スマホのテストから PC の画面を開くときは、`Desktop Chrome` の端末設定を指定する。
- Chromium では右クリックで文字を選ぶことがある。会話のボタンで単語を選んで Vim のビジュアルモードに入らないよう、ボタン内だけ `selectstart` を取り消す
- Chromium では、フォーカスのあるボタンに `disabled` を付けるとフォーカスが外れる。保存中もフォーカスを保つボタンには `aria-disabled` を付け、クリックとキーの処理でも操作を止める
- Chromium では、ラベルの文字を押すと、チェックボックスにフォーカスが移る前に元のボタンからフォーカスが外れる。編集中の範囲を `tabIndex={-1}` でフォーカスできるようにし、範囲外へ移ったときだけ編集を中止する
- Chromium は、スクロールバーの見た目を指定しない要素では、macOS で必要なときだけ重ねて出すスクロールバーを使う。常に出してレイアウトの幅を取らせるには `::-webkit-scrollbar` で見た目を指定し、同じ要素に `scrollbar-width` も `scrollbar-color` も指定しない (どちらかを指定すると `::-webkit-scrollbar` が無視される)。Playwright のヘッドレスの Chromium は `--hide-scrollbars` で起動するので、スクロールバーの高さを確かめる E2E は `launchOptions` の `ignoreDefaultArgs` でこの引数を外す
- Chromium では、CSS のコンテナーを入れ子にして外側の幅で行の配置を切り替えると、幅を変えた直後に切り替え前の行の高さが返ることがある。サブエージェントの一覧では右のウィンドウだけをコンテナーにし、見出しと行を同じ幅で切り替える
- Chromium では、`inert` 属性を付けた範囲で `focus()` を呼んでもフォーカスは移らない。所属を確認して `inert` を外したら、ほかの操作が始まっていない場合に限り、元の要素か操作中のウィンドウにフォーカスを戻す
- Chromium は、クリップボードへの書き込みと読み取りが重なると、読み取りを拒む。E2E でクリップボードに入れ直すときは、前の貼り付けの結果が画面に出るのを待ってから書き込む
- Chromium の `scrollWidth` は整数に丸めた値で、文字の幅の端数を切り捨てることがある。`scrollWidth` と同じ幅の箱に文字を入れると、末尾が「…」で切れる。ツリーの全文の表示は、`scrollWidth` に 1px を足した幅で作る
- ブラウザの `history.back()` と `history.go()` は非同期で、移った結果は後の `popstate` で届く。直後に呼んだ `pushState` と `replaceState` は、戻る前の項目に当たる。スマホの画面では、戻った後の置き換えを `popstate` の受け手の中で行い、戻る操作の直後に履歴を書き換えない。単体テストの偽の履歴は同期で移るので、この順序の誤りを見つけられない (`features/phone.md`「画面と URL」)
- 通知の取り下げは Web Push の仕組みに無い。取り下げ用の push を送り、Service Worker が同じ `tag` の通知を探して閉じる。push を受けて通知を 1 件も出さないと、Chrome が代わりの通知を出すことがある
- Codex の `codex exec` (と、それを包む `@openai/codex-sdk`) は承認の要求をすぐに断り、番の途中に入力を足す口も無い。Codex の会話は `codex app-server` で動かす (PoC `codex-app-server`)
- Codex の app-server は、Git リポジトリで書き込みのできるスレッドを始めると、信頼設定を `~/.codex/config.toml` に書き足す。永続化を避けるには、スレッドの `config` に `projects` から `trust_level: "trusted"` までを入れ子にして渡す。起動引数 (`-c`) と、ドットで連結した JSON のキーでは永続化を防げない (PoC `codex-app-server`)
- `ps` のコマンド行では、引数の区切りと値の空白を区別できない。ランナーは macOS で `KERN_PROCARGS2`、Linux で `/proc/<pid>/cmdline` を読み、記録した PID の引数を確認してから停止する
- Codex の app-server は、名前が `mcp__` で始まる動的なツールの登録を断る。ランナーは動的なツールに `sukuna__<name>` の名前を使う (`features/provider.md`「アプリのツール」)
- Codex の動的なツールには、Zod の入力側の JSON Schema を渡す。変換を含むスキーマは、出力側の JSON Schema を生成できない
- Codex の動的なツールはスレッドの作成時に登録し、分岐と再開で引き継ぐ。既存のスレッドを再開するときに動的なツールは追加できない
- ランナーは Codex で会話の実行を開くたびに、計画と履歴のツールを MCP サーバー `sukuna_timeline` に登録する。アプリの更新前に作ったスレッドでも、再開するとこれらのツールを使える。CLI の履歴から分岐したスレッドでは、ほかのアプリのツールを `sukuna_import` に登録する (`features/provider.md`「アプリのツール」)
- Codex app-server 0.172.0 は、保存したスレッドを読み直すときに、`thread/resume` の応答より先にスレッドの知らせを配信できる。ランナーは子の起動を知らせた親の ID と、子の ID を保持する。応答で会話のスレッドと一致した親の子を、端末の停止対象に加える ([Codex の実装](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/src/request_processors/thread_processor.rs#L4593-L4612))。
- Codex のサブエージェントのスレッドの知らせが、会話の app-server の接続に届くかは分からない。サブエージェントの表示と停止は、会話のスレッドの item だけから作り、届いたときだけ番の ID を使う (`features/provider.md`「Codex の出力の写し方」)
- Codex の `project_doc_max_bytes` はプロジェクトの指示文の量を制限する。題名の要約では、最後のユーザーメッセージの本文を資料として指定する
- Codex の会話から作業中に分岐すると、実行途中のツールの呼び出しがどう写るかは分からない (FEASIBILITY.md「PoC 結果 > codex-app-server」)
- Codex の app-server では、動的なツール (`dynamicTools`)、スレッドの途中からの分岐、バックグラウンドの端末の一覧と停止は実験扱いである。`initialize` で `experimentalApi` を宣言しないと断られる。選択式の質問 (`item/tool/requestUserInput`) は開発中の機能で、設定で有効にする。互換を約束する記述は無いので、`@openai/codex` の版を固定し、上げるときは手元の Codex CLI で確かめる (`features/runtime.md`「外界を使うテスト」)
- Codex の app-server は料金を知らせない。Codex の会話の料金は null で記録し、料金の目安に数えない (`features/provider.md`)
- Codex の停止 (`turn/interrupt`) は番を止めるが、実行中のコマンドのプロセスはバックグラウンドの端末として残る。停止では、残った端末も止める (PoC `codex-app-server`)
- Codex で、端末用に入れたプラグインのスキルを止めるには、スキルのパスごとの設定 (`skills.config`) を使う。プラグインの名前で止める設定 (`plugins."<名前>@<marketplace>".enabled`) を起動の引数で渡しても、スキルの一覧から消えない (PoC `codex-app-server`)
- Agent SDK の停止は、入力を流れとして渡した実行でだけ使える。バックグラウンドへ移ったコマンドは停止では止まらず、終わると AI の番が自動で始まる。停止の操作では、動いているバックグラウンドのタスクも止める (PoC `agent-sdk-interrupt`)
- Agent SDK は、既定ではサブエージェントのツールの実行と結果だけを流し、発言 (最後の報告の文を含む) を流さない。実行に `forwardSubagentText: true` を渡すと発言も流れる。書きかけの文 (`stream_event`) は、この設定でも流れない。アプリから会話の AI を通さずにサブエージェントへ文を送る口は無い (PoC `agent-sdk-subagent`)
- 作業中に優先度を付けずに送った指示は、実行中のツールが終わった時点で同じ番に入る。届く前の指示は、ランナーが保持し、番の終わりを受けてから 1 通につないで送る
- Claude Agent SDK で会話を再開しても、許可の設定・使えるツール・アプリのツールは戻らない。実行を開くたび (会話の開始と、止まった会話の再開) に、プロジェクトのその時点の設定から組み立てて渡す。動いている実行には、開いたときの設定が効き続ける
- 再開のあとの作業ディレクトリは、渡したディレクトリになる。Agent SDK が返す会話の情報の作業ディレクトリは最初のままなので、いまの作業ディレクトリは `conversations.cwd` で持つ
- 同じ会話を、同時に 2 つのプロセスで再開しない。画面のサーバーやランナーを強制終了すると、Claude Code の子プロセスが残って作業を続ける
- Unix ドメインソケットは、待ち受け中でもファイルを削除できる。ランナーは `<ソケットのパス>.lock` の排他のロックで、残ったファイルの確認・削除・待ち受けの確保を直列にする。ロックは確保後に外し、復旧処理の前にほかのランナーの起動を拒む。
- Agent SDK の `plugins` で渡したプラグインは、端末用に入れたプラグインと同じ名前なら、渡した方だけが読み込まれる。`settings` の `enabledPlugins` で 1 つのキーを `false` にすると、そのプラグインは読み込まれない。読み込んだプラグインは、`init` の `plugins` にパスと `plugin.json` の `version` が並び、読み込めなかったものは `plugin_errors` に出る。`enabledPlugins` で同じ名前のキーを止めても、`plugins` で渡したプラグインは読み込まれる (Agent SDK 0.3.332。FEASIBILITY.md「PoC 結果 > agent-sdk-harness-plugin」、`features/harness.md`)
- Agent SDK は、`init` (`system` の `init`) を実行の始めだけでなく番ごとに流す。`init` から決める番の値 (渡したプラグインを読み込めたか) は番ごとに決め直し、`init` を受けずに終わった番へ前の番の値を持ち越さない (FEASIBILITY.md「PoC 結果 > agent-sdk-conversation」、`features/harness.md`「使った版の記録」)
- Claude Agent SDK 0.3.332 は、MCP の `tools/call` で `arguments` を省くと、空のオブジェクトを受け付けるツールでも入力エラーを返す。履歴ツールでは SDK が検査する前に、省略時だけ `{}` を補って引数を検査する。入力に誤りがあれば、最初の誤りの直し方だけを日本語で返す。
- Agent SDK のアプリのツールに入力の形 (zod の shape) を渡すと、最上位に余分なキーを付けた呼び出しを断らず、そのキーを除いてハンドラに渡す。会話の記録には除く前の入力が残るので、記録を読み直す処理とツールの判定が食い違う。アプリのツールは、最上位も余分なキーを断る形 (`z.strictObject`) で登録する (Agent SDK 0.3.332。`features/recap.md`「エッジケースの決定」2)
- Claude Code の会話の記録は、既定で 30 日後に消える。会話の実行には SDK の `settings: { cleanupPeriodDays: 36500 }` を渡し、保存期間を 36,500 日にする。ユーザーの設定ファイルは書き換えない。`0` は無効なので使わない (PoC `session-retention`)
- 作業中の会話から分岐すると、実行途中のツールの呼び出しが「中断され結果不明」として分岐した側に写る (PoC `agent-sdk-thread`)
- 利用枠切れは、利用枠の状態を知らせるイベントの「上限に達した」で判定する。Codex では、番の失敗の種類 (`usageLimitExceeded`) から同じイベントを作って判定する (`features/provider.md`「利用枠」)。発言に付くエラーの種類だけでは判定しない (クレジット不足にも同じ種類が付く)。超過分の利用が許可されているときは利用枠切れと扱わない。クレジットの購入が要る場合は、時刻を待っても戻らないので自動では再開しない。戻る時刻は秒単位で、省略されることがある。無いときは 15 分ごとに再開を試みる (PoC `usage-limit-detect`)
- 上限に達したときのイベントの実物は、まだ観測していない。実装の初期にログへ残し、上の判定を実物で確かめる
- 利用枠の状態を知らせるイベントは、使用率が閾値を超えたときにしか届かない。ステータス行に使用率を常に出すため、Agent SDK の実験的な利用量の問い合わせを使う。予告なく変わる関数なので、失敗しても値の更新が止まるだけで済むように作る (`features/status-line.md`「利用枠の取り方」、PoC `status-line-sources`)
- ブラウザと Node.js の `setTimeout` は、2^31-1 ms (約 24.8 日) を超える待ちを渡すと、すぐに起きる。遠い時刻を待つタイマーは、待ちを 2^31-1 ms で切り、起きたら残りの待ちで仕掛け直す ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/Window/setTimeout#maximum_delay_value)、[Node.js](https://nodejs.org/api/timers.html#settimeoutcallback-delay-args))
- React の StrictMode は、開発時に Effect の生成と破棄を追加で繰り返す。入力欄を閉じて本文を返す処理は、終了操作・画面移動・欄の差し替えで行う。エディターの破棄は、入力欄の終了として扱わない ([React 公式ドキュメント](https://react.dev/reference/react/StrictMode#fixing-bugs-found-by-re-running-effects-in-development))
- SWR では、キャッシュを提供する部品を外した後に、そのキャッシュの `mutate` を呼ぶと例外が起きる。ワークスペースを切り替えた後に元の設定の応答が届いたら、キャッシュを更新せずに捨てる
- SWR は同じキーへの再訪で、前に取得した画面を先に出してから読み直す。既定では、2 秒以内の再訪で読み直しも省く。開いた時点の状態で会話の位置を決める画面は、開くたびに再取得し、その初回取得の成功後に一度だけ位置を決める。開き直しで初めの形に戻す表示の状態 (ツールの結果の開閉など) は、画面を読み込む関数でも、その状態を表示する部品の描画の中でも戻さない。画面を離れるとき (右のウィンドウでは、表示がほかに替わったとき) に戻す ([SWR 公式ドキュメント](https://swr.vercel.app/docs/api#options))
- SWR 2.5.1 は、キャッシュプロバイダーを作った `SWRConfig` が外れると、更新に必要な管理情報を破棄する。設定画面を離れたあとに届く保存や配信の結果を反映するため、プロジェクトの設定にはアプリ全体のキャッシュプロバイダーを使う。設定画面の読み込みとモデル一覧のキャッシュは、開くたびに作る ([SWR の公式ドキュメント](https://swr.vercel.app/ja/docs/advanced/cache))
- CodeMirror のエディターの状態は、開くときに 1 度だけ作る。追記と行の書き換えは transaction の dispatch で行い、状態を作り直さない。読み取り専用は、追記用の印が付いた transaction だけを通す形で作る (PoC `codemirror-vim-buffer`)
- CodeMirror は文書に取り付けたテーマの CSS を保持する。静的なテーマは、種類ごとに同じ拡張を再利用する
- CodeMirror の更新中は、表示位置などのレイアウトを読み取れない。Vim のイベントに反応して表示位置を読む処理は、更新が終わってから呼ぶ
- CodeMirror のエディターを広げて折り返しが減ると、末尾の近くを見ていた場合に先頭の行が上へずれる。ブラウザが `scrollTop` を新しい上限に詰め、CodeMirror がそこから先頭より上の行の縮みの分をさらに引くためである。幅を変える前に `EditorView.scrollSnapshot()` で位置を取り、新しい幅を DOM に当ててから、その効果を dispatch して戻す
- CodeMirror Vim の検索欄からフォーカスを移すと、少し遅れて検索欄が閉じ、本文にフォーカスが戻る。会話の本文からサブエージェントの一覧へ移るときは、先に検索欄に Esc を送って閉じる
- CodeMirror Vim は、文字単位の選択端が行末の文字にあると、その文字の右にカーソルを描くことがある。読み取り専用バッファでは、Vim が持つ文字の位置にカーソルを描く
- CodeMirror Vim の単語移動は、絵文字や結合文字の途中を単語の境界として扱うことがある。読み取り専用バッファでは表示文字ごとに単語を判定し、単語の先頭と末尾にある表示文字の先頭の桁へ移る。通常の移動、文字選択、`y` に続く単語移動では、閉じた中身と折りたたみのタグを飛ばす。コピーには両端の間の原文を使う
- CodeMirror Vim の `noremap` にキー列をまとめて渡すと、アプリが定義した移動を使えず、複数の操作に対して `cursorActivity` が最後に 1 回しか届かない。読み取り専用バッファでは、割り当てたキーを 1 つずつ直接入力と同じ移動の判定に通す。別の割り当ては展開しない。検索語やコマンドは途中の文字を移動と誤らないように、確定か取り消しまでをまとめて Vim に渡す
- CodeMirror Vim は `y` に続くキーを待つ間も `vim-keypress` を通知する。`vim-command-done` はコピーの実行前に届く。同じ操作の `cursorActivity` で無名レジスタの配列が入れ替わったときに、コピーした文字をクリップボードに書く。検索欄の Enter でコピーが完了するときは、Vim の操作の外でレジスタが変わるため、検索欄が Enter を処理した直後に確かめる
- CodeMirror Vim は、絵文字を 1 文字選ぶときと `y` でコピーするときに選択の末尾をそれぞれ 1 単位進め、次の文字までコピーすることがある。文字単位の選択では、Vim の両端をそれぞれの表示文字の先頭にそろえる。CodeMirror の選択範囲は最後の表示文字の直後までとする
- CodeMirror Vim は、Vim の操作の外で置かれた選択を、主の範囲だけから自分の選択に写し直す。ビジュアルモードの選択を外から置くと、矩形の範囲の始まりの行が失われ、次の上下の移動で範囲が崩れる。ビジュアルモードの選択を動かすときは、Vim の motion を定義して実行し、範囲を Vim に作らせる
- CodeMirror Vim は、プログラムから渡したキーを、利用者が打ちかけたキー (回数や `f` など) の続きとして読む。続けたキーがどの割り当てにも当たらなければ、motion は実行されず、打ちかけのキーも消える。motion を渡す前に Vim の入力の状態 (`inputState`・`status`・`expectLiteralNext`) を空のものに替え、実行の後に元へ戻す
- CodeMirror Vim は、Vim の操作でカーソルが動くと、カーソルが見える位置まで表示を動かす。利用者の移動ではない motion (行を置き換えた後に矩形を作り直すなど) では、表示を動かす処理を止めて実行する。`EditorView.scrollSnapshot()` で取った位置は、文書の全体を 1 つの変更で替える置き換えをまたぐと保てないので、表示を戻す方法には使わない
- CodeMirror は、文書の変更をまたいで、表示の先頭の位置を変更に合わせて写す。表示の先頭が複数の行を替える 1 つの変更の中にあると、位置はその変更の始まりへ写る。文書の全体を 1 つの変更で替えると、表示は文書の先頭へ戻る。表示の先頭の行を 1 行の変更で書き換えても、先頭より上の行を消しても、表示は動かない。表示の先頭の行を消すと、その前の行が先頭になる。表示の先頭より上に行を足すと、`scrollTop` が変わらないので、先頭に見える行が足した行の高さの分だけ前の行になる。行を全体で置き換えるときは、文字の変わった行だけを変更にし、組にできる行は 1 行ずつの変更にする (`features/buffer-ui.md`「追記と行の書き換え」)
- Chromium の標準の選択表示は、複数行を選ぶと改行の右にも色が付く。読み取り専用バッファの文字単位の選択では、CodeMirror の装飾で選んだ文字の背景を塗る
- jsdom では、本文を置き換える dispatch をまだ受けていない CodeMirror のエディターの外に要素を足すと、`selectionchange` を受けたエディターのカーソルが先頭に移る。Chromium では移らない。カーソルの位置を確かめる単体テストは、本文を dispatch で置き換えた後の位置を見る
- CodeMirror は、ウィジェットの前後に `img` の要素 (`cm-widgetBuffer`) を置く。単体テストでエディターの中の画像を探すときは、`img[src]` か画像の部品のクラスで絞る
- jsdom では、CodeMirror が文書の先頭の一部の行しか描かず、それより後ろの行とそのウィジェットの要素は作られない。単体テストでウィジェットの要素を探すときは、その要素を文書の先頭の近くに置く。描かれない範囲で要素が無いことを確かめても、テストの対象の処理を外したまま通る
- jsdom では、`img` の `referrerPolicy` に代入しても `referrerpolicy` の属性が付かない。リファラーを送らない指定は `setAttribute("referrerpolicy", "no-referrer")` で付け、テストは属性を見る
- jsdom には `ResizeObserver` が無く、ルートの要素の `getComputedStyle` の `fontSize` は `medium` を返す。単体テストでは `src/test/setup.ts` が何もしない `ResizeObserver` を置く。px から rem に直すときは、数として読めない文字の大きさを 16px とする
- jsdom では、バッファのウィンドウで `j` を押すと、カーソルが次の行ではなく末尾の行まで動く。単体テストでバッファのカーソルの移動を確かめるときは、`G` や `<数>G` のように、行き先が行の番号で決まるキーを使う
- CodeMirror はカーソルが動くと、装飾を作り直した範囲の要素を入れ替える。ボタンを押した時点でカーソルを動かすと、離したときに元のボタンに `click` が届かない。ボタン上では `mousedown` による選択を止め、クリックが成立してからカーソルを移す。単体テストでは、装飾を作り直した後にイベントを送るたびに要素を取り直す
- CodeMirror Vim は `0m` や `2k` の先頭の数字を回数として読み、`:` で始まる複数打を Ex コマンドと解釈する。`Vim.unmap(":x", "normal")` は `Mode not supported for ex mappings` の例外を投げる。アプリで照合した後は、専用のキー名で割り当て、実行、解除を行う
- CodeMirror Vim は、途中まで合う追加キーより、最後まで合う組み込みキーを先に使う。設定したプレフィックス (既定は Space) と `Ctrl+w` は先頭で受け止め、キー列が完成してから Vim に渡す。`f` / `t` などが次の文字を待つ間は、その文字を Vim に直接渡す
- `src/front/main.tsx` で PC とスマホの組み立てを動的 import (`import()`) に分けると、`vp dev` で開いた直後のキー入力が届かないことがある。PC の E2E では、一覧が出てすぐの `Space n` で会話を始めるモーダルが開かずに落ちる。組み立ては静的に import し、端末の判定の後に一方の関数だけを呼ぶ (`features/phone.md`「実装の配置」)
- 同じ worktree で `vp build` と `vp dev` を並行すると、最適化した依存の URL が古くなり、画面の読み込みが 504 になることがある。順に実行し、発生時は `vp dev --force` で再起動する
- `vp dev` では、Hono の WebSocket の部品が使えない。WebSocket は `ws` の受け口を 1 つ作り、開発と本番の両方から同じものを呼ぶ (PoC `vite-plus-node-stack`)
- `vp dev` のデータベースの接続・配信・WebSocket の受け口は、プロセスに 1 つのモジュールで持つ。HTTP ハンドラだけの HMR では、既存の接続と端末を保つ。`src/server/runtime.ts` やその依存を変更したときは、開発サーバーを再起動する。モジュールの再評価で接続の状態が失われるためである
- Vite+ は SSR のモジュールローダーを閉じたあとに `closeServer` を呼ぶ。起動時に WebSocket の受け口と共有した端末の管理先を閉じ、ジョブの終了を待つ。`SIGINT` でも開発サーバーの終了処理を呼ぶ
- Chromium では、接続中の WebSocket を閉じると警告が出る。表示先を切り替えた時点で接続中なら、接続した直後に購読せずに閉じる
- ブラウザの WebSocket API は、制御フレームの Ping/Pong を公開しない。死活確認は `app` の `ping` メッセージで行う。形と間隔は `features/runtime.md`「配信」に従う (WHATWG WebSockets「Ping and Pong frames」)
- SQLite の `PRAGMA journal_mode = WAL` はファイルに残るが、`busy_timeout` と `foreign_keys` は接続ごとの設定である。`journal_mode` と `foreign_keys` はトランザクションの中では変えられない。接続を開いた直後に 3 つとも設定する
- ロックファイルの PID を読んでから削除する間には、別のプロセスが同じパスを取得できる。読み直すだけではこの競合を防げない。ファイルの作成・確認・削除を OS の排他の中で行う手順は `features/operations.md`「データベースのロック」に従う
- Node.js の ECDH で得た P-256 の秘密鍵が 32 バイトより短いときは、先頭をゼロで埋める。VAPID の鍵は 32 バイトで保存する
- TypeScript 7 には JS の API が無い。Stryker は既定で `tsconfig.json` をこの API で読み書きするので、`TypeError: ts.parseConfigFileTextToJson is not a function` で起動に失敗する。`stryker.config.json` の `tsconfigFile` に存在しないファイルの名前を指定して、この処理を止める。このリポジトリの tsconfig は Stryker の sandbox の外を参照しないので、書き換えは要らない
- Vite は `import.meta.glob` の引数を、文字列と object のリテラルとしてしか読めない。Stryker が引数を変異させると、そのモジュールを import するテストが `Parse failed` で落ちる。`import.meta.glob` の呼び出しは `// Stryker disable all: <理由>` と `// Stryker restore all` で囲む
- Vite+ の `vp` は、自分の Node.js と pnpm の置き場所も `XDG_DATA_HOME` などから決める。テストと E2E が一時の XDG の環境変数で `vp` を起動するときは、`VP_DATA_DIR`・`VP_BIN_DIR`・`VP_CACHE_DIR` を起動元の値に固定する。固定しないと、`vp` が一時ディレクトリに Node.js と pnpm を入れ直し、起動が 10 秒ほど遅れる ([Vite+ の公式ドキュメント](https://viteplus.dev/guide/global-cli))
- macOS の `fs.watch` は、ディレクトリの変更を FSEvents の通知で受ける ([Node.js の公式ドキュメント](https://nodejs.org/api/fs.html#availability))。負荷が高いと、通知が数秒遅れるか届かない。開発用ランナーは通知を使わず、`src/runner/dev-watch.ts` で 200 ms ごとにファイルを走査して変更に気付く
- Vite+ の `vp` は、自分の環境を用意し終えた印を `$XDG_STATE_HOME/vite-plus/self-setup/` に置く。テストが一時の `XDG_STATE_HOME` で `vp` を起動すると、印が無いので、起動のたびに環境を用意し直す (`Preparing vite-plus environment`。共有の `VP_BIN_DIR` のシムを作り直し、シェルのプロファイルへの書き込みを試みる)。`VP_DATA_DIR`・`VP_BIN_DIR`・`VP_CACHE_DIR` を固定しても (上の項目)、この印の置き場所は変わらない。用意し直しが同時に走ると、シムの作成がぶつかり `File exists (os error 17)` で失敗する。`src/runner/dev.test.ts` だけを 6 本同時に流すのを 3 回繰り返すと、`vp run dev:runner` で起動する形では 18 本中 15 本が落ち、`node src/runner/dev.mjs` を直接起動する形では 0 本だった (2026-12-04)。確かめた版は、グローバルの `vp` が v1.0.0、プロジェクトの vite-plus が v1.3.0 である。`vp test` で流すテストは、確かめる振る舞いが `vp` の起動そのものでない限り、`vp` を子のプロセスとして起動しない。`vp dev` を起動する `src/server/dev-startup.test.ts` と、E2E の `e2e/start-server.sh` には、この衝突のおそれが残る
- `src/runner/dev.test.ts` は、子のプロセスで開発用ランナーを起動する結合テストである。`src` 全体を変異の対象にすると、Stryker の初回のテスト実行で落ちる。`stryker.config.json` の `ignorePatterns` で、Stryker の sandbox から外す。いつものテストでは流れる
- 変異テストにかかる時間は、ファイルによって大きく変わる。28 スレッドの Mac では、`notation.ts` (jsdom の project のテストが流れる。変異 189 件) が 2 分 41 秒、`transition.ts` (node の project。変異 273 件) が 10 秒である
- `node-pty` は、導入のあとに補助の実行ファイルへ実行権限を付けないと動かない。`postinstall` で付ける
- `node-pty` の終了操作は、擬似端末で直接起動したプロセスだけを止める。監視役が生きている間に、macOS では制御端末、Linux ではセッションでジョブの所属を確認して止める
- Linux のファイルシステムは、削除したディレクトリの inode 番号を再利用できる。端末が動く間は作業ディレクトリのファイル記述子を開いたままにし、同じパスに作り直したディレクトリと区別する
- 端末の作業ディレクトリに入るには、検索権限が要る。macOS では `O_SEARCH` でファイル記述子を取得する。Linux では検索権限を確かめてから `O_PATH` で取得する
- xterm.js が送る制御列は端末のモードによって変わる。たとえば ↑ は通常の `ESC [ A` からアプリケーションカーソルモードの `ESC O A` に変わる。複数打の途中では、`onData` で受け取った列を保留する
- xterm.js の装飾 (`registerDecoration`) は、代替バッファ (vim・less などの全画面のプログラムが使う画面) のあいだは作れない。ターミナルの Normal モードのカーソルは、端末の上に重ねた要素で描く (`features/buffer-ui.md`「ターミナルの Normal モード」)
- xterm.js の印 (`registerMarker`) は、ブラウザ版では代替バッファでも作れ、画面がスクロールすると上へ動いて消える。`@xterm/headless` は代替バッファでは印を作らない。ターミナルの Normal モードは、代替バッファのあいだは印を置かない
- xterm.js の `write` は、解析を後のタスクに回し、書き込みごとにその解析の直後でコールバックを呼ぶ。`write` を呼んだ時点で読んだ行の番号は、先に呼んだ書き込みの解析で古くなる。ターミナルの Normal モードは、消えた行の数をコールバックごとに印から読み直す (`features/worktree-terminal.md`「ターミナルの画面」)
- xterm.js は、端末の行の数が変わったとき、代替バッファに出入りしたとき、プログラムがマウスの報告を切り替えたときに、選択を消す。アプリは選んだ範囲を自分で持ち、消されたら描き直すか選択を抜ける
- 画面のサーバーは `@xterm/headless` と `@xterm/addon-serialize` を Node.js の CommonJS ローダーで読む。端末の出力は非同期に反映される。端末の状態を書き出す前に、それまでの出力が反映されるのを待つ
- Tailscale のローカル API のポートとトークンは、Tailscale の再起動で変わる。起動時に固定せず、認証か接続に失敗したら読み直す (PoC `tailscale-identity`)
- 1 回きりの呼び出し (`features/runtime.md`「Agent SDK を包む Port」) には、題名を必ず渡す。渡さないと、題名を作る別の呼び出しが毎回走る (PoC `summary-ai-cost`)
- Agent SDK の `result` は、`subtype` が `success` の場合もエラーを伝える。1 回きりの生成では `is_error` も読み、真なら生成を失敗として扱う。[Agent SDK の型定義](https://code.claude.com/docs/en/agent-sdk/typescript#sdkresultmessage)
- Agent SDK の実行は、端末の Claude Code と同じ設定では、1 回の呼び出しごとに約 4 万 7 千トークンの固定の入力が乗る
- Agent SDK の `stream_event` のうち、`message_delta` の `delta` は `type` を持たず、出力トークンの数は `delta` ではなく `event.usage.output_tokens` にある。`delta.type` を必須にした検査では、この見本ごと捨ててしまう。写し方は `features/runtime.md`「Agent SDK のメッセージからの写し方」に従い、`event` と `delta` は知らない項目を許す形で読む (型は Agent SDK 0.3.332 が使う `@anthropic-ai/sdk` 1.14.0 の `BetaRawMessageDeltaEvent`)
- Agent SDK の `system` の `task_notification` は、`usage` を `total_tokens`・`tool_uses`・`duration_ms` の形で持つ。`result` の `usage` (`input_tokens`・`output_tokens`) と同じ名前で形が違う。`result` の形だけを許す検査では、`usage` を持つ `task_notification` を見本ごと捨て、サブエージェントの終わりを写せない。`usage` は両方の形を許して読み、メッセージの種類ごとに使う形を選ぶ (型は Agent SDK 0.3.332 の `SDKTaskNotificationMessage`)
- Agent SDK の発言の始まりの知らせは、`type` が `command_lifecycle` のメッセージで、送った発言の uuid を `command_uuid` に持つ。同じメッセージの `uuid` は知らせ自体の識別子なので、こちらで照らすと発言の始まりを見つけられず、取り消しの中断が始まりを待ち続ける。`command_uuid` と `state` の `started` で照らす。この形と、送る発言の `uuid` は、Agent SDK 0.3.332 の型の定義に無い (`features/runtime.md`「送った発言の取り消し」)
- Agent SDK の偽物 (`ScriptedAgent`) は、指示を受けるとすぐに番を終える。画面のサーバーは、ランナーが指示を受け付けた応答の後に会話を開き直す。そのため、開き直す前に番の終わりの記録が判定し、自動で閉じることがある。この閉鎖は、続く開き直しで消える。画面のサーバーの送信から自動で閉じる流れを確かめる結合テストでは、送信の応答が返るまで偽物への指示を遅らせる (`src/server/modules/conversation/adapter/auto-close.test.ts`)

## 未解決の論点

- **通知を有効にする手段**: ブラウザの通知を作るときに決める。候補は、サーバーに証明書を持たせて HTTPS で開く方式 (`@hono/node-server` に `node:https` の `createServer` と証明書を渡す。証明書は `mkcert` などで作り、使う端末に認証局を信頼させる) と、Chrome の例外指定である。iPhone には例外指定の手段が無いので、スマホでは証明書が要る
