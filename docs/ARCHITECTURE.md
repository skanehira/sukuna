# sukuna のアーキテクチャ

- 種別: アーキテクチャ説明書
- 読み手: このリポジトリのコードを初めて読む開発者とエージェント。どの処理がどのプロセスのどのファイルにあり、操作と AI の出力がどこを通るかを知るために読む

本書は、コードの配置と処理の流れを説明する。決定とその理由、API・テーブル・メッセージの形は `docs/design/` が正本で、本書はそれを写さずに節名で参照する。ファイルの配置と処理の順は、本書がコードの現状を書く。

## 全体の構成

sukuna は、ブラウザで動く SPA、画面のサーバー、ランナーの 3 つでできている。画面のサーバーとランナーは別のプロセスで、同じ SQLite のファイルを読み書きする。プロセスを分けた理由と、外部の仕組みとのつながりは DESIGN.md「アーキテクチャと技術選定 > 全体構成」にある。

各プロセスの中の主な部品は次のとおりである。

```mermaid
flowchart LR
  subgraph B[ブラウザ src/front]
    BM[main.tsx<br>端末の判定] --> BD[desktop.tsx<br>PC の依存の組み立て]
    BM --> BF[phone/<br>スマホの組み立てと画面]
    BD --> BA[App.tsx と shell/<br>画面の切り替え]
    BF --> BL
    BA --> BP[pages/ と components/]
    BP --> BB[buffer/<br>Vim のバッファ・キー・ウィンドウの並び]
    BP --> BI[items/<br>部品のウィンドウと値の欄]
    BI --> BB
    BP --> BL[lib/<br>API の呼び出しとストア]
    BL --> BR[lib/realtime.ts<br>/ws の購読]
  end
  subgraph S[画面のサーバー src/server]
    SA[app.ts<br>/api のルート] --> SM[modules/*<br>domain・usecase・adapter]
    SR[runtime.ts<br>プロセスに 1 つの部品]
    SR --> SH[ws-hub.ts<br>配信]
    SR --> SL[runner-link.ts<br>ランナーとの接続]
  end
  subgraph R[ランナー src/runner]
    RI[ipc-socket.ts と ipc-routes.ts<br>操作の受け口] --> RC[conversation<br>会話の実行]
    RI --> RF[flow<br>自動フロー]
    RC --> RG[Agent SDK の Port]
    RC --> RN[change-feed.ts<br>知らせ]
    RF --> RC
  end
  BL -- HTTP --> SA
  BR -- WebSocket --> SH
  SM -- 操作 --> SL
  SL -- Unix ドメインソケットの上の HTTP --> RI
  RN -- 改行区切りの JSON --> SL
  RG -- 子プロセス --> CC[Claude Code]
  SM --- D[(SQLite)]
  RC --- D
  RF --- D
```

画面のサーバーは、開発者の操作のうち AI と issue の状態を変えるものをランナーへ送る。ランナーは結果を SQLite に書き、どの会話・issue が変わったかを知らせる。知らせには、保存した記録の中身を載せない。画面のサーバーは知らせを受けると記録を SQLite から読み、`/ws` で画面に配信する。そのため、画面のサーバーが再起動しても、保存済みの通し番号 (`seq`) から読み直せる。

## ディレクトリと層

`src` の下は、プロセスごとの `front`・`server`・`runner` と、3 つが共有する `shared` に分かれる。各プロセスの節では、パスをそのプロセスのディレクトリ (例: `src/front/`) からの相対で書く。`server` と `runner` は、コンテキストごとに `modules/<コンテキスト>/{domain,usecase,adapter}` を置く。

層の依存の向きは `vite.config.ts` の lint の設定 (`no-restricted-imports`) で強制している。

- `domain` は、`usecase`・`adapter`・データベース・フレームワーク (Hono、Drizzle ORM、React など) を import できない
- `usecase` は、`adapter`・データベース・フレームワークを import できない。外界は `domain` に置いた Port で受ける
- `src/front` は、`src/server` と `src/runner` を import できない。画面と共有する型は `src/shared` に置く

