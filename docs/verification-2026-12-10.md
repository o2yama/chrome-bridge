# 拡張機能の管理・OS側の操作・Windows対応の検証記録

2026-12-10。仕様は [spec.md](spec.md) の「拡張機能の管理」「OS側の操作」「Windows対応」「WindowsのOSドライバ」「拡張機能の削除」。同じ日に何度かに分けて確かめた結果を、節ごとに最終的な事実だけまとめる。

## 環境

- macOS 27.2.1、Google Chrome 158.0.8127.108。接続中の1プロファイル（通常ウィンドウ2、うち1つは最小化、シークレットなし）。本人が普段使うプロファイルなので、押した・値を入れたのは、`--window` で開いた専用ウィンドウの中と、そこから出たダイアログ・パネルだけ。最前面のアプリは端末だった。
- Windows 11 Proの実機、Google Chrome 158.0.8127.108、Node.js v26.15.0、npm 11.21.3、PowerShell 5.1。試験用プロファイル（`--user-data-dir` を分けた別インスタンス。Googleアカウントには未ログイン）。その機械は人が使っている最中で、前面は本人のアプリだった。`cb` と検証用のスクリプトはタスクスケジューラ経由でログオン中のデスクトップ上で動かし、`node --test` はSSHから実行した。
- 有効化・無効化・削除・設定ページの操作の対象は、試験用のフォルダから読み込んだダミーの拡張（`test/fixtures/dummy-ext`）と、この確認のためにウェブストアから入れた拡張だけ。本人が入れていた拡張は読むだけにした。
- どちらのOSでも、キー入力とマウス操作は送っていない。

## 結果

| 検証 | macOS | Windows |
|---|---|---|
| node --test | 133件中128件成功、5件skip（Windows専用） | 133件中130件成功、3件skip（macOS専用） |
| cb reload後のcb selftest | 50項目すべて成功 | 50項目すべて成功（3回続けて。1回あたり約14秒） |
| git diff --check | 成功 | 成功 |

Windowsのselftestは、途中の版で8回中2回、`ui-set-value` が失敗した。前面に出ている間に本人のキーが入力欄に入ったためと見ている（下の「WindowsのOSドライバ」の前面の項）。

## 拡張機能の管理

- manifestに `management` を足したあと、`cb reload` だけで `chrome.management` が使えた。再承認の表示やChrome画面での読み込み直しは要らなかった。
- macOSの `cb extensions list` は16件を返した。`installType` は normal / development / sideload、無効な拡張の `disabledReason` は `unknown`、`type` は16件とも extension だった。
- 自分以外の拡張1つ（ストアから入れた有効な拡張）で `get` を実行し、`optionsUrl` `permissions` `hostPermissions` を取得できた。
- 同じ拡張への `open --details` は `chrome://extensions/?id=<ID>`、`open --options` は `chrome-extension://<ID>/html/options.html` のタブを開き、URLとタイトルが取れた。どちらも非アクティブでBridgeグループに入り、`cb close` で閉じられた。開く前後で各ウィンドウのアクティブタブとタブ数は変わらなかった。
- 開いた2つのタブへの `cb read` と `cb elements` は、どちらも `CANNOT_ACCESS_PAGE` だった。
- `disable` はフラグなしで `INPUT_BLOCKED`。`disable --user-instructed` と `enable --user-instructed` は、両OSとも、フォルダから読み込んだ拡張に効いた（`get` の `enabled` で確認）。

## OS側の操作（macOS）

読み取り。

- JXAのObjCブリッジからAXのC API（`AXUIElementCreateApplication`、`AXUIElementCopyAttributeValue`）を直接呼べた。2ウィンドウ合計約1100要素の走査が約0.6秒。System Eventsは96要素で約5秒かかり、ページ部分の中身は読めなかった。
- アクティブなタブの中身は `AXWebArea` の配下に出た。最小化中のウィンドウでも読めた。裏のタブは、タブのタイトルしか取れなかった。
- `AXManualAccessibility` はget・setとも失敗した（-25205）。設定しなくても中身は出ていた。
- `ui tree` は、ページ部分を含む約220要素のウィンドウで約0.6秒。専用ウィンドウの `--area native` は64要素だった。
- `--window` で開いたページは、開いてから1秒以内の最初の `tree` で `AXWebArea` の中身が出た（ウェブストアの詳細ページは3秒後の `tree` で確認）。同じタブへの `cb read` は `CANNOT_ACCESS_PAGE` のままだった。
- `--window` で開いた専用ウィンドウは、OS側の一覧ではフォーカス中のウィンドウの次に並んだ。開く前後で、最前面のアプリ、Chromeの先頭のウィンドウ、フォーカス中のウィンドウは変わらなかった。`close` でウィンドウごと消え、一覧は開く前と同じに戻った。

