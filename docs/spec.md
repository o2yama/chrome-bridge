# chrome-bridge 境界仕様

Claude Code / Codex が、このMacで起動中のChrome系ブラウザを読み取り中心で操作するための拡張機能とCLI。
拡張機能を入れたプロファイルだけが対象になる。

## 構成

```
extension/   MV3拡張（manifest.json、background.js、ページ内で動かす関数）
host/        Native Messagingホスト（Node、依存なし）
bin/cb       CLI（Node、依存なし）
test/        node:test
```

```
cb ──UNIXソケット──> host ──Native Messaging(stdio)──> 拡張のservice worker ──> タブ
```

- 拡張はservice worker起動時に `chrome.runtime.connectNative("com.o2yama.chrome_bridge")` で常時接続する。切れたら再接続し、`chrome.alarms`（1分間隔）でも接続を確かめる。
- Chromeがプロファイルごとにhostプロセスを1つ起動する。hostは `~/.chrome-bridge/run/<hostのpid>.sock` で待ち受ける。ディレクトリは700、ソケットは600。stdinがEOFになったらソケットを消して終了する。
- TCPポートは開かない。実入力・撮影・復旧・検査には chrome.debugger を必要な間だけ接続する。debug と emulate の継続接続の寿命は「DevTools相当の機能」を参照。
- この節から「v3 追加」までの接続、ホストの起動、マニフェストの配置先はmacOSの書き方になっている。Windowsで変わる箇所は「Windows対応」を参照。

## 拡張機能

- permissions: `tabGroups` `debugger` `tabs` `scripting` `identity` `identity.email` `alarms` `storage` `nativeMessaging` `management`。host_permissions: `<all_urls>`。`"incognito": "spanning"`。
- manifestに `key` を入れて拡張IDを固定する。IDは `extension/EXTENSION_ID`（改行なしの32文字）に書き出す。秘密鍵は残さない。
- ページ内の処理は `chrome.scripting.executeScript`（isolated world）で行う。要素の参照は isolated world 内の配列で持ち、参照用のDOM属性は足さない。style add だけは明示された試し書き用の style 要素を追加する。

## メッセージ形式

cb→host、host→拡張とも同じJSON。cb⇄host間は改行区切り、host⇄拡張間はNative Messagingの4バイト長プレフィックス。

```
要求  {"id": "<任意の文字列>", "cmd": "<コマンド>", "args": {...}}
応答  {"id": "...", "ok": true,  "result": {...}}
      {"id": "...", "ok": false, "error": {"code": "...", "message": "...", "detail": {...}}}
```

hostは要求をそのまま拡張へ流し、同じidの応答を返す。30秒で `TIMEOUT`。
例外は `hello` だけで、hostが結果に `hostPid` と `browserApp`（親プロセスの実行ファイルパスから取ったアプリ名。例 `Google Chrome`、`Arc`）を足す。Windowsでの取り方は「Windows対応」を参照。

## コマンド（拡張が実装する）

| cmd | args | result |
|---|---|---|
| `hello` | なし | `instanceId`（初回に生成して storage.local に保存するUUID）、`email`（`identity.getProfileUserInfo({accountStatus:"ANY"})`。未ログインは空文字）、`label`、`extensionVersion`、`incognitoAllowed`、`windows: {normal, incognito}`、`tabCount` |
| `setLabel` | `label` | `label` |
| `tabs` | なし | `tabs: [{tabId, windowId, groupId, index, active, windowFocused, incognito, title, url, status}]` |
| `read` | `tabId`, `mode`（`text` 既定 / `html`）, `selector?`, `allFrames?`, `offset?`（既定0）, `maxChars?`（既定100000） | `url`, `title`, `text`, `totalChars`, `truncated`, `scroll: {x, y, pageHeight, viewportHeight}` |
| `elements` | `tabId`, `inViewportOnly?` | `elements: [{ref, kind, tag, role, type, text, href, inForm, formAction, formMethod, disabled, inViewport}]` |
| `scroll` | `tabId` と、`by: {x, y}` / `to: "top" \| "bottom" \| {x, y}` / `ref` / `selector` のどれか1つ | `scroll`（readと同じ形） |
| `click` | `tabId`, `ref`, `allowRisky?`, `allowInput?` | `clicked`（elementsの1要素と同じ形） |
| `type` | `tabId`, `ref`, `text`, `userInstructed` | `typed: true` |
| `screenshot` | `tabId`, `full?` | `dataUrl`（PNG） |

- `elements` の対象は、a[href]、button、input、select、textarea、summary、`[role=button|link|tab|menuitem|checkbox|radio|switch]`、`[onclick]`、`[contenteditable]`。表示されていない要素は除く。`text` は見えている文言（aria-label、value、alt も候補）を120字まで。`ref` は呼び出しのたびに0から振り直し、次の `elements` かページ遷移まで有効。
- `kind` は `link` / `button` / `input` / `other`。input・select・textarea・contenteditable、それらに結び付いた label、`role` が checkbox / radio / switch / textbox / combobox / listbox / slider のものは `input`。パスワード欄の値は `text` に出さない。
- `screenshot` の撮影経路・full指定は「DevTools相当の機能」を参照。勝手にタブを切り替えない。

### 操作のガード（拡張側で強制する最低線）

| 条件 | 必要なフラグ | なければ返すcode |
|---|---|---|
| `click` の対象が `kind: input` | `allowInput: true` | `INPUT_BLOCKED` |
| `click` の対象がフォームを送信しうる（form内の `button`（type=button以外）、`input[type=submit\|image]`）、または `a[href]` で `javascript:` 以外のスキームが http(s) でない、または `download` 属性付き | `allowRisky: true` | `NEEDS_CONFIRMATION` |
| `type` | `userInstructed: true` | `INPUT_BLOCKED` |

拒否時の `error.detail` には対象要素の情報を入れる。このガードは最低線で、押してよいかの判断は呼び出し側（スキル）が先に行う。

### エラーcode

`NO_SUCH_REQUEST`（network detailの記録なし）、`NO_SUCH_TAB` `CANNOT_ACCESS_PAGE`（chrome:// やストアなど注入できないページ）`STALE_REF` `BAD_ARGS` `INPUT_BLOCKED` `NEEDS_CONFIRMATION` `TAB_NOT_ACTIVE` `TIMEOUT` `INTERNAL`

## CLI `bin/cb`

```
cb install                      Native Messagingホストのマニフェストを配置する
cb browsers [--json]            接続中のブラウザ一覧
cb label -b <sel> <名前>         プロファイルに呼び名を付ける
cb tabs [-b <sel>] [--json]     タブ一覧（-b なしなら全ブラウザをまとめて）
cb read -b <sel> -t <tabId> [--html] [--selector S] [--all-frames] [--offset N] [--max-chars N]
cb elements -b <sel> -t <tabId> [--viewport] [--json]
cb scroll -b <sel> -t <tabId> (--by Y | --top | --bottom | --ref N | --selector S)
cb click -b <sel> -t <tabId> --ref N [--user-approved] [--allow-input]
cb type -b <sel> -t <tabId> --ref N --text "..." --user-instructed
cb screenshot -b <sel> -t <tabId> --out <path.png> [--full]
```

- `-b <sel>` は、instanceIdの前方一致、メールアドレス・label・プロファイル表示名の部分一致（大文字小文字を無視）で1つに決まるものを選ぶ。接続が1つだけなら省略できる。複数あって未指定、または複数に一致したら、候補一覧を出して終了コード2で終わる。
- `browsers` の1行は、instanceIdの先頭8文字、ブラウザ名、プロファイル表示名、メール、label、通常/シークレットのウィンドウ数、タブ数、`incognitoAllowed`。
- プロファイル表示名は、`browserApp` に対応するユーザーデータディレクトリの `Local State` の `profile.info_cache` から、`user_name` が `email` と一致するものの `name` を引く（Google Chrome は `~/Library/Application Support/Google/Chrome`、Arc は `~/Library/Application Support/Arc/User Data`）。見つからなければ空。
- `tabs` の1行は、tabId、`*`（前面）、`[secret]`（シークレット）、タイトル、URL。`-b` なしのときは、ブラウザごとに `# ` で始まる見出し行（`browsers` と同じ内容）を先に出す。
- `elements` の1行は、ref、kind、`tag:type`、文言、href、`form:メソッド 送信先`、`disabled`。
- `read` は本文をstdoutに、タイトル・URL・全体の文字数・続きの有無をstderrに出す。
- `--user-approved` は `allowRisky`、`--allow-input` は `allowInput`、`--user-instructed` は `userInstructed` に対応する。
- つながらないソケット（残骸）は一覧時に消す。
- 成功は終了コード0、拡張からのエラーは1（stderrに `code: message`、`--json` 時はJSON）、使い方の誤りと選択の曖昧さは2。

### `cb install`

- ホスト名は `com.o2yama.chrome_bridge`。マニフェストの `path` は `host/run-host.sh`（install時に生成。`process.execPath` の絶対パスで `host/host.js` を exec する。実行権限を付ける）。`allowed_origins` は `extension/EXTENSION_ID` から作る。
- 配置先は、存在するものだけ。`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/` と `~/Library/Application Support/Arc/User Data/NativeMessagingHosts/`。
- 何度実行しても同じ結果になる。配置したパスを表示し、続けて拡張機能を読み込む手順と `extension/` の絶対パスを表示する。

## v2 追加（2026-11-10）

実入力とデバッグのため `chrome.debugger`（CDP 1.3）を使う。「TCPポートは開かない」は維持し、「chrome.debugger も使わない」は撤回する。
デバッガは必要なコマンドの間だけタブに接続し、終わったら外す。`debugStart` と `emulate` は接続を共有し、それぞれの利用が終わるまで保つ。詳細は「DevTools相当の機能」を参照。

### 拡張機能

