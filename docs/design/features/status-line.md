# ステータス行

- 種別: 機能設計書
- 対象 UC: UC-011 (docs/design/USECASES.md)

## 何を作るか

会話の AI の経過時間・料金・コンテキストの使用率・利用枠・モデル・セッションを、画面のいちばん下のステータス行に出す機能である。形は、開発者が Claude Code で使っているステータスラインと同じにする。AI が作業中のあいだは、考え中かツールを実行中かを示す作業中の表示も、同じ行に出す。

**使う人**: 開発者

**流れ**:

1. 会話を開くと、モードの札、現在のワークスペース名に続いて「6m37s | $3.57 | ctx:15% | 7d:78% →12/6 16:00 | Opus 5.5, high, think | sid:a02857f8」の形で値が出る
2. AI が作業中のあいだは、値のすぐ右に「✻ 考え中… (1分54秒 · ↓ 8.8k トークン · 100 tok/s)」の形の作業中の表示が出る
3. AI の番が終わるたびに、値が新しくなり、作業中の表示が消える
4. 一覧や設定など、会話を出していない画面では、AI の値のうち利用枠だけが出る

**主な決まり**:

- 並びと書式は、開発者が Claude Code で使っているステータスラインと同じにする (BR-112)
- 値が分からない要素は出さない (BR-112)。例えば、利用枠を 1 度も受け取っていなければ利用枠の要素が無い
- ツリーを閉じても、ステータス行で今のワークスペース名を確認できる。キーのヒント、件数、ウィンドウの名前は出さない
- 経過時間と料金は現在のセッションの累計を表示する。作業中は、その番の経過時間を別に表示する
- Claude Code の 2 行目にある許可の扱いの行は出さない
- 料金は API の料金に換算した目安で、サブスクリプションの請求額ではない

## 部品と設計手法

| 部品 | 選んだ手法 | 選ばなかった手法と理由 |
| --- | --- | --- |
| セッションの状況の表示 | 契約 | 状態機械は会話の実行が持つ。表示は現在のセッションの値を読む |

## 入出力と振る舞い

### この機能の前提

- 本書は、ステータス行に何をどの順に出すか、値の書式、値の集め方と持ち方の正本である
- ステータス行の高さ、文字の大きさ、モードの札の見た目は `features/buffer-ui.md`「ステータス行」が持つ
- Agent SDK のメッセージから値を写す規則、ランナーの知らせ、配信の形は `features/runtime.md` が正本である。本書は、その上でどの値をどう使うかを書く
- 本書の並びは PC の画面のものである。スマホの画面の状況の行は、本書の書式と出す値の決め方を使い、並びと見た目を `features/phone.md`「状況の行」で決める (BR-114)
- 作業中の表示の文、印の動き、出力の速さの求め方は `features/work-monitor.md`「作業中の会話の表示」が正本である。本書は、ステータス行のどこに、どの会話の作業中の表示を出すかを書く
- 書式の手本は、開発者の Claude Code のステータスラインのスクリプト (dotfiles の `agents/scripts/statusline-command.sh`) である

### ステータス行の並び

PC のステータス行には、左から次の順で並べる。

| 位置 | 中身 | 見た目 |
| --- | --- | --- |
| 1 | モードの札 | `features/buffer-ui.md`「ステータス行」 |
| 2 | 表示中のワークスペース名。登録欄を開いている間は名前の前に「表示中」を添える | 12px の太字。行幅の 25% を上限に名前の末尾を省略する。未選択なら出さない |
| 3 | 「つながりません」(サーバーにつながらないときだけ。DESIGN.md「アプリシェル」) | wait の太字 |
| 4 | ステータスラインの文字列 (下の「出す要素と書式」) | 等幅 12px の ink。はみ出した分は末尾を切る |
| 5 | 作業中の表示 (下の表の会話が `working` のときだけ。`features/work-monitor.md`「作業中の会話の表示」) | 12px の doing。印は 1 文字分の幅に固定する。縮めない |

どの値と作業中の表示を出すかは、主のウィンドウの画面で決める。