押す、値を入れる。

- ページの中のボタンは、通常の状態では `actions` に `AXPress` が出ない（`AXShowMenu` と `AXScrollToVisible` だけ。一部のリンクには出る）。`AXUIElementPerformAction` で `AXPress` を実行すると成功（0）が返るが、ページには何も届かなかった。ツールバーなどネイティブ部分のボタンには `AXPress` が出ていた。
- Chromeのアプリ要素の `AXEnhancedUserInterface` をtrueにすると、約1秒後にページのボタンの `actions` に `AXPress` が出て、実行するとページのclickが発火した。設定の戻り値は -25208 だが、読み直すと値は変わっていた。falseに戻すと元の状態に戻った。この間、refの道筋は変わらなかった。
- ページのボタンへの `press` は1回あたり約2.6〜2.7秒。一連の操作のあと、Chromeの `AXEnhancedUserInterface` はfalseに戻っていた。
- `AXValue` の設定は通常の状態のままで入力欄に届き、ページのinputイベントが発火した。値を設定できない要素（ボタン）は `BAD_ARGS` になった。

`chrome://extensions`。

- 詳細ページ（`extensions open --details --window`）は `--area web` で115要素。有効・無効のトグルは役割 `AXCheckBox`・サブロール `AXSwitch`、「拡張機能を削除」は役割 `AXLink` で、どれも名前付きだった。トグルの `value` は空文字で、オン・オフは名前の文言にしか出ない。
- 詳細ページにも、ツールバーの `devMode`（`AXCheckBox`・`AXSwitch`）と、デベロッパー モードがオンのときの `loadUnpacked` `packExtensions` `updateNow` が出た。`devMode` の `value` は空文字で、オン・オフは `loadUnpacked` が木にあるかで見分けた。
- 詳細ページの `closeButton`（戻る）を `press` すると、同じ専用ウィンドウが一覧ページに移った。一覧ページの `--area web` は332要素。
- 一覧ページ（拡張16件）では、照合値に祖先の名前とidを入れても、`removeButton` と `detailsButton` の照合値は16件とも同じ、`enableToggle` はオンとオフの2種類だけだった。カードにあたる要素は木に出ず、全カードの部品（`icon-wrapper` `name` `description` `extension-id` `detailsButton` `removeButton` `enableToggle`）が `itemsList` の直下に同じ深さで並ぶので、祖先が全カードで共通になる。ボタン自身の属性（`AXHelp` `AXURL` `AXLinkedUIElements` `AXDOMClassList` など）にも、拡張ごとに違う値はなかった。
- 一覧ページの `removeButton` の `press` では、macOSでは削除の確認ダイアログが出て、最前面のアプリが端末からChromeに変わった。「キャンセル」で閉じ、この経路での承認は試していない。

他の拡張の設定ページ。

- ダミーの拡張の設定ページ（`extensions open --options --window`）は、`tree --area web` で9要素。`<p id>` は `AXGroup`（idあり、名前は空）で、文言は子の `AXStaticText` の `value` に出る。
- 設定ページのボタン（`actions` に `AXPress` なし）の `press --user-approved` は約2.6秒でページのclickが発火し、ウィンドウのタイトルも変わった。`AXTextField` への `set-value` のあと、`tree` の `value` に入れた値が出た。最前面のアプリは端末のままだった。
- `--path options.html --window` でも同じページを開けた。

フォルダ選択のパネル。

