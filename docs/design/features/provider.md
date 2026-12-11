# AI のプロバイダー

- 種別: 機能設計書
- 対象 UC: UC-014 (docs/design/USECASES.md)

## 何を作るか

会話と自動フローの AI をどのエージェントで動かすか (プロバイダー) を、プロジェクトごとに Claude Code と Codex から選べるようにする機能である。

**使う人**: 開発者

**流れ**:

1. 設定の画面のプロジェクトの節で、プロバイダーの行から Claude Code か Codex を選ぶ
2. モデルの行の選択肢が、選んだプロバイダーのモデルに替わる
3. 以後にそのプロジェクトで始まる会話と、精査・設計・実装の AI は、選んだプロバイダーで動く
4. 会話の画面、一覧、ステータス行は、どちらのプロバイダーの会話も同じ形で出る

**主な決まり**:

- 会話は、始めたときのプロバイダーで最後まで動く。スレッドは元の会話のプロバイダーを継ぐ (BR-129)
- プロバイダーを替えると、そのプロジェクトのモデルはプロバイダーの既定に戻る (BR-129)
- 質問、許可の確認、停止、割り込み、スレッド、発言の取り消し、アプリのツール、ハーネスの読み込みは、どちらのプロバイダーでも同じ操作で使える (BR-130)
- 題名の要約も、その会話のプロバイダーで行う。Claude Code を入れていない Mac でも、Codex だけで動く (BR-130)
- Codex の会話では、料金の目安、タイムライン、サブエージェントの中の発言を出さない。Codex は料金を知らせず、タイムラインは Claude Code のプラグインのファイルを読む機能だからである
- 既定のプロバイダーは Claude Code である

## 部品と設計手法

| 部品 | 選んだ手法 | 選ばなかった手法と理由 |
| --- | --- | --- |
| プロバイダーとモデルの選び方 | デシジョンテーブル | 状態機械: どのプロバイダーとモデルで開くかは、呼び出しの種類と会話・プロジェクトの値だけで決まり、移り変わる状態を持たない |
| Codex の実行 (app-server とのやりとり) | シーケンス, 契約 | 状態機械: 会話の状態の移り変わりは `features/runtime.md`「会話の状態の移り変わり」が持つ。Codex の実行は、app-server の知らせを同じ出力に写すだけで、自分では状態を決めない |
| Codex の出力の写し方 | デシジョンテーブル | 状態機械: 1 つの知らせの写し先は、知らせと item の種類だけで決まる |
| モデルの一覧 | 契約 | 状態機械: 一覧は問い合わせの結果を返すだけで、状態を持たない |

## 入出力と振る舞い

### この機能の前提

- AI の実行の Port (`AgentPort`) の契約は `features/runtime.md`「Agent SDK を包む Port」が正本である。本書は、プロバイダーごとに実物を選ぶ規則と、Codex の実物の作りを持つ
- プロジェクトの設定の項目と画面の行は `features/project-settings.md`「設定の項目」が正本である。本書は、プロバイダーごとのモデルの選択肢を持つ
- Codex には、Codex CLI の `codex app-server` (標準入出力の上の JSON-RPC) でつなぐ。Codex CLI は、依存に版を固定して入れる `@openai/codex` のものを使う (DESIGN.md「技術選定」)
- Codex の実行は、端末の Codex と同じ設定 (`~/.codex` の設定・ログイン・スキル・プラグイン・`AGENTS.md`・hooks) を読み込む。例外は、ハーネスを渡す実行で止める端末用のハーネスのスキルだけである (「ハーネスの渡し方」)
- 偽物の指定 (`SUKUNA_AGENT=fake`) は、どちらのプロバイダーの実行も同じ偽物 (`ScriptedAgent`) に差し替える (`features/runtime.md`「偽物 (`ScriptedAgent`)」)

### プロバイダーの値

| 値 | 画面の名前 | 実物 |
| --- | --- | --- |
| `claude` | `Claude Code` | Claude Agent SDK を包む実物 (`features/runtime.md`「Agent SDK を包む Port」) |
| `codex` | `Codex` | `codex app-server` を包む実物 (本書「Codex の実行」) |

- プロジェクトの値は `projects.provider` に持ち、既定は `claude` である。今ある行も `claude` になる
- 会話の値は `conversations.provider` に持つ。会話の行を作るときに決め、あとで変えない (下の表)

### プロバイダーとモデルの選び方

ランナーは、AI を呼ぶたびに、次の表でプロバイダーとモデルを決める。上の行から順に見て、最初に当てはまる行を使う。

| 呼び出し | プロバイダー | モデル |
| --- | --- | --- |
| スレッドの会話の行を作る (ストックの質問、`features/stock-thread.md`) | 元の会話の `provider` を写す | (開かない) |
| 会話の行を作る (`chat`、`triage`、`design`、`impl`) | プロジェクトの `provider` を写す | (開かない) |
| 会話の実行を開く (新しい会話、再開、開き直し、分岐した直後) で、会話の `provider` がプロジェクトと同じ | 会話の `provider` | プロジェクトの `model`。null ならプロバイダーの既定 |
| 会話の実行を開く で、会話の `provider` がプロジェクトと違う | 会話の `provider` | null (プロバイダーの既定) |
| 分岐 (`fork`) | 元の会話の `provider` | (開かない) |
| 1 回きりの呼び出し (題名の要約) | 対象の会話の `provider` | 下の「小さいモデル」 |
| 一覧だけを取る呼び出し (スキルの候補) | 対象の会話の `provider` | (使わない) |
| モデルの一覧 (設定の画面) | 問い合わせたプロバイダー | (使わない) |

- プロジェクトの `model` は、そのプロジェクトの `provider` のモデルを指す。会話の `provider` とプロジェクトの `provider` が違えば、プロジェクトの `model` はその会話のプロバイダーの値ではないので使わない
- 許可の扱い (`projects.permission_mode`) は、どちらのプロバイダーにも同じ値を渡す。Codex での意味は「Codex の実行」の「許可の扱い」の表に従う