| 主のウィンドウの画面 | 出す値 | 作業中の表示 |
| --- | --- | --- |
| 会話の画面 (開発者の会話、スレッド、精査・設計・実装の会話) | その会話の全要素 | その会話のもの |
| issue の画面の「会話」の表示 | その表示に出している会話の全要素 | その表示に出している会話のもの |
| それ以外 (一覧、issue の「設計」「差分」の表示、プロジェクト、設定、ヘルプ、ファイル、ターミナルなど) | 利用枠の要素だけ。解除していないプロジェクトが選んでいるプロバイダーのうち、値のあるものを Claude Code、Codex の順に出す | 出さない |

- 右のウィンドウに出しているスレッドやサブエージェントの値と作業中の表示は出さない。右のウィンドウを操作しているあいだも、主のウィンドウの会話のものを出す
- 文字列がはみ出すときは末尾から切る。狭い窓では、セッション、モデルの順に見えなくなる。作業中の表示は縮めないので、ステータスラインの文字列が先に切れる。作業中の表示だけでも幅に収まらないときは、その末尾も切れる
- 出す要素が 1 つも無いときは、位置 4 に何も出さない

決定: 作業中の表示を、ステータスラインの文字列のすぐ右に置く
理由: 開発者の判断。作業中の表示は 1 秒ごとに長さが変わる。文字列の右に置けば、長さが変わっても文字列は動かない。作業中の表示は縮めず、文字列を先に切るので、狭い窓でも作業中の表示は見える
採らなかった案: モードの札のすぐ右に置く (作業中の表示の長さが変わるたびに、文字列が左右に動く)。ステータス行のいちばん右に寄せる (広い窓では、文字列と作業中の表示のあいだが大きく空く)

### 出す要素と書式

要素を次の順に並べ、要素の間を ` | ` (空白、縦線、空白) で区切る。値が分からない要素は、区切りごと出さない。

| 順 | 要素 | 値 | 書式 | 例 | 出さないとき |
| --- | --- | --- | --- | --- | --- |
| 1 | 経過時間 | 現在のセッションで AI が API の応答を待った時間の累計 (ミリ秒)。Codex では、番の始まりから終わりまでの時間の累計 (`features/provider.md`「作業の見張りで使えないもの」) | 1 時間以上は `<時>h<分 2 桁>m`、1 分以上は `<分>m<秒 2 桁>s`、それ未満は `<秒>s`。秒未満は切り捨てる | `1h05m`、`6m37s`、`42s` | 番が 1 度も終わっていない |
| 2 | 料金 | 現在のセッションの料金の目安の累計 (USD) | 0.01 未満は `<$0.01`、ほかは小数 2 桁に丸めて `$` を付ける | `$3.57`、`<$0.01` | 番が 1 度も終わっていないか、料金が null (Codex の会話) |
| 3 | コンテキスト | コンテキストの使用率 (%) | `ctx:<整数>%`。小数は切り捨てる | `ctx:15%`、`ctx:0%` | 番が 1 度も終わっていないか、コンテキストの大きさが分からない |
| 4 | 利用枠 | 5 時間と 7 日の使用率 (%) と戻る時刻。会話の画面ではその会話のプロバイダーのもの | 窓ごとに `5h:<整数>% →<月>/<日> <時>:<分>`、`7d:…` と書き、2 つあれば `, ` で区切って 5h を先に置く。解除していないプロジェクトが 2 つのプロバイダーを使っているときは、値が片方だけでも、各プロバイダーの値の先頭に `claude ` か `codex ` を付け、プロバイダーごとに別の要素にする (例: `claude 7d:78% →12/6 16:00 | codex 7d:12% →12/9 9:00`)。会話の画面でも同じに付ける。会話のプロバイダーが、解除していないどのプロジェクトにも選ばれていないときも、会話の画面では名前を付ける。使用率は切り捨てる。時刻はブラウザの地域の時刻で、月と日は 0 を付けず、時と分は 2 桁にする | `5h:36% →12/1 18:00, 7d:78% →12/6 16:00` | 窓の使用率が分からなければ、その窓を出さない。戻る時刻が分からなければ ` →` 以降を出さない |
| 5 | モデル | モデルの表示名、effort、思考、fast mode | 4 つを `, ` で区切る。思考が有効なら `think`、fast mode なら `fast` と書く。表示名の ` (` 以降 (例: ` (1M context)`) は落とす | `Opus 5.5, high, think` | 分からない項目と、無効の `think` / `fast` を落とす。4 つとも無ければ要素ごと出さない |
| 6 | セッション | Agent SDK のセッションの識別子 (Codex ではスレッドの ID) | `sid:<先頭 8 文字>` | `sid:a02857f8` | 会話の識別子がまだ無い (最初の実行が始まる前) |