- `loadUnpacked` の `press` で、約1.5秒後までにパネルが出た。`windows` では専用ウィンドウの直後に、役割 `AXSheet`・タイトル空文字の1件として並んだ（98要素）。サイドバー（`AXOutline`）、カラム表示（`AXBrowser`）、「場所:」の `AXPopUpButton`（id `where popup`）、検索欄（id `Search`）、「キャンセル」（id `CancelButton`）、「選択」（id `OKButton`）があり、パスを入力する欄はなかった。
- `set-value` と `press` だけではフォルダを指定できなかった。サイドバーとカラムの行には `AXPress` がなく、検索欄は値が入っても検索が始まらなかった。行の `AXTextField` が持つ `AXFilename` と `AXURL` も、パネル（id `open-panel`）自身の属性も、パスを渡す用途には設定できなかった。
- サイドバーの `AXRow` の `AXSelected` をtrueにすると、カラム表示がその場所の中身に切り替わった。カラムの行（`AXList` の子の `AXGroup`。名前はファイル名）は `AXSelected` を持たず（設定は -25205）、親の `AXList` の `AXSelectedChildren` にその行1件の配列を設定すると選択され、右に次のカラムが増えた。「場所:」の `value` は、選択したフォルダの名前に変わった。
- `cb ui` だけで、拡張をフォルダから読み込めた。`loadUnpacked` を `press` → サイドバーのホームの行を `select` → カラムの `AXGroup` を名前で探して `select`、を5階層ぶん繰り返す → `where popup` の `value` を確かめる → `OKButton` を `press`。3秒後には `cb extensions list` に出ていた（`installType` は development、有効）。
- パネルが出たあと、専用ウィンドウは `windows` の先頭に移った。最前面のアプリは、3回のうち2回は端末のまま、1回はChromeに変わっていた（本人の操作による切り替えとは区別できていない）。

ウェブストア。

- 検索結果ページ（`cb open https://chromewebstore.google.com/search/<語> --window`）は `--area web` で185要素。結果ごとに、名前の `AXLink` と `AXHeading`、提供元のドメイン、説明文が読めた。リンク先のURLは木に出ない。
- 詳細ページ（`/detail/<ID>`）は264要素。名前、提供元、評価の件数、ユーザー数、バージョン、更新日が読めた。「Chrome に追加」は `AXButton`（idは空文字、`actions` に `AXPress` なし）。
- 「Chrome に追加」の `press` で、2秒後までに確認ダイアログが出た。`windows` では専用ウィンドウの直後に、役割 `AXSheet`・タイトル「「<拡張名>」を追加しますか？」の1件として並んだ（21要素）。見出し、権限の文、「キャンセル」と「拡張機能を追加」（どちらも `AXButton`、idは空文字、`AXPress` あり）。チェックボックスはなかった。
- 「拡張機能を追加」の `press` で、4秒後には `cb extensions list` に出ていた（`installType` は normal）。最前面のアプリは端末のままだった。
- 入れた拡張は、インストール直後に自分のウェルカムページのタブを、最後にフォーカスされていた通常ウィンドウ（本人のウィンドウ）の末尾に、アクティブな状態で開いた。`cb` が開いたタブではないので、`cb close` は `NOT_OWNED` になる。

## Windows対応