決定: 会話のプロバイダーは、会話の行を作るときに決め、あとで変えない
理由: 会話の識別子と記録はプロバイダーごとに別の場所にあり、Claude Code の会話を Codex で再開することはできない。プロジェクトのプロバイダーを替えても、動いている会話と止まった会話はそのまま続けられる
採らなかった案: プロジェクトのプロバイダーを替えたら、そのプロジェクトの会話もすべて替える (前の会話の文脈が消え、止まった AI を再開できなくなる)

**小さいモデル**:

| プロバイダー | モデル | effort |
| --- | --- | --- |
| `claude` | `haiku` | `low` (`features/runtime.md`「Agent SDK を包む Port」の 1 回きりの呼び出し) |
| `codex` | モデルの一覧で既定 (`isDefault`) のモデル。既定のモデルが無ければ、モデルを渡さずに Codex の既定で呼ぶ | そのモデルの `supportedReasoningEfforts` の先頭の値 (低い順に並ぶ)。既定のモデルが無ければ effort も渡さない |

決定: Codex の小さいモデルは、モデルの一覧の既定のモデルを、最も低い effort で使う
理由: Codex のモデルの名前は版とアカウントで変わり、決まった名前で指すと動かなくなる。既定のモデルは必ず一覧にある
採らなかった案: モデルの名前をアプリに書く (モデルが一覧から消えると、題名の要約が止まる)。設定の画面に小さいモデルの行を足す (行が増え、開発者が選ぶ手間が増える)

### モデルの一覧

設定の画面のモデルの行の選択肢は、プロジェクトのプロバイダーのモデルの一覧から作る。

| プロバイダー | 一覧の出どころ | 選択肢 |
| --- | --- | --- |
| `claude` | 決まった 3 つ | `Claude Code の既定`・`opus`・`sonnet`・`haiku` |
| `codex` | `codex app-server` の `model/list` | `Codex の既定` と、一覧のモデルの表示名 (`displayName`) を一覧の順に。値はモデルの `id` |

- ランナーが一覧を取り、10 分のあいだメモリに覚える。取るたびに、指示を送らない app-server を起動し、`initialize` と `model/list` (`nextCursor` が null になるまで続けて読む) のあと閉じる。8 秒で読み終わらなければ失敗にする。画面のサーバーとランナーのあいだの応答待ち (10 秒) より前に、失敗を返すためである
- 画面のサーバーは、ランナーの `GET /providers/:provider/models` で一覧を読む (DESIGN.md「API 一覧」の `GET /api/providers/:provider/models`)
- 一覧を取れないときは、選択肢を `Codex の既定` と、いま保存している値だけにし、選択肢の下に「Codex のモデルの一覧を読めませんでした: <理由>」を出す

### Codex の実行

ランナーは、Codex の会話の実行 (`AgentSession`) ごとに、`codex app-server` のプロセスを 1 つ起動する。1 回きりの呼び出し、一覧だけを取る呼び出し、モデルの一覧、分岐も、それぞれ短い間だけ動くプロセスを起動する。

決定: Codex の会話の実行ごとに、app-server のプロセスを 1 つ起動する
理由: 渡すハーネスの版はプロセス全体の設定 (`skills/extraRoots/set`) で渡すので、会話ごとに違う版を使うには、プロセスを分ける必要がある。子プロセスを PID で止める後始末も、Claude Code の会話と同じ作りで済む
採らなかった案: 1 つの app-server に、すべての会話のスレッドを載せる (1 つのプロセスで複数のスレッドを同時に動かせるが、ハーネスの版を会話ごとに分けられない。プロセスが落ちると、すべての会話が止まる)

**起動と初期化**:

- 依存の `@openai/codex` が入れるプラットフォームのバイナリを、`app-server` の引数で直接起動する。起動を中継する node のプロセスを挟まない。PID で止めるためである
- 起動した PID は、Claude Code の子プロセスと同じく `runner/children` に書く。ランナーの再起動のときの止め方は `features/runtime.md`「ランナーの再起動」に従う
- 起動したら `initialize` (`clientInfo.name` は `sukuna`、`capabilities.experimentalApi` は真) を送り、応答のあと `initialized` を知らせる。アプリのツールと、バックグラウンドの端末の一覧と停止に、実験扱いの口を使うためである
- 1 行 1 件の JSON を読み、要求 (`id` と `method` を持つ)、応答 (`id` だけ)、知らせ (`method` だけ) に分ける。知らない知らせは読み飛ばす。読めない行は `warn` のログに残して読み飛ばす
- 起動の順は、`initialize` → `initialized` → (ハーネスがあれば) `skills/extraRoots/set` → `thread/start` か `thread/resume` である。ここまでは前の要求の応答を待ってから次を送る。それより後の要求 (`turn/start`、`turn/interrupt`、利用量の問い合わせなど) は、ほかの要求の応答を待たずに送る。停止を、時間のかかる問い合わせの後ろで待たせないためである
- 同じ `id` の応答が 2 回届いたら、2 回目を読み飛ばす。知らない `id` の応答も読み飛ばす
- プロセスが番の途中で終わったとき (標準出力が閉じる、終了コードを受ける) は、待っている要求をすべて失敗で解き、保留している質問と許可の確認を断る。番が動いていれば `turn_end` (`subtype` は `error_during_execution`) を出し、実行の出力を終える。`assistant_error` は出さない (出すと止まった理由が `api_error` になる)。app-server の標準エラーの最後の行は、`warn` のログに残す。ランナーは会話を `failed` (`error`) にする

**スレッドの設定**: 会話の実行を開くときと再開するときに、毎回同じものを渡す。

| 項目 | 値 |
| --- | --- |
| `cwd` | 会話の `cwd` |
| `model` | 「プロバイダーとモデルの選び方」の表のモデル。null なら渡さない |
| `approvalPolicy`、`sandbox` | 下の「許可の扱い」の表 |
| `developerInstructions` | `OpenParams.appendSystemPrompt` (追加の指示) の `mcp__sukuna__` を `sukuna__` に置き換えたもの (下の「アプリのツール」)。組み込みの指示は置き換えない |
| `dynamicTools` | アプリのツール (下の「アプリのツール」)。新しいスレッドを作るときだけ渡す。分岐したスレッドと再開したスレッドは、作ったときのツールを引き継ぐ |
| `config.projects.<cwd>.trust_level` | `trusted` |
| `config.features.default_mode_request_user_input` | 真 (下の「質問と許可の確認」) |