3 つの層がそろわないコンテキストもある。画面のサーバーの `modules/issue` の例は DESIGN.md「層と依存の向き」にある。ランナーの `modules/workspace` は `adapter` だけを持つ。

### コンテキストごとの受け持ち

コンテキストの一覧は DESIGN.md「層と依存の向き」にある。同じコンテキストでも、プロセスごとに受け持つ処理が違う。

| コンテキスト | 画面 (`src/front`) | 画面のサーバー (`src/server/modules`) | ランナー (`src/runner/modules`) |
| --- | --- | --- | --- |
| `conversation` | `lib/conversation/`、`pages/conversation/` | 指示・下書き・回答などの API と記録の読み取り。AI を動かす操作はランナーへ送る | 会話ごとの Agent SDK の実行、記録の保存、届く前の指示、アプリのツールの登録、利用枠の戻りを待つタイマー |
| `recap` | `lib/recap/`、`components/recap/` | 直近の組み立て、既読と読んでいた位置の保存、文章の質問を判断済みにする操作 | 質問を渡すツール `ask_developer` の登録と、会話の種類ごとの判断の求め方の指示。渡された質問は、会話の記録を保存するときに `conversation` の `sqlite-conversation-store.ts` が質問の一覧に足す |
| `stock` | `lib/stock/`、`components/stock/` | ストックの追加・編集と、送信の受付 | ストックの送信と、スレッドの分岐 |
| `issue` | `pages/issue/` | issue の一覧・下書き・GitHub からの取り込み | AI に渡す issue のツール (読み書きと、状態の報告) |
| `flow` | `pages/issue/` の設計と PR の表示 | 設計と PR の閲覧。承認・差し戻し・merge の許可はランナーへ送る | issue の状態の移り変わり、精査・設計・実装の会話の起動、worktree の用意と片付け、`gh` での PR の確認 |
| `workspace` | `lib/files/`、`lib/worktree-*`、`pages/terminal/` | プロジェクト、worktree、ファイルの読み取りと `rg` での検索、`node-pty` のターミナル | 自動フローが使う worktree の `git` 操作 |
| `inbox` | `lib/inbox-store.ts`、`pages/inbox.tsx`、`pages/project.tsx`、`components/board/`、`components/tree.tsx` | 一覧とプロジェクトの画面のボード、ツリー、通知を出すかの判定 | なし |
| `settings` | `lib/settings-store.ts`、`pages/settings.tsx` | 設定、キー割り当て、復元、launchd のサービスの操作 | SQLite のバックアップ |

### 共有のモジュール (`src/shared`)

| パス | 中身 |
| --- | --- |
| `db/` | Drizzle ORM のテーブル定義 (`schema.ts`)、マイグレーション、接続の設定 (`open.ts`)、起動時のロックと復元 (`startup.ts`) |
| `events.ts` | 会話の記録の Zod のスキーマ |
| `ipc.ts` | 画面のサーバーからランナーへの操作の入出力と、ランナーからの知らせの形 |
| `ws.ts` | `/ws` で送り合うメッセージの形 |
| `api.ts`、`api/` | 画面のサーバーの API の入出力 |
| `env.ts` | 環境変数の読み取りと、起動を失敗させる検査 |
| `log.ts` | 1 行 1 件の JSON を出すロガー |
| `gh/`、`gh-script.ts`、`agent-script.ts` | `gh` の実行器と、`gh` と AI の偽物が読む台本の形 |
| `issue/`、`recap/`、`conversation/` など | 2 つ以上のプロセスが使うドメインの規則。issue の状態の移り変わりの表 (`issue/state.ts`) もここにある |

## 画面 (`src/front`)