- permissions に `debugger` を足す。`action.default_popup` は `popup.html`。
- `hello` の result に足すもの: `chromeVersion`（例 `142.0.7444.60`）、`verified`（`{chromeVersion, ok, failures: [項目名], at}`。未実施は null）、`debugTabs`（デバッガ接続中の tabId 一覧）。
- 起動時と `selftestResult` 受信時に、現在のChromeのメジャーバージョンが `verified.chromeVersion` のメジャーと違う、または `verified.ok` が false なら、アイコンにバッジ `!` を出す。一致していれば消す。
- ポップアップ（popup.html / popup.js）: ホストとの接続状態、メール、拡張バージョン、Chromeバージョン、確認状況（確認済み / 未確認 / 失敗した項目名）を表示する。ボタンは2つ。「拡張機能を再読み込み」（`chrome.runtime.reload()`）と「このChromeで動作確認」（ホストへ `{"event": "selftestRequested", "instanceId": "..."}` を送る。id を持たないイベントメッセージ）。動作確認中は結果が届くまで待機表示にする。外部リソースは読み込まない。

追加コマンド:

| cmd | args | result |
|---|---|---|
| `open` | `url`（http / https / file のみ）, `tabId?`（あればそのタブを移動）, `front?`（true のときだけ対象タブを前面にする。既定 false）、`new?`（true なら必ず新規作成）、`background?`（互換用。無視） | `tabId`, `url`, `title`（新規作成・移動時は読み込み完了か15秒まで待つ）, `reused` |
| `nav` | `tabId`, `action`（`back` / `forward` / `reload`）, `noCache?`（reloadのみ） | `tabId`, `url`, `title` |
| `close` | `tabId` | `closed: true`。このservice workerの `open` が新しく作ったタブだけ閉じられる。それ以外は `NOT_OWNED` |
| `activate` | `tabId` | 実装済み |
| `reload` | なし | 実装済み |
| `click` に追加 | `real?` | true なら CDP の `Input.dispatchMouseEvent`（移動→押下→解放）を要素の中心に送る。先に要素を画面内へスクロールする。ガードは従来と同じ |
| `hover` | `tabId`, `ref` | `hovered`（要素情報）。CDP のマウス移動だけを送る。ガードなし |
| `key` | `tabId`, `key`（`Enter` `Escape` `Tab` `Space` `ArrowUp/Down/Left/Right` `PageUp` `PageDown` `Home` `End` `Backspace` `Delete`、または `Meta+a` のような修飾キー付き）, `allowRisky?`, `allowInput?` | `pressed: key`。CDP の `Input.dispatchKeyEvent` |
| `type` に追加 | `real?` | true なら対象にフォーカスして CDP の `Input.insertText` で入れる。`userInstructed` は従来どおり必須 |
| `debugStart` | `tabId` | `attached: true`。Runtime・Log・Network を有効にして記録を始める |
| `debugStop` | `tabId` | `detached`（emulate継続中はfalse） |
| `console` | `tabId`, `pattern?`（正規表現）, `clear?` | `messages: [{level, text, url, line, at}]`。新しいものから最大1000件を保持 |
| `network` | `tabId`, `pattern?`（URLへの正規表現）, `clear?`, `detail?`, `maxChars?` | 一覧は `requests: [{requestId, method, url, status, type, at, failed}]`、最大1000件。詳細形式と秘匿規則は「DevTools相当の機能」を参照 |
| `eval` | `tabId`, `expression` | `value`（JSON化できる値。文字列化して10万字まで）, `exception?`。CDP の `Runtime.evaluate`（ページ本体の世界、awaitPromise）。一時接続で動く |
| `selftestResult` | `chromeVersion`, `ok`, `failures` | 保存して `verified` を返す |

`console` と `network` は `debugStart` していないタブでは `NOT_DEBUGGING` を返す。

`key` のガード（押す前にページ内でフォーカス中の要素を調べる）:

| 条件 | 必要なフラグ | code |
|---|---|---|
| `Enter` で、フォーカス中の要素が form 内にある、または送信しうる要素 | `allowRisky` | `NEEDS_CONFIRMATION` |
| `Space` `Backspace` `Delete` で、フォーカス中の要素が `kind: input` | `allowInput` | `INPUT_BLOCKED` |
| 修飾キーなしの1文字キー、`Meta+v` `Ctrl+v`（貼り付け） | `allowInput` | `INPUT_BLOCKED` |
| それ以外（Escape、Tab、矢印、PageUp/Down、Home、End、form 外の Enter など） | なし | |

追加エラーcode: `NOT_OWNED` `NOT_DEBUGGING` `DEBUGGER_FAILED`（接続できない。DevToolsを開いているタブなど。`detail.cause` に理由）

### ホスト

- 拡張からの id なしメッセージ `{"event": "selftestRequested", "instanceId"}` を受けたら、`bin/cb selftest -b <instanceId>` を切り離した子プロセスで起動する。それ以外の event は無視する。

### CLI

```
cb open [-b <sel>] <url> [--tab <tabId>] [--front] [--new]
cb nav -b <sel> -t <tabId> (--back | --forward | --reload [--no-cache])
cb close -b <sel> -t <tabId>
cb click ... [--real]
cb hover -b <sel> -t <tabId> --ref N
cb key -b <sel> -t <tabId> <key> [--user-approved] [--allow-input]
cb type ... [--real]
cb debug (start | stop) -b <sel> -t <tabId>
cb console -b <sel> -t <tabId> [--pattern RE] [--clear] [--json]
cb network -b <sel> -t <tabId> [--pattern RE] [--clear] [--json]
cb eval -b <sel> -t <tabId> <式>
cb doctor [--json]
cb selftest -b <sel>
```

- 失敗の記録: 拡張が返したエラーのうち、`INTERNAL` `TIMEOUT` `TAB_NOT_RESPONDING` `DEBUGGER_FAILED` `CANNOT_ACCESS_PAGE` `STALE_REF` を `~/.chrome-bridge/log/failures.jsonl` に1行ずつ追記する。項目は `at` `cmd` `code` `message` `cause`（detail.cause）`chromeVersion` `browserApp` `urlHost`（分かるとき。対象タブのホスト名だけ）。引数やページの中身は書かない。500行を超えたら古い行を捨てる。
- `cb doctor`: ブラウザごとに、Chromeバージョン、確認状況（確認済み / 未確認 / 失敗項目）、デバッガ接続中のタブを出し、続けて failures.jsonl の直近20件を出す。
- `cb selftest`: `127.0.0.1` の空きポートに一時HTTPサーバーを立て、`test/fixtures/selftest.html` を配る。そのタブを 既定の裏タブとして `open` で開き、下の項目を順に試し、最後に `close` でタブを閉じてサーバーを止める。項目ごとに ok / NG と理由を出し、`selftestResult` を拡張へ送る。全部通れば終了コード0、1つでも落ちれば1。
  - 項目: `read` `elements` `scroll` `click`（表示が変わる）`click-guard`（フォーム送信ボタンが `NEEDS_CONFIRMATION` で拒否され、サーバーにPOSTが届いていない）`input-guard`（入力欄クリックが `INPUT_BLOCKED`）`click-real` `hover`（ホバーで出る要素が出る）`key`（Escape をページが受け取る）`key-guard`（form 内で Enter が拒否される）`type`（`--user-instructed` で値が入る）`type-real` `eval` `console` `network` `nav`（reload 後に読める）
  - テストページは操作の結果を `document.body.dataset` や本文に書き、selftest は `read` / `eval` でそれを確かめる。フォームの送信先は一時サーバー自身で、POSTを受けたら記録する。

## v3 追加（2026-11-11）

- 新規の `open` は、最後にフォーカスのあった通常ウィンドウ（`windows.getLastFocused({windowTypes:["normal"]})`）に非アクティブなタブを作る。`front: true` / CLI `--front` だけが前面化する。`--background` は受け付けて無視する。`--tab` による既存タブの移動は従来どおり。
- `open` は新規作成前に、そのプロファイルの全通常ウィンドウから同じURLのタブを探して再利用する。比較時はhashを除去し、ルート以外のpathname末尾の `/` を除去し、ホストを小文字化する。クエリ・スキーム・ホストはそのほか変更せず、パースできないURLは文字列の完全一致とする。Bridgeが作成したタブは現在URLに加えて作成時の要求URLでも照合し、その記録は所有権管理と同じ寿命で保持する。候補はBridgeが作成したタブを優先し、同順位なら `lastAccessed` が大きいものを選ぶ。
- 再利用時はリロード、グループ移動、前面化を行わず、`--front` のときだけ前面化する。`--new` は再利用せず必ず新規作成する。`--tab` は再利用判定の対象外とする。結果の `reused` は再利用時にtrue、それ以外はfalse。ユーザーのタブを再利用しても所有権は移らず、`close` の所有権チェックは変わらない。
- 新規タブはタイトル `Bridge`、色 `orange` のグループへ入れる。ウィンドウごとに既存の同名グループを再利用し、消えていれば作る。作成・検索・グループ化を直列化し、同時 open によるグループ重複を防ぐ。グループ化に失敗した場合は今回作ったタブだけを閉じてエラーにする。`close` の所有権チェックは維持する。
- 実入力の前に `Page.setWebLifecycleState({state:"active"})` と `Emulation.setFocusEmulationEnabled({enabled:true})` を送る。`ensureFront` は呼ばない。一時接続は finally で解除し、debugStart / emulate による継続接続では操作後にフォーカスエミュレーションを無効化する。
- executePage の `TAB_NOT_RESPONDING` 時は、CDPで active にして注入を1回やり直す。CDP接続・復旧が失敗した場合（`DEBUGGER_FAILED` を含む）、または再試行もタイムアウトした場合だけ従来の ensureFront に落とす。CDP操作の内部では既存の接続を使い、接続キューへ再入しない。タイムアウト済み注入の `abandoned` による二重実行防止は維持する。
- screenshot は前面化しない。撮影経路・フォールバックは「DevTools相当の機能」を参照。裏で撮れなければ `TAB_NOT_ACTIVE`（detail に原因）を返す。
- click は `ref` または有限数値の `x, y` を排他的に受け取る。CLI は `cb click -b <sel> -t <id> --xy X,Y`。座標はビューポート座標で、real 指定によらず実入力になる。elementFromPoint の要素と、イベントが伝播する祖先に既存の guardClick を適用する。要素がなければ NEEDS_CONFIRMATION。入力・送信の許可フラグは従来どおり。
- tabs の要素に `groupId` を追加する。selftest に `group`、`screenshot-bg`（PNGシグネチャ）、`click-xy`（isTrustedなクリック）、`no-focus-steal` を追加する。開始時に各ウィンドウのアクティブタブを記録し、各項目後と最後に一致を確認する。通常の操作結果は read で取得し、デバッガに依存しない項目を独立に判定する。