- `config.projects` を渡すのは、Codex が書き込みのできる実行を始めたディレクトリを、ユーザーの `~/.codex/config.toml` に書き足すのを止めるためである。worktree を作るたびに設定ファイルが育つのを防ぐ
- 再開 (`thread/resume`) には `dynamicTools` を渡さない。アプリのツールはスレッドに残り、再開した後も呼べる

**許可の扱い**:

| プロジェクトの許可の扱い | `approvalPolicy` | `sandbox` | 許可の確認が出る操作 |
| --- | --- | --- | --- |
| `bypassPermissions` | `never` | `danger-full-access` | 出ない |
| `acceptEdits` | `untrusted` | `workspace-write` | 信頼済みでないコマンド (例: `touch`、`npm install`)。ファイルの変更は、作業ディレクトリの外でも確認を出さない (下の箇条) |
| `default` | `untrusted` | `read-only` | ファイルの書き込みと、信頼済みでないコマンド |

- `acceptEdits` の会話では、ランナーは `item/fileChange/requestApproval` を開発者に回さず、すぐに `accept` を返す。Claude Code の「編集だけ確認しない」と同じく、ファイルの編集はどこでも確認せず、それ以外の操作で確認を出すためである
- Codex が信頼済みとして扱う読むだけのコマンド (`ls`・`cat` など) は、`acceptEdits` と `default` でも確認を出さない。Claude Code でも、読むだけの操作には確認が出ない

決定: 許可の扱いの 3 つの値を、Codex の承認の方針とサンドボックスの組に写す
理由: 開発者は、プロバイダーを替えても同じ値を選べ、同じ程度の確認を受ける。Codex には Claude Code と同じ名前の値が無いので、確認が出る操作が最も近い組を選ぶ
採らなかった案: プロバイダーごとに別の許可の扱いの値を持つ (プロバイダーを替えるたびに選び直しが要り、自動フローの既定の「確認しない」が崩れうる)

**操作の作り**:

| 操作 | app-server での作り |
| --- | --- |
| 会話の開始 | `thread/start` (上の「スレッドの設定」)。応答の `thread.id` を会話の識別子にし、`init` を出す。`OpenParams.sessionId` は使わない (Codex は識別子を自分で決める)。ランナーは `init` を受けてから `session_id` を保存する (`features/runtime.md`「Agent SDK を包む Port」の会話の開始と同じ) |
| 再開 | `thread/resume` に保存した `session_id` と「スレッドの設定」を渡す |
| 指示の送信 | 番が動いていなければ `turn/start` で、動いていれば `turn/steer` (`expectedTurnId` に動いている番の ID) で、入力を送る。番が動いているあいだに届けるのは、AI が自分で始めた番の途中に届ける指示だけである (`features/runtime.md`「番の始まりの番号」)。開発者が作業中に送った指示は、これまでどおり番の終わりまで預かる (`features/conversation.md`「指示を届ける規則」)。`turn/steer` が「番が動いていない」で断られたら `turn/start` で送り直す。画像は `{ type: "image", url: "data:<mediaType>;base64,<データ>" }` にする。文の中の `mcp__sukuna__` は `sukuna__` に置き換えて送る (会話の記録の文は置き換えない) |
| スキルの呼び出し | 送る文の先頭が `/<スキルの名前>` で、その名前がスキルの一覧にあれば、`/` を `$` に替えて送る。Codex は `$<スキルの名前>` でスキルの本文を読み込む |
| 発言の始まりの知らせ | `uuid` を付けて送った発言のうち、`turn/start` で送ったものは、応答で番の ID を受けたら `prompt_started` (`uuid` と番の ID) を出す。`turn/steer` で送った発言は取り消せない発言にするので、出さない |
| 停止 | 動いている番に `turn/interrupt`。動いているサブエージェントのスレッドの番にも `turn/interrupt` を呼ぶ (下の「サブエージェント」)。続けて、残ったバックグラウンドの端末 (`thread/backgroundTerminals/list`) ごとに `thread/backgroundTerminals/terminate` を呼ぶ |
| バックグラウンドのタスクだけを止める | 動いているサブエージェントのスレッドの番に `turn/interrupt` を呼び、バックグラウンドの端末ごとに `thread/backgroundTerminals/terminate` を呼ぶ。会話のスレッドの番には `turn/interrupt` を呼ばない |
| 発言の手前からの作り直し | `thread/resume` のあと、`thread/turns/list` に `resumeAt.turnId` の番が残っていれば、`thread/revert` (`beforeTurnId` に `resumeAt.turnId`) を呼ぶ。残っていなければ何もしない (作り直し済みである)。`thread/revert` が失敗したら、`initialized()` がその文で失敗を返す。ランナーは、Codex の作り直しの失敗をすべて断られたものとして扱う (`features/runtime.md`「送った発言の取り消し」の 5) |
| 分岐 | `thread/fork` (`threadId` に元の `session_id`、`config.projects.<cwd>.trust_level` に `trusted`) を呼び、返ったスレッドの ID を返す。元の会話の実行が開いていれば、そのプロセスで呼ぶ。開いていなければ、短いプロセスで呼ぶ。元のスレッドが無ければ、その文で失敗を返す |
| 質問と許可の確認 | 下の「質問と許可の確認」 |
| アプリのツール | 下の「アプリのツール」 |
| 利用量の問い合わせ | 開いているプロセスに `account/rateLimits/read`。10 秒で返らなければ失敗にする。`available` は応答の `rateLimits` が null でなければ真にする。写し方は「利用枠」 |
| モデルの表示名と思考 | `init` を出す前に `model/list` を読み、スレッドのモデルの `displayName` を表示名にする。読めなければ null にする。思考は null、fast mode は偽にする |
| effort | `thread/start` と `thread/resume` の応答の effort を `effort` の出力にする |
| 一覧だけを取る呼び出し | 短いプロセスで `skills/list` (`cwds` に会話の `cwd`。ハーネスを渡すときは先に「ハーネスの渡し方」の設定をする) を呼び、有効なスキルを `{ name, description }` にする。30 秒で返らなければ失敗にする。指示を送らないので、利用枠を使わない |
| 開いている実行の一覧 | 開いているプロセスで、同じく `skills/list` を呼ぶ |
| 1 回きりの呼び出し | 短いプロセスで、`ephemeral` を真、`sandbox` を `read-only`、`approvalPolicy` を `never`、`baseInstructions` を `CompleteParams.system`、`cwd` をランナーの状態のディレクトリにしたスレッドを作る。`config` で、作業ディレクトリの文書、スキル、フック、プラグイン、メモリー、ツール、ウェブの検索を読ませない。`turn/start` に `prompt` と小さいモデルの effort を渡し、最後の `agentMessage` の文を返す。トークンは、最後に届いた `thread/tokenUsage/updated` の `total` から返す (入力は `inputTokens` から `cachedInputTokens` を引いた値) |
| 1 回きりの呼び出しの中断 | `CompleteParams.signal` が中断されたら、そのプロセスを止めて失敗を返す |
| 閉じる | バックグラウンドの端末ごとに `thread/backgroundTerminals/terminate` を呼ぶ (5 秒で打ち切る)。続けて標準入力を閉じ、プロセスに SIGTERM を送る。5 秒たっても残れば SIGKILL を送る |