- `cb install` は、`host\run-host.bat`（CRLF）、`%USERPROFILE%\.chrome-bridge\com.o2yama.chrome_bridge.json`（`path` は `run-host.bat`）、レジストリのキー（既定値はマニフェストのパス）を作った。
- 拡張をフォルダから読み込むと、hostが起動して `cb browsers` に1件出た。`browserApp` は `Google Chrome`、`browserPid` は試験用Chromeの本体のpid、`userDataDir` は起動引数の値、`profileName` は空文字（ログインしていないプロファイル）だった。
- hostの親は `cmd.exe`（`cmd.exe /d /s /c "...run-host.bat" chrome-extension://<ID>/ --parent-window=0`、標準入出力は名前付きパイプ）で、その親が `chrome.exe` だった。
- `cb reload` のあと、0.3秒後の `cb browsers` は0件、0.6秒後に新しいhostで1件返った。その初回の `cb browsers` は約0.46秒（`hello` がブラウザのプロセスを調べるため）、2回目以降は約0.06秒だった。
- Chromeのウィンドウをすべて閉じると、約3.5秒後までにhostが終了し、目印 `<pid>.pipe` と名前付きパイプが消えた。
- hostを強制終了すると目印が残り、次の `cb browsers` が0件を返して目印を消した。3秒後には拡張が新しいhostでつなぎ直していた。
- 名前付きパイプ `\\.\pipe\chrome-bridge-<pid>` のアクセス権は、実行ユーザー・SYSTEM・Administrators がフルコントロール、Everyone と ANONYMOUS LOGON は読み取りのみだった（Node.jsの既定）。
- hostと同じ指定（`detached` `stdio:'ignore'` `windowsHide`）で、コンソールを隠したプロセスから `cb selftest` を起動し、40ms間隔で見えるウィンドウを監視した。新しく出たのはselftestが開くChromeのウィンドウだけで、コンソールのウィンドウは出なかった。
- `npm pack` → `npm i -g --prefix <試験用のフォルダ>` で入れた `cb.cmd` で、`--help`、`browsers --json`、`tabs`、`ui windows` が動いた。
- 日本語と空白を含むパスに置いて `cb install` を実行すると、マニフェストの `path` とレジストリの値は正しく書かれた。`run-host.bat` の2行目に `chcp 65001 >nul` を入れた形では、`cmd /d /s /c` でhostが起動し、目印の `.pipe` ができ、標準出力は0バイトで、stdinを閉じると終了コード0で終わった。直す前は、BOMなしUTF-8の `.bat` を `cmd.exe` がCP932で読んでパスが化け、`Cannot find module` で終了コード1になった。
- `cb install` のマニフェストの書き出し先は `os.homedir()` で決まり、Windowsでは環境変数 `USERPROFILE` で差し替えられる。`CHROME_BRIDGE_HOME` はマニフェストの場所には効かない。

## WindowsのOSドライバ

読み取り。

- SSH（セッション0）からはUI Automationのデスクトップ直下が0件で、タスクスケジューラ経由でログオン中のデスクトップ上で動かすと見えた。
- ネイティブ部品もページの中身も、起動フラグなしで読めた。`chrome://extensions` はウィンドウ全体で53要素、走査は20〜45ms。1回の所要時間は、`cb ui windows` が約0.7秒、`tree` が0.8〜1.0秒（約3800要素のページで約1.5秒）。
- AutomationIdにHTMLのidがそのまま入る（`devMode` `loadUnpacked` `removeButton` `enableToggle` など）。Shadow DOMの中も見えた。
- 裏のタブの中身は出ない。最小化中のウィンドウは読めたが、`press` がページに届いても表示もアクセシビリティの木も更新されなかった。最小化を解く（前面には出さない）と更新された。
- デスクトップ直下には、ブラウザのpidを持つがウィンドウでない要素（IMEの `MSCTFIME Composition`、役割 `Pane`）が出たり消えたりした。`windows` はControlTypeが `Window` のものだけを並べる。
- デスクトップ直下を1件ずつたどる走査では、直前の `windows` に出ていたウィンドウが、次の呼び出しで出ないことがあった（本人が他のアプリを操作している最中に2回）。取得を `FindAll` の1回にまとめたあとは、以後の約100回で起きなかった。
- `tree` が返した `ref` は、そのまま `press` / `set-value` / `select` に渡して通った（ページのボタン、タブ、フォルダ選択ダイアログの入力欄とボタン、Chromeが出す確認ダイアログのボタン）。
- 拡張の一覧ページ（拡張3件）では、祖先を入れた照合値でも、`removeButton` `detailsButton` `enableToggle`（3件ともオン）は3件とも同じだった。カードにあたる要素は木に出ず、全カードの部品が `viewManager` の直下に同じ深さで並んだ。
- `chrome://extensions` の左のメニュー（ドロワー）が開いていると、ツールバーの `loadUnpacked` などは木に出なかった。`sectionsExtensions` を押すと閉じて出た。
- ウェブストアの詳細ページは、開いて約3.6秒後の最初の `tree --area web` で188要素が返った（1.4秒）。別の回には、同じページが約25秒の間0件のままで、そのウィンドウのタブ（`TabItem`）を選び直すと中身が出た。この選び直しを `tree` が自分で行うようにした。
- 中身のないページ（`RootWebArea` に子がない）では、`tree --area web` のたびにTabItemの選び直しが走る。2.2秒かかり、試験用Chromeが約40ms前面に出て戻る。
- 他のウィンドウに完全に隠れた状態で `cb nav --reload` した詳細ページは、45秒待っても `web` が0件で、画像でも白紙だった。一覧ページから「詳細」を押して同じページへ移ったときは読めた。
- まっさらなプロファイルの初回起動の「新しいタブ」で、ページの中身が約15秒出なかったことが1回あった。

