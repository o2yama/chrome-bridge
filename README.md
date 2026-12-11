# chrome-bridge

起動中のChrome系ブラウザを、コマンドライン `cb` から読み取り中心で操作する道具です。Chrome拡張機能、CLI、両者をつなぐNative Messagingホストの3つでできています。Claude Code や Codex などのエージェントに、自分が開いているタブを読ませる用途を想定しています。

拡張機能を読み込んだプロファイルだけが対象になります。TCPポートは開きません。

## 対応環境

- macOS（Google Chrome と Arc）
- Windows（Google Chrome のみ）
- Node.js 18 以上（依存パッケージなし）
- `cb extensions` と `cb ui` は Google Chrome でだけ確認している（Arc は未確認）

## インストール

1. CLIを入れる。

   ```bash
   npm i -g github:o2yama/chrome-bridge
   ```

2. Native Messagingホストを登録する。最後に拡張機能のフォルダの絶対パスが表示される。

   ```bash
   cb install
   ```

3. 使いたいプロファイルで `chrome://extensions` を開き、「デベロッパー モード」をオンにする。
4. 「パッケージ化されていない拡張機能を読み込む」を押し、手順2で表示されたフォルダ（`extension`）を選ぶ。
5. シークレットウィンドウでも使うなら、拡張機能の「詳細」で「シークレット モードでの実行を許可する」をオンにする。
6. `cb browsers` に行が出れば完了。

手順3〜5はプロファイルごとに行います。`cb install` は、インストール先の `host/` に起動スクリプトを書き、Chrome と Arc のうち存在するものの `NativeMessagingHosts` にマニフェストを置きます。

### Windows

手順は同じです。`cb` が見つからないときは、`node <インストール先>\bin\cb install` のように `node` から呼びます。`cb install` は次の3つを行います。

- `host\run-host.bat` を書く。
- マニフェストを `%USERPROFILE%\.chrome-bridge\com.o2yama.chrome_bridge.json` に置く。
- レジストリ `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.o2yama.chrome_bridge` の既定値に、そのマニフェストのパスを書く。

日本語を含むパスへ入れた場合は、`run-host.bat` に `chcp 65001` の行を入れて起動できるようにしています。ただし、その `.bat` を実際のChromeが起動するところまでは確認していません。

## 基本の使い方

```bash
cb browsers                                  # 接続中のブラウザ一覧
cb tabs -b user@example.com                  # タブ一覧
cb read -b user@example.com -t 123456        # 本文を読む（続きは --offset）
cb elements -b user@example.com -t 123456    # 押せる要素の一覧（ref が付く）
cb scroll -b user@example.com -t 123456 --by 800
cb click -b user@example.com -t 123456 --ref 4
cb screenshot -b user@example.com -t 123456 --out shot.png
cb open https://example.com                  # 裏のタブで開く
```

- `-b` には、メールアドレス、プロファイル表示名、`cb label` で付けた呼び名、IDの先頭のどれかを渡します。接続が1つだけなら省略できます。
- `-t` には `cb tabs` で出る tabId を渡します。
- フォームを送信しうるクリックは `--user-approved`、入力欄のクリックは `--allow-input`、文字入力（`cb type`）は `--user-instructed` を付けないと拒否されます。
- ほかに、実際のマウス・キー入力（`click --real`、`hover`、`key`）、コンソールと通信の記録（`debug`、`console`、`network`）、ページ内でのJavaScript実行（`eval`）、画面幅の切り替え（`emulate`）、要素とCSSの検査（`inspect`、`style`）、計測（`perf`）、動作確認（`doctor`、`selftest`）があります。

Applicationの保存データ、Sources、Security、Elementsの詳細、Performanceの書き出しも使えます。

| コマンド | 対象 |
|---|---|
| `cookies` | HttpOnlyを含むCookieの一覧・設定・削除・全消去 |
| `storage local` / `storage session` | localStorage / sessionStorageの一覧・取得・設定・削除・クリア |
| `indexeddb` | DB・ストア・インデックス・レコード、ストアclear・DB削除 |
| `cache` | Cache Storageの一覧・エントリ・テキスト本文・削除 |
| `service-worker` | 登録一覧・update・登録解除 |
| `storage-usage` / `storage-clear` | 使用量・クォータ、現在オリジンのサイトデータ消去 |
| `sources` / `stylesheets` | スクリプト・スタイルシートの一覧とソース |
| `security` | セキュリティ状態・暗号・証明書 |
| `dom` / `listeners` / `accessibility` | outerHTML・ツリー・イベントリスナー・アクセシビリティ |
| `trace --seconds 3 --out trace.json` | Performanceパネルに読み込むトレース |

Security等で得られない情報は `null` です。

拡張機能の管理と、拡張機能から触れない画面の操作もできます。

| コマンド | 対象 |
|---|---|
| `extensions` | 入っている拡張機能の一覧・詳細、有効化・無効化、削除の確認ダイアログを出す、詳細ページ・設定ページ・拡張内のページを開く |
| `ui windows` / `ui tree` | ブラウザのウィンドウと、その中の要素（役割・名前・値）をOSのアクセシビリティAPIで読む |
| `ui press` / `ui select` / `ui set-value` | OSのアクセシビリティAPIでボタンを押す、一覧の行を選ぶ、値を入れる |