- 1 回きりの呼び出しの `cwd` を Git の外にするのは、Codex がそのディレクトリを信頼済みとして設定ファイルに書き足さないようにするためである。読み取りだけのサンドボックスでも、この書き足しは起きない
- 1 回きりの呼び出しで読ませない項目の名前は、FEASIBILITY.md「PoC 結果 > codex-app-server」の 1 回きりの呼び出しの設定に従う

**質問と許可の確認**:

| app-server の要求 | ランナーが呼ぶもの | 返すもの |
| --- | --- | --- |
| `item/tool/requestUserInput` | `onQuestion`。質問ごとに `question`・`header`・`options` (`label`・`description`) を写し、`multi_select` は偽にする。`options` が null の質問は、選択肢を空の配列にし、文章の回答だけを受ける。`isSecret` が真の質問の回答は、記録に `(秘密の回答)` と書き、本文を残さない | 質問の位置ごとの回答を、対応する質問の `id` ごとの `{ answers: [<回答>] }` に直して返す。`onQuestion` が断ったら JSON-RPC のエラーで返す |
| `item/commandExecution/requestApproval` | `onPermission` (`toolName` は `Bash`、`input` は `{ command, cwd }`、`reason` は要求の `reason`) | 許可なら `accept`、拒否なら `decline` |
| `item/fileChange/requestApproval` | 許可の扱いが `acceptEdits` なら呼ばずに `accept` を返す。ほかは `onPermission` (`toolName` は `Edit`、`input` は要求の項目の変更の一覧、`reason` は要求の `reason`、`blockedPath` は `grantRoot`) | 同上 |
| `item/permissions/requestApproval` | `onPermission` (`toolName` は `Permissions`、`input` は要求のまま) | 許可なら、要求の `permissions` をそのまま `scope` を `turn` にして返す。拒否なら、空の `permissions` を `scope` を `turn` にして返す |
| `mcpServer/elicitation/request` で、承認を求めるもの (`_meta.codex_approval_kind` が `mcp_tool_call`) | `onPermission` (`toolName` は `mcp__<サーバー>__<ツール>`、`input` はツールの引数) | 許可なら受け入れ、拒否なら断る |
| ほかの `mcpServer/elicitation/request` | 呼ばない | 断る |

- 要求の `threadId` が会話のスレッドと違えば (サブエージェントのスレッド)、`fromSubagent` を真にする
- 開発者が答えるまで要求への応答を保留する。Codex は応答が届くまで待つ
- 秘密の回答の下書きは、画面のサーバーのメモリだけに置く。会話の記録と、待ちが消えた質問への指示には、秘密の回答を `(秘密の回答)` と書く。ランナーは下書きの版を使って、受付前の保存を検出する (`features/runtime.md`「画面のサーバーからランナーへの操作」)
- Codex には複数を選ぶ質問が無いので、`multi_select` はいつも偽である

**アプリのツール**:

- アプリのツール (`AppTool`) は、スレッドを作るときに `dynamicTools` (`type` は `function`) で渡す。名前は `sukuna__<name>`、入力の形は Zod のスキーマを JSON Schema に直したものにする。渡すのは、ランナーに登録したアプリのツールのすべてである
- app-server の要求 `item/tool/call` を受けたら、名前の `sukuna__` を外して `AppTool` を引き、`handler` を `OpenParams.context` で呼ぶ。結果は `{ contentItems: [{ type: "inputText", text }], success: !isError }` で返す
- その会話の種類に渡すツール (`features/issue.md`「AI に渡すツール」) に無い名前には、`handler` を呼ばずに `success` を偽にして「このツールはこの会話では使えません: <name>」を返す。分岐したスレッドは元の会話のツールを引き継ぎ、スレッドに渡さない報告のツールも AI から見えるためである
- アプリのツールには許可の確認を出さない。動的なツールは、Codex の承認の方針に関係なく呼ばれる
- 会話の記録では、アプリのツールの呼び出しを `mcp__sukuna__<name>` の名前で写す (「Codex の出力の写し方」)。会話の画面の issue のツールの行の決まり (`features/conversation.md`) をそのまま使うためである
- AI に送る文 (追加の指示と、送る指示) の中の `mcp__sukuna__` は、`sukuna__` に置き換える。追加の指示 (`features/issue.md`「issue の扱いの追加の指示」など) と自動フローの最初の指示は、ツールを `mcp__sukuna__` の名前で指すためである