押す、値を入れる、選ぶ。

- ページのボタンはInvoke、入力欄はValuePatternの `SetValue` で操作でき、ページのclickとinputイベントが発火した。
- `devMode` はTogglePatternで切り替えられ、直後に `loadUnpacked` が木に出た。拡張の詳細ページ（`tree --area web` で44要素）のトグルは役割 `Button`、`actions` は `Toggle` `Value`、`value` は `On` / `Off` だった。
- タブが2つあるウィンドウで、裏のタブ（役割 `TabItem`、`actions` は `SelectionItem`）を `select` すると、そのタブがアクティブになった。`press` でも同じ結果だった。タブを切り替えるとウィンドウのタイトルが変わり、2つの `TabItem` の照合値はどちらも変わった。
- Chromeのメニューは、別のウィンドウではなくメインウィンドウの木の中に出た。メニューボタン（`view_1007`、`ExpandCollapse`）→「拡張機能(E)」（`ExpandCollapse`）→「拡張機能を管理」（`Invoke`）で `chrome://extensions` を開けた。ブラウザが前面でなくなるとメニューは閉じた。`chrome://extensions` は起動引数に渡しても開かなかった。
- ツールバーの拡張のボタン（`ToolbarActionView`、`ExpandCollapse`）は、展開が `E_FAIL` で失敗した（`OS_FAILED`）。
- `chrome://extensions` の一覧の「削除」（`removeButton`、`Invoke`）と、詳細ページの「拡張機能を削除」（`remove-extension` とその中のリンク、`Invoke`）は、`press` が成功を返しても確認ダイアログが出ず、拡張も消えなかった。Chromeを前面にした状態でも同じで、3秒待っても、Rawビューにも、画面の画像にもダイアログはなかった。同じページの「詳細」と「戻る」は `press` で動いた。

前面。

- Invoke、Toggle、メニューの展開、タブの選択、ValuePatternの `SetValue` のあと、試験用Chromeが前面に出ることがあった。マウスカーソルは動かなかった。
- ドライバ自身の `SetForegroundWindow` は失敗することがあり（`AttachThreadInput` を併用しても同じ）、押したあとに新しく起動したプロセスからの `SetForegroundWindow` は成功した。このため、自分で戻せなかったときは、同じドライバを別プロセスで起動して戻す。
- `press` / `set-value` / `select` は、操作のあと1秒間前面を見張り、ブラウザか子プロセスのウィンドウが前面に来たらすぐ元へ戻す。戻すたびに見張りを0.7秒延ばし、上限は4秒。前面に出ていた時間は30〜90msで、`press` は1回あたり約1.5〜1.8秒だった。
- 直す前は400ms待ってから1回だけ戻す作りで、前面に約430ms出ていた。その間に本人が打ったキー1文字が、ページの入力欄に入った。`set-value` に戻す処理がなかった版では前面に残り、9文字が入った。
- 前面が他のアプリのウィンドウに変わったとき（本人の切り替え）は戻さず、`foregroundChanged` はfalse。
- 戻す先のウィンドウが消えていたとき（前面にあったダイアログを `press` が閉じた場合）は戻せず、`foregroundChanged` はtrue。
- `actions` が `ExpandCollapse` だけの要素（メニュー）への `press` は前面を戻さず、`foregroundChanged` はtrueになる。
- `press` が失敗したとき（上の `E_FAIL`）も、前面は元へ戻った。
- `cb close` で専用ウィンドウを閉じたあと、同じプロファイルの別のウィンドウが前面に出て残ったことが1回あった（フォルダ読み込みの直後）。ほかの `close` では起きなかった。
- タスクスケジューラから起動したプロセスの `SetForegroundWindow` は、前面を取られてから時間が経ったあとでは失敗した。
- タスクスケジューラから `powershell.exe -WindowStyle Hidden` で起動すると、その隠れたコンソールが前面のウィンドウになった。`wscript.exe` から、ウィンドウを最初から隠して起動すると、前面は変わらなかった。

