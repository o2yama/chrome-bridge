# DevTools全パネル対応の検証記録

2026-12-03。仕様は [spec.md](spec.md) の「DevTools全パネル対応（2026-12-03）」。コミットしていない。

## 結果

| 検証 | 結果 |
|---|---|
| node --test | 103/103成功、skipなし |
| git diff --check | 成功 |
| cb reload後のcb selftest（通常） | 接続全1プロファイル、40/40成功、終了コード0 |
| cb reload後のcb selftest（シークレット） | 同プロファイルのシークレット内で40/40成功、終了コード0 |
| シークレットCookie分離 | 13/13成功（HttpOnly・伏せ/reveal・URL/all・set/delete相互非干渉） |
| Cookie全clear | 通常プロファイルでは未実行。単体でガードと呼び出しを検証 |
| 依存・manifest権限 | 追加なし |

Chrome 158.0.8127.89の接続全1プロファイルで確認。本人がシークレット実行をONにし、`incognitoAllowed:true`を確認した。通常・シークレットそれぞれのselftest実行中にタブ一覧の`incognito`を照合した。自分で作成した一時オリジンだけを変更対象とし、通常プロファイルの既存Cookieは消していない。

Cookie分離の検証では、同一host/path・同名のHttpOnly Cookieを一時サーバーのSet-Cookieで作成し、通常とシークレットで異なるfixture値を保持することを確認した。URL指定とallの両方で既定の伏せとrevealを確認し、片側のset/deleteが他方へ影響しないことも確認した。通常Cookieの全clearは実行していない。テストCookie・専用タブ2つ・作成したシークレット窓を削除し、一時サーバーも終了した。

その他の実機制約、代替API、取得できない情報はspecの「実機のドメイン制限と代替経路」「最終検証」に記載した。

## 変更ファイル

| 分類 | ファイル |
|---|---|
| 仕様・使用方法 | `docs/spec.md`、`docs/devtools-verification-2026-12-03.md`、`skills/chrome-bridge/SKILL.md`、`README.md` |
| 拡張 | `extension/application.js`（新規）、`extension/panels.js`（新規）、`extension/background.js`、`extension/debugger.js` |
| CLI・転送・selftest | `bin/cb`、`bin/export-file.js`（新規）、`bin/devtools-selftest.js`（新規）、`bin/selftest.js`、`host/host.js` |
| 配布対象 | `package.json`（fixtures全体を含める） |
| 単体テスト | `test/application.test.js`（新規）、`test/panels.test.js`（新規）、`test/cli-commands.test.js`、`test/cli-selftest.test.js`、`test/devtools-debugger.test.js`、`test/host-native-messaging.test.js` |
| 実機fixture | `test/fixtures/selftest.html`、`test/fixtures/panels.js.txt`（新規）、`test/fixtures/panels-sw.js.txt`（新規）、`test/fixtures/panels.css`（新規） |

JavaScript fixtureはNodeの自動テスト探索を避けるため`.js.txt`で保存し、一時サーバーでは`.js`のURLとJavaScript MIMEで配信する。

## ローカルの生ログ

- [変更前の単体テスト](../tmp/baseline-tests.log): 74/74成功
- [最終単体テスト](../tmp/devtools-unit-no-heap.log): 103/103成功
- [通常の実機selftest](../tmp/devtools-normal-selftest.log): 40/40成功
- [シークレットの実機selftest](../tmp/devtools-incognito-selftest.log): 40/40成功
- [Cookie分離の実機検証](../tmp/incognito-cookie-check.log): 13/13成功

selftestのHttpOnly Cookieは一意の名前と専用パスで作り、終了時に削除。Storage/IndexedDB/Cache/SWは空きポートの一時オリジンだけを変更・消去した。通常プロファイルの全Cookieやユーザーの既存タブには変更を加えていない。

## 本人の追加指示への対応で変更したファイル

- `bin/cb`、`bin/devtools-selftest.js`、`host/host.js`
- `extension/panels.js`、`extension/background.js`
- `test/panels.test.js`、`test/cli-commands.test.js`、`test/cli-selftest.test.js`、`test/host-native-messaging.test.js`
- `docs/spec.md`、`docs/devtools-verification-2026-12-03.md`、`skills/chrome-bridge/SKILL.md`、`README.md`

一時検証スクリプトは`tmp/incognito-cookie-check.js`。依存・manifest権限の変更なし、コミットなし。