- 0 は値として出す。料金 0 は `<$0.01`、使用率 0 は `ctx:0%` や `7d:0%` になる
- 書式は、入力の組み合わせの多い純粋な関数にする (AGENTS.md「テスト」の property テストの対象)

### 値の集め方

プロバイダーを切り替え、新しいセッションの値を待つ間は利用枠だけを出す。利用量の画面では、どちらのセッションの利用量も集計する (`features/project-settings.md`「利用量」)。

ランナーが、会話の実行から値を集める。どのメッセージのどの項目から写すかは `features/runtime.md`「Agent SDK のメッセージからの写し方」が正本で、本書は値の意味を決める。Codex の会話の値の出どころは `features/provider.md`「Codex の実行」「Codex の出力の写し方」に従う。Codex の会話では、思考と fast mode は出さず、料金は null になる

| 値 | 集めるとき | 出どころと決まり |
| --- | --- | --- |
| モデルの表示名 | 実行の `init` を受けたとき | `init` のモデルの ID を、Agent SDK のモデルの一覧 (`supportedModels()`) で表示名に直す。一覧の行のうち、解決したモデルの ID が一致し、値が `default` でない最初の行の表示名を使う。見つからなければモデルの ID をそのまま使う |
| 思考 | `init` を受けたとき | アプリは思考の設定を Agent SDK に渡さないので、Claude Code の設定が効く。会話の作業ディレクトリで Claude Code の有効な設定 (`resolveSettings`) を読み、`alwaysThinkingEnabled` が偽なら無効、それ以外は有効とする |
| fast mode | `init` と番の終わり | `fast_mode_state` が `on` なら有効とする |
| effort | 番の終わり | 番の終わりのフック (Stop) の入力の `effort.level`。サブエージェントのフック (`agent_id` がある) は使わない。入力に無ければ前の値を消す |
| 経過時間 | 番の終わり | 番の終わりの `duration_api_ms`。同じセッションの再開をまたいだ累計である |
| 料金 | 番の終わり | 番の終わりの `total_cost_usd`。同じセッションの再開をまたいだ累計である |
| コンテキストの使用率 | 番の終わり | 番の中で最後に届いた、サブエージェントでない AI の発言の使用トークン (入力、キャッシュの作成、キャッシュの読み取りの和) を、番の終わりの `modelUsage` のそのモデルの `contextWindow` で割って 100 倍する |
| 利用枠 | 番の終わりと、利用枠のイベントを受けたとき | 下の「利用枠の取り方」 |
| セッションの識別子 | 会話の `session_id` を保存したとき | `conversations.session_id` |

決定: effort は番の終わりのフックの入力から取る。
理由: アプリは effort を Agent SDK に渡さないので、Claude Code の設定とモデルで決まる。フックの入力は、モデルに合わせて下げた後の、その番で実際に使った値を持つ。`init` には effort が無い。
採らなかった案: Claude Code の有効な設定の `effortLevel` を読む (モデルが受けない effort に下がったときに、実際の値と違う)。

決定: コンテキストの使用率は、最後の AI の発言の使用トークンから計算する。
理由: Claude Code のステータスラインと同じ計算で、Agent SDK への問い合わせを足さずに済む。
採らなかった案: 番の終わりにコンテキストの内訳 (`getContextUsage`) を問い合わせる (番ごとに問い合わせが 1 往復増える。値は同じになる)。

### 利用枠の取り方

利用枠の使用率は、プロバイダーのアカウント全体の値である。ランナーは、プロバイダー別に、窓ごとに最後に受け取った値を保存する。