`main.tsx` は端末を判定し、PC の組み立て (`desktop.tsx`) かスマホの組み立て (`phone/PhoneApp.tsx`) のどちらか一方だけを呼ぶ。判定の決まりは `features/phone.md`「端末の判定」にある。`desktop.tsx` が API の呼び出し、ストア、画面ごとの組み立てを作り、`App.tsx` に渡す。スマホは `App.tsx` を使わず、`phone/` の画面が `lib/` のストアと API を直接使う。

### 画面の切り替え

URL と画面の対応は `lib/routes.ts` が解析する。今の画面は `shell/navigation.ts` が持ち、`App.tsx` はその変化を購読して描き直す。ルーティングのライブラリは使わない。

`App.tsx` は、画面の読み込みに SWR を使う。一覧と会話は、SWR ではなく自前のストア (`lib/inbox-store.ts`、`lib/conversation/session.ts`) で持つ。一覧のストアは、配信で変化を知ると取り直す。会話のストアは、配信で受け取った記録をバッファに追記する。

アプリシェルの部品は `shell/` にある。`ServerConnectionGate.tsx` は `/api/me` でサーバーの状態を確かめてから画面を開き、`ShellBoundary.tsx` はウィンドウごとに描画の失敗を受け止める。アプリシェルの決定は DESIGN.md「横断規約 > アプリシェル」にある。

### ウィンドウ (バッファと部品のウィンドウ)

ウィンドウは 2 つの作りに分かれる。文字の位置で選んで引用するウィンドウ (会話、スレッド、ファイル、設計の表示、差分の表示、ターミナルの出力) と入力欄は、CodeMirror 6 と `@replit/codemirror-vim` で作ったバッファである。ほかのウィンドウ (ツリー、設定、ヘルプ、issue の作成・編集、右のウィンドウの一覧など) は、React の部品で行を並べる部品のウィンドウである。

どちらの作りも、同じ行の情報 (`buffer/line.ts` の `LineInfo`) を受け取り、同じ操作 (`BufferHandle`) で行を書き換え、同じ口で `buffer/controller.ts` に登録する。そのため、キーの割り当て、ステータス行、位置の記憶、ジャンプの履歴は、ウィンドウの作りによらず同じに働く。部品のウィンドウは、渡し直した行でも書き換わる。

一覧とプロジェクトの画面は、カードをカラムに並べるボード (`components/board/Board.tsx`) で描く。ボードは、カード 1 枚を 1 行の `LineInfo` にして、部品のウィンドウと同じ口で `buffer/controller.ts` に登録する。そのため、Enter・`dd`・`cc`・検索・位置の記憶は部品のウィンドウと同じに働く。カラムの間の移動 (`h` / `l` / `0` / `$`) は、`board.left` などの名前の付いた動作にしている。

どちらの作りを使うかは、画面の部品が包みか `items/ItemWindow.tsx` を選んで決める。

| 包み | 描くウィンドウ |
| --- | --- |
| `components/listing-buffer.tsx`、`components/lifecycle/LifecycleBuffer.tsx` | 指定で、部品のウィンドウかバッファのどちらか |
| `components/settings/SettingsBuffer.tsx` | 部品のウィンドウだけ |
| `components/files/FileBuffer.tsx` | バッファだけ (ファイル、スレッド、差分の表示) |

包みを使わない部品のウィンドウの画面 (ファイルツリー、ストック、worktree など) は、`items/ItemWindow.tsx` を直接使う。

