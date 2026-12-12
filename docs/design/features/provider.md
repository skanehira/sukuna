# AI のプロバイダー

- 種別: 機能設計書
- 対象 UC: UC-014 (docs/design/USECASES.md)

## 何を作るか

Claude Code と Codex から、プロジェクトの既定と、開発者が始めた個々の会話で使うプロバイダーを選べる。

**使う人**: 開発者

**流れ**:

1. プロジェクトの設定で、新しい会話と自動フローで使うプロバイダーを選ぶ
2. 開発者が始めた会話で「会話の設定」を開き、その会話で使うプロバイダーを選ぶ
3. 次の指示から、選んだプロバイダーで AI が動く

**主な決まり**:

- プロバイダーを切り替えても、画面で読める履歴と作業場所を保つ。新しい AI には直近の発言を渡す。AI は同じ会話の過去の発言を検索し、その前後を読める。質問に答えて決めた内容も対象になる (BR-129、BR-131)
- issue の自動フローは作成時のプロジェクト設定で動く。ストックから分岐するスレッドは、分岐時の元の会話のプロバイダーを継ぐ (BR-129)
- 質問や許可の確認など、普段の会話の操作はどちらのプロバイダーでも使える (BR-130)
- タイムラインには、Claude Code と Codex のどちらでも、会話に記録した計画と定期レポートが出る。プロバイダーを切り替えたときも、同じ会話の計画と報告を読み直す
- Codex は料金やサブエージェントの発言を会話に記録しない。料金の目安とサブエージェントの中の発言は表示できない

## 部品と設計手法

| 部品 | 選んだ手法 | 選ばなかった手法と理由 |
| --- | --- | --- |
| プロバイダーとモデルの選び方 | デシジョンテーブル | 状態機械: どのプロバイダーとモデルで開くかは、呼び出しの種類と会話・プロジェクトの値だけで決まり、移り変わる状態を持たない |
| 会話のプロバイダーの変更 | デシジョンテーブル, シーケンス, 契約 | 状態機械はランナーの会話の状態を使う。メニューでは状態と種類に応じて操作の可否を決める |
| Codex の実行 (app-server とのやりとり) | シーケンス, 契約 | 状態機械: 会話の状態の移り変わりは `features/runtime.md`「会話の状態の移り変わり」が持つ。Codex の実行は、app-server の知らせを同じ出力に写すだけで、自分では状態を決めない |
| Codex の出力の写し方 | デシジョンテーブル | 状態機械: 1 つの知らせの写し先は、知らせと item の種類だけで決まる |
| モデルの一覧 | 契約 | 状態機械: 一覧は問い合わせの結果を返すだけで、状態を持たない |
| プロバイダーごとの計画と履歴のツール、計画の催促 | 契約 | 状態機械: 会話の実行状態と催促の条件はランナーが管理する。ここでは各プロバイダーの実行へ渡せるものを決める |
| 自動引き継ぎと履歴ツールで読む発言 | 不変条件 | 状態機械: 発言を選ぶときは会話の記録を読むだけで、状態を変えない |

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
- 会話で現在使う値は `conversations.provider` に持つ。会話を作るときの決め方は下の表、作ったあとに変更できる条件は「会話の設定」に従う

### プロバイダーとモデルの選び方

ランナーは、AI を呼ぶたびに、次の表でプロバイダーとモデルを決める。上の行から順に見て、最初に当てはまる行を使う。

| 呼び出し | プロバイダー | モデル |
| --- | --- | --- |
| スレッドの会話の行を作る (ストックの質問、`features/stock-thread.md`) | 元の会話の `provider` を写す | (開かない) |
| 会話の行を作る (`chat`、`triage`、`design`、`impl`) | プロジェクトの `provider` を写す | (開かない) |
| 会話の実行を開く (新しい会話、再開、開き直し、分岐した直後) で、会話の `provider` がプロジェクトと同じ | 会話の `provider` | プロジェクトの `model`。null ならプロバイダーの既定 |
| 会話の実行を開く で、会話の `provider` がプロジェクトと違う | 会話の `provider` | null (プロバイダーの既定) |
| 分岐 (`fork`) | 元の会話の `provider` | (開かない) |
| 1 回きりの呼び出し (題名の要約と定期レポート) | 対象の会話の `provider` | 下の「小さいモデル」 |
| 一覧だけを取る呼び出し (スキルの候補) | 対象の会話の `provider` | (使わない) |
| モデルの一覧 (設定の画面) | 問い合わせたプロバイダー | (使わない) |

- プロジェクトの `model` は、そのプロジェクトの `provider` のモデルを指す。会話の `provider` とプロジェクトの `provider` が違えば、プロジェクトの `model` はその会話のプロバイダーの値ではないので使わない
- 許可の扱い (`projects.permission_mode`) は、どちらのプロバイダーにも同じ値を渡す。Codex での意味は「Codex の実行」の「許可の扱い」の表に従う

**小さいモデル**:

| プロバイダー | モデル | effort |
| --- | --- | --- |
| `claude` | `haiku` | `low` (`features/runtime.md`「Agent SDK を包む Port」の 1 回きりの呼び出し) |
| `codex` | モデルの一覧で既定 (`isDefault`) のモデル。既定のモデルが無ければ、モデルを渡さずに Codex の既定で呼ぶ | そのモデルの `supportedReasoningEfforts` の先頭の値 (低い順に並ぶ)。既定のモデルが無ければ effort も渡さない |

決定: Codex の小さいモデルは、モデルの一覧の既定のモデルを、最も低い effort で使う
理由: Codex のモデルの名前は版とアカウントで変わり、決まった名前で指すと動かなくなる。既定のモデルは必ず一覧にある
採らなかった案: モデルの名前をアプリに書く (モデルが一覧から消えると、題名の要約が止まる)。設定の画面に小さいモデルの行を足す (行が増え、開発者が選ぶ手間が増える)

### 会話の設定

開発者が始めた会話では、会話の設定からプロバイダーを変更できる。自動フローの会話とスレッドでは、現在のプロバイダーを確認できる。