`ui` は、`chrome://`、Chromeウェブストア、他の拡張機能のページ、ネイティブダイアログなど、ほかのコマンドで読めない画面のためのものです。`cb open <url> --window` か `cb extensions open ... --window` で専用ウィンドウに開いてから使います。要素は `cb ui tree --id <HTMLのid>` で探せます。macOSでは、`cb` を実行する端末アプリにアクセシビリティの許可が要ります。Windowsでは許可は要りませんが、ログオン中のデスクトップで実行する必要があり（SSH越しでは動きません）、`ui press` / `ui select` / `ui set-value` がブラウザを一瞬だけ前面に出すことがあります。`cb extensions uninstall --id ID --user-instructed` は、拡張機能の削除の確認ダイアログを出すところまでを行います。承認は、`cb ui windows` と `cb ui tree` でダイアログの中身を確かめてから `cb ui press` で押します。拡張機能の有効化・無効化・削除には `--user-instructed`、`ui press` と `ui select` には `--user-approved`、`ui set-value` には `--user-instructed` が必要です。

保存データの変更・削除・登録解除・update・クリアには `--user-instructed` が必要です。Cookie値は既定で伏せ、Storage / IndexedDB / Cacheは秘密キー名やJWTの値を伏せます。`--reveal` で解除できます（network一覧・detailにも対応）。詳しい許可範囲と使用例は [スキル](skills/chrome-bridge/SKILL.md) を参照してください。

全コマンドは `cb --help`、個別の使い方は `cb <コマンド> --help` で見られます。仕様は [docs/spec.md](docs/spec.md) にあります。

### エージェント用のスキル

`cb` はふつうのコマンドなので、シェルを実行できるエージェントならどれからでも使えます。同梱のスキルをリンクしておくと、操作の許可範囲や手順をエージェントが自分で読みます。

```bash
# Claude Code
ln -s "$(npm root -g)/chrome-bridge/skills/chrome-bridge" ~/.claude/skills/chrome-bridge

# Codex
ln -s "$(npm root -g)/chrome-bridge/skills/chrome-bridge" ~/.codex/skills/chrome-bridge
```

## 更新

1. `npm i -g github:o2yama/chrome-bridge` をもう一度実行する。
2. `cb install` をもう一度実行する（起動スクリプトが作り直される）。
3. `cb reload` か、拡張機能のポップアップの「拡張機能を再読み込み」で拡張機能を読み込み直す。

Node.js の場所が変わったとき（バージョン管理ツールで切り替えた、古いバージョンを消したなど）も、`cb install` をやり直してください。起動スクリプトは、`cb install` を実行した Node.js の絶対パスを使います。

## アンインストール

アンインストール用のコマンドはありません。次を手で消します。

1. `chrome://extensions` で拡張機能を削除する。
2. マニフェストを削除する。
   - `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.o2yama.chrome_bridge.json`
   - `~/Library/Application Support/Arc/User Data/NativeMessagingHosts/com.o2yama.chrome_bridge.json`
3. `npm rm -g chrome-bridge`
4. ソケットと失敗記録の置き場 `~/.chrome-bridge` を削除する。

Windowsでは、手順2の代わりにレジストリのキーを消します（マニフェストは手順4のフォルダの中にあります）。

```
reg delete HKCU\Software\Google\Chrome\NativeMessagingHosts\com.o2yama.chrome_bridge /f
```

## 権限と注意

強い権限を持つ道具です。入れる前に次を確認してください。

- 拡張機能は全サイトへのアクセス権限（`<all_urls>`）を持ちます。読み込んだプロファイルで開いているページは、ログイン中のサービスも含めてすべて読めます。
- 拡張機能は `debugger` 権限を持ちます。実際のマウス・キー入力、スクリーンショット、コンソールと通信の記録、画面幅の切り替えなどで、タブにデバッガを接続します。
- `cb eval` はページ内で任意のJavaScriptを実行できます。
- 拡張機能は `management` 権限を持ちます。同じプロファイルに入っている他の拡張機能の一覧を取得し、有効化・無効化・削除ができます。
- 拡張機能は `bookmarks` 権限を持ちます。そのプロファイルのブックマークを読み取り、追加・変更・移動・削除できます。同期が有効なら、変更は同じアカウントの他の端末にも反映されます。
- macOSで `cb ui` を使うには、`cb` を呼ぶ端末アプリにアクセシビリティの許可を付けます。許可を付けると、その端末から動くプロセスはどれでも、他のアプリの画面を操作できるようになります。
- ブラウザの識別のために、プロファイルにログイン中のGoogleアカウントのメールアドレスを取得します（`identity.email` 権限）。メールアドレスは `cb browsers` などの出力に出ます。
- CLIとホストの間に認証はありません。ソケットは本人だけが読み書きできる権限（ディレクトリ700、ソケット600）で作りますが、同じOSユーザーで動くプロセスなら、どれでも命令を送れます。
- 送信系のクリックと入力の確認ガードは、誤操作を防ぐための最低線です。`cb eval` を使えば回避できるので、安全の境界にはなりません。
- `cb ui` の確認ガード（`--user-approved` / `--user-instructed`）は、フラグの有無を見るだけです。フラグを付ければどのボタンでも押せるので、安全の境界にはなりません。
- `cb network --detail` は認証ヘッダーなどを伏せて返しますが、レスポンス本文は伏せません。

信頼できるマシンで、自分の責任で使ってください。共用のマシンや、信頼できないプログラムを動かす環境には向きません。

## 開発

```bash
npm test
```

## ライセンス

[MIT](LICENSE)