決定: Codex には、アプリのツールを `sukuna__<name>` の名前で渡し、AI に送る文の中の名前を置き換える
理由: Codex は `mcp__` で始まるツールの名前を予約している。`mcp__sukuna__<name>` の名前では、動的なツールを登録できない (FEASIBILITY.md「PoC 結果 > codex-app-server」)。置き換えは機械的に決まるので、指示の文をプロバイダーごとに 2 通り持たずに済む
採らなかった案: 設定で足す MCP サーバーとして渡す (ランナーが MCP の口を別に持ち、会話ごとに待ち受ける必要がある)。名前空間 (`namespace` を `sukuna`) で渡す (AI から見える名前が確かめられておらず、指示の文の置き換え先が決まらない)

**ハーネスの渡し方**: 渡すものの表は `features/harness.md`「実行に渡すもの」が正本である。Codex の実物は次のとおりに渡す。

1. ハーネスの版があれば、プロセスを起動するときに、端末用に入れた同じ名前のハーネスのスキルを止める設定を渡す。止めるのは、スキルの名前が `<ハーネスの名前>:` で始まり、パスが版のディレクトリの下に無いスキルである。設定は、スキルのパスごとの `skills.config` (`enabled` を偽) にする
2. `initialize` のあと、`skills/extraRoots/set` に版のディレクトリを渡す
3. 止めるスキルのパスは、版ごとに 1 度、指示を送らない app-server で `skills/extraRoots/set` と `skills/list` を呼んで求め、ランナーのメモリに覚える。ランナーの再起動で消え、次に要るときに求め直す

- `init` の `plugins` には、`skills/list` に版のディレクトリの下のスキルが 1 つでもあれば、`{ name: <ハーネスの名前>, path: <版のディレクトリ>, version: <plugin.json の version> }` を入れる。無ければ空にし、`pluginErrors` に `skills/list` の失敗を入れる。使った版の記録は `features/harness.md`「使った版の記録」に従う

決定: 端末用のハーネスは、スキルのパスごとに止める
理由: プラグインの名前で止める設定 (`plugins."harness@harness".enabled`) を起動の引数で渡しても、スキルの一覧から端末用のハーネスのスキルが消えなかった。パスごとの設定では消えた (FEASIBILITY.md「PoC 結果 > codex-app-server」)
採らなかった案: 端末用のハーネスを止めずに並べる (同じ名前のスキルが 2 つ並び、どちらの版で動いたかが記録と食い違う)

### Codex の出力の写し方

app-server の知らせを、`features/runtime.md`「Agent SDK を包む Port」の `AgentOutput` に写す。ツールの名前と入力は Claude Code の同じ働きのツールに合わせ、会話の画面の表示の決まりをそのまま使う。

写すのは、`threadId` が会話のスレッドの知らせだけである。ほかのスレッド (サブエージェント) の知らせは写さない。ただし、サブエージェントのスレッドの `turn/started` の番の ID だけは覚え、止めるときの `turn/interrupt` に使う。番の ID を知らないサブエージェントは、実行を閉じるときにプロセスと一緒に止まる。サブエージェントの起動と終わりは、会話のスレッドの `collabAgentToolCall` の item から写す。サブエージェントのスレッドの番の終わりを、会話の番の終わりと取り違えないためである。

| 知らせ | 条件 | 出す `AgentOutput` |
| --- | --- | --- |
| `thread/start`・`thread/resume` の応答 | | `init` (`sessionId` はスレッドの ID、`model` はスレッドのモデル) と `effort` |
| `turn/started` | | `message_start` |
| `item/agentMessage/delta` | | `text_delta` |
| `item/completed` | `agentMessage` | `assistant_text` (`uuid` は `<item の id>:text`) |
| `item/started` | `commandExecution` | `tool_use` (`name` は `Bash`、`input` は `{ command }`、`toolUseId` は item の `id`) |
| `item/completed` | `commandExecution` | `tool_result` (`content` は `aggregatedOutput`、`isError` は終了コードが 0 でないか、`status` が `failed`・`declined`) |
| `item/started` | `fileChange` | 変更 1 つごとに `tool_use`。種類が `add` なら `Write` (`{ file_path, content }`。`content` は `diff` の本文)、`update` なら `Edit` (`{ file_path }`。移動 (`move_path`) があれば `new_path` も)、`delete` なら `Delete` (`{ file_path }`)。`toolUseId` は `<item の id>:<変更の順>` |
| `item/completed` | `fileChange` | 変更 1 つごとに `tool_result`。`diff` は、`update` なら変更の unified diff を hunk に分けたもの (`change` は `update`)、`add` なら `change` を `create` にして `content` に `diff` の本文を入れたもの、`delete` なら null にする |
| `item/started`・`item/completed` | `mcpToolCall` | `tool_use` と `tool_result` (`name` は `mcp__<サーバー>__<ツール>`) |
| `item/started`・`item/completed` | `dynamicToolCall` | `tool_use` と `tool_result` (`name` は `mcp__sukuna__<name>`。`sukuna__` を外した名前に付ける) |
| `item/started`・`item/completed` | `webSearch` | `tool_use` と `tool_result` (`name` は `WebSearch`、`input` は `{ query }`) |
| `item/started` | `collabAgentToolCall` で、サブエージェントを起動するもの | `tool_use` (`name` は `Agent`、`input` は `{ prompt }`、`toolUseId` は item の `id`) |
| `item/completed` | `collabAgentToolCall` で、サブエージェントを起動するもの | `tool_result` (`content` は起動したスレッドの ID の一覧)。続けて、相手のスレッド (`receiverThreadIds`) ごとに `subagent_started` (`taskId` は相手のスレッドの ID、`toolUseId` は item の `id`、`prompt` は起動の引数、`description` は `prompt` の 1 行目の先頭 40 字、`background` は真)。最後に、動いているサブエージェントの集合の `background_tasks` |
| `item/completed` | `collabAgentToolCall` で、サブエージェントを閉じるか終わりを待つもの | 終わったサブエージェントごとに `subagent_ended` (`status` は `completed`)。最後に `background_tasks`。同じサブエージェントに 2 回は出さない |
| `item/started`・`item/completed` | `subAgentActivity` で、`kind` が終わりを表すもの | 上と同じ `subagent_ended`。`status` は、`completed` なら `completed`、`interrupted` なら `stopped`、失敗なら `failed`。最後に `background_tasks` |
| `thread/tokenUsage/updated` | | `context_usage` (`tokens` は `last` の `inputTokens`)。`total` は番の利用量のために覚える |
| `error` | `willRetry` が偽 | `assistant_error` |
| `turn/completed` | | 利用枠切れなら先に `rate_limit` (下の「利用枠」)。続けて `turn_end` |
| `account/rateLimits/updated` | | 利用枠の値を替える (下の「利用枠」) |