| 操作 | 画面に起きること |
| --- | --- |
| PC で会話の見出しの「会話の設定」を押す。Normal では Space , でも開ける | 「会話の設定」のダイアログを開く。閉じたら開く前の位置へ戻る |
| スマホで「…」から「会話の設定」を押す | 「会話の設定」のシートを開く。戻ると会話に戻る |
| 設定を開く | 保存済みのプロバイダーを表示する。変更できるときは「プロバイダー」の行に「Claude Code」「Codex」と「切り替える」を出す。現在の値を選んでいる間はボタンを押せない |
| 別のプロバイダーを選ぶ | 「次の指示から、選んだプロバイダーを使います。会話の履歴と作業場所は残ります。あなたと AI の直近の発言を、テキストで合計 24,000 文字まで自動で引き継ぎます。新しい AI は必要に応じて、この会話の古い発言も検索できます。」を出す。引き継ぐ発言がある場合の案内は「切り替え先へ渡す発言」に従う |
| 切り替えを確定する前に現在のプロバイダーを選び直す | 引き継ぎの案内を消し、「切り替える」を押せない状態に戻す |
| 「切り替える」を押す | 保存が終わるまで項目を操作できない。成功すると新しいプロバイダーを表示し、会話に「プロバイダーを Codex に切り替えました」のような区切りを出す |
| 保存に失敗する | メニューに理由を出し、現在の値と変更できるかどうかを読み直す。もう一度操作できる状態に戻す |
| ほかの端末から切り替わる | 最新のプロバイダーと選べる状態を表示し、変更前の画面で選んでいた値は取り消す。書きかけは保つ |

変更できる条件は上から順に当てる。メニューは、変更できない理由をプロバイダーの下に表示する。

| 会話 | 状態 | 結果 |
| --- | --- | --- |
| issue の自動フローまたはスレッド | どれでも | 「この会話ではプロバイダーを切り替えられません。」 |
| 開発者が始めた会話 | 閉じている、締めくくり中、プロジェクトの登録が解除されている | 「開いている会話で切り替えられます。」。登録が解除された場合は「プロジェクトの登録が解除されています。」 |
| 開発者が始めた会話 | 作業中、質問や許可の回答待ち、裏の作業が残っている | 「AI の作業や回答待ちが終わると切り替えられます。」 |
| 開発者が始めた会話 | 上に当てはまらず、届く前の指示が残っている | 「届く前の指示を送るか取り消すと切り替えられます。」 |
| 開発者が始めた会話 | 上に当てはまらず、入力待ち、停止中、失敗、または利用枠切れ | 変更できる |

#### 保存と次の実行

1. ランナーは、同じ会話の送信・再開・分岐・終了と同じ直列処理の中で会話を読み直す。変更条件と、画面が見ていた変更の番号を照合する。
2. 前の実行が残っていれば、切り替えられるか実行に確かめる。問い合わせの終了後は、その実行の番やタスクが動いていないことと、変更条件を同期で検査してから閉じる。出力処理の終了を待ったあとに、変更条件と要求の有効性を再検査する。
3. プロバイダーの変更、区切りの記録、現在の AI の識別子と実行の状態の初期化を同じトランザクションで行う。会話は入力待ちになる。前の利用枠の自動再開を取り消す。すでに実行を待っていた再開も、直列処理の内側で状態を照合して取りやめる。
4. 会話の画面に更新を配信する。状況の表示、スキル候補、タイムラインは新しいプロバイダーとセッションの値で読み直す。利用量の集計は、切り替えの前後を別のセッションとして数える。
5. 次の指示から新しいプロバイダーでセッションを開く。同じプロバイダーへ戻す場合も、切り替え前のセッションは使わず、新しいセッションで始める。

- 開いている Codex の実行は、同じプロセスで `thread/backgroundTerminals/list` を最後のページまで読む。裏の端末が残っていれば「Codex の裏で動いているコマンドが終わってから切り替えてください。」と返す。期限内に確認できなければ「Codex の裏の作業を確認できませんでした。」と返す。どちらも 409 とし、実行を閉じない。
- 区切りは `provider_changed` として記録する。値は変更前と変更後のプロバイダー。最新の区切りの `seq` を変更の番号として使い、変更が無い会話では 0 とする。
- 会話 ID、題名、作業場所、発言、書きかけ、ストック、すでに作ったスレッドは保つ。会話の現在の `session_id`、停止の理由、利用枠が戻る時刻、現在の実行の状況 (`status_line`) は null にする。コード上の実行と UI の再取得は「API」と「実装の配置」に従う。
- 変更前に出た未回答の選択式の質問と許可の確認は履歴に残し、回答の操作を閉じる。未送信の回答は変更と同時に破棄する。対象があるときは「未回答の質問は履歴に残ります。書きかけの回答は破棄します。」と確定前に案内する。
- 画面サーバーは変更の確定を受け取ると、区切りより前の質問の秘密の下書きをメモリから消す。ランナーへの再接続時は、保存済みの区切りと照合して消す。
- 古い画面から変更前の質問や許可の確認に対する保存・送信が届いたら、区切りと対象の記録の番号を照合して 409 を返す。別の AI への指示には変換しない。
- 変更に先立つ最後の発言の取り消しは、切り替えの時点で締め切る。切り替えたあとに送った最初の発言を取り消すと、切り替えた状態で次の入力を待つ。会話の題名や過去の履歴を消さない。
- 新しいスレッドは、切り替え先で最初の番が正常に終わってから作れる。それまでは、ストックの質問を残し「切り替え先で一度やり取りしてから、質問を送ってください。」を返す。動いている既存のスレッドは、それぞれのセッションで続く。

#### 切り替え先へ渡す発言

ランナーは、引き継ぎと履歴ツール (`features/issue.md`「AI に渡すツール」) に使う発言を、同じ規則で会話の記録から選ぶ。

