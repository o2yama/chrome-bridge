const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    server.once('error', reject);
  });
}

function stop(server) {
  // ブラウザ側のkeep-alive接続が残っていると close が終わらないので、先に切る。
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

function reason(error) {
  if (error?.remote) {
    const cause = error.remote.detail?.cause;
    const suffix = typeof cause === 'string' && cause ? ` (${cause.replace(/[\r\n\t]+/g, ' ').slice(0, 500)})` : '';
    return `${error.remote.code}: ${error.remote.message}${suffix}`;
  }
  return error?.message || String(error);
}

function assert(value, message) {
  if (!value) throw new Error(message);
}

const isWindows = (process.env.CHROME_BRIDGE_OS || process.platform) === 'win32';
const uiItems = ['ui-windows', 'ui-tree', 'ui-guard', 'ui-press', 'ui-set-value', 'ui-no-focus-steal'];

async function runUiSelftest({ call, ui, check, url, output }) {
  const first = await ui({ op: 'windows' });
  if (!first.ok && ['OS_PERMISSION', 'OS_UNSUPPORTED'].includes(first.error.code)) {
    for (const name of uiItems) output.write(`${name}\tskip\t${first.error.code}: ${first.error.message}\n`);
    return;
  }
  const driver = async (args) => {
    const response = await ui(args);
    if (!response.ok) {
      const error = new Error(`${response.error.code}: ${response.error.message}`);
      error.remote = response.error;
      throw error;
    }
    return response.result;
  };
  // 最前面かどうかは、拡張から見たフォーカス中のウィンドウと、OSから見たブラウザのメインウィンドウの両方で比べる。
  const front = async () => JSON.stringify({
    focusedWindows: [...new Set((await call('tabs')).tabs.filter((tab) => tab.windowFocused).map((tab) => tab.windowId))].sort(),
    mainWindows: (await driver({ op: 'windows' })).windows.filter((item) => item.focused).map((item) => item.title),
  });
  const token = String(Date.now());
  let opened;
  let window;
  let before;
  let pressed;
  // 番号は並び順で、押す・値を入れるたびに変わりうるので、木を読む前にタイトルで選び直す。
  const locate = async () => {
    window = (await driver({ op: 'windows' })).windows.find((item) => item.title.includes(`chrome-bridge ui ${token}`))?.index;
  };
  // 役割の名前はOSで違うので、どのOSでも同じになるHTMLのidで探す。
  const read = (id) => driver({ op: 'tree', window, area: 'web', role: '', name: '', id, max: 300 });
  const tree = async (id) => {
    await locate();
    assert(window !== undefined, '専用ウィンドウがOS側の一覧に出ません');
    return read(id);
  };
  const find = async (id, name) => {
    const found = (await tree(id)).elements.find((item) => item.id === id && item.name === name);
    assert(found, `OS側の木に「${name}」が見つかりません`);
    return found;
  };
  const uiState = async () => JSON.parse((await call('read', { tabId: opened.tabId, selector: '#state' })).text);
  try {
    await check('ui-windows', async () => {
      if (!first.ok) await driver({ op: 'windows' });
      assert(first.result.total >= 1, 'ウィンドウが1件もありません');
    });
    await check('ui-tree', async () => {
      before = await front();
      opened = await call('open', { url: `${url}?ui=${token}`, window: true });
      assert(Number.isInteger(opened.windowId), 'windowIdが返りません');
      // 開いた直後はページの中身がまだ木に出ていないことがあるので、出るまで待つ。
      const deadline = Date.now() + 10000;
      for (;;) {
        await locate();
        if (window !== undefined) {
          const found = (await read('ui-press')).elements.find((item) => item.name === 'OS操作ボタン' && item.area === 'web');
          if (found) {
            assert(/^\d+(\.\d+)*:[^\s:]+:[0-9a-f]{4}$/.test(found.ref), `refの形が違います: ${found.ref}`);
            return;
          }
        }
        assert(Date.now() < deadline, window === undefined ? '専用ウィンドウがOS側の一覧に出ません' : 'ページのボタンがOS側の木に出ません');
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    });
    await check('ui-guard', async () => {
      const button = await find('ui-press', 'OS操作ボタン');
      const input = await find('ui-input', 'OS操作入力');
      const blocked = await ui({ op: 'press', window, ref: button.ref });
      assert(!blocked.ok && blocked.error.code === 'NEEDS_CONFIRMATION', 'フラグなしのpressが拒否されません');
      const unselected = await ui({ op: 'select', window, ref: button.ref });
      assert(!unselected.ok && unselected.error.code === 'NEEDS_CONFIRMATION', 'フラグなしのselectが拒否されません');
      const set = await ui({ op: 'setValue', window, ref: input.ref, text: 'blocked' });
      assert(!set.ok && set.error.code === 'INPUT_BLOCKED', 'フラグなしのset-valueが拒否されません');
      const state = await uiState();
      assert(state.uiPressed === undefined && state.uiValue === undefined, '拒否した操作がページに届いています');
    });
    await check('ui-press', async () => {
      const button = await find('ui-press', 'OS操作ボタン');
      pressed = await driver({ op: 'press', window, ref: button.ref, userApproved: true });
      assert(pressed.pressed?.ref === button.ref, 'pressの結果が違います');
      assert((await uiState()).uiPressed === 'true', 'ボタンが押されていません');
    });
    await check('ui-set-value', async () => {
      const input = await find('ui-input', 'OS操作入力');
      await driver({ op: 'setValue', window, ref: input.ref, text: 'bridge-ui', userInstructed: true });
      assert((await uiState()).uiValue === 'bridge-ui', '入力欄に値が入っていません');
      // OS側の木は、ページの変更から遅れて更新されることがある。
      const deadline = Date.now() + 3000;
      for (;;) {
        const seen = (await find('ui-input', 'OS操作入力')).value;
        if (seen === 'bridge-ui') break;
        assert(Date.now() < deadline, `OS側から見た入力欄の値が変わっていません: ${JSON.stringify(seen)}`);
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    });
    await check('ui-no-focus-steal', async () => {
      assert(before !== undefined, '開く前の状態を記録できていません');
      assert(pressed?.foregroundChanged === false, 'pressのあと前面のウィンドウを元へ戻せていません');
      // Windowsのpressはブラウザを一度前面に出してから戻すので、ブラウザの中のフォーカスは前後で変わる。
      if (isWindows) return;
      assert(await front() === before, '最前面のウィンドウが変わりました');
    });
  } finally {
    if (opened) await call('close', { tabId: opened.tabId }).catch(() => {});
  }
}

async function runSelftest({ entry, request, ui, output = process.stdout }) {
  const fixture = fs.readFileSync(path.resolve(__dirname, '../test/fixtures/selftest.html'));
  const cookieName = `bridge_http_only_${Date.now()}`;
  let posts = 0;
  const server = http.createServer((incoming, response) => {
    if (incoming.method === 'POST' && incoming.url === '/submit') {
      posts += 1;
      incoming.resume();
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('posted');
      return;
    }
    const parsed = new URL(incoming.url, 'http://127.0.0.1');
    const assets = { '/bridge-panels/panels.js': ['panels.js.txt', 'text/javascript'], '/bridge-panels/panels.css': ['panels.css', 'text/css'], '/bridge-panels/sw.js': ['panels-sw.js.txt', 'text/javascript'] };
    if (assets[parsed.pathname]) {
      const [file, mime] = assets[parsed.pathname];
      response.writeHead(200, { 'content-type': mime, 'cache-control': 'no-store' });
      response.end(fs.readFileSync(path.resolve(__dirname, '../test/fixtures', file)));
      return;
    }
    if (parsed.pathname === '/bridge-panels/cookie') {
      response.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': `${cookieName}=http-only-fixture; Path=/bridge-panels/; HttpOnly; SameSite=Lax` });
      response.end('cookie');
      return;
    }
    if (parsed.pathname === '/bridge-panels/probe') {
      response.writeHead(200, { 'content-type': 'application/json', 'x-api-key': 'fixture-secret' });
      response.end('{"ordinary":"visible-fixture"}');
      return;
    }
    if (incoming.url === '/probe') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
      return;
    }
    if (parsed.pathname === '/' || parsed.pathname === '/selftest.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(fixture);
      return;
    }
    response.writeHead(404);
    response.end('not found');
  });

  const failures = [];
  let tabId;
  let debugging = false;
  let focusChanged = false;
  const port = await listen(server);
  const url = `http://127.0.0.1:${port}/selftest.html`;

  const call = async (cmd, args = {}) => {
    const response = await request(entry.socket, cmd, args);
    if (!response.ok) {
      const error = new Error(`${response.error.code}: ${response.error.message}`);
      error.remote = response.error;
      throw error;
    }
    return response.result;
  };
  const raw = (cmd, args = {}) => request(entry.socket, cmd, args);
  const pageState = async () => JSON.parse((await call('read', { tabId, selector: '#state' })).text);
  const inspectFocus = async () => {
    const tabs = (await call('tabs')).tabs;
    // 利用者が自分でタブやアプリを切り替えても落ちないよう、テスト用タブが前面に出たかだけを見る。
    if (tabs.some((tab) => tab.tabId === tabId && tab.active)) focusChanged = true;
  };
  const evaluate = async (expression) => (await call('eval', { tabId, expression })).value;
  const element = async (text) => {
    const result = await call('elements', { tabId });
    const found = result.elements?.find((candidate) => candidate.text === text);
    assert(found, `要素「${text}」が見つかりません`);
    return found;
  };
  const check = async (name, action) => {
    try {
      assert(tabId !== undefined, 'テスト用タブを開けていません');
      await action();
      await inspectFocus();
      output.write(`${name}\tok\n`);
    } catch (error) {
      failures.push(name);
      output.write(`${name}\tNG\t${reason(error)}\n`);
    }
  };

  try {
    try {
      tabId = (await call('open', { url })).tabId;
    } catch (error) {
      output.write(`open\tNG\t${reason(error)}\n`);
    }

    await check('group', async () => {
      const tab = (await call('tabs')).tabs.find((item) => item.tabId === tabId);
      assert(Number.isInteger(tab?.groupId) && tab.groupId >= 0, 'Bridgeグループに入っていません');
    });
    await check('screenshot-bg', async () => {
      const tab = (await call('tabs')).tabs.find((item) => item.tabId === tabId);
      assert(tab && !tab.active, 'テスト用タブが前面です');
      const shot = await call('screenshot', { tabId });
      const png = Buffer.from(shot.dataUrl?.split(',')[1] || '', 'base64');
      assert(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'PNGではありません');
    });
    await check('read', async () => {
      const result = await call('read', { tabId });
      assert(result.text?.includes('chrome-bridge selftest'), 'テストページを読めません');
    });
    await check('elements', async () => {
      const result = await call('elements', { tabId });
      assert(result.elements?.length >= 6, '必要な操作要素が不足しています');
    });
    await check('scroll', async () => {
      const result = await call('scroll', { tabId, to: 'bottom' });
      // 裏のタブではscrollイベントが発火しないので、イベントではなく実際の位置で確かめる。
      assert(result.scroll?.y > 0, 'スクロール位置が動いていません');
      assert((await call('read', { tabId })).scroll.y > 0, 'スクロールがページに届いていません');
    });
    await check('click', async () => {
      const target = await element('表示切替');
      await call('click', { tabId, ref: target.ref });
      assert((await pageState()).clicked === 'true', '表示が切り替わっていません');
    });
    await check('click-guard', async () => {
      const target = await element('送信');
      const response = await raw('click', { tabId, ref: target.ref });
      assert(!response.ok && response.error.code === 'NEEDS_CONFIRMATION', '危険なクリックが拒否されません');
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert(posts === 0, 'POSTが送信されました');
    });
    await check('input-guard', async () => {
      const target = await element('テキスト入力');
      const response = await raw('click', { tabId, ref: target.ref });
      assert(!response.ok && response.error.code === 'INPUT_BLOCKED', '入力欄クリックが拒否されません');
    });
    await check('click-real', async () => {
      const target = await element('実クリック');
      await call('click', { tabId, ref: target.ref, real: true });
      assert((await pageState()).realClicked === 'true', '実クリックが届いていません');
    });
    await check('click-xy', async () => {
      await call('click', { tabId, x: 60, y: 25 });
      assert((await pageState()).xyClicked === 'true', '座標クリックが届いていません');
    });
    await check('hover', async () => {
      const target = await element('ホバー対象');
      await call('hover', { tabId, ref: target.ref });
      assert((await pageState()).hovered === 'true', 'ホバーが届いていません');
    });
    await check('key', async () => {
      await call('key', { tabId, key: 'Escape' });
      assert((await pageState()).key === 'Escape', 'Escapeが届いていません');
    });
    await check('key-guard', async () => {
      const target = await element('テキスト入力');
      await call('click', { tabId, ref: target.ref, allowInput: true, real: true });
      const response = await raw('key', { tabId, key: 'Enter' });
      assert(!response.ok && response.error.code === 'NEEDS_CONFIRMATION', 'form内のEnterが拒否されません');
    });
    await check('type', async () => {
      const target = await element('テキスト入力');
      await call('type', { tabId, ref: target.ref, text: 'bridge-text', userInstructed: true });
      assert((await pageState()).textValue === 'bridge-text', '文字が入りません');
    });
    await check('type-real', async () => {
      const target = await element('実入力');
      await call('type', { tabId, ref: target.ref, text: 'bridge-real', userInstructed: true, real: true });
      assert((await pageState()).realValue === 'bridge-real', '実入力が入りません');
    });
    await check('eval', async () => {
      assert(await evaluate('6 * 7') === 42, '式の評価結果が違います');
    });
    await check('console', async () => {
      await call('debugStart', { tabId });
      debugging = true;
      await evaluate('window.runDebugSignals()');
      const result = await call('console', { tabId, pattern: 'selftest-console' });
      assert(result.messages?.some((message) => message.text.includes('selftest-console')), 'console.logを取得できません');
    });
    await check('network', async () => {
      const result = await call('network', { tabId, pattern: '/probe' });
      assert(result.requests?.some((requestItem) => requestItem.url.includes('/probe')), 'fetchを取得できません');
    });
    await check('nav', async () => {
      await call('nav', { tabId, action: 'reload' });
      const result = await call('read', { tabId });
      assert(result.text?.includes('chrome-bridge selftest'), '再読み込み後に読めません');
    });
    await require('./devtools-selftest').runDevtoolsSelftest({ call, raw, check, evaluate, tabId, url, cookieName });
    let selfId;
    await check('extensions-list', async () => {
      const result = await call('extensions');
      selfId = result.extensions?.find((item) => item.isSelf)?.id;
      assert(selfId, '自分自身が一覧にありません');
    });
    await check('extensions-guard', async () => {
      assert(selfId, '自分自身のidを取得できていません');
      const response = await raw('extensions', { action: 'disable', id: selfId });
      assert(!response.ok && response.error.code === 'INPUT_BLOCKED', 'フラグなしの無効化が拒否されません');
    });
    await check('extensions-uninstall-guard', async () => {
      assert(selfId, '自分自身のidを取得できていません');
      const blocked = await raw('extensions', { action: 'uninstall', id: selfId });
      assert(!blocked.ok && blocked.error.code === 'INPUT_BLOCKED', 'フラグなしの削除が拒否されません');
      const self = await raw('extensions', { action: 'uninstall', id: selfId, userInstructed: true });
      assert(!self.ok && self.error.code === 'BAD_ARGS', '自分自身の削除が拒否されません');
    });
    await check('extensions-open', async () => {
      assert(selfId, '自分自身のidを取得できていません');
      const opened = await call('extensions', { action: 'open', id: selfId, page: 'path', path: 'popup.html' });
      try {
        assert(opened.url === `chrome-extension://${selfId}/popup.html`, `開いたURLが違います: ${opened.url}`);
      } finally {
        assert((await call('close', { tabId: opened.tabId })).closed === true, '開いたタブを閉じられません');
      }
    });
    let bookmarkId;
    await check('bookmarks-tree', async () => {
      const result = await call('bookmarks', { action: 'tree', folder: '0', depth: 1 });
      const folder = result.nodes?.find((item) => item.parentId === '0' && item.url === null);
      assert(folder, 'ルート直下のフォルダがありません');
      assert(folder.locked === true, 'ルート直下のフォルダがlockedではありません');
      bookmarkId = folder.id;
    });
    await check('bookmarks-guard', async () => {
      assert(bookmarkId, 'ガード確認用のブックマークidを取得できていません');
      const response = await raw('bookmarks', { action: 'remove', id: bookmarkId });
      assert(!response.ok && response.error.code === 'INPUT_BLOCKED', 'フラグなしの削除が拒否されません');
    });
    await runUiSelftest({ call, ui, check, url, output });
    await check('no-focus-steal', async () => {
      await inspectFocus();
      assert(!focusChanged, 'テスト用タブが前面に出ました');
    });
  } finally {
    if (debugging && tabId !== undefined) await raw('debugStop', { tabId }).catch(() => {});
    if (tabId !== undefined) await raw('close', { tabId }).catch(() => {});
    await stop(server);
  }

  const resultResponse = await raw('selftestResult', {
    chromeVersion: entry.browser.chromeVersion,
    ok: failures.length === 0,
    failures,
  });
  if (!resultResponse.ok) {
    output.write(`selftestResult\tNG\t${resultResponse.error.code}: ${resultResponse.error.message}\n`);
    return 1;
  }
  return failures.length === 0 ? 0 : 1;
}

module.exports = { runSelftest };