### 実機で確認した事実

2026-11-11、Google Chrome 157.0.8103.38、127.0.0.1 の selftest ページで確認。

- user@example.com のプロファイル: 実クリック、座標クリック、hover、Escapeキー、type --real のすべてが前面化なしで届いた。裏タブPNG撮影と全項目後の前面タブ維持も成功。
- 前面化しないと届かなかった操作は、今回試した範囲ではなかった。したがって操作種別ごとの前面化フォールバックは追加していない。CDPの成功応答だけでは任意サイトの処理完了を保証できないため、自動再送はしない。
- work のプロファイル: 今回の selftest ではデバッガ接続にも成功し、全20項目が成功した。別の拡張機能が差し込むフレームによる DEBUGGER_FAILED は今回再現しなかった。
- 自然発生の休止・凍結タブは今回の実機試験では再現していない。CDP復旧成功、接続失敗後の前面化、復旧後もタイムアウトする場合の前面化、abandoned、接続解除は node:test の模擬APIで検証する。ユーザーの既存タブを使った試験はしていない。

CDPメソッドの定義: [Emulation](https://chromedevtools.github.io/devtools-protocol/tot/Emulation/)、[Page](https://chromedevtools.github.io/devtools-protocol/tot/Page/)。


## DevTools相当の機能（2026-11-13）

追加するコマンドも既存の要求・応答エンベロープを使う。hostは透過転送するだけで、新しい依存パッケージや権限は追加しない。inspect / style / perf / emulate は読み取り・表示系として扱い、click / key / type の送信確認・入力ブロックを変更しない。

### CLI

```
cb emulate -b <sel> -t <id> [--preset sp|tablet|pc] [--size WxH] [--dpr N] [--mobile] [--touch] [--color-scheme light|dark] [--reduced-motion] [--json]
cb emulate -b <sel> -t <id> --reset [--json]
cb screenshot -b <sel> -t <id> --out <path.png> [--full]
cb inspect -b <sel> -t <id> (--selector <css> | --ref N) [--props a,b,c] [--rules] [--json]
cb style add -b <sel> -t <id> --css '<css>' [--json]
cb style clear -b <sel> -t <id> [--id <id>] [--json]
cb network -b <sel> -t <id> --detail <requestId> [--max-chars N] [--json]
cb nav -b <sel> -t <id> --reload --no-cache
cb perf -b <sel> -t <id> [--json]
```

- 新コマンドの結果は既定でJSONをstdoutに出す。`--json` 指定時は拡張のエラーもJSONでstderrに出す。screenshotは従来どおりPNGを書き出して出力先を表示する。
- `cb --help` / `cb help` はコマンド一覧、`cb <command> --help` はその使い方を表示し、ブラウザへの接続なしで終了コード0。引数なし・不明なコマンドでは一覧を表示して終了コード2。
- `--size` は正の整数 `WxH`（各辺10000000以下）、`--dpr` は有限の正数。presetと個別指定を併用でき、個別指定を優先する。設定指定なしのemulate、および `--reset` と設定の併用は `BAD_ARGS`（CLIでは終了コード2）。
- `--selector` と `--ref` はどちらか一方。`--props` は空でないプロパティ名のカンマ区切り。`style add` は `--css` 必須、`style clear` の `--id` 省略は全件削除。
- `network --detail` は `--pattern` / `--clear` と併用できない。`--max-chars` はdetail指定時だけ使える0以上の整数で、0なら本文を出さず長さを返す。`--no-cache` は `--reload` 専用。

### emulateと接続の寿命

要求は `{"cmd":"emulate","args":{"tabId":123,"preset":"sp"}}`。argsには `preset?`, `width?`, `height?`, `dpr?`, `mobile?`, `touch?`, `colorScheme?`, `reducedMotion?`, `reset?` を持つ。CLIの `--size` はwidth/height、`--color-scheme` はcolorScheme、`--reduced-motion` はreducedMotionに対応する。

| preset | width × height | dpr | mobile | touch |
|---|---|---|---|---|
| sp | 390 × 844 | 3 | true | true |
| tablet | 820 × 1180 | 2 | true | true |
| pc | 1440 × 900 | 1 | false | false |

- 設定はタブ単位で保持する。再指定では既存設定に指定した項目を重ね、presetは寸法・dpr・mobile・touchをまとめて上書きする。色・動きの指定だけでも継続接続する。
- `Emulation.setDeviceMetricsOverride`、`Emulation.setTouchEmulationEnabled`、`Emulation.setEmulatedMedia` を使う。colorSchemeは `prefers-color-scheme`、reducedMotionは `prefers-reduced-motion: reduce` に対応する。
- 結果は `{emulating:true, settings:{width?,height?,dpr,mobile,touch,colorScheme?,reducedMotion?}, innerWidth,innerHeight}`。innerWidth/innerHeightはページ内の実測値であり、viewportメタタグ等によって指定寸法と異なることがある。ウィンドウのサイズやアクティブタブは変更しない。
- `reset:true` は `Emulation.clearDeviceMetricsOverride`、touch無効、media/features空を送る。結果は `{emulating:false, innerWidth,innerHeight}`。他に継続用途がなければ切断する。
- 接続・操作・解除は既存のタブ単位キューで直列化する。debugとemulateは単一のchrome.debugger接続を共有する。`debugStop` は記録を終了してもemulate中なら切断せず、`emulate --reset` もdebug中なら切断しない。一時接続の操作は両方の継続状態を尊重し、接続を二重に取得しない。
- 設定の更新・resetに失敗した場合は直前のエミュレーション設定への復元を試み、初回失敗では設定解除と接続解放を試みる。debugの共有接続は維持する。
- 継続接続中はChromeのデバッガ接続バナーが残る。タブを閉じる、ユーザーがバナーから切断する、拡張を再読み込みすると、接続・emulate設定・デバッグ記録を破棄する。切断後に自動でエミュレーションを復元しない。

### screenshot / nav

- `screenshot` のargsに `full?:boolean` を追加し、resultは従来どおり `{dataUrl:"data:image/png;base64,..."}`。
- 通常の前面タブは `tabs.captureVisibleTab`。その失敗時（image readback failed等）は自動的に `Page.captureScreenshot` に切り替える。裏タブ・emulate中・full指定時は最初からCDPを使う。
- fullは `Page.getLayoutMetrics` のコンテンツ領域（CSS座標の `cssContentSize`、未対応時は `contentSize`）をclipにして、`captureBeyondViewport:true` でページ全体を撮る。タブ・ウィンドウは前面化せず、サイズも変更しない。
- `nav` の `noCache:true` は `Page.reload({ignoreCache:true})` を送る。通常reload/back/forwardは従来の経路を保つ。

### network detailとredaction

一覧にも `requestId` を含める。リダイレクトで同じrequestIdが複数行に現れた場合、detailは最新の遷移先を返す。`{"cmd":"network","args":{"tabId":123,"detail":"123.4","maxChars":20000}}` はdebug start中に記録した要求を返す。debug未開始は `NOT_DEBUGGING`、記録にないrequestIdは `NO_SUCH_REQUEST`。

結果は `{requestId,method,url,status,type,at,failed,requestHeaders,responseHeaders,mimeType,body,truncated,totalChars?,bodyUnavailable?}`。ヘッダーは記録時に保持し、一覧には含めない。本文はdetail時に `Network.getResponseBody` で取得し、既定20000字まで返す。bodyは文字列またはnull、truncatedは打ち切り有無、totalCharsは取得できた本文全体の長さ。

- 対象MIMEは `text/*`、JSON、XML、JavaScript、form、GraphQLと `+json` / `+xml`。非テキストは `body:null, bodyUnavailable:"non-text"`。本文取得に失敗した場合もヘッダー等は返し、`bodyUnavailable:"unavailable"` とする。
- ヘッダー名は大文字小文字を無視する。Authorization、Proxy-Authorization、Cookie、Set-Cookieの完全一致、`X-` で始まりTokenを含む名前、`api-key` / `api_key` / `apikey` を含む名前の値を `[redacted]` に置換する。
- URLのクエリ名に `token` / `key` / `secret` / `code` / `password` を含む場合（大文字小文字を無視、URLデコード後に判定）、値を `[redacted]` にする。URLのユーザー名・パスワードも伏せる。非秘密ヘッダーの値に含まれるhttp(s) URLにも同じクエリの処理を適用する。Location / Content-Location / Referer / Referrer は相対URLも対象とし、percent encodedのクエリ名もデコードして判定する。相対URLのパス・通常のクエリ・fragmentは維持する。
- 一覧・詳細のURLと保持するヘッダーに適用する。requestId、ステータス、MIMEは維持する。本文そのものは任意のテキストであり、秘密情報を推測して置換する処理は行わない。
- 記録は従来どおり最新1000件。clear・debug stop・切断・タブ削除で捨てる。Chrome側で既に破棄された本文は取り戻せない。


### inspect

要求は `{"cmd":"inspect","args":{"tabId":123,"selector":".card","props":["display","color"],"rules":true}}`。selectorの代わりに `ref` を指定でき、elementsが返したrefをそのまま使う。対象は最初の一致要素で、件数も返す。

結果は `{count,element,rect,box,computed,url,rules?}`。

- elementは `{tag,id,classes,ref?}`、rectはgetBoundingClientRectの `{x,y,top,right,bottom,left,width,height}`（CSS px）。boxは `{margin,padding,border}` でそれぞれ `{top,right,bottom,left}` のcomputed値。borderは各辺のborder-width。
- computedはCSSプロパティ名から値への辞書。props省略時はdisplay、position、width、height、margin、padding、font-size、color、background-color、transform、z-index、opacity、visibility。props指定時は指定分だけ返す。
- selectorに一致しない場合は `{count:0,element:null}`（rules指定なら `rules:[]` も付く）。無効なCSSセレクタは `BAD_ARGS`、期限切れrefは `STALE_REF`。
- rulesは `CSS.getMatchedStylesForNode` で取得する。各ルールは `{selector,origin,sourceURL,line,inherited,declarations}`。inheritedは0が対象自身、1以上が祖先の深さ。inline styleとpresentational attributesも含める。lineは1始まり、不明ならnull。
- 宣言は `{name,value,important,disabled,parsedOk,line,overridden,inactive?,overriddenProperties?}`。overriddenはtrueが全項目で上書き済み、falseが有効な項目あり、nullが判定不能。shorthandが一部だけ上書きされた場合はoverriddenPropertiesにそのlonghand名を返す。無効・無効化された宣言や不成立の条件はinactiveで区別する。
- 判定にはimportance、origin、inline、specificity、CDPのcascade順、longhand展開を使う。layer / scope / container条件はCDPの順序に従い、importantではlayer順を反転しinlineを優先する。祖先の継承適用、starting-style、revert / revert-layer、animation / transition、競合するinjected origin（author / userの判別不能）など確定できない場合はnullを返し、computed値との単純比較で断定しない。
- 対象の参照はisolated worldからCDPのDOMノードへ解決し、DOMに識別用属性を追加しない。DOM/CSSは検査の間だけ有効にし、成功・失敗のどちらでも解除する。debug中に有効なRuntimeは維持する。

### style

要求は `{"cmd":"style","args":{"tabId":123,"action":"add","css":"body { color: red; }"}}`。`<style data-chrome-bridge="UUID">` をページのhead（なければdocumentElement）に差し込み、`{id,added:true}` を返す。

clearの要求は `{"cmd":"style","args":{"tabId":123,"action":"clear","id":"UUID"}}`。id省略なら `style[data-chrome-bridge]` をすべて外し、`{removed,ids}` を返す。該当IDがなければremovedは0。既存ページのstyle要素は変更しない。

変更はそのページだけに留まり、リロードで消える。サーバーのファイルや保存APIは変更しない。CSSにurl()や@importがあれば通常のブラウザのCSS処理による読み込みは起こりうる。

### perf

要求は `{"cmd":"perf","args":{"tabId":123}}`。結果は `{metrics,lcp,cls,fcp,ttfb,resourceCount,transferSize}`。

- metricsは `Performance.getMetrics` からTimestamp、Documents、Frames、JSHeapUsedSize、JSHeapTotalSize、Nodes、LayoutCount、RecalcStyleCount、LayoutDuration、RecalcStyleDuration、ScriptDuration、TaskDuration、TaskOtherDuration、ThreadTime、ProcessTimeのうち取得できた項目を返す。ヒープはbyte、duration類はCDPの秒、count類は件数。Performanceドメインは取得中だけ有効にする。
- ページ内のPerformanceObserverをbufferedで一時登録し、LCP、layout-shift、paintを収集して解除する。lcpは `{value,element}`、elementは `{tag,id,classes,text}`（説明文は120字まで）、要素不明時はnull。lcp.value、fcp、ttfbの単位はmsで、Navigation Timing基準。
- clsはrecent inputによるshiftを除外し、1秒未満の間隔・最大5秒のセッションウィンドウで合計した最大値。観測対象が未対応ならnull、対応してshiftなしなら0。
- fcpはfirst-contentful-paint、ttfbはnavigationのresponseStart - startTime。未観測の値はnull。LCPは取得時点の最新値で、読み込み中の最終値を保証しない。
- resourceCountとtransferSizeはResource Timingに残るリソースの件数とtransferSizeの合計（byte）。navigationは含まない。バッファ上限やcross-originの公開制限により、ページの全通信量と一致するとは限らない。

## DevTools全パネル対応（2026-12-03）

既存のエンベロープ・タブ単位キュー・debug/emulateの共有接続を使う。依存パッケージ・manifest権限は増やさない。以下は最上位フレームを対象とする。新しい状態変更は拡張側で `userInstructed === true` を必須にし、省略/falseなら副作用の前に `INPUT_BLOCKED`。読み取りと診断記録の取得は確認不要。既存のstyle/eval等の扱いは変えない。

### CLIと要求

全コマンドで `-b <sel> -t <id> [--json]` が使える。各 `--help` は接続なしで成功する。成功0、拡張エラー1、CLI引数誤り2を維持する。ハイフンの引数はcamelCaseに対応する。

```
cb cookies [list] [--url URL | --all] [--reveal]
cb cookies set --name NAME --value VALUE [--url URL] [--domain DOMAIN] [--path PATH] [--secure] [--http-only] [--same-site Strict|Lax|None] [--expires SECONDS] --user-instructed
cb cookies delete --name NAME [--url URL] [--domain DOMAIN] [--path PATH] --user-instructed
cb cookies clear --user-instructed
cb storage (local|session) [list | get --key KEY | set --key KEY --value VALUE | delete --key KEY | clear] [--reveal] [--user-instructed]
cb indexeddb [list | schema --database DB | records --database DB --store STORE [--index INDEX] [--skip N] [--limit N] | clear --database DB --store STORE | delete --database DB] [--reveal] [--user-instructed]
cb cache [list | entries --cache-id ID [--skip N] [--limit N] | body --cache-id ID --url URL [--max-chars N] | delete --cache-id ID | delete-entry --cache-id ID --url URL] [--reveal] [--user-instructed]
cb service-worker [list | unregister --scope URL | update --scope URL] [--user-instructed]
cb storage-usage
cb storage-clear [--types TYPES] --user-instructed
cb sources [list | get (--script-id ID | --url URL)] [--max-chars N]
cb stylesheets [list | get (--style-sheet-id ID | --url URL)] [--max-chars N]
cb security
cb dom (--selector CSS | --ref N) [--depth N | --max-chars N]
cb listeners (--selector CSS | --ref N)
cb accessibility (--selector CSS | --ref N)
cb trace --seconds N --out PATH.json
cb network [既存の引数] [--reveal]
```

拡張cmdは順に `cookies`, `storage`, `indexeddb`, `cache`, `serviceWorker`, `storageUsage`, `storageClear`, `sources`, `stylesheets`, `security`, `dom`, `listeners`, `accessibility`, `trace`。サブコマンドは `action`（省略はlist）。storageの種類は `area:local|session`。すべてtabId必須。storageClearの `types` はCDP StorageTypeのカンマ区切り、既定all。範囲は対象タブの現在のオリジン。cookies clearだけは対象ブラウザコンテキストの全Cookieを消す。

### 値の伏せ方と上限

- Cookieは既定でvalueを `{length:N}` に置換し、name/domain/path/expires/httpOnly/secure/sameSite/size等の属性を維持する。`reveal:true` は元のvalueを返す。
- Storage/IndexedDB/Cacheは通常値を返す。名前にtoken/secret/password/passwd/auth/session/jwt/credential/api-key（api_key/apikeyも）を含む項目、またはeyJで始まる3区間のbase64url値は `{length:N}` に伏せる。JSONオブジェクト・配列は再帰的に判定する。Cookie含め判定を1つの関数に集約し、networkの既存ヘッダー/クエリ判定もその関数のモードで扱う。
- networkはURL/ヘッダーの生データをメモリに保持し、返却時に既存規則で伏せる。`reveal:true` で一覧/detailの伏せを解除する。既定の本文非redactionと1000件上限を維持し、clear/stop/detachで生データも破棄する。
- テキスト取得は既定maxChars=20000、0以上の整数、実効上限100000字。`totalChars` と `truncated` を返す。大きい一覧は最大1000件、`total` と `truncated`。records/entriesのskipは既定0、limitは既定20・最大100。取得範囲と続きの有無を返す。単一値・ネストも応答サイズを制限し、切り詰めを明示する。

### Application

- cookies listは `Network.getCookies`（url省略なら現在URL）、allは `Network.getAllCookies`、set/deleteはNetworkドメイン、clearは `Storage.clearCookies`。対象タブのコンテキストを使い、シークレットから通常コンテキストへフォールバックしない。結果は `{cookies,total,truncated}`、変更は `{set:true}` / `{deleted:true}` / `{cleared:true}`。
- storageはCDP DOMStorage。最上位フレームのstorageKeyを `Storage.getStorageKeyForFrame` から解決し、対応するstorageIdを使う。結果は `{entries:[{key,value}],total,truncated}` またはgetの `{key,value,found}`。
- indexeddbはIndexedDBの名前/schema/data取得、clearObjectStore/deleteDatabase。storageKeyを優先し、CDP RemoteObjectのレコード値を値として取り出す。結果は `{databases,total,truncated}` / `{database}` / `{entries,skip,limit,hasMore,truncated}`。
- cacheはCacheStorageの名前/entries/cachedResponse/deleteCache/deleteEntry。結果は `{caches,total,truncated}` / `{entries,total,skip,limit,truncated}` / `{body,totalChars,truncated,bodyUnavailable?}`。bodyはnetworkと同じテキストMIME判定、バイナリはnull。
- serviceWorkerはServiceWorkerドメインのイベントから登録・versionを収集し、対象オリジンのscopeに限定する。結果は `{registrations:[{registrationId,scope,scriptURL,status,runningStatus}],total,truncated}`。unregister/updateも対象オリジンの登録scopeだけを許可する。
- storageUsageは `{origin,usage,quota,usageBreakdown}`。storageClearは `{origin,types,cleared:true}`。

### Sources / Security / Elements / Console

- sourcesはDebugger.scriptParsed、stylesheetsはCSS.styleSheetAddedをenable前から収集。一覧は `{scripts:[{scriptId,url,length}],total,truncated}` / `{stylesheets:[{styleSheetId,url,length}],total,truncated}`。chrome-extension://と拡張isolated worldを除外する。getは `{scriptId|styleSheetId,url,source,totalChars,truncated}`。URLが複数に一致したらBAD_ARGS。IDは現在のdocumentでのみ有効、見つからなければ `NO_SUCH_RESOURCE`。
- securityはSecurity.visibleSecurityStateChanged等のCDP情報。`{securityState,protocol,keyExchange,cipher,certificate:{subject,issuer,validFrom,validTo,san}}`。得られない情報はnull。HTTPSという理由だけで証明書の検証成功を断定しない。
- dom/listeners/accessibilityはinspect同様にselector/refをisolated worldの対象から解決し、DOMに属性を足さない。対象なしは `{count:0,element:null}`、期限切れrefはSTALE_REF。domは `{count,element,outerHTML,totalChars,truncated}`、depth指定時は `{count,element,tree,total,truncated}`。depthは0〜10、最大1000ノード。listenersは `{count,element,listeners,total,truncated}`、type/useCapture/passive/once/scriptId/lineNumber/columnNumber等を返す。accessibilityは `{count,element,nodes,total,truncated}`、role/name/value/properties（状態）を返す。DOM書き換えは追加しない。
- consoleのRuntime.exceptionThrown/Log.entryAddedは実装済み。今回selftestで未捕捉例外とブラウザログの取得を回帰確認する。

### Performanceと大容量転送

- traceのsecondsは必須、有限の0より大きい数で最大10秒。TracingでJSONを収集する。タブキュー内で共有接続を使い、finallyでイベントリスナーと使ったドメインを解放する。Runtimeがdebugで有効ならdisableしない。
- 大容量の本文を単一Native Messaging応答に載せない。traceの結果は `{transferId,totalChars}`。内部cmd `exportRead {tabId,transferId,offset}` は最大65536字の `{chunk,nextOffset,done}`、`exportRelease {tabId,transferId}` は `{released:true}`。IDは生成元タブに拘束し、読出しは切断後も可能。5分で期限切れ、タブ終了・拡張reloadでも破棄。最大128MiB相当の文字数まで保持し、超えたら `RESOURCE_LIMIT` として不完全ファイルを成功扱いしない。
- CLIのoutは必須。本文を逐次ファイルへ書き、成功時stdoutには `{path,size}` のみ。失敗時は今回作成した一時ファイルを掃除し、既存の出力ファイルは成功まで置き換えない。完了/失敗のいずれもexportReleaseする。
- hostの通常30秒timeoutは維持し、traceのみ120秒（明示のテスト用timeout設定は尊重）。拡張側も終了待ちを有限にし、失敗/切断/時間切れで解放する。追加エラーは `NO_SUCH_RESOURCE` / `RESOURCE_LIMIT`、不正引数BAD_ARGS、CDP失敗DEBUGGER_FAILED、待機期限TIMEOUT。

### テストと実機で確認した事実

node --testで引数・ガード・redaction/reveal・接続共有/失敗時解放・イベント収集・大容量分割・CLI help/終了コードを確認する。selftestはtest/fixturesと一時HTTPサーバーでCookie（HttpOnlyはSet-Cookie）、Storage/IndexedDB/Cache/SW、Sources、Security、DOM/AX/listeners、console例外/ログ、traceを実測し、後片付けする。Cookie全消去は通常プロファイルで実行せず、単体テストまたは専用の隔離コンテキストで検証する。接続全ブラウザでreload後に実行する。

実機の確認結果・制約は検証後ここに追記する。

#### 実機のドメイン制限と代替経路（2026-12-03）

Chrome 158.0.8127.89 の chrome.debugger 接続で `IndexedDB.enable`、`Security.enable` が `-32601 ... wasn't found` を返すことを確認。公式の[利用可能ドメイン](https://developer.chrome.com/docs/extensions/reference/api/debugger#restricted-domains)にもIndexedDB・Security・ServiceWorkerは含まれない。権限を増やしても利用可能にはならない。

- IndexedDBドメインが使えない環境では、CDPで作った最上位フレームのisolated worldから標準IndexedDB APIを呼ぶ。DB一覧はdatabases()、schemaは既存DBを開いて抽出、recordsはcursorでskip/limit、clear/deleteは前述のガード必須。同名DBがなければ新規作成せずNO_SUCH_RESOURCE、blockedは有限待機でエラー。JSONで表せない値はその制約を明示する。
- ServiceWorkerドメインが使えなければ、同じisolated worldのnavigator.serviceWorker.getRegistrations()/update()/unregister()を用いる。scopeとscriptURLとstateを返し、CDPでしか分からないrunningStatusはnull。変更ガード・オリジン制限は同一。
- Securityドメインが使えなければ、既存debug中に記録した現在documentのNetwork.responseReceived.securityDetailsがあれば使う。取得のためのリロードやfetchはしない。HTTPはinsecure、HTTPSで検証結果を取れなければsecurityStateはnull、取れない各証明書/暗号項目もnull、unavailableで理由を返す。
- HeapProfilerはchrome.debuggerで利用できないため、heapコマンドは提供しない。

IndexedDBの標準deleteDatabase()は、他の接続によるblocked後に取り消すAPIがない。待機期限を超えた場合はTIMEOUTのdetail.pendingMayComplete=trueで通知し、その後に接続が閉じると、明示的に許可された削除が完了し得る。通常読み取りはDB不存在のonupgradeneededをabortし、新しいDBを作らない。

追加実測: `DOMStorage.enable` も同じChromeで `-32601 ... wasn't found`。localStorage/sessionStorageはその場合CDP isolated world内の標準Storage APIへ切り替える。対象は最上位フレーム、既存のguard/redaction/上限は共通とする。`DOMDebugger.getEventListeners` はisolated worldのobjectIdではページ本体のリスナーが見えず、DOM.resolveNodeでmain worldのobjectIdに変換すると取得できた。

#### 最終検証（2026-12-03）

- `node --test`: **103/103成功**（skipなし）。`git diff --check` 成功。依存パッケージ・manifest権限の変更なし。
- 接続中の全ブラウザは **Google Chrome 158.0.8127.89の1プロファイル**。`cb reload` 後の `cb selftest` は通常・シークレットの両コンテキストで **40/40成功、終了コード0**。テスト中のタブ一覧で各コンテキストを確認した。
- 通常コンテキストのHttpOnly Cookieは一時サーバーのSet-Cookieで作成し、属性と既定redaction/revealを確認。全変更ガード、local/sessionStorage全操作、IndexedDB schema/index/ページング/clear/delete、Cache本文/削除、SW update/unregister、使用量と種類指定clearを確認した。
- Sources/CSSの一覧・IDとURLによるソース取得、DOMのref/selector/深さ、main worldのイベントリスナー、AX、例外とブラウザログ、network reveal、debug/emulate共有、trace JSONの保存・再読込も成功。最後に自分で作ったタブを閉じ、debug接続と一時サーバーを解放した。
- CacheStorage.requestEntriesのpathFilterはpathname部分一致として扱う。完全URLでは本文のエントリ検索に失敗し、pathnameにすると取得できた。
- HTTPSの追加確認では、記録前のSecurity情報がすべてnullになる場合があった。自分で開いたexample.comタブでdebug start後に明示的にリロードするとsecure/TLS 1.3/AES_128_GCMとsubject/issuer/validity/SANを取得できた。securityコマンド自身はリロードしない。TLS 1.3の空keyExchangeはkeyExchangeGroupを使い、両方なければnull。
- 本人がシークレット実行を有効化し、incognitoAllowed:trueを確認。自分で作成したシークレット窓で全40項目とCookie分離13項目が成功。同一オリジン・同名HttpOnly Cookieに異なるテスト値を設定し、URL指定/all、既定伏せ/reveal、set/deleteの相互非干渉を確認した。通常プロファイルの既存Cookieは消さず、テストCookieだけ削除。作成した窓・タブ・一時HTTPサーバーも終了した。
- IndexedDBのJSON以外の構造化複製値（Blob/Map等）は型・サイズ等の要約となり、`serializationLimited:true`。Service Workerの代替APIではregistrationId/runningStatusはnull。SW update/unregisterも取消APIがなく、TIMEOUTでpendingMayComplete=trueなら処理が後から完了し得る。

変更ファイルと検証ログは [検証記録](devtools-verification-2026-12-03.md) を参照。

## 拡張機能の管理（2026-12-10）

他の拡張機能を、拡張の中から届く範囲で管理する。manifestのpermissionsに `management` を足す（unpackedなので再承認は起きない）。削除、インストール、他の拡張の画面の読み取りとクリックは、Chromeが拡張からの操作を拒否するため、ここには含めない。それらはOS側の操作として別の節で定める。

### CLIと要求

```
cb extensions [list] [-b <sel>] [--json]
cb extensions get -b <sel> --id ID [--json]
cb extensions enable -b <sel> --id ID --user-instructed
cb extensions disable -b <sel> --id ID --user-instructed
cb extensions open -b <sel> --id ID (--details | --options | --path PATH) [--front]
```

拡張cmdは `extensions`。argsは `action`（省略はlist）、`id`、`userInstructed`、`page`（`details` / `options` / `path`）、`path`、`front`。tabIdは取らない。結果は既定でJSONをstdoutに出す。`--help` は接続なしで成功する。終了コードは既存どおり。

| action | result |
|---|---|
| `list` | `{extensions:[{id,name,version,type,enabled,installType,mayDisable,disabledReason,optionsUrl,isSelf}],total}`。`management.getAll` の全件（アプリ・テーマも `type` で区別して含める）。nameの昇順 |
| `get` | listの1件に `description`,`homepageUrl`,`permissions`,`hostPermissions` を足したもの |
| `enable` / `disable` | `{id,enabled}`（変更後の状態） |
| `open` | `{tabId,url,title}` |

- `disabledReason` は無効でないときnull。`isSelf` はchrome-bridge自身ならtrue。
- `enable` / `disable` は `userInstructed === true` が必須。なければ副作用の前に `INPUT_BLOCKED`。
- 自分自身への `enable` / `disable` は `BAD_ARGS`（無効化するとブリッジが切れて戻せない）。
- `mayDisable` がfalse（ポリシー導入など）の拡張への `disable` は、呼ぶ前に `EXTENSION_LOCKED`。
- 存在しないidは `NO_SUCH_EXTENSION`。idは32文字のa〜pでなければ `BAD_ARGS`。
- `management.setEnabled` が失敗したら `EXTENSION_LOCKED` とし、`detail.cause` にChromeのエラー文を入れる。権限増加で無効化された拡張の有効化はユーザージェスチャーが要るため、ここに落ちる。
- `open` の遷移先は、`details` が `chrome://extensions/?id=<ID>`、`options` がその拡張の `optionsUrl`（空なら `NO_SUCH_RESOURCE`）、`path` が `chrome-extension://<ID>/<PATH>`。PATHは先頭の `/` を除き、`..` を含むもの・スキームやホストを含むものは `BAD_ARGS`。
- `open` で作るタブは既存の `open` と同じ扱いにする。Bridgeグループへ入れ、所有権を持ち、`close` で閉じられる。既定は非アクティブで、`front` のときだけ前面化する。同じURLのタブの再利用はしない。読み込み完了か15秒まで待つ。
- 開いたタブは他の拡張のページか `chrome://` なので、`read` / `click` などは `CANNOT_ACCESS_PAGE` になる。これは仕様どおり。
- ストアのページは既存の `cb open https://chromewebstore.google.com/detail/<ID>` で開ける。専用の指定は足さない。

追加エラーcode: `NO_SUCH_EXTENSION` `EXTENSION_LOCKED`

### テスト

- node --test: 引数の検証、ガード（userInstructedなし、自分自身、mayDisable false、不正なid・path）、list / get の整形、setEnabled失敗時のcode、openの遷移先と所有権、CLIのhelpと終了コード。
- selftest: `extensions-list`（自分自身が `isSelf:true` で含まれる）、`extensions-guard`（`disable` がフラグなしで `INPUT_BLOCKED`）、`extensions-open`（自分自身の `--path popup.html` が開けて閉じられる）。selftestは他の拡張を有効化・無効化しない。

詳しい確認結果と未確認の事項は [検証記録](verification-2026-12-10.md) を参照。


## OS側の操作（2026-12-10）

拡張から触れない画面（`chrome://extensions`、Chromeウェブストア、他の拡張のページ、「拡張機能を追加」や削除確認などのネイティブダイアログ、フォルダ選択）を、OSのアクセシビリティAPIで読んで押す。削除・インストール・他の拡張の画面操作は、この節のコマンドを組み合わせて行う。手順はスキルに書く。

### 構成

```
cb ──子プロセス──> OSドライバ ──アクセシビリティAPI──> ブラウザのウィンドウ
```

- OSドライバは `cb` が直接起動する。hostと拡張は経由しない（アクセシビリティの許可は `cb` を呼ぶ端末アプリに付くため）。
- ドライバはOSごとに1ファイル。macOSは `os/mac.js`（`osascript -l JavaScript` で動かすJXA。ObjCブリッジでAXのC APIを直接呼ぶ。System Eventsは遅く、ページ部分を読めないので使わない）。Windowsは `os/win.ps1`（「WindowsのOSドライバ」で定める）。OS標準のものだけを使い、ビルド成果物は持たない。
- ドライバの入出力は、標準入力のJSON 1つと標準出力のJSON 1つ。形は下の「ドライバの境界」。`cb` はOSを見てドライバを選ぶだけで、OSごとの分岐を他に持たない。
- 操作できる相手は、`-b` で選んだブラウザのプロセスが持つウィンドウだけ。hostは `hello` の結果に `browserPid`（hostの親プロセスのpid）を足し、`cb` はそれをドライバへ渡す。ドライバは他のpidの要素に触れない。
- マウスカーソルは動かさない。キー入力も送らない。押すのはアクセシビリティのaction（macOSは `AXPress`）、入力は値の設定（`AXValue`）で行う。
- ドライバは、操作のためにウィンドウを前面に出すことをしない。ただし、次の場面ではブラウザのほうが前面に出る。
  - Windowsの `press` / `select` / `set-value` では、Chromeが30〜90ms前面に出ることがある。ドライバが元の前面へ戻す（「WindowsのOSドライバ」）。
  - 確認ダイアログやフォルダ選択を出す操作では、macOSでもWindowsでもChromeが前面に出ることがある。Windowsの `press` が出したものはドライバが戻し、`cb extensions uninstall` が出したものは `cb` が戻す（「拡張機能の削除」）。macOSの `press` が出したものは戻さない。

### 専用ウィンドウ

アクセシビリティの木に出るのは、各ウィンドウでアクティブなタブの中身だけで、裏のタブは出ない。本人のタブを切り替えないため、OS側で操作するページは専用のウィンドウで開く。

- `extensions open` と `open` に `window?: true`（CLI `--window`）を足す。`chrome.windows.create({url, focused:false})` で新しい通常ウィンドウを作り、そのタブを所有する。Bridgeグループには入れない。結果に `windowId` を足す。`close` でそのタブを閉じるとウィンドウも消える。
- `window` と `front` / `tab` / `new` は併用できない（`BAD_ARGS`）。再利用の検索はしない。

### CLI

```
cb ui windows -b <sel> [--json]
cb ui tree -b <sel> --window N [--area all|web|native] [--role ROLE] [--name TEXT] [--id ID] [--max N] [--json]
cb ui press -b <sel> --window N --ref REF --user-approved
cb ui set-value -b <sel> --window N --ref REF --text "..." --user-instructed
cb ui select -b <sel> --window N --ref REF --user-approved
```

- 結果は既定でJSONをstdoutに出す。`--help` は接続なしで成功する。終了コードは既存どおり。
- `windows`: そのブラウザのウィンドウ一覧 `{windows:[{index,title,role,subrole,minimized,focused}],total}`。ダイアログやシートも1件として含める。`index` はこの呼び出しでの並び順で、次の呼び出しでは変わりうる。
- `tree`: `{window:{index,title},elements:[{ref,role,subrole,id,name,value,enabled,focused,actions,area,depth}],total,truncated}`。
  - `area` は、ページの中身（macOSは `AXWebArea` の配下）なら `web`、それ以外は `native`。`--area` の既定は `all`。
  - `name` は title・description・ラベルのうち最初に空でないもの。120字まで。`value` は文字列化して120字まで。パスワード欄（`AXSecureTextField` など）の `value` は出さない。
  - `actions` は実行できるaction名の一覧。`--role` は役割の完全一致、`--name` は名前の部分一致（大文字小文字を無視）で絞る。
  - `--max` は既定300、上限2000。超えたら `truncated:true`。走査の深さは40まで。
  - `ref` は、ウィンドウからの子の番号をつないだ道筋、役割、名前とidから作る4桁の16進の照合値を `:` でつないだ文字列（例 `0.3.1:AXButton:9f2c`）。
  - 照合値には、その要素の名前とidに加え、名前かidを持つ直近の祖先3つ分の名前とidも入れる（`--window` で選んだウィンドウ自身のタイトルを含む）。ダイアログの開閉などで道筋がずれたときに、別の場所の同名の要素を押さないため。
  - 拡張機能の一覧ページ（`chrome://extensions`）では、項目ごとの `removeButton` `detailsButton` `enableToggle` が、祖先を含めても同じ照合値になる（項目を囲む要素が木に出ないため）。このページのこれらは押さない。有効化・無効化・削除は `cb extensions enable / disable / uninstall` を使い、項目ごとの画面が要るときは `extensions open --details` の詳細ページを使う。
  - `id` は、ページの要素ならHTMLのid、ネイティブ部品ならOSが持つ識別子（macOSは `AXDOMIdentifier`、なければ `AXIdentifier`。Windowsは AutomationId）。なければ空文字。`--id` は完全一致で絞る。文言はブラウザの表示言語で変わるので、手順では `id` を優先して探す。
- `press`: `ref` の要素にpress相当のaction（macOSは `AXPress`）を実行し、`{pressed:{ref,role,name}}` を返す。`userApproved === true` が必須で、なければ実行前に `NEEDS_CONFIRMATION`。
  - macOSのChromeは、ページの中の要素に普段 `AXPress` を出さない（実行しても届かない）。対象に `AXPress` がないときだけ、ブラウザのアプリ要素の `AXEnhancedUserInterface` をtrueにし、`AXPress` が出るまで最大5秒待って押し、元の値へ戻す。待つ間に名前が変わったら `STALE_REF`、出なければ `BAD_ARGS`。戻す処理は成功・失敗のどちらでも行う。
- `set-value`: `ref` の要素の値を設定し、`{set:{ref,role,name}}` を返す。`userInstructed === true` が必須で、なければ `INPUT_BLOCKED`。値を設定できない要素は `BAD_ARGS`。
- `select`: `ref` の要素を選択された状態にし、`{selected:{ref,role,name},foregroundChanged}` を返す。`userApproved === true` が必須で、なければ `NEEDS_CONFIRMATION`。macOSは、対象の `AXSelected`、親の `AXSelectedChildren`、親の `AXSelectedRows` の順に、設定できるものを使う。WindowsはSelectionItemPatternのSelect。選択できない要素は `BAD_ARGS`。フォルダ選択のパネルで、サイドバーの行とカラムの行を順に選んで目的のフォルダまで下りるのに使う（macOSのパネルにはパスの入力欄がない）。
- `press` / `set-value` / `select` は、実行の直前に `ref` の道筋をたどり直し、役割か照合値が一致しなければ `STALE_REF`。`--window` の番号が範囲外なら `BAD_ARGS`。

ガードは最低線。OS側の操作はどのボタンでも押せるので、押してよいかの判断は呼び出し側（スキル）が先に行い、本人が明示的に頼んだ操作だけに `--user-approved` を付ける。

### ドライバの境界

```
入力  {"op":"windows"|"tree"|"press"|"setValue"|"select", "pid":123, "window":0, "ref":"0.3.1:AXButton:9f2c", "text":"...", "area":"all", "role":"", "name":"", "id":"", "max":300}
出力  {"ok":true,"result":{...}}  /  {"ok":false,"error":{"code":"...","message":"...","detail":{...}}}
```

- resultは上のCLIの結果と同じ形。ガード（userApproved / userInstructed）は `cb` 側で判定し、ドライバには渡さない。
- 追加エラーcode: `OS_PERMISSION`（アクセシビリティの許可がない。`detail.hint` に付与の手順）、`OS_UNSUPPORTED`（対応するドライバがないOS）、`OS_FAILED`（APIの呼び出しに失敗。`detail.cause`）。
- ドライバは30秒で打ち切り、`TIMEOUT`。`OS_PERMISSION` `OS_FAILED` は failures.jsonl に記録する。

### テスト

- node --test: CLIの引数検証、ガード、ドライバ選択、ドライバ応答の整形とエラーの対応（ドライバは模擬の実行ファイルに差し替える）、`open --window` の引数検証と所有権。
- selftest（macOS）: `ui-windows`（一覧に1件以上）、`ui-tree`（selftestページを `--window` で開き、`--area web` にページのボタンが名前付きで出る）、`ui-guard`（フラグなしの `press` が `NEEDS_CONFIRMATION`、`set-value` が `INPUT_BLOCKED`）、`ui-press`（ページのボタンを押すと表示が変わる。`read` で確かめる）、`ui-set-value`（入力欄に値が入る）、`ui-no-focus-steal`（前後で最前面のアプリとウィンドウが変わらない）。最後に専用ウィンドウを閉じる。アクセシビリティの許可がなければ、これらはskipとして理由を出し、失敗にしない。

詳しい確認結果と未確認の事項は [検証記録](verification-2026-12-10.md) を参照。


## Windows対応（2026-12-10）

macOSと同じコマンドをWindowsでも動かす。メッセージ形式、コマンド、ガード、終了コードは変えない。OSで変わるのは下の表の箇所だけで、分岐は `bin/cb` と `host/host.js` の中の、OSごとの値を返す関数にまとめる。対象のブラウザはGoogle Chromeだけ（WindowsのArcは対象外）。

| 箇所 | macOS | Windows |
|---|---|---|
| ホストの登録 | `NativeMessagingHosts/` にマニフェストを置く | マニフェストを `%USERPROFILE%\.chrome-bridge\com.o2yama.chrome_bridge.json` に置き、レジストリ `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.o2yama.chrome_bridge` の既定値にそのパスを書く（`reg.exe add`） |
| ホストの起動 | `host/run-host.sh` | `host\run-host.bat`（install時に生成。`@echo off` のあと、`process.execPath` の絶対パスで `host\host.js` を起動する。パスは二重引用符で囲む。パスにASCII以外の文字があるときは、起動の行の前に `chcp 65001 >nul` の行を入れる） |
| cb⇄hostの接続 | `~/.chrome-bridge/run/<pid>.sock` | 名前付きパイプ `\\.\pipe\chrome-bridge-<hostのpid>`。hostは目印として空ファイル `~/.chrome-bridge/run/<pid>.pipe` を作り、終了時に消す。`cb` は目印を列挙してパイプ名を作る。つながらない目印は残骸として消す |
| ブラウザのプロセス | hostの親プロセス | hostの親は `cmd.exe` なので、その親（`chrome.exe`）。`browserPid` と `browserApp` はここから取る。取得はPowerShellの `Get-CimInstance Win32_Process` を1回だけ呼ぶ |
| プロファイル表示名 | `~/Library/Application Support/Google/Chrome/Local State` | そのブラウザのプロセスのコマンドラインに `--user-data-dir` があればその中、なければ `%LOCALAPPDATA%\Google\Chrome\User Data` の `Local State` |
| OSドライバ | `os/mac.js`（osascript） | `os/win.ps1`（`powershell.exe -NoProfile -ExecutionPolicy Bypass -File`。「WindowsのOSドライバ」で定める） |

- Windowsの `browserApp` は、ブラウザの実行ファイル名から `.exe` を取ったもの。`chrome` だけはmacOSと同じ `Google Chrome` にする。hostの親が `cmd.exe` でなければ、親そのものをブラウザとみなす。
- Windowsでは、ブラウザのコマンドラインに `--user-data-dir` があるとき、`hello` の結果に `userDataDir` を足す（コマンドラインを読めるのはhostだけなので、`cb` へ渡す）。
- 環境変数 `CHROME_BRIDGE_REGISTRY_KEY` でレジストリのキーを差し替えられる。テストが本物の登録を上書きしないためのもの。
- 改行コードは `.gitattributes` でLFに固定する（`host/run-host.bat` は生成物でCRLF）。
- 実行ディレクトリの権限（700 / 600）はmacOSだけに適用する。Windowsの名前付きパイプは、Node.jsの既定のアクセス権のまま使う（実行ユーザー・SYSTEM・Administrators以外は読み取りだけで、要求を送れない）。
- `selftestRequested` で起動する子プロセス、failures.jsonl、trace の書き出しは、パスの組み立てを `path` モジュールに任せ、OSの分岐を足さない。
- `cb install` の案内文は、OSに合った手順とパスを表示する。
- node --test はmacOSとWindowsの両方で全件成功させる。OSごとの値を返す関数は、OS名を引数に取る形にして、どちらのOSでも両方の値をテストできるようにする。パイプやレジストリに触るテストは、そのOSでだけ実行し、他方ではskipする。

詳しい確認結果と未確認の事項は [検証記録](verification-2026-12-10.md) を参照。


## WindowsのOSドライバ（2026-12-10）

`os/win.ps1` は、PowerShell 5.1 と .NET の `System.Windows.Automation`（UI Automation）、`Add-Type` で宣言する user32 の関数だけで動く。ビルド成果物は持たない。入出力は「ドライバの境界」と同じ。macOSと違う点だけをここに書く。

- ファイルはASCIIだけで書く（PowerShell 5.1はBOMなしのUTF-8を文字化けさせる）。出力の前に `[Console]::OutputEncoding` をUTF-8にする。
- 対話セッションでしか動かない。SSHなどセッション0から呼ぶと、UI Automationの木が空になる。デスクトップ直下の要素が0件なら `OS_PERMISSION` を返し、`detail.hint` に「ログオン中のデスクトップで実行する」と書く。アクセシビリティの許可に当たる設定は要らない。
- 役割はControlTypeの名前（`Button` `Edit` `TabItem` `MenuItem` `Document` `Window` など）。`subrole` はClassName。木はControlビューを、TreeWalkerで1件ずつ読む（`--max` で止められるようにするため）。
- 操作できる相手は、ブラウザのpidと、その直下の子プロセスが持つウィンドウ。フォルダ選択ダイアログは、ブラウザの子プロセス（`--type=utility`）のウィンドウとして出るため。それ以外のpidには触れない。
- `windows` は、デスクトップ直下でブラウザのpidを持つウィンドウ（ControlTypeが `Window` のものだけ。出たり消えたりするIMEの補助ペインを並べると番号がずれる）に加え、その直下の `Window`（ClassNameが `#32770` のダイアログ）を、親の直後に別の1件として並べる。メインウィンドウの `tree` では、そのダイアログを子の番号に数えず、中にも入らない（数えると、ダイアログの開閉で全refがずれる）。
- Chromeが自前で描くダイアログ（拡張機能の追加・削除の確認）は、メインウィンドウの孫として出る（ClassNameが `Chrome_WidgetWin_1` でウィンドウハンドルを持ち、子にControlType `Window` を持つPane）。これも `windows` に、親の直後の別の1件（role `Window`、subrole `RootView`）として並べる。こちらは親の `tree` から除かない（既存のrefをずらさないため）。どのウィンドウの下に出るかは一定でないので、手順ではタイトルで探す。
- `area` は、AutomationIdが `RootWebArea` の `Document` の配下なら `web`。ControlTypeが `Document` というだけでは判定しない（アドレスバーのアイコンもDocumentで返る）。
- `--area web` か `all` で `web` が0件のときは、400ms待って1回だけ走査し直す（最初の走査がChromeのアクセシビリティを有効にする引き金になる）。
- `actions` は、使えるPatternの名前（`Invoke` `Toggle` `ExpandCollapse` `SelectionItem` `Value`）。Patternを持たずウィンドウハンドルを持つWin32のボタンは `Click`、入力欄は `SetText` を出す。
- `press` は、Invoke → Toggle → ExpandCollapse（展開）→ SelectionItem（選択）の順に、あるものを使う。どれもなく `Click` があれば `BM_CLICK` を送る。どれもなければ `BAD_ARGS`。
- `set-value` は、ValuePatternがあれば `SetValue`、なく `SetText` があれば `WM_SETTEXT`。パスワード欄（`IsPassword`）の `value` は出さない。
- マウスカーソルは動かさず、キー入力も送らない。ただし、Invoke・Toggle・展開・タブの選択・ValuePatternの `SetValue` のあと、Chromeが前面に出ることがある。`press` / `select` / `set-value` は実行前の前面ウィンドウを覚え、実行後1秒間見張って、ブラウザかその子プロセスのウィンドウが前面に来たら、すぐ元へ戻す。戻すたびに見張りを0.7秒延ばし、上限は4秒。本人が自分で他のアプリへ切り替えたときは戻さない（`foregroundChanged` はfalse）。ドライバ自身が戻せないときは、同じドライバを別プロセスで起動して戻す。前面に出ている時間は30〜90ms。
  - `press` と `select` の結果に `foregroundChanged`（戻せなかったらtrue）を足す。macOSでは常にfalse。`set-value` の結果には足さない。
  - `press` で開いたダイアログも、前面に残さず元へ戻す。確認ダイアログは承認のボタンがフォーカスを持つことがあり、前面に残すと、本人が打ったEnterやSpaceで、`--user-approved` を通らずに承認されるおそれがある。ダイアログの中のボタンは前面でなくても押せる。
  - 前面を戻さないのは、`actions` が `ExpandCollapse` だけの要素（メニュー。戻すと閉じる）を押したときだけ。このとき `foregroundChanged` はtrueになる。
  - `press` が失敗したときも前面を戻す。
- 最小化したウィンドウは、`press` がページに届いても、表示もアクセシビリティの木も更新されない。
- 再走査しても `web` が0件で、そのウィンドウのTabItemが1つだけなら、`tree` がそのTabItemを選択し直して、もう1回だけ走査する（タブが1つなら選び直しても表示は変わらない）。TabItemが複数あるウィンドウでは行わない。中身のないページでは `tree` のたびにこの選び直しが走り、約2秒かかって、Chromeが一瞬前面に出て戻る。
- selftest: macOSと同じ ui 系の項目を使う。`ui-no-focus-steal` は、Windowsでは `press` の結果の `foregroundChanged` がfalseであることを確かめる。

詳しい確認結果と未確認の事項は [検証記録](verification-2026-12-10.md) を参照。


## 拡張機能の削除（2026-12-10）

`chrome://extensions` の「削除」をアクセシビリティのactionで押したとき、macOSでは確認ダイアログが出たが、Windowsでは出なかった。また一覧ページでは、削除ボタンのidと名前が全拡張で同じになり、押す相手を取り違えるおそれがある。そこで、OSによらず同じ手順になるよう、拡張の中から `management.uninstall` を呼び、必要なユーザー操作はCDPの実入力で作る。Chromeの確認ダイアログは必ず出るので、最後の承認だけをOS側の操作で押す。

```
cb extensions uninstall -b <sel> --id ID --user-instructed
```

- 拡張cmd `extensions` の `action:"uninstall"`。`userInstructed === true` が必須（なければ `INPUT_BLOCKED`）。自分自身は `BAD_ARGS`、存在しないidは `NO_SUCH_EXTENSION`、`mayDisable` がfalseなら `EXTENSION_LOCKED`。判定の順は `enable` / `disable` と同じ。
- 手順: 拡張のページ `uninstall.html?id=<ID>` を専用ウィンドウ（`window:true` と同じ作り。前面に出さない）で開く。そのタブにデバッガを一時接続し、ページのボタンの中心へ `Input.dispatchMouseEvent` を送る。ページはクリックの中で `chrome.management.uninstall(id, {showConfirmDialog:true})` を呼ぶ。
- 結果は `{id,name,tabId,windowId,pending:true}`。確認ダイアログが出た時点で返し、承認は待たない。ページは `management.uninstall` の完了（承認・キャンセル・失敗のどれでも）で自分のウィンドウを閉じる。時間では閉じない（確認ダイアログはウィンドウより長く残り、別のウィンドウへ移るため）。呼び出し側は、出したダイアログを承認かキャンセルで必ず閉じる。
- 確認ダイアログは承認のボタンがフォーカスを持って前面に出ることがある（Windowsで5回中3回。macOSではChromeが最前面のアプリになった）。前面に残すと、本人が打ったEnterやSpaceで、承認の手順を通らずに削除されるおそれがある。そこで `cb` は、要求を送る前にOSドライバで最前面を覚え、結果を受け取ったあと、ブラウザが最前面にいれば元へ戻す。ドライバの op は `foreground`（`action:"get"` は `{token}` を返し、`action:"restore"` は `token` を受けて `{foregroundChanged}` を返す。macOSの token は最前面のアプリのpid、Windowsは前面のウィンドウのハンドル）。Windowsの見張り方は `press` と同じ。macOSは戻さない（確認ダイアログは、ブラウザが最前面でなくなると閉じて、キャンセルになる）。`restore` は1秒見張り、ブラウザが最前面に出たら `foregroundChanged:true` を返すだけにする。呼び出し側は、ブラウザが最前面に残ることを本人に先に伝え、確認ダイアログをすぐ承認かキャンセルで閉じる。結果に `foregroundChanged`（戻せなかったらtrue）を足す。ドライバが使えないとき（`OS_PERMISSION` `OS_UNSUPPORTED`）は戻さず、`foregroundChanged` はnullにして、削除の要求自体は通す。
- 呼び出し側は、`cb ui windows` で確認ダイアログを探し、`cb ui tree` で中身を読み、本人が頼んだ削除であることを確かめてから `cb ui press --user-approved` で承認する。結果は `cb extensions list` で確かめる。
- クリックが届かず `management.uninstall` が呼ばれなかった場合（5秒待つ）は、ウィンドウを閉じて `DEBUGGER_FAILED` を返す。
- `uninstall.html` は外部リソースを読み込まない。URLのidが32文字のa〜pでなければ何もしない。ボタンはCDPの実入力（`isTrusted`）でしか反応しない。
- selftest: `extensions-uninstall-guard`（フラグなしで `INPUT_BLOCKED`、自分自身で `BAD_ARGS`）。実際の削除はselftestに入れない。

詳しい確認結果と未確認の事項は [検証記録](verification-2026-12-10.md) を参照。

## ブックマーク（2026-12-11）

ブックマークを `chrome.bookmarks` で読み、追加し、変更する。manifestのpermissionsに `bookmarks` を足す。確認ダイアログは出ないので、OS側の操作は使わない。両OSで同じコードが動く。

### CLIと要求

```
cb bookmarks [tree] [-b <sel>] [--folder ID] [--depth N] [--json]
cb bookmarks search QUERY [-b <sel>] [--limit N] [--json]
cb bookmarks get -b <sel> --id ID [--json]
cb bookmarks add -b <sel> --title TITLE [--url URL] [--parent ID] [--index N]
cb bookmarks update -b <sel> --id ID [--title TITLE] [--url URL] --user-instructed
cb bookmarks move -b <sel> --id ID [--parent ID] [--index N] --user-instructed
cb bookmarks remove -b <sel> --id ID [--recursive] --user-instructed
```

拡張cmdは `bookmarks`。argsは `action`（省略はtree）、`id`、`query`、`folder`、`depth`、`limit`、`title`、`url`、`parent`、`index`、`recursive`、`userInstructed`。tabIdは取らない。結果は既定でJSONをstdoutに出す。`--help` は接続なしで成功する。終了コードは既存どおり。実装は `extension/bookmarks.js` に置く。

ノードの形は `{id,parentId,index,title,url,dateAdded,childCount,locked}`。フォルダは `url` がnullで、`childCount` に直下の件数を入れる。ブックマークは `childCount` がnull。`locked` は、ルート（id `0`）、ルート直下のフォルダ（ブックマーク バー、その他のブックマーク、モバイルなど）、`unmodifiable` が付いたノード（ポリシー管理）でtrue。

| action | result |
|---|---|
| `tree` | `{root:ノード,nodes:[ノード],total,truncated}`。`folder`（省略はルート）の配下を、深さ `depth`（既定2、1〜10）まで、親より子が後になる順で平らに並べる。`nodes` は2000件で打ち切り、打ち切ったら `truncated:true` |
| `search` | `{nodes:[ノード],total,truncated}`。`bookmarks.search` の結果。`limit` は既定50、1〜500。`query` が空なら `BAD_ARGS` |
| `get` | ノード1件に `path`（ルートからの親フォルダ名の配列）を足したもの |
| `add` | 作ったノード。`url` を省くとフォルダを作る。`parent` の省略は「その他のブックマーク」 |
| `update` | `{before:ノード,after:ノード}` |
| `move` | `{before:ノード,after:ノード}` |
| `remove` | `{removed:ノード,removedCount}`。フォルダを消したときは、配下を含めた件数を `removedCount` に入れる |

- `update` / `move` / `remove` は `userInstructed === true` が必須。なければ副作用の前に `INPUT_BLOCKED`。消したブックマークは、Chromeの画面で直後に取り消す以外に戻す方法がない。`add` と読み取りにはガードを付けない。
- `locked` がtrueのノードへの `update` / `move` / `remove` は、呼ぶ前に `BOOKMARK_LOCKED`。ルート（id `0`）を `parent` にした `add` / `move` も `BOOKMARK_LOCKED`。
- 存在しないid（`id`、`folder`、`parent`）は `NO_SUCH_BOOKMARK`。idは数字だけの文字列でなければ `BAD_ARGS`。
- `parent` と `folder` がフォルダでなければ `BAD_ARGS`。
- `url` は `http:` と `https:` だけを受ける。それ以外（`javascript:`、`data:`、`file:` など）は `BAD_ARGS`。ブックマークレットは作らせない。
- `update` は `title` と `url` の少なくとも一方、`move` は `parent` と `index` の少なくとも一方が必要。なければ `BAD_ARGS`。フォルダへの `url` の指定は `BAD_ARGS`。
- 中身のあるフォルダの `remove` は `recursive` が必須。なければ、消す前に `BAD_ARGS` とし、`detail.childCount` に直下の件数を入れる。
- `move` で、フォルダを自分自身かその配下へ動かす指定は `BAD_ARGS`。
- `chrome.bookmarks` の呼び出しが失敗したら `BOOKMARK_LOCKED` とし、`detail.cause` にChromeのエラー文を入れる。
- `title` は1000文字まで、`url` は2000文字まで。超えたら `BAD_ARGS`。
- 変更は、そのプロファイルで同期が有効なら、同じアカウントの他の端末にも反映される。

追加エラーcode: `NO_SUCH_BOOKMARK` `BOOKMARK_LOCKED`

### テスト

- node --test: 引数の検証、ガード（userInstructedなし、locked、ルートへの追加、不正なid・url、中身のあるフォルダ、自分の配下への移動）、tree / search / get の整形と打ち切り、呼び出し失敗時のcode、CLIのhelpと終了コード。
- selftest: `bookmarks-tree`（ルート直下のフォルダが `locked:true` で返る）、`bookmarks-guard`（`remove` がフラグなしで `INPUT_BLOCKED`）。selftestは本人のブックマークを追加・変更・削除しない。

### 実機で確認した事実（2026-12-11、macOS）

- `bookmarks` 権限は、`cb reload` だけで有効になった。拡張は無効化されず、再承認も求められなかった。
- 試験用のフォルダの中で、追加（ブックマークとフォルダ）、`update`、`move`、`get` の `path`、`search`、`remove --recursive`（`removedCount` は3）が通った。試験用のフォルダは消した。
- ガードは、フラグなしの `update`、`javascript:` のURL、自分の配下への `move`、`recursive` なしでの中身のあるフォルダの `remove`、ルート直下のフォルダの `remove`、ルートへの `add` を、それぞれ仕様どおりのcodeで拒否した。消したあとの `get` は `NO_SUCH_BOOKMARK` だった。
- Windowsでは未確認。