- 開発者の指示と会話本文に出る AI の発言のうち、本文があるものを対象にする。指示は `origin` が `developer`、`queued`、`interrupt`、`answer_text` の配達済みの発言とする。
- AI の質問に直接答えた場合は、質問と回答を開発者の 1 発言として扱う。発言番号には回答の記録 (`as_message` が偽の `answer`) の番号を使う。同じ会話で回答より前に出た質問のうち、`request_id` が一致する最後の質問と組み合わせる。対応する質問がなければ、その回答は使わない。
- 質問と回答は `features/runtime.md`「ランナーの再起動」の「Q: … / A: …」の形で並べる。選んだ項目と自由記入の両方があれば「A、B: 補足」のようにまとめる。秘密の回答は「質問と許可の確認」に従って伏せる。
- 停止後などに回答を指示として送る場合 (`as_message` が真) は、配達済みの発言の本文だけを使う。別の指示とまとめたときも、編集や再送をしたときも、実際に届けた文を 1 回だけ含める。預けたままの回答や、届ける前に取り消した回答は含めない。
- 取り消した発言とその番の出力や回答、画像、ツールの入出力、許可への返答、サブエージェントの発言は対象から外す。ストックから送った指示は `stock_items.sent_seq` で識別する。ストックと入力欄をまとめて送った発言も、引用を含むため発言全体を対象から外す。

履歴ツールでは、切り替えの有無にかかわらず、会話の最初から最新の発言までを対象にする。切り替えの区切りと次の文字数の上限は、自動で添える引き継ぎにだけ適用する。履歴を取得するたびに対象の発言を選び直すため、取り消し後はその発言番号を指定しても読めない。

決定: 直近の発言は自動で渡し、それより前の発言は AI が必要に応じて取得する。
理由: 長い会話の途中で AI を替えても、開発者が過去の決定を説明し直さずに済むようにする。
採らなかった案: 最初の指示にすべての発言を添える。長い会話では、次の作業に使う文脈の余裕が減り、入力に収まらないこともある。

引き継ぎは、切り替え先で最初の番が正常に終わるまで、届ける指示に添える。ランナーは、最後の区切りより後の通常の番の終了記録を見て、引き継ぎが済んだかを判定する。この記録の `input_seq` は `features/runtime.md`「会話の記録の種類」に従う。

- 最新の区切りより前の本文を、新しいものから合計 24,000 Unicode コードポイントまで選ぶ。上限で欠ける発言は末尾を使い、省略を示す。渡すときは発言順に戻し、各発言に話者を添える。AI がそこから前後を読めるように、引用の冒頭に先頭の発言番号 (`conversation_events.seq`) を示す。対象が無ければ通常の最初の指示として届ける。
- AI に渡す入力では、履歴を引用として囲み、今回届ける指示と区別する。アプリの記録や画面には開発者の今回の指示だけを残す。初回の実行や番の開始が失敗した場合も、次の指示や再開に渡す。最初の発言を取り消した場合は、書きかけを送るときに同じ規則で組み立てる。
- 引き継ぐ発言がある状態では、空白を除いた先頭が `/` の指示を 409 `conflict` で断り、書きかけを保つ。切り替え先で最初の番が正常に終わったら、切り替え先のコマンドを通常どおり使える。変更を確定する前と対象となる入力を断るときに「切り替え後の最初のやり取りは、スラッシュコマンド以外の文で送ってください。」と案内する。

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
| `developerInstructions` | 追加の指示 (`OpenParams.appendSystemPrompt`) のツール名を Codex 用に置き換えたもの (下の「アプリのツール」)。組み込みの指示は置き換えない |
| `dynamicTools` | 計画と履歴のツールを除くアプリのツール (下の「アプリのツール」)。新しいスレッドを作るときだけ渡す。分岐したスレッドと再開したスレッドは、作ったときのツールを引き継ぐ |
| `config.projects.<cwd>.trust_level` | `trusted` |
| `config.features.default_mode_request_user_input` | 真 (下の「質問と許可の確認」) |

- `config.projects` を渡すのは、Codex が書き込みのできる実行を始めたディレクトリを、ユーザーの `~/.codex/config.toml` に書き足すのを止めるためである。worktree を作るたびに設定ファイルが育つのを防ぐ
- 再開 (`thread/resume`) には `dynamicTools` を渡さない。動的なツールはスレッドに残り、計画と履歴のツールは実行を開くたびに渡す (DESIGN.md「既知の制約」)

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
| 指示の送信 | 番が動いていなければ `turn/start` で、動いていれば `turn/steer` (`expectedTurnId` に動いている番の ID) で、入力を送る。番が動いているあいだに届けるのは、AI が自分で始めた番の途中に届ける指示だけである (`features/runtime.md`「番の始まりの番号」)。開発者が作業中に送った指示は、これまでどおり番の終わりまで預かる (`features/conversation.md`「指示を届ける規則」)。`turn/steer` が「番が動いていない」で断られたら `turn/start` で送り直す。画像は `{ type: "image", url: "data:<mediaType>;base64,<データ>" }` にする。文にあるアプリのツール名は「アプリのツール」に従って置き換える。記録に保存する文は保つ |
| スキルの呼び出し | 送る文の先頭が `/<スキルの名前>` で、その名前がスキルの一覧にあれば、`/` を `$` に替えて送る。Codex は `$<スキルの名前>` でスキルの本文を読み込む |
| 発言の始まりの知らせ | `uuid` を付けて送った発言のうち、`turn/start` で送ったものは、応答で番の ID を受けたら `prompt_started` (`uuid` と番の ID) を出す。`turn/steer` で送った発言は取り消せない発言にするので、出さない |
| 停止 | 動いている番に `turn/interrupt`。動いているサブエージェントのスレッドの番にも `turn/interrupt` を呼ぶ (下の「サブエージェント」)。続けて、残ったバックグラウンドの端末 (`thread/backgroundTerminals/list`) ごとに `thread/backgroundTerminals/terminate` を呼ぶ |
| バックグラウンドのタスクだけを止める | 動いているサブエージェントのスレッドの番に `turn/interrupt` を呼び、バックグラウンドの端末ごとに `thread/backgroundTerminals/terminate` を呼ぶ。会話のスレッドの番には `turn/interrupt` を呼ばない |
| 発言の手前からの作り直し | `thread/resume` のあと、`thread/turns/list` に `resumeAt.turnId` の番が残っていれば、`thread/revert` (`beforeTurnId` に `resumeAt.turnId`) を呼ぶ。残っていなければ何もしない (作り直し済みである)。`thread/revert` が失敗したら、`initialized()` がその文で失敗を返す。ランナーは、Codex の作り直しの失敗をすべて断られたものとして扱う (`features/runtime.md`「送った発言の取り消し」の 5) |
| 分岐 | `thread/fork` (`threadId` に元の `session_id`、`config.projects.<cwd>.trust_level` に `trusted`) を呼び、分岐先の ID を返す。元のスレッドが無ければ、その文で失敗を返す。使うプロセスは表の下の決まりに従う |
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