| ファイル | 役割 |
| --- | --- |
| `buffer/Layout.tsx` | 左のツリー、主のウィンドウ、右のウィンドウ、ステータス行の並び |
| `buffer/Buffer.tsx` | 行の一覧を CodeMirror で描く (バッファ) |
| `buffer/state.ts` | 追記用の印が付いた変更だけを通し、それ以外の書き換えを拒む |
| `buffer/controller.ts` | モード、入力欄、`:` のコマンド、確認、右のウィンドウ、お知らせ、画面の移動を持つ。部品のウィンドウのキーの受け口 (`receiveItemKey`) と、値の欄を書いている状態もここにある |
| `buffer/keymap/` | 既定のキー割り当て、利用者の設定との合成、衝突の検出、Vim への反映 |
| `items/ItemWindow.tsx` | 行の一覧を React の部品で描く (部品のウィンドウ)。見えている範囲と前後 100 行だけを描く |
| `items/item-model.ts` | 部品のウィンドウのカーソル、行単位の選択、検索、キーの読み替え、渡された行の反映、値の欄の書き換えと保存 |
| `items/motions.ts` | j / k、gg / G、`{ }`、検索の一致の移動先を、置ける行の単位で求める |
| `items/FieldRow.tsx`、`items/field-value.ts` | 値の欄 (文字・数・選択肢・複数の選択肢・切り替え) の描画と、書いた値の読み取り |
| `components/board/Board.tsx` | ボードのカラムとカードの描画、カードの単位のカーソル、カーソルのカードを見せるスクロール |
| `components/board/board-cursor.ts` | カラムの中と間の移動先と、読み直したあとのカーソルの置き場所を求める |
| `components/board/inbox-board.tsx`、`components/board/board-actions.ts` | 一覧とプロジェクトの画面のカードの中身と、カードの `dd`・`cc`・完了の展開 |
| `items/MarkdownBlock.tsx` | Markdown の行を `@lezer/markdown` の構文木から React の要素にして描く |

ウィンドウの作り分けと、両方の作りの正本は `features/buffer-ui.md` である。

### サーバーとの通信

API は、`lib/` の下にある `fetch` を呼ぶだけの関数から呼ぶ。それらが共通で使う `lib/restore-connection.ts` は、書き込みの要求にデータベースの復元世代のヘッダーを付け、復元で世代が変わって 409 が返ると画面を読み込み直す。

`/ws` の接続は `lib/realtime.ts` の 1 本だけである。画面は見ている対象 (`inbox`、`app`、`conversation:<id>`、`issue:<id>`) を購読し、受け取った `seq` を覚える。ターミナルだけは別の WebSocket (`/ws/terminals/:id`) を使う。

## 画面のサーバー (`src/server`)

入口は、本番が `main.ts`、開発が `dev.ts` と `vite.config.ts` の自作プラグインである。どちらも `runtime.ts` の初期化を呼び、`app.ts` で API を組み立てる。

| ファイル | 役割 |
| --- | --- |
| `main.ts` | 本番の入口。0.0.0.0 の `PORT` で待ち受け、Port に実物を渡す |
| `dev.ts` | `vp dev` の入口。HTTP のハンドラだけを作り直せる形で API を組み立てる |
| `app.ts` | Hono のミドルウェアとルートのマウント、静的ファイルの配信、SPA への振り戻し |
| `runtime.ts` | データベースの接続、配信、ランナーとの接続、ターミナルの管理を、プロセスに 1 つだけ持つ。`/ws` と `/ws/terminals/:id` の受け口もここにある |
| `ws-hub.ts` | `/ws` の購読と配信、つなぎ直したときの再送 |
| `runner-link.ts` | ランナーへの操作の呼び出しと、知らせの受け取り |
| `network-access.ts` | 接続元の IP と Host の検査、MagicDNS 名の取得 |
| `install.ts` | launchd への導入、更新、復元、削除を行う CLI |

本番の起動は次の順に進む。

1. 環境変数を読み、ログを整理する
2. データベースのロックを取って開き、マイグレーションを当てる (`src/shared/db/startup.ts`)
3. 配信の部品を作り、ランナーのソケットへの接続を始める
4. HTTP の待ち受けを始め、TCP の接続元の検査と `/ws` の受け口を付ける

リクエストは、`app.ts` のミドルウェアで検査されてから、各コンテキストの `adapter` のルートに届く。本番では Host を検査する (開発では Vite の設定が検査する)。`/api` の書き込みの要求では、Origin と復元世代も検査する。接続範囲の規則は DESIGN.md「横断規約 > 接続範囲」にある。