- `background_tasks` の集合は、起動して終わりを写していないサブエージェントの全部である。各要素は `taskId` が相手のスレッドの ID、`taskType` が `local_agent`、`subagentType` と `parentTaskId` が null、`description` が `subagent_started` と同じ、`ambient` が偽である。数え方は `features/runtime.md`「バックグラウンドのタスクの数」に従う
- `uuid` は、`tool_use` を `<toolUseId>:tool`、`tool_result` を `<toolUseId>:result` にする。1 つの item から複数の記録を出しても、記録の `sdk_uuid` が重ならないようにするためである
- `reasoning` の item と、ほかの知らない item は写さない
- `turn_end` は、`subtype` を番の `status` から決める (`completed` は `success`、`interrupted` は `error_during_execution`、`failed` は `error_during_execution`)。`usage` は、番の終わりまでに受けた最後の `total` から、起点の `total` を引いた差にする。起点は、番の `turn/started` より前に最後に受けた `total` で、どの番の知らせかは問わない (再開した直後は、それまでの累計が前の番の ID で届くため)。起点が無ければ、その番で最初に受けた知らせの `total` から `last` を引いた値を起点にする。入力は `inputTokens` から `cachedInputTokens` を引いた値、キャッシュの読み取りは `cachedInputTokens`、キャッシュの作成は `cacheWriteInputTokens` (無ければ 0)、出力は `outputTokens` である。`costUsd` は null にする。`durationMs` は番の `durationMs`、`apiDurationMs` は会話の前の番の終わりの記録の値に番の `durationMs` を足した累計 (前の記録が無ければ番の値) にする。`contextWindows` は `{ <モデル>: modelContextWindow }` にする
- `turn_end` の `terminalReason` は、番の `error.codexErrorInfo` が利用枠切れでない失敗なら `api_error`、それ以外は null にする

**利用枠**:

- 使う値は、`account/rateLimits/read` の応答と `account/rateLimits/updated` の `rateLimits` (Codex の利用枠) だけにする。区分ごとの値 (`rateLimitsByLimitId`) は使わない
- 窓は `windowDurationMins` で見分ける。300 分を 5 時間、10080 分を 7 日の窓として使う。使用率は `usedPercent`、戻る時刻は `resetsAt` (Unix 秒を 1000 倍) から得る。通知に窓、戻る時刻、利用枠切れの区分の欄が無ければ、最後に得た値を使う。完全な照会応答に窓が無ければ、その窓を消す
- `account/rateLimits/updated` を受けて、`status` か戻る時刻が前と変わったら、`rate_limit` を出す (`raw` は受けた `rateLimits`)。`status` は、`rateLimitReachedType` が null でなければ `rejected`、どれかの窓の使用率が 75 以上なら `allowed_warning`、ほかは `allowed` にする。`resetsAt` は使用率がいちばん高い窓の戻る時刻 (Unix 秒)、`rateLimitType`・`utilization`・`overageStatus`・`errorCode` は null にする。`rateLimitType` を null にするのは、Claude Code の窓の値を上書きしないためである。`rateLimitReachedType` がクレジット切れ (`workspace_owner_credits_depleted`・`workspace_member_credits_depleted`) なら、`errorCode` を `credits_required` にする。時刻を待っても戻らないので、自動では再開しない
- 番が `usageLimitExceeded` で失敗したら、`turn_end` の前に `rate_limit` (`status` は `rejected`、`resetsAt` は使用率が 100 の窓の戻る時刻のうち最も早いもの (Unix 秒)、ほかは上と同じ) を出す。`apiKeySpendLimitExceeded`・`projectSpendLimitExceeded`・`organizationSpendLimitExceeded` なら、`errorCode` を `credits_required` にした `rate_limit` を出す。利用枠切れの判定は DESIGN.md「既知の制約」の規則に従い、Claude Code の利用枠のイベントと同じに扱う
- `rateLimitExceeded` は、Codex が自分で再試行する一時の失敗なので、利用枠切れにしない
- 利用枠の値の持ち方と画面への出し方は `features/status-line.md`「利用枠の取り方」に従う。Codex の会話の `rate_limit` は、利用量の画面の利用枠の状態 (`settings` の `usage.rate_limit`) には保存しない。利用量の画面は Codex に対応しない (`features/project-settings.md`「利用量」)

### 作業の見張りで使えないもの

- タイムライン (計画の木): タイムラインは Claude Code のプラグインが書くファイルを読む (`features/work-monitor.md`「タイムラインの読み方」)。Codex の会話にはそのファイルが無いので、タイムラインは計画がまだ無いときの表示 (「タスクの木はまだありません。AI が計画を立てると、ここに出ます。」) になる
- 料金の目安: Codex は料金を知らせないので、Codex の会話の `turn_end` の料金は null になる。ステータス行の料金の要素は出ず、利用量の料金の目安は null の番を数えない
- 経過時間: Codex は API の応答を待った時間を知らせないので、Codex の会話の経過時間は、番の始まりから終わりまでの時間 (質問や許可の確認を待った時間を含む) の累計になる
- バックグラウンドの端末: Codex の会話の裏の作業として数えるのは、動いているサブエージェントだけである。番が終わっても残るコマンドの端末は数えず、停止と実行を閉じるときに止める
- 使えないアプリのツール: Codex の会話の AI には、その会話の種類に渡さないアプリのツールも見える。呼ぶと、ランナーが断る (「アプリのツール」)

## API

### `GET /api/providers/:provider/models`

プロバイダーのモデルの一覧を返す。設定の画面のモデルの行の選択肢に使う。