- CLI 履歴を引き継いだ会話から質問のスレッドを作るときは、分岐専用の App Server を起動し、プロセスが終わってから分岐先の ID を返す。分岐を作ったプロセスが書き込み権を持っている間は、別のプロセスで分岐先を再開できないためである。
- ほかの会話を分岐するときは、元の会話の実行が開いていればそのプロセスを使う。開いていなければ分岐専用のプロセスを使う。
- 1 回きりの呼び出しの `cwd` を Git の外にするのは、Codex がそのディレクトリを信頼済みとして設定ファイルに書き足さないようにするためである。読み取りだけのサンドボックスでも、この書き足しは起きない
- 1 回きりの呼び出しで読ませない項目の名前は、FEASIBILITY.md「PoC 結果 > codex-app-server」の 1 回きりの呼び出しの設定に従う

**質問と許可の確認**:

| app-server の要求 | ランナーが呼ぶもの | 返すもの |
| --- | --- | --- |
| `item/tool/requestUserInput` | `onQuestion`。質問ごとに `question`・`header`・`options` (`label`・`description`) を写し、`multi_select` は偽にする。`options` が null の質問は、選択肢を空の配列にし、文章の回答だけを受ける。`isSecret` が真の質問の回答は、記録に `(秘密の回答)` と書き、本文を残さない | 質問の位置ごとの回答を、対応する質問の `id` ごとの `{ answers: [<回答>] }` に直して返す。`onQuestion` が断ったら JSON-RPC のエラーで返す |
| `item/commandExecution/requestApproval` | `onPermission` (`toolName` は `Bash`、`input` は `{ command, cwd }`、`reason` は要求の `reason`) | 許可なら `accept`、拒否なら `decline` |
| `item/fileChange/requestApproval` | 許可の扱いが `acceptEdits` なら呼ばずに `accept` を返す。ほかは `onPermission` (`toolName` は `Edit`、`input` は要求の項目の変更の一覧、`reason` は要求の `reason`、`blockedPath` は `grantRoot`) | 同上 |
| `item/permissions/requestApproval` | `onPermission` (`toolName` は `Permissions`、`input` は要求のまま) | 許可なら、要求の `permissions` をそのまま `scope` を `turn` にして返す。拒否なら、空の `permissions` を `scope` を `turn` にして返す |
| `mcpServer/elicitation/request` で、承認を求めるもの (`_meta.codex_approval_kind` が `mcp_tool_call`) | Sukuna のアプリのツールは「アプリのツール」と「Codex で計画のツールを渡す」に従う。他は `onPermission` (`toolName` と `input` を渡す) | 許可なら受け入れ、拒否なら断る |
| ほかの `mcpServer/elicitation/request` | 呼ばない | 断る |

- 要求の `threadId` が会話のスレッドと違えば (サブエージェントのスレッド)、`fromSubagent` を真にする
- 開発者が答えるまで要求への応答を保留する。Codex は応答が届くまで待つ
- 秘密の回答の下書きは、画面のサーバーのメモリだけに置く。会話の記録と、待ちが消えた質問への指示には、秘密の回答を `(秘密の回答)` と書く。ランナーは下書きの版を使って、受付前の保存を検出する (`features/runtime.md`「画面のサーバーからランナーへの操作」)
- Codex には複数を選ぶ質問が無いので、`multi_select` はいつも偽である

**アプリのツール**:

- 計画と履歴のツールは「Codex で計画のツールを渡す」に従う。ほかのアプリのツール (`AppTool`) は、Sukuna でスレッドを作るときに `dynamicTools` (`type` は `function`) で渡す。名前は `sukuna__<name>`、入力の形は Zod のスキーマを JSON Schema に直したものにする
- app-server の要求 `item/tool/call` を受けたら、名前の `sukuna__` を外して `AppTool` を引き、`handler` を `OpenParams.context` で呼ぶ。結果は `{ contentItems: [{ type: "inputText", text }], success: !isError }` で返す
- その会話の種類に渡すツール (`features/issue.md`「AI に渡すツール」) に無い名前には、`handler` を呼ばずに `success` を偽にして「このツールはこの会話では使えません: <name>」を返す。分岐したスレッドは元の会話のツールを引き継ぎ、スレッドに渡さない報告のツールも AI から見えるためである
- アプリのツールには許可の確認を出さない。動的なツールは、Codex の承認の方針に関係なく呼ばれる
- 会話の記録では、アプリのツールの呼び出しを `mcp__sukuna__<name>` の名前で写す (「Codex の出力の写し方」)。会話の画面の issue のツールの行の決まり (`features/conversation.md`) をそのまま使うためである
- アプリのツール名を Codex 用に置き換えるのは、追加の指示と今回届ける指示の中だけにする。計画と履歴のツールは `mcp__sukuna_timeline__<名前>` にする。ほかの `mcp__sukuna__<名前>` は、登録先に応じて `sukuna__<名前>` か `mcp__sukuna_import__<名前>` にする
- 自動で添える引用は、今回の指示と分けて扱う。本文を選んだ後でツール名を置き換えると、元の発言と異なる文になり、24,000 文字を超えることもある。引用内のツール名は変換しない。本文に「今回の指示:」と書かれていても、その文字列で境目を判定しない