他の拡張の設定ページ。

- ダミーの拡張の設定ページ（`extensions open --options --window`）は、`tree --area web` で6要素。ボタンは `Button`（`Invoke`）、入力欄は `Edit`（`Value`）で、AutomationIdはHTMLのid。`<p id>` 自体は木に出ず、中の文言が `Text` の名前として出る（idは空文字）。
- 設定ページのボタンの `press` でページのclickが発火し、ウィンドウのタイトルも変わった。入力欄への `set-value` のあと、`tree` の `value` に入れた値が出た。`--path options.html --window` でも同じページを開けた。

フォルダ選択ダイアログ。

- Chrome本体の子プロセス（`loadUnpacked` の `press` のあとに起動する）のウィンドウで、メインウィンドウの最初の子（ClassName `#32770`）として出た。`windows` では親の直後に並ぶ（45要素）。
- 入力欄（`--id 1152`。役割 `Pane`、`actions` は `SetText`）と、「フォルダーの選択」（`--id 1`）「キャンセル」（`--id 2`。どちらも役割 `Pane`、`actions` は `Click`）はPatternを1つも持たず、`WM_SETTEXT` と `BM_CLICK` で操作できた。ボタンはダイアログの直下（深さ1）にあった。
- 入力欄は、名前が入力中の文字列と同じになる。`set-value` のあとは入力欄の照合値だけが変わり、古い `ref` は `STALE_REF` になった。同じ深さの他の要素の `ref` は変わらなかった。
- `loadUnpacked` の `press` のあと、試験用Chromeが約30ms、続いてダイアログが約90ms前面に出て、元へ戻った（`foregroundChanged` はfalse）。直す前は、子プロセスのウィンドウをブラウザのものと判定できず、ダイアログが前面に残った。
- 前面でないダイアログでも、入力欄への `set-value` と「フォルダーの選択」の `press` が効き、0.5秒後には `cb extensions list` に出ていた（`installType` は development）。

Chromeが出す確認ダイアログとウェブストア。

- 拡張の追加と削除の確認ダイアログは、デスクトップ直下の `Window` でも `#32770` でもなかった。Chromeのウィンドウの `BrowserRootView` の直下に、`Pane`（ClassName `Chrome_WidgetWin_1`、名前はダイアログの見出し）、その子に `Window`（ClassName `RootView`、名前は同じ）の形で出た。`windows` は、この `Window` を親の直後に別の1件（`role` は `Window`、`subrole` は `RootView`）として並べる。親のウィンドウの `tree` にも残る。
- ウェブストアの詳細ページでは、拡張名（`Text`）、提供元（`Hyperlink`）、評価の件数、ユーザー数が読めた。「Chrome に追加」は `Button`（idは空文字、`actions` は `Invoke`）で、ページに1つだけだった。ページの上部に「ログイン」のリンクがあったが、ログインは求められなかった。
- 「Chrome に追加」の `press` で、0.5秒後には確認ダイアログが `windows` に出ていた（専用ウィンドウの直後、タイトル「「<拡張名>」を追加しますか？」、20要素）。見出し、権限の文、「拡張機能を追加」と「キャンセル」（どちらも `Button`、ClassName `MdTextButton`、idは空文字、`actions` は `Invoke`）。チェックボックスはなく、フォーカスは「キャンセル」にあった。
- この `press` で試験用Chromeが約35ms前面に出て戻り、ダイアログは前面でないまま残った。その状態で「キャンセル」を `press` で押せた（`foregroundChanged` はfalse）。
- 「拡張機能を追加」の `press` で、0.5秒後には `cb extensions list` に出ていた（`installType` は normal）。その拡張は、インストール直後にウェルカムページのタブを、ストアのページを開いていた専用ウィンドウに、アクティブな状態で開いた。`cb close` は `NOT_OWNED`。検証では、そのタブの「閉じる」（`TabItem` の子の `Button`、ClassName `TabCloseButton`）を `press` して閉じた。