- `:provider` は `claude` か `codex`。ほかの値は 404 `not_found`
- 応答 200: `{ models: { id: string; displayName: string; isDefault: boolean }[] }`。`claude` は `opus`・`sonnet`・`haiku` の 3 つで、`isDefault` はどれも偽
- ランナーが一覧を取れなければ 502 `models_failed` (`message` は「Codex のモデルの一覧を読めませんでした: <理由>」)。ランナーにつながらなければ、DESIGN.md「エラー応答」の決まりに従う

ランナーの口は `GET /providers/:provider/models` で、同じ形を返す。

## 実装の配置

| 処理 | 層 | 実装先ファイル | 作る / 足す |
| --- | --- | --- | --- |
| プロバイダーの値の Zod のスキーマと画面の名前 | 共有 | `src/shared/provider.ts` | 作る |
| `projects.provider` と `conversations.provider` の列と、列を足すマイグレーション (既定は `claude`。SQL は `src/shared/db/migrations/` に Drizzle Kit が作る) → projects, conversations | 共有 | `src/shared/db/schema.ts` | 足す |
| `AgentPort` の呼び出しに `provider` を足す。`models()` を足す。`OpenParams.model` を文字列にする。`turn_end` の `costUsd` を null も許す形にする。`prompt_started` と `resumeAt` に番の ID を足す | ドメイン | `src/runner/modules/conversation/domain/agent-port.ts` | 足す |
| 呼び出しの `provider` で実物を選ぶ `AgentPort` | アダプター | `src/runner/modules/conversation/adapter/provider-router.ts` | 作る |
| 会話の行を作るときの `provider` の決め方と、実行を開くときのモデルの決め方 (「プロバイダーとモデルの選び方」) | ユースケース | `src/runner/modules/conversation/usecase/start.ts`、`src/runner/modules/conversation/usecase/run-options.ts`、`src/runner/modules/conversation/usecase/fork.ts` | 足す |
| 会話の `provider` の読み書き → conversations | アダプター | `src/runner/modules/conversation/adapter/sqlite-conversation-store.ts`、`src/runner/modules/conversation/domain/conversation-store.ts` | 足す |
| 小さいモデルの呼び出しに会話の `provider` を渡す | ユースケース | `src/runner/modules/conversation/usecase/summarize-title.ts` | 足す |
| スキルの一覧の覚え方を、プロジェクトとプロバイダーの組で分ける | アダプター | `src/runner/modules/conversation/adapter/command-cache.ts` | 足す |
| app-server のプロセスの起動、JSON-RPC の読み書き、要求への応答 | アダプター | `src/runner/modules/conversation/adapter/codex-rpc.ts` | 作る |
| Codex の実物 (`AgentPort` の各操作、スレッドの設定、許可の扱いの写し方、質問と許可の確認、アプリのツール、ハーネスの渡し方、利用枠) | アダプター | `src/runner/modules/conversation/adapter/codex-app-server.ts` | 作る |
| app-server の知らせを `AgentOutput` に写す (「Codex の出力の写し方」) | アダプター | `src/runner/modules/conversation/adapter/codex-mapping.ts` | 作る |
| app-server の知らせと要求の Zod のスキーマ (使う項目だけ。知らない項目を許す) | アダプター | `src/runner/modules/conversation/adapter/codex-protocol.ts` | 作る |
| app-server の子プロセスの PID の記録と、再起動のときの止め方 | アダプター | `src/runner/modules/conversation/adapter/child-processes.ts` | 足す |
| 組み立てで、2 つの実物とプロバイダーの振り分けをつなぐ。`GET /providers/:provider/models` を受ける | インフラ | `src/runner/app.ts`、`src/runner/modules/conversation/adapter/ipc-routes.ts`、`src/shared/ipc.ts` | 足す |
| `GET /api/providers/:provider/models` のハンドラ | API ハンドラ | `src/server/modules/workspace/adapter/project-routes.ts` | 足す |
| プロバイダーの検査と保存、選択時のプロバイダーの照合、プロバイダーを替えたときのモデルのリセット | 共有、ユースケース、API ハンドラ | `src/shared/api/project.ts`、`src/server/modules/workspace/usecase/update-project.ts`、`src/server/modules/workspace/adapter/project-routes.ts` | 足す |
| 設定の画面のプロバイダーの行と、プロバイダーごとのモデルの選択肢 | UI | `src/front/components/settings/project-setting-values.ts`、`src/front/components/settings/project-section.tsx` | 足す |
| 設定の読み直しと保存応答の反映、読み直し中のモデルの送信保留 | UI | `src/front/components/settings/project-details.ts` | 作る |
| `turn_end` の `cost_usd` の null と、`user_message` の `retract.turn_id` のスキーマ | 共有 | `src/shared/events.ts` | 足す |
| 利用枠をプロバイダーごとに持つ形 (`GET /api/usage/windows` と配信の `usage_windows` の形) | 共有 | `src/shared/status-line.ts`、`src/shared/ws.ts` | 足す |
| 利用枠の問い合わせと保存を、プロバイダーごとのキー (`usage.windows.codex`) に分ける。Codex の会話の `rate_limit` は `usage.rate_limit` に保存しない → settings | ユースケース | `src/runner/modules/conversation/usecase/usage-windows.ts`、`src/runner/modules/conversation/usecase/record-rate-limit.ts` | 足す |
| 実行を開くときに `OpenParams.provider` とモデルを渡し、候補の一覧をプロジェクトとプロバイダーの組で覚える | ユースケース | `src/runner/modules/conversation/usecase/runtime.ts` | 足す |
| ストックのスレッドを作るときに、元の会話のプロバイダーを写して分岐する | ユースケース | `src/runner/modules/stock/usecase/start-stock-thread.ts` | 足す |
| `GET /api/usage/windows` のプロバイダーごとの形と、`GET /api/usage` の料金が null の番を除く集計 | API ハンドラ | `src/server/modules/conversation/adapter/usage-routes.ts` | 足す |
| ステータス行の利用枠の要素を、プロバイダーの名前を付けて並べる。料金が null なら料金の要素を出さない | UI | `src/front/lib/status-line/format.ts`、`src/front/lib/status-line/use-status-line.ts`、`src/front/lib/status-line/api.ts` | 足す |
| 偽物が `OpenParams` の `provider` を覚え、`models()` に台本の一覧を返す | 共有のスキーマとインフラ | `src/shared/agent-script.ts`、`src/runner/modules/conversation/adapter/scripted-agent.ts` | 足す |
| `@openai/codex` を版を固定して依存に足す | 共有 | `./package.json` | 足す |