CLI 履歴から分岐した Codex のセッションを再開するときは、計画と履歴のツールを除くアプリのツールを MCP サーバー `sukuna_import` に登録する。そのセッションから分岐したスレッドでも同じ中継を使う。動的なツールを追加できるのは新規のスレッドだけである。

- 登録先は会話の `codex_import_tools` で決める。Codex の引き継ぎを確定するときに真にし、その会話からスレッドを分岐するときも値を写す。プロバイダーを切り替えて別のセッションを始めるときは偽にする。
- MCP の中継・トークン・会話の照合は「Codex で計画のツールを渡す」と同じ方式を使う。その会話の種類に渡すアプリのツールだけを公開し、呼び出し時にも同じ条件を確かめる。
- AI からは `mcp__sukuna_import__<名前>` で見える。対応を確かめた呼び出しの記録と結果は、通常のアプリのツールと同じ `mcp__sukuna__<名前>` の名前を使う。許可の確認を省く条件は、ランナーが登録したこのサーバーの、会話で使えるツールに限る。

決定: Sukuna で始めた Codex のスレッドには、計画と履歴を除くアプリのツールを `sukuna__<name>` の名前で渡す。CLI 履歴から分岐したスレッドでは中継を使う。AI に送る文の中の名前は、使う登録先に合わせる
理由: Codex は `mcp__` で始まるツールの名前を予約している。`mcp__sukuna__<name>` の名前では、動的なツールを登録できない (FEASIBILITY.md「PoC 結果 > codex-app-server」)。置き換えは機械的に決まるので、指示の文をプロバイダーごとに 2 通り持たずに済む
採らなかった案: アプリのツールをすべて MCP サーバーとして渡す (計画と履歴以外のツールも呼び出し先と許可の扱いを変える必要がある)。名前空間 (`namespace` を `sukuna`) で渡す (AI から見える名前が確かめられておらず、指示の文の置き換え先が決まらない)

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
| `item/started`・`item/completed` | `mcpToolCall` | `tool_use` と `tool_result`。`sukuna_timeline` と `sukuna_import` に登録したアプリのツールは `mcp__sukuna__<名前>` とする (「アプリのツール」)。その他は `mcp__<サーバー>__<ツール>` とする |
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

### プロバイダーごとのタイムラインの扱い

どのプロバイダーでも、アプリのツールを実行に渡し、呼び出しと結果を共通の会話の記録に写す。ツールなしの 1 回きりの呼び出しで定期レポートを作れる。木の組み立て、催促の判定、報告の時計と保存は共通で持つ (`features/work-monitor.md`「タイムラインの読み方」「計画の催促」「定期レポートの生成」)。

| プロバイダー | 組み込みの計画ツール | 番の途中の催促 | サブエージェントの計画 |
| --- | --- | --- | --- |
| Claude Code | `disallowedTools` に `TodoWrite`、`TaskCreate`、`TaskUpdate`、`TaskList`、`TaskGet` を渡す | 主の AI の要求の開始とツール終了を検出し、次の要求に補足を渡す | 会話に保存した呼び出しと結果を使う |
| Codex | `update_plan` は残る。追加の指示は sukuna のツールを計画と進捗の記録先に指定する | 実行を開くときの指示を使う。現行の出力が知らせるのは番の開始なので、モデルへの要求の回数には使わない | 別スレッドのツールは会話の記録に入らない。会話の AI が sukuna のツールを呼んで更新する |
| 今後足すプロバイダー | 外せる場合は実行の設定で外す。外せない場合は sukuna のツールを使う指示を渡す | 主の AI の要求を数え、動いている同じ番へ補足を安全に渡せる場合に対応する。それ以外は実行を開くときの指示を使う | 会話に記録した呼び出しと結果を使う。記録に無ければ会話の AI が更新する |

- 実行中の催促は任意の機能である。対応しない実装は催促の口を公開しない。Codex の `turn/steer` は「Codex の実行」の指示の送信に使い、催促には使わない
- Codex の計画ツールは、既存のスレッドを再開するときも渡せるように「Codex で計画のツールを渡す」の方法で渡す

#### Codex で計画のツールを渡す

決定: Codex では、計画と履歴のツールを各実行で登録する MCP サーバー `sukuna_timeline` から使う。
理由: `thread/resume` には動的ツールを追加する欄が無い。この方法なら、既存のスレッドを同じ ID で再開できる。
採らなかった案: 計画と履歴のツールも `thread/start` の `dynamicTools` で渡す。更新前に作ったスレッドではツールを使えない。

1. Codex アダプターは、実行ごとにランナーのメモリに接続用の一時トークンを発行し、呼び出し元の会話に結び付ける
2. 新規・再開の両方で、`config.mcp_servers.sukuna_timeline` に stdio の中継を指定する。Node.js で中継専用の入口を実行し、稼働中のランナーの Unix ソケットへ接続する
3. 中継は `initialize`、`tools/list`、`tools/call` を扱う。ツールの定義と実行は Unix ソケット経由でランナーに求める。設定の `required` を真にする。接続に失敗したら、既存の起動失敗の経路で知らせる。再開では `threadId` に会話の既存の ID を使う
4. Unix ソケットの MCP 中継専用の IPC は、トークンに結び付けた会話だけを扱う。台帳には期限を設けず、実行を閉じるときに取り消す。トークンは中継の環境に渡し、会話の記録やログには書かない
5. `sukuna_timeline` で公開し、許可の確認を省くのは `timeline_tasks`、`timeline_read`、`history_search`、`history_read` の 4 つに限る。アダプターは主のスレッドの呼び出しを、共通名 `mcp__sukuna__<名前>` で記録する