## 拡張機能の削除

共通。

- 拡張自身のページ `chrome-extension://<自分のID>/uninstall.html?id=<ID>` に、デバッガを接続できた。専用ウィンドウ（前面に出していない）のボタンへの `Input.dispatchMouseEvent` はページに届き、`management.uninstall` はユーザー操作として受け付けられて、確認ダイアログが出た。
- `cb extensions uninstall --id <ID> --user-instructed` は約0.5秒で `{id,name,tabId,windowId,pending:true}` を返した。
- ストアから入れた拡張（`installType` は normal）も、フォルダから読み込んだ拡張（development）も削除できた。ダイアログのチェックボックス「「<拡張名>」の不正行為を報告する」は、ストアから入れた拡張のときだけ出た。触っていない。
- ダイアログには、見出し、「「Chrome Bridge」によってこの拡張機能が削除されます。」の文、「削除」と「キャンセル」がある。ボタンのidは空文字で、文言でしか探せない。
- 「キャンセル」でダイアログと専用ウィンドウが閉じ、拡張は残った。「削除」で両方が閉じ、`cb extensions list` から消えた。削除後に新しいタブは開かなかった。

macOS。

- 確認ダイアログは、`cb ui windows` の先頭に、役割 `AXWindow`・サブロール `AXUnknown`・タイトル「「<拡張名>」を削除しますか？」の別ウィンドウとして並んだ（シートではない）。専用ウィンドウ（タイトル「Chrome Bridge - 拡張機能の削除」）は別の1件として残っていた。
- ダイアログの `tree` は、ストアから入れた拡張で14要素、フォルダから読み込んだ拡張で12要素。チェックボックスは `AXCheckBox`（`value` は `0`）、ボタンは `AXButton` で `AXPress` がある。
- 「キャンセル」のあとは1.5秒後まで、「削除」のあとは3秒後までに閉じた。
- 最前面のアプリが端末のときに `cb extensions uninstall` を実行すると、確認ダイアログが出た時点で最前面がChromeに変わった。「削除」を押したあともChromeのままだった。
- 確認ダイアログを出してから約3秒後、「削除」を押す前に、ダイアログと専用ウィンドウが消えていたことが1回あった（`press` は `STALE_REF`、拡張は残った）。やり直しでは削除できた。

Windows。

- 確認ダイアログは別のウィンドウではなく、Chromeのウィンドウの木の中に出る（形は上の「WindowsのOSドライバ」）。ぶら下がる先は、専用ウィンドウのことも、同じプロファイルの別のウィンドウのこともあった（2回ずつ）。
- ダイアログの `tree` は、フォルダから読み込んだ拡張で11要素、ストアから入れた拡張で13要素。ボタンは `Button`（ClassName `MdTextButton`、`actions` は `Invoke`）で、フォーカスは「削除」にある。チェックボックスは `CheckBox`（`value` は `Off`、`actions` は `Toggle` `Value`）。
- 専用ウィンドウの木には、デバッガ接続の情報バー（「「Chrome Bridge」がこのブラウザのデバッグを開始しました」）が出て、そこにも「キャンセル」という名前の `Button` がある。ダイアログの1件を `--window` に指定すれば、情報バーは木に入らない。
- `cb extensions uninstall` のあと、確認ダイアログが前面に出るかどうかは回によって違った。ある回の確認では5回とも前面は変わらず、別の回の確認では5回中3回、ダイアログが前面に出て残った。
- 前面でない確認ダイアログでも、「キャンセル」と「削除」を `press` で押せた（`foregroundChanged` はfalse）。押してから0〜1.2秒後には、ダイアログと専用ウィンドウが閉じていた。
- 確認ダイアログを出したまま70秒待っても、専用ウィンドウとダイアログは両方残っていて、「キャンセル」で両方閉じた。直す前は、専用ウィンドウだけが60秒のタイマーで閉じ、ダイアログが同じプロファイルの別のウィンドウの下に残った。
- ダイアログが残った状態で続けて `cb extensions uninstall` を実行すると、ダイアログは新しい専用ウィンドウの下の1件だけになった。