`modules/*/adapter` には、Hono のルート、SQLite のリポジトリ、`git`・`gh`・`rg` の実行、`node-pty` のターミナルが入る。Port に実物を渡すのは `main.ts` と `dev.ts`、`runtime.ts`、各コンテキストの `adapter/*dependencies.ts` である。

`vp dev` では、`runtime.ts` をプロセスに 1 つの部品として保ったまま、HTTP のハンドラだけを作り直す。そのため、`runtime.ts` とその依存を変えたときは開発サーバーを再起動する (DESIGN.md「既知の制約」)。

## ランナー (`src/runner`)

この節のパスは `src/runner/` からの相対で書く。ただし、会話の実行と自動フローの表のパスは、それぞれ `modules/conversation/` と `modules/flow/` からの相対である。

入口は `main.ts` で、組み立ては `app.ts` にある。`main.ts` は環境変数を読み、データベースを開いてから `app.ts` に渡し、定期のバックアップを始める。

`app.ts` は次の順にランナーを組み立てる。

1. ソケットのロックを取り、ほかのランナーが動いていないことを確かめる
2. 前回の起動で残った Claude Code の子プロセスを止める
3. AI の実行の Port に、実物か偽物を選んで渡す
4. 会話の実行、アプリのツール、自動フローを組み立てる
5. 再起動で止まった会話と自動フローの状態を直す
6. ソケットで操作の受け付けを始める
7. 自動フローの進行を再開する

再起動のときの規則は DESIGN.md「横断規約 > ランナーの再起動」に、その手順は `features/runtime.md`「プロセスと起動」「ランナーの再起動」にある。

### 会話の実行

会話の実行の中心は `modules/conversation/usecase/runtime.ts` である。同じ会話への操作を 1 つずつ順に処理し、AI の出力を記録に写して保存し、ランナーの中の合図を出す。

| ファイル | 役割 |
| --- | --- |
| `domain/agent-port.ts` | AI の実行の Port。会話を開く、指示を送る、止める、分岐する、1 回だけ問い合わせる |
| `adapter/claude-agent-sdk.ts` | Port の実物。Agent SDK で Claude Code の子プロセスを動かす |
| `adapter/scripted-agent.ts` | Port の偽物。台本に従って出力を流す |
| `domain/event-mapping.ts`、`adapter/sdk-message-mapping.ts` | Agent SDK のメッセージを会話の記録に写す |
| `adapter/sqlite-conversation-store.ts` | 記録と会話の状態を SQLite に書く |
| `usecase/run-options.ts` | 会話を開くときの作業ディレクトリ、最初の指示、アプリのツールを、ほかのコンテキストが登録する口 |
| `usecase/app-tool-registry.ts` | アプリのツールを、会話の種類 (開発者の会話、スレッド、精査、設計、実装) ごとに登録する |

偽物を使うのは、環境変数 `SUKUNA_AGENT=fake` を渡したときである。`gh` も同じ形で、`SUKUNA_GH` を渡すと偽物の実行器になる。本番 (`NODE_ENV=production`) でこれらを渡すと、起動を失敗させる。台本の形は `features/runtime.md`「偽物 (`ScriptedAgent`)」にある。

アプリのツールは、会話ごとに `sukuna` という名前の MCP サーバーとして Agent SDK に渡す。AI からは `mcp__sukuna__<ツールの名前>` に見える。issue のツールは `modules/issue/adapter/app-tools.ts` が登録する。

### 自動フロー

自動フローは `modules/flow` にある。issue の状態を移すのは、このコンテキストだけである (DESIGN.md「横断規約 > 自動フローと既存のスキル」)。