- 中継はツールの成否を MCP の応答に入れ、`structuredContent.sukunaAccepted` にも真偽を入れる。アダプターは、エラーが無く、`completed` と真の値が揃ったときだけ `tool_result` に成功を記録する。接続や検査に失敗した呼び出しを計画の木に反映させない
- この 4 つは `dynamicTools` にも `sukuna_import` にも登録しない。ほかのアプリのツールの登録と許可は「アプリのツール」に従う
- 候補の取得、分岐だけを行う呼び出し、定期レポートなどの 1 回きりの呼び出しには、このサーバーを渡さない。分岐後の実行を開くときに渡す
- 中継の起動にはランナーと同じ Node.js の絶対パスを使う。開発と本番では、ランナーの入口と同じディレクトリにある `timeline-mcp-relay.mjs` を使う
- 中継は Unix ソケットだけを使う。Codex のユーザー設定を書き換えず、実行の設定だけに中継を入れる
- 外部の契約は、[Codex App Server](https://developers.openai.com/codex/app-server) のスレッド再開と、[Codex の MCP 設定](https://developers.openai.com/codex/mcp) の stdio の項に従う

### 作業の見張りで使えないもの

- サブエージェントのツールの記録: タイムラインへの反映は「プロバイダーごとのタイムラインの扱い」に従う
- 料金の目安: Codex は料金を知らせないので、Codex の会話の `turn_end` の料金は null になる。ステータス行の料金の要素は出ず、利用量の料金の目安は null の番を数えない
- 経過時間: Codex は API の応答を待った時間を知らせないので、Codex の会話の経過時間は、番の始まりから終わりまでの時間 (質問や許可の確認を待った時間を含む) の累計になる
- バックグラウンドの端末: Codex の会話の裏の作業として数えるのは、動いているサブエージェントだけである。番が終わっても残るコマンドの端末は数えず、停止と実行を閉じるときに止める
- 使えないアプリのツール: Codex の会話の AI には、その会話の種類に渡さないアプリのツールも見える。呼ぶと、ランナーが断る (「アプリのツール」)

## API

### `PUT /api/conversations/:id/provider`

- 要求は `{ provider: "claude" | "codex", expectedRevision: number }`。変更の番号は、会話の状態の `providerRevision` から送る。
- 成功は 200 と `{ provider, providerRevision }`。現在値と同じ要求は、同じ値と番号で返し、記録を増やさない。現在と別の値に変更する要求で番号が一致しなければ 409 とする。
- 400 `invalid_input` は値の範囲外。404 `not_found` は会話が無い。409 `conflict` は変更条件を満たさないか表示が古い。503 `runner_unavailable` はランナーに接続できない場合。切り替え前の条件を満たさない場合は「会話の設定」の理由を返す。
- `GET /api/conversations/:id` の `conversation` に `providerRevision` と `providerSwitchBlocked` を含める。後者に保存済みの状態から分かる変更不可の理由を入れ、理由が無ければ null とする。ランナーは、締めくくりの予約など実行中に分かる条件も保存の直前に照合する。
- 保存済みの状態で変更できる場合は、`GET /api/conversations/:id` の応答に `providerSwitchPreview` を含める。`handoff` は引き継ぐ発言があるときに真、`discardsAnswers` は未回答の選択式の質問か許可の確認が残っているときに真である。
- 成功後、会話のイベントと `changed` を既存の購読へ流す。取得した番号が現在の表示より古い場合は応答を反映しない。同じ番号の取得が重なった場合は、先に始めた取得の応答で後の応答を上書きしない。
- ランナーが変更の要求を受け付けない旧版なら、画面の API は 503 を返し、ランナーの更新を案内する。旧版の画面は新しい区切りを処理できないため、接続し直したときのアプリの更新通知から再読み込みする (`features/operations.md`「更新」)。

#### 指示を送る画面が確認したプロバイダー

| 対象の操作 | 送る値 |
| --- | --- |
| 指示を送る・割り込む・届く前の指示を届ける・取り消した指示を戻す | `POST /api/conversations/:id/messages` の `expectedProviderRevision` |
| ストックの指示や質問を送る | `POST /api/conversations/:id/stock/send` の `expectedProviderRevision` |

- 画面は、操作した時点で表示していた `providerRevision` を送る。ランナーは、会話の直列処理で受付を確定する前に照合する。番号が省略された要求は 0 として扱う。
- 先に受け付けた送信を通信の失敗で送り直した場合は、照合する前に既存の受付結果を返す。未受付の要求で番号が異なる場合は、`409 conflict` と「プロバイダーが変更されました。送り先を確認して、もう一度送ってください。」を返す。
- この 409 では、番を始めず、書きかけ・添付・ストックを保つ。画面は会話を読み直し、送り先を表示する。自動では送り直さない。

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
| 会話の設定の API、入力の検査、画面とランナー間の中継 | 共有・API ハンドラ | `src/shared/conversation/api.ts`、`src/shared/ipc.ts`、`src/server/modules/conversation/adapter/http.ts`、`src/runner/modules/conversation/adapter/ipc-routes.ts` | 足す |
| プロバイダー変更の直列処理と履歴から作る引き継ぎ | ユースケース | `src/runner/modules/conversation/usecase/switch-provider.ts` | 作る |
| 引き継ぎと履歴ツールに使う発言の抽出、質問と回答の整形、引き継ぐ本文の文字数の制限 | 共有 | `src/shared/conversation/sqlite-provider-switch.ts`、`src/shared/conversation/answers.ts`、`src/shared/conversation/provider-handoff.ts` | 足す |
| 引き継ぐ引用と今回の指示を区別し、Codex に渡す指示だけのツール名を変換する | ユースケース・アダプター | `src/runner/modules/conversation/usecase/switch-provider.ts`、`src/runner/modules/conversation/usecase/runtime.ts`、`src/runner/modules/conversation/adapter/codex-app-server.ts` | 足す |
| 変更の番号の読み出し、会話と区切りの保存、公開する変更条件 | インフラ | `src/runner/modules/conversation/domain/conversation-store.ts`、`src/runner/modules/conversation/adapter/sqlite-conversation-store.ts`、`src/shared/conversation/sqlite-public-conversation.ts`、`src/shared/events.ts` | 足す |
| 変更前の未回答の質問と許可の確認を閉じる。古い要求は断る | 共有・API ハンドラ・ユースケース | `src/shared/conversation/sqlite-question.ts`、`src/server/modules/conversation/adapter/message-routes.ts`、`src/runner/modules/conversation/usecase/answers.ts` | 足す |
| 変更番号つきの指示とストックの送信、競合時の再取得 | 共有・API ハンドラ・ユースケース | `src/shared/conversation/api.ts`、`src/shared/ipc.ts`、`src/server/modules/conversation/adapter/message-routes.ts`、`src/runner/modules/conversation/adapter/ipc-routes.ts`、`src/runner/modules/stock/usecase/send-stock.ts` | 足す |
| 開いている Codex の実行に裏の端末が残っていないか調べる | Port とアダプター | `src/runner/modules/conversation/domain/agent-port.ts`、`src/runner/modules/conversation/adapter/codex-app-server.ts` | 足す |
| プロバイダー変更後の利用量と状況の表示 | ユースケース・API ハンドラ | `src/runner/modules/conversation/usecase/status-line.ts`、`src/server/modules/conversation/adapter/usage-routes.ts` | 足す |
| 最初の入力の組み立てと、区切りを越える再開点・取り消し・分岐の制限 | ユースケース | `src/runner/modules/conversation/usecase/runtime.ts`、`src/runner/modules/conversation/usecase/retract.ts`、`src/runner/modules/conversation/usecase/fork.ts`、`src/runner/modules/stock/usecase/start-stock-thread.ts` | 足す |
| PC とスマホが共用する設定フォーム。引き継ぎの案内には本文を切り詰める処理と同じ上限を使う | UI | `src/front/components/conversation/ConversationSettings.tsx` | 足す |
| 見出しと「…」からフォームを開く操作、キーの案内、更新の取得と区切りの表示 | UI | `src/front/pages/conversation/ConversationPage.tsx`、`src/front/lib/conversation/keymap.ts`、`src/front/buffer/keymap/defaults.ts`、`src/front/lib/conversation/workspace.tsx`、`src/front/lib/conversation/api.ts`、`src/front/lib/conversation/conversation-store.ts`、`src/front/lib/conversation/lines.ts`、`src/front/phone/screens/ConversationScreen.tsx` | 足す |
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
| 偽物が `OpenParams` の `provider` を覚え、`models()` に台本の一覧を返す。切り替えのテストでプロバイダーごとに違う返答を返せるようにする | 共有のスキーマとインフラ | `src/shared/agent-script.ts`、`src/runner/modules/conversation/adapter/scripted-agent.ts` | 足す |
| `@openai/codex` を版を固定して依存に足す | 共有 | `./package.json` | 足す |

| 起動設定と許可、MCP ツールの出力を会話の記録に写す | アダプター | `src/runner/modules/conversation/adapter/codex-app-server.ts`, `src/runner/modules/conversation/adapter/codex-mapping.ts` | 足す |
| stdio の中継の入口と、ランナーでの会話ごとの接続の管理 | アダプター | `src/runner/timeline-mcp-relay.mjs`, `src/runner/modules/conversation/adapter/timeline-mcp.ts` | 作る |
| 中継のビルドと Unix ソケット IPC の配線 | 配線・アダプター | `./vite.config.ts`, `src/runner/main.ts`, `src/runner/app.ts`, `src/runner/modules/conversation/adapter/timeline-mcp.ts` | 足す |

## エッジケースの決定

1. 空・最小データ: 今あるプロジェクトと会話は、マイグレーションで `claude` になる。プロジェクトの `model` が null なら、プロバイダーの既定のモデルで開く。Codex のモデルの一覧が空なら、選択肢は `Codex の既定` だけにする
2. 上限・境界値: モデルの一覧は 10 分覚え、8 秒で読み終わらなければ失敗にする。一覧だけを取る呼び出しは 30 秒、利用量の問い合わせは 10 秒で失敗にする。閉じるときは SIGTERM から 5 秒で SIGKILL にする
3. エラー時に利用者へ見えるもの: Codex CLI にログインしていないときと、app-server が起動できないときは、会話を `failed` (`error`) にする。止まった理由の説明は `features/conversation.md`「状態と止まった理由」に従い、ログインしていないときは「認証に失敗しました。この Mac の Codex にログインし直してください」を出す。会話を失敗に移すので、AI 側の知らせは出さない (`features/notices.md`)。保存したモデルが一覧に無くなったときは、`thread/start` の失敗として同じに扱う。モデルの一覧を読めないときは「モデルの一覧」の文を出す
4. 並行操作・二重実行: 会話ごとに操作を 1 列に並べるランナーの決まり (`features/runtime.md`「Agent SDK を包む Port」) は、Codex の実行にも当たる。番が動いているあいだに届ける指示は `turn/steer` で同じ番に足す。`turn/steer` と番の終わりが重なったら、`turn/start` で送り直す。プロジェクトのプロバイダーを、会話が動いているあいだに替えても、その会話は止めない
5. 再表示時の整合: 画面は現在のプロバイダーに対応するモデルの選択肢を表示する。設定の再取得と保存が重なったときの扱いは、`features/project-settings.md`「設定の項目」に従う
6. 表示の寿命: モデルの一覧を読めなかった文は、次に一覧を読めるか、設定の画面を閉じるまで出す
7. 送る前のデータ: 「会話の設定」では「切り替える」を押すまで選択を保存しない。確定せずに閉じると選択を破棄する。プロジェクトの設定では選んだらすぐ保存する
8. 状態の移り変わり: 会話の状態の移り変わりは `features/runtime.md`「会話の状態の移り変わり」に従い、Codex の出力も同じ `AgentOutput` で移る。プロバイダーを変更したときの状態は「保存と次の実行」に従う
9. 自動で進むこと: 利用枠切れからの自動の再開 (`features/runtime.md`「再開と利用枠の戻り」) は、Codex の会話でも、写した `rate_limit` の戻る時刻で行う。Codex の一時の失敗 (`willRetry` が真) は Codex が自分で再試行し、ランナーは何もしない
10. 端末と画面をまたぐこと: 端末の Codex の設定とログインを、アプリの Codex の実行も使う。アプリは `~/.codex` の設定ファイルを書き換えない (スレッドの設定の `config.projects`)
11. 並びと数え方: Codex のモデルの選択肢は `model/list` の順に並べる。Codex の会話の経過時間は、番の `durationMs` の累計にする

## テスト方針

| 受け入れ基準 (docs/design/USECASES.md) | レベル |
| --- | --- |
| （US-088）設定の画面でプロジェクトのプロバイダーを Codex に替えると、モデルの行が `Codex の既定` に戻り、選択肢が Codex のモデルの一覧に替わる | E2E |
| （US-088）プロバイダーを Codex にしたプロジェクトで会話を始めると、その会話の AI は Codex で動き、プロジェクトの設定を替える前に Claude Code で始めた会話は Claude Code のまま続く | 結合 |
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
| （US-088）会話の設定で Claude Code から Codex に切り替えると、同じ会話で過去の発言と作業場所を確認でき、次に送った指示から Codex で動く | E2E |
| （US-088）スマホの「この会話」から「会話の設定」を開いてプロバイダーを変更でき、PC にも変更が届く | E2E |
| （US-088）利用枠切れの会話を切り替えると、前の利用枠が戻っても自動再開せず、次の指示を新しいプロバイダーへ届ける | 結合 |
| （US-088）AI が作業中、回答待ち、または届く前の指示があるときは、会話の設定からプロバイダーを変更できない | 結合 |
| （US-088）切り替え先に直近の発言を引き継ぎ、取り消した発言、画像、ツールの入出力は渡さない | 結合 |
| （US-088）「会話の設定」で切り替え先を選ぶと、直近の発言を合計 24,000 文字まで自動で渡すことと、同じ会話の古い発言も検索できることが分かる | 単体 |
| （US-088）切り替え前の対象発言が合計 24,000 文字を超えると、自動で渡す本文は最新の 24,000 文字だけになり、先頭の発言が途中からなら省略を示す | 結合 |
| （US-088）Codex に切り替えたとき、今回の指示にあるツール名は Codex 用に変換し、引用した発言の中の同じ名前は原文のまま渡す | 結合 |
| （US-088）プロバイダーを切り替えると、自動で渡す引用の先頭に発言番号が付き、新しい AI はその番号から引用より前の発言も読める | 結合 |
| （US-088）Claude Code と Codex のどちらでも、会話の開始・再開時に履歴ツールと、過去の決定が分からなければ推測や再確認の前に履歴を調べる指示が届く | 結合 |
| （US-088）AI が履歴を検索すると、切り替えの有無にかかわらず、同じ会話で引き継ぎの対象になる発言だけが見つかる | 結合 |
| （US-088）同じ会話で AI の質問に答えると、質問と回答を一緒に検索し、前後の発言とともに読める。切り替え先にも同じ内容を引き継ぐ | 結合 |
| （US-088）停止後に指示として送った回答も、実際に届けた本文が一度だけ対象になる。預けたままの回答や取り消した発言、秘密の回答の原文、許可への返答は検索にも自動引き継ぎにも含めない | 結合 |
| （US-088）検索結果が 10 件を超えると、AI は新しい順に重複なく続きを取得できる | 結合 |
| （US-088）AI は指定した発言と前後各 2 件までを発言順に読める。発言番号を省くと直近の 5 件までを読める | 結合 |
| （US-088）長い発言の検索結果から続きをたどると、絵文字を含む本文も抜粋の開始位置から末尾まで欠けずに読める | 単体 |
| （US-088）AI が別の会話の指定や範囲外の発言番号で履歴を求めると、本文を返さずに条件の直し方を伝える | 結合 |
| （US-088）切り替え前の表示から指示を送ると、新しい AI には届かず、書きかけを残してプロバイダーの変更が表示される | 結合 |

E2E 対象動線: （US-088）設定の画面でプロジェクトのプロバイダーを Codex に替えると、モデルの行が `Codex の既定` に戻り、選択肢が Codex のモデルの一覧に替わる

E2E 対象動線: （US-088）会話の設定で Claude Code から Codex に切り替えると、同じ会話で過去の発言と作業場所を確認でき、次に送った指示から Codex で動く

E2E 対象動線: （US-088）スマホの「この会話」から「会話の設定」を開いてプロバイダーを変更でき、PC にも変更が届く

- 結合と E2E は、本物の SQLite と AI の偽物 (`ScriptedAgent`) で確かめる。偽物は `OpenParams` の `provider` を覚え、`models()` に台本のモデルの一覧を返す
- 履歴の結合テストでは、引き継ぎの上限を超える本文と、同じ検索語を含む対象外の発言や別の会話を用意する。切り替え先で引用の先頭の発言番号からさかのぼり、対象の発言だけを検索・取得できることを確かめる。
- Codex に送る直前の入力で、引用の本文がちょうど 24,000 文字のときも原文が保たれることを確かめる。引用と今回の指示には、変換すると長くなる同じツール名を含める。
- プロバイダーごとの結合テストでは、Claude Code の SDK と Codex の通信相手をそれぞれ偽物にする。会話の開始・再開時に、指示に書いた名前で履歴ツールを呼べることを確かめる。Codex では既存のスレッドと CLI 由来のスレッドも再開し、計画と同じ MCP サーバーにだけ登録されることを確かめる。
- PC の切り替えの E2E は、切り替えの前後で同じ会話 ID と worktree を確認する。偽物は、開いたときのプロバイダーに応じて違う返答を返す。切り替え先の返答が、元の会話の履歴の続きに出ることを確かめる。
- 結合テストは、古い画面からの同時送信、質問への回答、切り替え直後の失敗と取り消しを確かめる。切り替え後の分岐、セッションをまたぐ料金、Codex の裏の端末が残るときの拒否も確かめる。
- Codex の実物の単体は、app-server のプロセスを偽物の JSON-RPC の相手に差し替えて確かめる。偽物は、台本どおりに知らせを流し、要求を送り、受けた要求と応答を覚える。本物の Codex CLI は、テストから呼ばない (DESIGN.md「開発・検証コマンド」)