### 削除時の最前面

- macOSの確認ダイアログは、Chromeが最前面のアプリでなくなると閉じる。専用ウィンドウも同時に閉じ、拡張は残る（キャンセルと同じ）。`cb` が最前面を元のアプリへ戻す作りにしたところ、直後の `cb ui windows` にダイアログがなく、削除できなかった（2回中2回）。戻さなければ、Chromeが最前面のままダイアログが残り、「削除」を `press` で押して削除できた。そのため、macOSでは最前面を戻さない。
- 閉じる条件が「アプリが最前面でなくなる」か「ダイアログがキーウィンドウでなくなる」かは、切り分けていない。
- Windowsでは、最前面を覚えて戻す処理を入れた `cb extensions uninstall` を5回実行し（キャンセル4回、削除1回）、5回とも `foregroundChanged` はfalseだった。この5回は確認ダイアログが前面に出なかったので、実際に戻す場面は通っていない。前面でない確認ダイアログの「キャンセル」「削除」は `press` で押せた。
- この処理が入った `cb extensions uninstall` は、Windowsで1回あたり約2.6秒かかった（入る前は約0.5秒）。

## 未確認

両OSに共通。

- Google Chrome以外のブラウザ（Arcなど）での `cb extensions` と `cb ui`。
- シークレットウィンドウ（シークレットが最後にフォーカスされている状態での `open` を含む）。
- ポリシーで固定された拡張（`mayDisable` がfalse）と `EXTENSION_LOCKED`、権限増加で無効化された拡張の有効化。node:test の模擬APIでだけ確認した。
- アプリ・テーマの `type`。
- クリックが届かない場合の `DEBUGGER_FAILED`（模擬APIでだけ確認）。
- 「不正行為を報告」のチェックボックスを入れた削除。
- 放置して残った確認ダイアログの「削除」が効くか。
- Windowsで、確認ダイアログが前面に出た回に、`cb extensions uninstall` が最前面を元へ戻すこと。
- 権限の多い拡張で、追加の確認ダイアログが折りたたみを持つ場合。Googleアカウントにログインしたプロファイルでのストアの表示。
- 複数のChromeが同時に接続している状態。

macOS。

- Chrome起動直後に `AXWebArea` の中身がすぐ出るか。
- アクセシビリティの許可がない状態（`OS_PERMISSION`）。
- 最小化したウィンドウへの `press`。
- `AXEnhancedUserInterface` を立てている間のChromeや他のアプリへの影響。
- 非常に大きいページでの `tree` の所要時間。
- フォルダ選択のパネルで、名前が `.` で始まるフォルダ（パネルに出ない）、ホームの外のフォルダ、項目数の多いフォルダ、アイコン表示やリスト表示に切り替えてあるパネル。
- 削除の確認ダイアログが押す前に消えた1回の原因。

Windows。

- 日本語を含むパスの `run-host.bat` を、実際のChromeが起動する場合（本物のレジストリを書き換えないため、`cmd /d /s /c` での起動だけ確かめた）。Node.js自体が日本語を含むパスにある場合。
- `npm` で入れた `cb.cmd` からの `cb install`。CRLFでチェックアウトしたリポジトリ。
- 既定のプロファイル（`--user-data-dir` なし）での `profileName`。
- 他のユーザーを作っての、名前付きパイプへの書き込みの確認。
- TabItemが複数あるウィンドウで、`tree` の選び直しが走らないこと（コード上は件数が1のときだけ）。
- メニューの中身が `windows` に別の1件として並ぶか。フォルダ選択ダイアログの、入力欄とボタン以外の部品の操作。
- 複数モニター、本人のアプリが全画面のとき。
- 原因が未特定のもの。`chrome://extensions` の「削除」を `press` しても確認ダイアログが出ないこと、隠れた状態で再読み込みしたページが白紙のままになること、`cb close` のあとに別のウィンドウが前面に残った1回、`cb extensions uninstall` で確認ダイアログが前面に出る条件。