1. **番の終わりの問い合わせ**: ランナーは番を終えた実行に、プロバイダーごとに 60 秒に 1 回まで問い合わせる。
   - Claude Code は `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })` を呼ぶ。`rate_limits.five_hour` と `rate_limits.seven_day` の `utilization` (0〜100) と `resets_at` (ISO 8601) を使う
   - Codex は `account/rateLimits/read` を呼ぶ。窓の見分け方と値の写し方は [AI のプロバイダーの利用枠](provider.md#利用枠) に従う
2. **利用枠のイベント**: イベントを受け取ったプロバイダーの窓を更新する。
   - Claude Code は `rateLimitType` が `five_hour` か `seven_day` で `utilization` (0〜1) があれば、使用率を 100 倍した値に替え、`resetsAt` (Unix 秒) を使う
   - Codex は `account/rateLimits/updated` を受け取り、問い合わせと同じ規則で値を写す

- 問い合わせが失敗したとき、問い合わせの関数が無いとき、`rate_limits_available` が偽のときは、窓の値を変えない。失敗した問い合わせも 60 秒の数に入れる (失敗が続くときに、番ごとに問い合わせを繰り返さないため)
- 応答で窓が null か、窓のキーが無いなら、その窓の値を消す (5 時間の窓が無いプランがある)。窓はあるが `utilization` が null なら、その窓の値を変えない
- 利用枠のイベントに `resetsAt` が無ければ、使用率だけを替え、戻る時刻は前の値を残す
- 戻る時刻を過ぎた窓は、次に値を受け取るまで、使用率を出したまま ` →` 以降だけを出さない。過ぎた時刻を出し続けないためである

決定: 利用枠の使用率は、実験的な利用量の問い合わせで取る。利用枠のイベントの値でも上書きする。
理由: 利用枠のイベントは、使用率が閾値 (例: 75%) を超えたときにしか届かず、届く間隔も一定でない。それより低い使用率は、問い合わせでしか取れない。問い合わせが無くなったり形が変わったりしても、値が更新されなくなるだけで、会話は止まらない。
採らなかった案: 利用枠のイベントだけを使う (使用率が閾値を超えるまで利用枠の要素が出ない)。

### 値の持ち方

会話ごとの値は `conversations.status_line` に、利用枠は `settings` のキー `usage.windows` (Claude Code) と `usage.windows.codex` (Codex) に、どちらも JSON の文字列で持つ。書くのはどちらもランナーだけである (`features/runtime.md`「書くプロセスの分担」)。

```ts
// conversations.status_line。まだ値が無い会話は null
type ConversationStatusLine = {
  model: string | null; // 表示名 (例: "Opus 5.5")
  effort: string | null; // 例: "high"
  thinking: boolean | null;
  fast: boolean | null;
  apiDurationMs: number | null;
  costUsd: number | null;
  contextPercent: number | null; // 0〜100 の実数
};

// settings の usage.windows (Claude Code) と usage.windows.codex (Codex) の値
type UsageWindows = {
  fiveHour: { percent: number; resetsAt: number | null } | null; // percent は 0〜100 の実数、resetsAt は Unix ミリ秒
  sevenDay: { percent: number; resetsAt: number | null } | null;
  observedAt: number; // Unix ミリ秒
};
```

- `init` で書くのは、モデル・思考・fast mode の 3 つだけで、ほかの値は前の値を残す。番の終わりには、表の「番の終わり」の値を書き替える
- スレッドの会話は、分岐した直後は null で、最初の実行の `init` から値が入る。料金と経過時間は、Agent SDK が分岐した記録から返す値をそのまま出す
- 値が変わらなければ書かない

### 画面への届け方

- 会話の値は、`GET /api/conversations/:id` の応答の `statusLine` で返す (`features/conversation.md`)。形は `ConversationStatusLine` に `sessionId` (`conversations.session_id`。無ければ null) を足したもので、まだ値が無い会話は `statusLine` の各値が null になる
- 会話の値が変わったら、ランナーは `conversation_parts` (`status_line`) を知らせ、画面のサーバーは `conversation:<id>` の `changed` (`parts: ["status_line"]`) を配信する。画面は `GET /api/conversations/:id` を読み直す (`features/runtime.md`「配信」)
- プロジェクトのプロバイダーの保存とプロジェクトの登録・解除で、使っているプロバイダーの組が変わったら、画面のサーバーも `app` の `usage_windows` を配信する
- 利用枠が変わったら、ランナーは `usage_windows` を知らせ、画面のサーバーは `app` の `usage_windows` を、`GET /api/usage/windows` の応答と同じ形を `payload` にして全部の接続へ配信する。画面は受け取った値で表示を替える
- 画面は、開いたときと、つなぎ直したときに `GET /api/usage/windows` で利用枠を読む。配信を受け取るか次の取得を始めたら、進行中だった取得の応答は捨てる

### 画面の変化

UI_SKETCH.html の `pc-conv--cursor` (会話) と `pc-home` (一覧) のステータス行が手本である。作業中の表示を出したステータス行は、`pc-conv--working`・`pc-issue-working`・`pc-issue-working--thinking` が手本である。

| 操作・きっかけ | 画面に起きること |
| --- | --- |
| 会話を開く | ステータス行に、モードの札、ワークスペース名、その会話の全要素が出る |
| AI の番が終わる | 経過時間・料金・コンテキスト・effort が新しい値に変わる。利用枠を問い合わせた番では、利用枠も変わる |
| 一覧や設定へ移る | ステータス行に、モードの札、ワークスペース名、分かっている利用枠が出る |
| AI が作業を始める (指示を送る、再開する、質問や許可の確認に答える) | ステータスラインの文字列のすぐ右に作業中の表示が出る。会話のウィンドウの下端には出ない |
| AI がツールを実行する・終える | 作業中の表示の「考え中」と「ツールを実行中」が替わる。「ツールを実行中」のあいだは、考え中の最後に求めた出力の速さが止まったまま出る |
| サーバーとつながらなくなる | ワークスペース名の右に「つながりません」が出て、作業中の表示の印が止まり、出力の速さが消える。値は最後に受け取ったまま残る |

## API

共通のエラー応答と接続範囲は DESIGN.md「横断規約 > エラー応答」「横断規約 > 接続範囲」参照。

### GET `/api/usage/windows`

プロバイダーごとの利用枠の最後の値と、解除していないプロジェクトが選んでいるプロバイダーを返す。まだ値が無いプロバイダーは null である。`providers` は `claude`・`codex` の順に並べる。

```json
{
  "windows": {
    "claude": { "fiveHour": null, "sevenDay": { "percent": 78.0, "resetsAt": 1796540400000 }, "observedAt": 1796200000000 },
    "codex": null
  },
  "providers": ["claude", "codex"]
}
```

- 会話の画面は、`GET /api/conversations/:id` の `provider` のプロバイダーの値を出す

## 実装の配置

| 処理 | 層 | 実装先ファイル | 作る / 足す |
| --- | --- | --- | --- |
| ステータスラインの文字列を組み立てる純粋な関数 (要素の書式、区切り、出さない要素、戻る時刻を過ぎた窓) | UI (ドメイン) | `src/front/lib/status-line/format.ts` | 作る |
| 書式の関数の property テスト | テスト | `src/front/lib/status-line/format.prop.test.ts` | 作る |
| 主のウィンドウの画面から出す値を選び、会話の値と利用枠を購読する。利用枠の戻る時刻を過ぎたら描画し直す | UI | `src/front/lib/status-line/use-status-line.ts` | 作る |
| モードの札に続けてワークスペース名を表示し、接続状態と AI の値を並べる | UI (土台) | `src/front/buffer/StatusLine.tsx` | 足す |
| 作業中の表示の場所をステータス行に通す。作業中の表示は自分で購読して書き換わる部品として渡し、ステータスラインの文字列には混ぜない (印の 120 ミリ秒ごとの書き換えで、画面全体を描き直さないため) | UI (土台) | `src/front/buffer/Layout.tsx`、`src/front/App.tsx`、`src/front/desktop.tsx` | 足す |
| 主のウィンドウの画面から、作業中の表示を出す会話を選ぶ (値を出す会話と同じ選び方。issue の画面は「会話」の表示のときだけ) | UI | `src/front/lib/conversation/workspace.tsx` | 足す |
| ステータス行のヒントと状況の登録の仕組みを消す (`setHints`、`currentHints`、`registerStatusItem`、`statusItems`、行の `status`)。入力欄の画像の段の下の段の案内は、入力欄が自分で組み立てる (`features/buffer-ui.md`「入力欄」)。`hints.ts` は入力欄の下の段とコマンド行の案内に残す | UI (土台) | `src/front/buffer/controller.ts`、`src/front/buffer/line.ts`、`src/front/buffer/PromptEditor.tsx`、`src/front/buffer/hints.ts` | 足す |
| 各画面の `setHints` と `registerStatusItem` の呼び出しを消す | UI | `src/front/pages/inbox.tsx`、`src/front/pages/project.tsx`、`src/front/pages/issue/issue-page.tsx`、`src/front/pages/issue/issue-form.tsx`、`src/front/pages/terminal/terminal-page.tsx`、`src/front/components/tree.tsx`、`src/front/components/worktree-window.tsx`、`src/front/components/listing-buffer.tsx`、`src/front/components/settings/project-section.tsx`、`src/front/lib/conversation/session.ts`、`src/front/lib/conversation/work-monitor.tsx`、`src/front/lib/lifecycle/workspace.tsx`、`src/front/lib/stock/workspace.tsx`、`src/front/lib/subagent/workspace.tsx` | 足す |
| 画像のモーダルのキーの案内を、ステータス行からモーダルの名前の行へ移す (`features/buffer-ui.md`「画像のモーダル」) | UI | `src/front/buffer/ImageModal.tsx` | 足す |
| ターミナルの入力のモードで、見出しに Normal へ戻るキーを出す (`features/worktree-terminal.md`) | UI | `src/front/pages/terminal/terminal-page.tsx` | 足す |
| ツリーの `flowPaused` に全体の一時停止を含める (`features/inbox.md`「GET /api/projects」) | ユースケース | `src/server/modules/inbox/usecase/build-tree.ts` | 足す |
| ヘルプの行に動作の名前の桁を足し、先頭の `note` の行に `:map` の使い方を書く (`features/operations.md`「ヘルプの画面」) | UI | `src/front/buffer/help-lines.ts`、`src/front/pages/help.tsx` | 足す |
| `conversations.status_line` の列を足すマイグレーション (`drizzle-kit` が作る次の番号のファイル) とスキーマ | インフラ | `src/shared/db/schema.ts` | 足す |
| Port の型 (`AgentOutput` の `init`・`context_usage`・`effort`・`rate_limit`・`turn_end`、`AgentSession.usageWindows()`) | ドメイン | `src/runner/modules/conversation/domain/agent-port.ts` | 足す |
| モデルの表示名・思考の設定を `init` で読み、Stop のフックで effort を受け、`usageWindows()` を呼ぶ | インフラ (Agent SDK の Port) | `src/runner/modules/conversation/adapter/claude-agent-sdk.ts` | 足す |
| `init`・`assistant`・`result`・`rate_limit_event` から値を写す (`model`、`message.usage`、`duration_api_ms`、`modelUsage`、`fast_mode_state`、`rateLimitType`、`utilization`) | インフラ | `src/runner/modules/conversation/adapter/sdk-message-mapping.ts` | 足す |
| 偽物の台本の `session`・`end` の `values`・`rate_limit` の使用率・`usage_windows` (`features/runtime.md`「偽物 (`ScriptedAgent`)」) | インフラ (テスト用の偽物) | `src/shared/agent-script.ts`、`src/runner/modules/conversation/adapter/scripted-agent.ts` | 足す |
| 出力から会話の値を組み立てて保存し、番の終わりに利用量の問い合わせを頼む | ユースケース | `src/runner/modules/conversation/usecase/runtime.ts` | 足す |
| 会話の値を `conversations.status_line` に書き、`conversation_parts` (`status_line`) を知らせる → conversations | ユースケース | `src/runner/modules/conversation/usecase/status-line.ts` | 作る |
| `conversations.status_line` と `settings` のプロバイダー別の利用枠の読み書き → conversations, settings | インフラ (Repository) | `src/runner/modules/conversation/domain/conversation-store.ts`、`src/runner/modules/conversation/adapter/sqlite-conversation-store.ts` | 足す |
| プロバイダー別の利用枠の問い合わせと保存、`usage_windows` の知らせ → settings | ユースケース | `src/runner/modules/conversation/usecase/usage-windows.ts` | 作る |
| 利用枠のイベントの使用率をプロバイダー別に保存する → settings | ユースケース | `src/runner/modules/conversation/usecase/record-rate-limit.ts` | 足す |
| ランナーの知らせの型 (`conversation_parts` の `status_line`、`usage_windows`) | インフラ | `src/shared/ipc.ts` | 足す |
| 知らせを受けて `conversation:<id>` の `changed` と `app` の `usage_windows` を配信する | API ハンドラ | `src/server/runtime.ts`、`src/server/ws-hub.ts`、`src/shared/ws.ts` | 足す |
| `GET /api/conversations/:id` の `statusLine` | API ハンドラ | `src/server/modules/conversation/adapter/http.ts`、`src/server/modules/conversation/adapter/repository.ts` | 足す |
| `GET /api/usage/windows` | API ハンドラ | `src/server/modules/conversation/adapter/usage-routes.ts` | 足す |

- マイグレーションの SQL は `src/shared/db/migrations/` に `drizzle-kit` が作る
- `src/front/lib/subagent/workspace.tsx` は `features/subagent.md` が作る。その実装がステータス行の状況を登録していれば、ここで外す

## エッジケースの決定

1. 空・最小データ: 番が 1 度も終わっていない会話では、利用枠・モデル・セッションだけが出る。新しい会話の `init` の前は、セッションの識別子もまだ無いので、利用枠だけが出る。スレッドは分岐した時点で識別子を保存するので、`init` の前でもセッションが出る。利用枠もまだ無ければ、位置 4 は空になる
2. 上限・境界値: 経過時間は 59 秒で `59s`、60 秒で `1m00s`、3600 秒で `1h00m` になる。料金は 0.005 で `<$0.01`、0.01 で `$0.01` になる。使用率は 100 を超えても切り捨てた整数をそのまま出す (例: `ctx:103%`)。はみ出した文字は末尾から切る
3. エラー時に利用者へ見えるもの: 値が取れないときは要素が出ないだけで、通知もメッセージも出さない。利用量の問い合わせと、モデルの一覧・設定の読み取りの失敗は、ランナーのログに warn で 1 行出す (`features/runtime.md`「ログ」)
4. 並行操作・二重実行: 複数の会話の番が同時に終わっても、利用量の問い合わせはランナー全体でプロバイダーごとに 60 秒に 1 回までにする。会話ごとの値は、その会話の実行だけが書く (1 つの会話を動かす実行は同時に 1 つ)
5. 再表示時の整合: 画面は、会話を開いたときとつなぎ直したときに `GET /api/conversations/:id` と `GET /api/usage/windows` を読む。配信が欠けても、次に読み直したときに最新になる
6. 表示の寿命: 値は次に新しい値を受け取るまで出し続ける。AI が止まっても、会話を閉じても、最後の値を出す。戻る時刻を過ぎた窓は ` →` 以降だけを消す
7. 送る前のデータ: 該当なし (この機能は表示だけで、開発者が書くものが無い)
8. 状態の移り変わり: 値は `init` と番の終わりと利用枠のイベントで変わる。ランナーが再起動しても、保存した値は残る
9. 自動で進むこと: 利用量の問い合わせは、番の終わりにランナーが自動で行う。番が終わらなければ問い合わせない (時間だけで問い合わせない)
10. 端末と画面をまたぐこと: 値はサーバーに持つので、どの端末でも同じ値が出る。時刻の書式だけは、ブラウザの地域の時刻で出す
11. 並びと数え方: 経過時間は API の応答を待った時間の累計で、壁時計の経過ではない (再開した会話で数百時間にならないため)。Codex の会話は、番の始まりから終わりまでの時間 (待ち時間を含む) の累計にする。料金と経過時間は、現在のセッションの最初の実行から数えた累計である。スレッドでは、Agent SDK が分岐した記録から返す値をそのまま出す

## テスト方針

| 受け入れ基準 (docs/design/USECASES.md) | レベル |
| --- | --- |
| （US-083）会話を開くと、ステータス行のモードの札とワークスペース名に続き、その会話の経過時間・料金・コンテキストの使用率・利用枠・モデル・セッションが `6m37s \| $3.57 \| ctx:15% \| 7d:78% →12/6 16:00 \| Opus 5.5, high, think \| sid:a02857f8` の形で並ぶ | 単体 |
| （US-083）AI の番が終わると、ステータス行の経過時間・料金・コンテキストの使用率が、その番の終わりの値に変わる | 単体 |
| （US-083）値が分からない要素は、区切りごとステータス行に出ない | 単体 |
| （US-083）会話を出していない PC の一覧には、ステータス行にモードの札、現在のワークスペース名、分かっている利用枠が出る | 単体 |
| （US-083）ステータス行に、キーのヒント・件数・ウィンドウの名前・「:h ヘルプ」が出ない | 単体 |
| （US-083）利用枠の問い合わせが失敗しても、会話は止まらず、利用枠の要素は前の値のまま出る | 結合 |
| （US-083）ヘルプの画面で、キーを割り当て直せる動作の行に `:map` で使う名前が出て、組み込みのキーとコマンドの行は「—」になる | 単体 |
| （US-083）全体の自動フローを一時停止すると、ツリーのすべてのプロジェクト名に「(自動フロー停止中)」が付く | 結合 |
| （US-083）ターミナルの入力中は、見出しの右に、今の割り当ての Normal へ戻るキーが出る | 単体 |

E2E 対象動線: なし (番の終わりの値が画面まで届かない不具合は起こりにくい。各層のテストで確かめる。下の決定を参照)

- 結合テストは、本物の SQLite と Agent SDK の偽物で確かめる。偽物の台本に、モデル、番の終わりの値、利用枠のイベント、利用量の問い合わせの応答を書く (`features/runtime.md`「偽物 (`ScriptedAgent`)」)
- 要素の並び、区切り、経過時間・料金・使用率・戻る時刻の書き方は、表の 1 行目の単体テストが完全一致で確かめる
- 時刻の書式は、単体テストで時計とタイムゾーンを固定して確かめる
- 利用量の問い合わせが、番が続けて終わっても 60 秒に 1 回までしか呼ばれず、失敗した問い合わせも数に入ることを、時計を差し替えた単体テストで確かめる。戻る時刻を過ぎた窓で ` →` 以降が消えることは、書式の関数の単体テストで確かめる
- 書式の関数は property テストで、出した文字列を ` | ` で分けた要素の数が、値のある要素の数と一致することを確かめる

決定: ステータス行には E2E を置かず、表の 2 行目は層ごとのテストをあわせて確かめる。
理由: 保存した値が画面に出るまでの道は、会話のほかの変化と同じ読み直しを通るので、ここだけが届かない不具合は起こりにくい。E2E を置くと、1 本数秒かかるうえ、書式を変えるたびに単体テストと一緒に直すことになる。表の 2 行目は、次のテストをあわせて確かめたことにする。
- ランナーの結合テスト: 番が終わると、経過時間・料金・コンテキストの使用率が番の終わりの値で会話に保存され、`status_line` が知らされる
- 配信と API のテスト: 会話の値の変化を `conversation:<id>` の `changed` で送り、`GET /api/conversations/:id` が `statusLine` を返す
- 画面の単体テスト (表のレベル): 会話を開いたあとに `changed` (`parts: ["status_line"]`) を受けると、会話を読み直し、ステータス行が新しい値に変わる。会話の画面は `timeline` だけの変化では読み直さないので、`status_line` だけの変化でも読み直すことを、このテストで守る

採らなかった案: E2E で文字列全体を完全一致で比べる (書式を変えるたびに、単体テストと一緒に E2E も落ちる)。E2E でセッションの識別子と料金が出たことだけを確かめる (起こりにくい不具合のために、1 本数秒の E2E を持ち続けることになる)。