| ファイル | 役割 |
| --- | --- |
| `adapter/stage-flow.ts` | プロジェクトごとに、次に進める issue の判定を 1 つずつ順に回す |
| `domain/evaluate.ts` | issue ごとに、待つか、会話を始めるか、PR を確かめるかを決める |
| `domain/transition.ts` | `src/shared/issue/state.ts` の表を引いて、状態の移り先を決める |
| `domain/impl-queue.ts` | 依存・親・優先度で実装の順を決め、同時に実装する件数の上限で切る |
| `usecase/evaluate-project.ts` | 精査と設計の会話を始め、報告が無ければ催促する |
| `usecase/start-implementation.ts` | worktree を用意して、実装の会話を始める |
| `usecase/on-report.ts`、`usecase/on-impl-report.ts` | AI が報告のツールで送った結果を受けて、状態を移す |
| `adapter/gh-cli.ts` | `gh` で PR の状態と merge を確かめる |

CI の待ちと merge は、実装の AI が `gh` で行う。自動フローは、AI の報告を受けてから `gh` で結果を確かめる。進め方の正本は `features/issue-flow.md` と `features/implementation-flow.md` である。

### 操作の受け口と知らせ

`modules/conversation/adapter/ipc-socket.ts` が Unix ドメインソケットで HTTP を受ける。`GET /changes` は知らせの流れとして扱い、ほかの要求は Hono のルート (`modules/conversation/adapter/ipc-routes.ts` と `modules/flow/adapter/` の各ハンドラ) に回す。

`app.ts` は、会話の実行が出す合図を受けて、次の 3 つに振り分ける。

- 知らせ: `modules/conversation/adapter/change-feed.ts` が `/changes` に 1 行 1 件の JSON で流す。書いている途中の文字と出力トークンの数は、まとめてから流す
- 自動で閉じた会話: 番の終わりと同じトランザクションで会話を閉じると、閉じた知らせを流し、会話とスレッドの実行を手放す (`features/conversation-lifecycle.md`「issue を作った会話を自動で閉じる」)
- 自動フロー: 会話が止まったとき、番が終わったとき、入力を記録したときなどに、その issue の判定をやり直す

操作と知らせの形は `src/shared/ipc.ts` が正本で、一覧は `features/runtime.md`「画面のサーバーからランナーへの操作」「ランナーからの知らせ」にある。

## 主な処理の流れ

### 指示を送ってから画面に出るまで

```mermaid
sequenceDiagram
  participant B as 画面
  participant S as 画面のサーバー
  participant R as ランナー
  participant D as SQLite
  participant A as Claude Code
  B->>S: POST /api/conversations/:id/messages
  S->>R: POST /conversations/:id/messages (ソケット)
  alt AI が作業中
    R->>D: 届く前の指示として保存
  else 指示を待っている
    R->>A: 指示を送る
    A-->>R: 出力
    R->>D: 記録を追加し、会話の状態を更新する
  end
  R-->>S: 知らせ (どの会話が変わったか)
  S->>D: 購読中の seq より後の記録を読む
  S-->>B: /ws で記録を配信する
  B->>B: バッファに追記する
```

1. 画面が API に指示を送る。画面のサーバーは入力を Zod で検査し、`runner-link.ts` でランナーへ送る。ランナーにつながらないときは、`runner_unavailable` (503) を返す
2. ランナーは、AI が作業中で割り込みの指定が無ければ、指示を `queued_instructions` に預ける。そうでなければ会話を開き、Agent SDK に指示を送る
3. AI の出力は 1 件ずつ記録に写し、1 つのトランザクションで `conversation_events` に追加して `conversations` の状態を更新する。そのあとランナーの中の合図を出す
4. 合図は知らせになって `/changes` に流れる。画面のサーバーは、その会話を購読している接続ごとに、覚えている `seq` より後の記録を SQLite から読んで配信する
5. 画面は `seq` が続いていることを確かめて、バッファに追記する

番が正常に終わり、預けた指示が残っていれば、ランナーは続けて次の指示を送る。届く前の指示の扱いは `features/runtime.md`「届く前の指示と番の終わり」にある。