## エッジケースの決定

1. 空・最小データ: 今あるプロジェクトと会話は、マイグレーションで `claude` になる。プロジェクトの `model` が null なら、プロバイダーの既定のモデルで開く。Codex のモデルの一覧が空なら、選択肢は `Codex の既定` だけにする
2. 上限・境界値: モデルの一覧は 10 分覚え、8 秒で読み終わらなければ失敗にする。一覧だけを取る呼び出しは 30 秒、利用量の問い合わせは 10 秒で失敗にする。閉じるときは SIGTERM から 5 秒で SIGKILL にする
3. エラー時に利用者へ見えるもの: Codex CLI にログインしていないときと、app-server が起動できないときは、会話を `failed` (`error`) にする。止まった理由の説明は `features/conversation.md`「状態と止まった理由」に従い、ログインしていないときは「認証に失敗しました。この Mac の Codex にログインし直してください」を出す。会話を失敗に移すので、AI 側の知らせは出さない (`features/notices.md`)。保存したモデルが一覧に無くなったときは、`thread/start` の失敗として同じに扱う。モデルの一覧を読めないときは「モデルの一覧」の文を出す
4. 並行操作・二重実行: 会話ごとに操作を 1 列に並べるランナーの決まり (`features/runtime.md`「Agent SDK を包む Port」) は、Codex の実行にも当たる。番が動いているあいだに届ける指示は `turn/steer` で同じ番に足す。`turn/steer` と番の終わりが重なったら、`turn/start` で送り直す。プロジェクトのプロバイダーを、会話が動いているあいだに替えても、その会話は止めない
5. 再表示時の整合: 画面は現在のプロバイダーに対応するモデルの選択肢を表示する。設定の再取得と保存が重なったときの扱いは、`features/project-settings.md`「設定の項目」に従う
6. 表示の寿命: モデルの一覧を読めなかった文は、次に一覧を読めるか、設定の画面を閉じるまで出す
7. 送る前のデータ: 該当なし (プロバイダーの行は選んだらすぐ保存し、送る前のデータを持たない)
8. 状態の移り変わり: 会話の状態の移り変わりは `features/runtime.md`「会話の状態の移り変わり」に従い、Codex の出力も同じ `AgentOutput` で移る。会話の `provider` は移らない
9. 自動で進むこと: 利用枠切れからの自動の再開 (`features/runtime.md`「再開と利用枠の戻り」) は、Codex の会話でも、写した `rate_limit` の戻る時刻で行う。Codex の一時の失敗 (`willRetry` が真) は Codex が自分で再試行し、ランナーは何もしない
10. 端末と画面をまたぐこと: 端末の Codex の設定とログインを、アプリの Codex の実行も使う。アプリは `~/.codex` の設定ファイルを書き換えない (スレッドの設定の `config.projects`)
11. 並びと数え方: Codex のモデルの選択肢は `model/list` の順に並べる。Codex の会話の経過時間は、番の `durationMs` の累計にする

## テスト方針

| 受け入れ基準 (docs/design/USECASES.md) | レベル |
| --- | --- |
| （US-088）設定の画面でプロジェクトのプロバイダーを Codex に替えると、モデルの行が `Codex の既定` に戻り、選択肢が Codex のモデルの一覧に替わる | E2E |
| （US-088）プロバイダーを Codex にしたプロジェクトで会話を始めると、その会話の AI は Codex で動き、Claude Code で始めた会話は Claude Code のまま続く | 結合 |
| （US-088）Claude Code と Codex のプロジェクトがどちらもあるとき、一覧の画面のステータス行に、2 つのプロバイダーの利用枠が `claude` と `codex` の名前を付けて並ぶ | 単体 |
| （US-088）Codex の会話で AI がコマンドを実行してファイルを書き換えると、会話にツールの行と差分が Claude Code の会話と同じ形で並ぶ | 単体 |
| （US-088）許可の扱いを毎回確認するにした Codex のプロジェクトで AI がファイルを書き換えようとすると、許可の確認が出て、拒否するとファイルは書き換わらない | 単体 |
| （US-088）Codex の会話で AI が選択式の質問をすると、質問が会話に出て、答えると AI が続きを行う | 単体 |
| （US-088）Codex の会話で AI がアプリのツールで issue を作ると、issue が作られ、工程の知らせも Claude Code の会話と同じに届く | 単体 |
| （US-088）Codex の会話から分岐したスレッドは、元の会話の文脈を持って Codex で動く | 単体 |
| （US-088）Codex の会話で送った発言を取り消すと、AI の文脈からもその発言が消える | 単体 |
| （US-088）ハーネスを設定すると、Codex の会話にもその版のスキルが渡り、端末用に入れたハーネスのスキルは止められる | 単体 |
| （US-088）Codex の会話の題名は、Claude Code を呼ばずに Codex の小さいモデルで作られる | 単体 |
| （US-088）Codex の会話が利用枠切れで止まると、会話は利用枠切れになり、戻る時刻のあとに自動で再開する | 単体 |

E2E 対象動線: （US-088）設定の画面でプロジェクトのプロバイダーを Codex に替えると、モデルの行が `Codex の既定` に戻り、選択肢が Codex のモデルの一覧に替わる

- 結合と E2E は、本物の SQLite と AI の偽物 (`ScriptedAgent`) で確かめる。偽物は `OpenParams` の `provider` を覚え、`models()` に台本のモデルの一覧を返す
- Codex の実物の単体は、app-server のプロセスを偽物の JSON-RPC の相手に差し替えて確かめる。偽物は、台本どおりに知らせを流し、要求を送り、受けた要求と応答を覚える。本物の Codex CLI は、テストから呼ばない (DESIGN.md「開発・検証コマンド」)