### つなぎ直したとき

配信が途切れても、画面は API で読み直して状態を作り直す。配信だけを頼りに画面の状態を作らない (DESIGN.md「横断規約 > 配信」)。

- 画面と画面のサーバーの間: `lib/realtime.ts` は、間隔を延ばしながら `/ws` につなぎ直す。つながったら、覚えている `seq` を付けて購読し直す。画面のサーバーは続きの記録を再送し、1000 件を超えるときは再送をやめて読み直しを求める。画面は `seq` の抜けを見つけたときも API で読み直す
- 画面のサーバーとランナーの間: `runner-link.ts` は、知らせの流れが切れると 1 秒ごとにつなぎ直す。つながったら、画面のサーバーは全購読の続きを再送する

間隔と上限の値は `features/runtime.md`「配信 (`/ws`)」にある。

### issue の精査

精査・設計・実装は、どれも「自動フローが会話を始め、AI が報告のツールで結果を返し、自動フローが状態を移す」形で進む。精査を例に流れを示す。

```mermaid
sequenceDiagram
  participant F as 自動フロー
  participant C as 会話の実行
  participant A as 精査の AI
  participant D as SQLite
  F->>F: issue が精査待ちになり、プロジェクトの判定を回す
  F->>C: 精査の会話を始める (最初の指示に dev-triage の手順)
  C->>A: 最初の指示
  A->>C: mcp__sukuna__report_triage
  C->>F: 報告を渡す
  F->>D: 報告の記録、種別・優先度の更新、状態の移動を 1 つのトランザクションで書く
  F->>F: プロジェクトの判定をもう一度回す
```

報告が無いまま番が終わると、自動フローは 1 回だけ催促する。催促のあとも報告が無ければ、issue を止まった状態 (`stopped`) に移す。状態の移り変わりの正本は `features/issue-flow.md` の表である。

## 起動の形

| 形 | 起動のしかた | ランナー |
| --- | --- | --- |
| 本番 | launchd が、画面のサーバーとランナーを別々のサービスとして常駐させる。導入は `src/server/install.ts` が行う | 画面のサーバーとは別のサービス |
| 開発 | `vp dev --port <port> --strictPort` | 開発サーバーが `scripts/dev-runner.ts` で起動する。`src/runner/dev.mjs` が `src/runner`・`src/shared`・`src/server/modules/issue` の変更を見て、ランナーを起動し直す |
| ランナーだけ | `vp run dev:runner` | `src/runner/dev.mjs` |
| E2E | Playwright が `e2e/start-server.sh` を呼ぶ。データのディレクトリを一時ディレクトリに置き、試験用のデータを入れてから `vp dev` を起動する | `e2e/start-server.sh` が `src/runner/dev.mjs` で先に起動する。AI と `gh` は偽物にして、台本どおりに動かす |

開発・検証のコマンドの一覧は DESIGN.md「開発・検証コマンド」に、本番の配置と更新の手順は DESIGN.md「インフラ」と `features/operations.md` にある。

## 詳しく読むときの入口

| 知りたいこと | 読む場所 |
| --- | --- |
| 技術選定とその理由 | DESIGN.md「アーキテクチャと技術選定」 |
| テーブルとトランザクションの境界 | DESIGN.md「データスキーマ」 |
| どのプロセスがどの列を書くか | `features/runtime.md`「書くプロセスの分担」 |
| 画面のサーバーとランナーの間の口、配信、Agent SDK の Port | `features/runtime.md` |
| issue の状態と自動フロー | `features/issue-flow.md`、`features/implementation-flow.md` |
| バッファ、部品のウィンドウ、値の欄、キー割り当て | `features/buffer-ui.md` |
| 環境変数、データの置き場所、バックアップと復元 | `features/operations.md` |
| 実装で踏んだ制約 | DESIGN.md「既知の制約」 |
