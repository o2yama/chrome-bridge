const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const projectRoot = path.resolve(__dirname, '..');
const { listenAsHost, execCli } = require('./fixtures/support.js.txt');
const plain = (value) => JSON.parse(JSON.stringify(value));

const SELF = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const POLICY = 'c'.repeat(32);
const MISSING = 'd'.repeat(32);

function event() {
  const listeners = new Set();
  return { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn), emit: (...args) => { for (const fn of listeners) fn(...args); } };
}

function setup() {
  const calls = [];
  const tabs = new Map();
  const installed = [
    { id: OTHER, name: 'Zeta', version: '2.0', type: 'extension', enabled: true, installType: 'normal', mayDisable: true, optionsUrl: `chrome-extension://${OTHER}/options.html`, description: 'desc', homepageUrl: 'https://example.com', permissions: ['tabs'], hostPermissions: ['https://*/*'] },
    { id: SELF, name: 'Chrome Bridge', version: '1.0.0', type: 'extension', enabled: true, installType: 'development', mayDisable: true, optionsUrl: '' },
    { id: POLICY, name: 'Alpha', version: '1', type: 'theme', enabled: false, disabledReason: 'unknown', installType: 'admin', mayDisable: false, optionsUrl: '' },
  ];
  const chrome = {
    runtime: { id: SELF, onMessage: event(), onStartup: event(), onInstalled: event(), connectNative: () => ({ onMessage: event(), onDisconnect: event(), postMessage() {} }), getManifest: () => ({ version: '1.0.0' }) },
    alarms: { onAlarm: event(), create() {} },
    storage: { local: { get: (key, cb) => cb({}), set: (data, cb) => cb() } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    tabGroups: { query: async () => [], update: async () => {} },
    windows: {
      getLastFocused: async () => ({ id: 10 }),
      create: async (args) => { calls.push(['windowCreate', args]); const tab = { id: 6, windowId: 20, url: args.url, title: 'Page', status: 'complete', active: true }; tabs.set(6, tab); return { id: 20, tabs: [tab] }; },
    },
    tabs: {
      onRemoved: event(), onUpdated: event(),
      group: async (args) => { calls.push(['group', args]); return 9; },
      get: (id, cb) => cb(tabs.get(id)),
      create: async (args) => { calls.push(['create', args]); const tab = { id: 5, windowId: args.windowId, url: args.url, title: 'Page', status: 'complete', active: args.active }; tabs.set(5, tab); return tab; },
      remove: async (id) => { tabs.delete(id); chrome.tabs.onRemoved.emit(id); },
    },
    debugger: { onEvent: event(), onDetach: event() },
    management: {
      getAll: async () => installed.map((item) => ({ ...item })),
      setEnabled: async (id, enabled) => { calls.push(['setEnabled', id, enabled]); installed.find((item) => item.id === id).enabled = enabled; },
    },
  };
  const context = vm.createContext({ chrome, navigator: { userAgent: 'Chrome/142.0.0.0' }, crypto: { randomUUID: () => 'test-id' }, URL, setTimeout, clearTimeout });
  context.importScripts = (...files) => { for (const file of files) vm.runInContext(fs.readFileSync(path.join(projectRoot, 'extension', file), 'utf8'), context); };
  vm.runInContext(fs.readFileSync(path.join(projectRoot, 'extension/background.js'), 'utf8'), context);
  const run = (args = {}) => context.dispatch({ id: 'test', cmd: 'extensions', args });
  return { chrome, calls, context, run };
}

test('listは全件を名前順に整形し、getは詳細を足す', async () => {
  const { run } = setup();
  const list = plain(await run());
  assert.equal(list.total, 3);
  assert.deepEqual(list.extensions.map((item) => item.name), ['Alpha', 'Chrome Bridge', 'Zeta']);
  assert.deepEqual(list.extensions[0], { id: POLICY, name: 'Alpha', version: '1', type: 'theme', enabled: false, installType: 'admin', mayDisable: false, disabledReason: 'unknown', optionsUrl: '', isSelf: false });
  assert.equal(list.extensions[1].isSelf, true);
  assert.equal(list.extensions[2].disabledReason, null);
  assert.deepEqual(plain(await run({ action: 'list' })), list);

  const detail = plain(await run({ action: 'get', id: OTHER }));
  assert.deepEqual(detail, { ...list.extensions[2], description: 'desc', homepageUrl: 'https://example.com', permissions: ['tabs'], hostPermissions: ['https://*/*'] });
  assert.deepEqual(plain(await run({ action: 'get', id: SELF })).permissions, []);
});

test('引数の検証と存在しないid', async () => {
  const { run } = setup();
  await assert.rejects(run({ action: 'remove', id: OTHER }), { code: 'BAD_ARGS' });
  for (const id of [undefined, '', 'abc', 'q'.repeat(32), 'A'.repeat(32), 'b'.repeat(33), 5]) {
    for (const action of ['get', 'enable', 'disable', 'open']) {
      await assert.rejects(run({ action, id, userInstructed: true, page: 'details' }), { code: 'BAD_ARGS' }, `${action} ${id}`);
    }
  }
  await assert.rejects(run({ action: 'get', id: MISSING }), { code: 'NO_SUCH_EXTENSION' });
  await assert.rejects(run({ action: 'enable', id: MISSING, userInstructed: true }), { code: 'NO_SUCH_EXTENSION' });
  await assert.rejects(run({ action: 'open', id: MISSING, page: 'details' }), { code: 'NO_SUCH_EXTENSION' });
});

test('enable / disable のガードは副作用の前に効く', async () => {
  const { run, calls, chrome } = setup();
  for (const flag of [{}, { userInstructed: false }, { userInstructed: 'true' }]) {
    for (const id of [OTHER, SELF, POLICY, MISSING]) {
      await assert.rejects(run({ action: 'disable', id, ...flag }), { code: 'INPUT_BLOCKED' });
      await assert.rejects(run({ action: 'enable', id, ...flag }), { code: 'INPUT_BLOCKED' });
    }
  }
  await assert.rejects(run({ action: 'disable', id: SELF, userInstructed: true }), { code: 'BAD_ARGS' });
  await assert.rejects(run({ action: 'enable', id: SELF, userInstructed: true }), { code: 'BAD_ARGS' });
  await assert.rejects(run({ action: 'disable', id: POLICY, userInstructed: true }), { code: 'EXTENSION_LOCKED' });
  assert.equal(calls.some((call) => call[0] === 'setEnabled'), false);

  assert.deepEqual(plain(await run({ action: 'disable', id: OTHER, userInstructed: true })), { id: OTHER, enabled: false });
  assert.deepEqual(plain(await run({ action: 'enable', id: OTHER, userInstructed: true })), { id: OTHER, enabled: true });
  assert.deepEqual(calls.filter((call) => call[0] === 'setEnabled'), [['setEnabled', OTHER, false], ['setEnabled', OTHER, true]]);

  chrome.management.setEnabled = async () => { throw new Error('Extension can only be enabled by a user gesture.'); };
  await assert.rejects(
    run({ action: 'enable', id: POLICY, userInstructed: true }),
    (error) => error.code === 'EXTENSION_LOCKED' && error.detail.cause === 'Extension can only be enabled by a user gesture.',
  );
});

test('openの遷移先、所有権、非アクティブ既定とfront', async () => {
  const { run, calls, context } = setup();
  const dispatch = (cmd, args) => context.dispatch({ id: 'test', cmd, args });
  const created = () => plain(calls.filter((call) => call[0] === 'create').at(-1)[1]);

  let result = plain(await run({ action: 'open', id: OTHER, page: 'details' }));
  assert.deepEqual(result, { tabId: 5, url: `chrome://extensions/?id=${OTHER}`, title: 'Page' });
  assert.deepEqual(created(), { windowId: 10, url: `chrome://extensions/?id=${OTHER}`, active: false });
  assert.equal(calls.filter((call) => call[0] === 'group').length, 1);
  assert.equal((await dispatch('close', { tabId: 5 })).closed, true);

  await run({ action: 'open', id: OTHER, page: 'options', front: true });
  assert.deepEqual(created(), { windowId: 10, url: `chrome-extension://${OTHER}/options.html`, active: true });
  await dispatch('close', { tabId: 5 });

  for (const input of ['popup.html', '/popup.html', '//pages/a.html?x=1#y']) {
    await run({ action: 'open', id: SELF, page: 'path', path: input });
    assert.equal(created().url, `chrome-extension://${SELF}/${input.replace(/^\/+/, '')}`);
    await dispatch('close', { tabId: 5 });
  }
  assert.equal(calls.filter((call) => call[0] === 'create').length, 5);
});

test('openの不正なpage・pathと設定ページなしは、タブを作らずに拒否する', async () => {
  const { run, calls } = setup();
  await assert.rejects(run({ action: 'open', id: OTHER }), { code: 'BAD_ARGS' });
  await assert.rejects(run({ action: 'open', id: OTHER, page: 'store' }), { code: 'BAD_ARGS' });
  await assert.rejects(run({ action: 'open', id: OTHER, page: 'details', front: 'yes' }), { code: 'BAD_ARGS' });
  const bad = [undefined, '', '/', '../x.html', 'a/../b.html', 'a/..', '%2e%2e/x', '%2E%2e/x', 'https://example.com/x', 'javascript:alert(1)', 'a//b', 'a\\b', `chrome-extension://${SELF}/popup.html`, 5];
  for (const value of bad) {
    await assert.rejects(run({ action: 'open', id: OTHER, page: 'path', path: value }), { code: 'BAD_ARGS' }, String(value));
  }
  await assert.rejects(run({ action: 'open', id: SELF, page: 'options' }), { code: 'NO_SUCH_RESOURCE' });
  assert.equal(calls.some((call) => call[0] === 'create'), false);
});

test('windowは専用ウィンドウを作って所有し、グループに入れず、front等との併用を拒否する', async () => {
  const { run, calls, context } = setup();
  const dispatch = (cmd, args) => context.dispatch({ id: 'test', cmd, args });
  const windowsCreated = () => calls.filter((call) => call[0] === 'windowCreate').map((call) => plain(call[1]));

  let result = plain(await run({ action: 'open', id: OTHER, page: 'details', window: true }));
  assert.deepEqual(result, { tabId: 6, url: `chrome://extensions/?id=${OTHER}`, title: 'Page', windowId: 20 });
  assert.deepEqual(windowsCreated(), [{ url: `chrome://extensions/?id=${OTHER}`, focused: false }]);
  assert.equal((await dispatch('close', { tabId: 6 })).closed, true);
  await assert.rejects(dispatch('close', { tabId: 6 }));

  result = plain(await dispatch('open', { url: 'http://127.0.0.1:1/x', window: true }));
  assert.deepEqual(result, { tabId: 6, url: 'http://127.0.0.1:1/x', title: 'Page', windowId: 20, reused: false });
  assert.equal((await dispatch('close', { tabId: 6 })).closed, true);
  assert.equal(calls.some((call) => call[0] === 'group' || call[0] === 'create'), false);

  const before = windowsCreated().length;
  await assert.rejects(run({ action: 'open', id: OTHER, page: 'details', window: true, front: true }), { code: 'BAD_ARGS' });
  await assert.rejects(run({ action: 'open', id: OTHER, page: 'details', window: 'yes' }), { code: 'BAD_ARGS' });
  for (const extra of [{ front: true }, { new: true }, { tabId: 5 }]) {
    await assert.rejects(dispatch('open', { url: 'http://127.0.0.1:1/x', window: true, ...extra }), { code: 'BAD_ARGS' });
  }
  await assert.rejects(dispatch('open', { url: 'http://127.0.0.1:1/x', window: 1 }), { code: 'BAD_ARGS' });
  await assert.rejects(dispatch('open', { url: 'chrome://extensions', window: true }), { code: 'BAD_ARGS' });
  assert.equal(windowsCreated().length, before);
});

// 削除の流れを待たずに試すため、タイマーと時計を偽物にしたcontextでCDPを模擬する。
function setupUninstall(pageState) {
  const base = setup();
  const { chrome, calls, context } = base;
  let now = 0;
  context.setTimeout = (fn, ms) => { now += ms || 0; return setTimeout(fn, 0); };
  context.Date = class extends Date { static now() { return now; } };
  chrome.debugger.attach = async (target) => { calls.push(['attach', target.tabId]); };
  chrome.debugger.detach = async (target) => { calls.push(['detach', target.tabId]); };
  chrome.debugger.sendCommand = async (target, method, params) => {
    calls.push(['cdp', method, params]);
    if (method !== 'Runtime.evaluate') return {};
    if (params.expression.includes('getBoundingClientRect')) return { result: { value: pageState.point } };
    return { result: { value: pageState.next() } };
  };
  return base;
}

test('uninstallのガードは副作用の前に効き、判定の順はenable / disableと同じ', async () => {
  const { run, calls } = setupUninstall({});
  for (const flag of [{}, { userInstructed: false }, { userInstructed: 'true' }]) {
    for (const id of [OTHER, SELF, POLICY, MISSING]) {
      await assert.rejects(run({ action: 'uninstall', id, ...flag }), { code: 'INPUT_BLOCKED' });
    }
  }
  await assert.rejects(run({ action: 'uninstall', id: 'abc', userInstructed: true }), { code: 'BAD_ARGS' });
  await assert.rejects(run({ action: 'uninstall', id: SELF, userInstructed: true }), { code: 'BAD_ARGS' });
  await assert.rejects(run({ action: 'uninstall', id: MISSING, userInstructed: true }), { code: 'NO_SUCH_EXTENSION' });
  await assert.rejects(run({ action: 'uninstall', id: POLICY, userInstructed: true }), { code: 'EXTENSION_LOCKED' });
  assert.deepEqual(calls, []);
});

test('uninstallは専用ウィンドウのボタンを実入力で押し、確認待ちのまま返す', async () => {
  const states = ['', '', 'called', 'called'];
  const { run, calls, context } = setupUninstall({ point: { x: 120, y: 40 }, next: () => states.shift() });
  const result = plain(await run({ action: 'uninstall', id: OTHER, userInstructed: true }));
  assert.deepEqual(result, { id: OTHER, name: 'Zeta', tabId: 6, windowId: 20, pending: true });
  assert.deepEqual(calls.filter((call) => call[0] === 'windowCreate').map((call) => plain(call[1])), [
    { url: `chrome-extension://${SELF}/uninstall.html?id=${OTHER}`, focused: false },
  ]);
  const mouse = calls.filter((call) => call[1] === 'Input.dispatchMouseEvent').map((call) => plain(call[2]));
  assert.deepEqual(mouse.map((event) => [event.type, event.x, event.y]), [['mouseMoved', 120, 40], ['mousePressed', 120, 40], ['mouseReleased', 120, 40]]);
  assert.deepEqual(calls.at(-1), ['detach', 6]);
  assert.equal(calls.some((call) => call[0] === 'group' || call[0] === 'create'), false);
  // 承認を待つ間、ページが自分で閉じるまでウィンドウは残す。
  assert.equal((await context.dispatch({ id: 'test', cmd: 'close', args: { tabId: 6 } })).closed, true);
});

test('uninstallはクリックが届かない・すぐ失敗したとき、ウィンドウを閉じてDEBUGGER_FAILEDを返す', async () => {
  const cases = [
    [{ point: { x: 1, y: 1 }, next: () => '' }, 'click did not reach the page'],
    [{ point: null, next: () => '' }, 'button not found'],
    [{ point: { x: 1, y: 1 }, next: () => 'failed:requires a user gesture' }, 'requires a user gesture'],
  ];
  for (const [pageState, cause] of cases) {
    const { run, context } = setupUninstall(pageState);
    await assert.rejects(
      run({ action: 'uninstall', id: OTHER, userInstructed: true }),
      (error) => error.code === 'DEBUGGER_FAILED' && error.detail.cause === cause && error.detail.id === OTHER,
    );
    await assert.rejects(context.dispatch({ id: 'test', cmd: 'close', args: { tabId: 6 } }), { code: 'NOT_OWNED' });
  }
});

function loadUninstallPage(search) {
  const calls = [];
  const dataset = {};
  let listener;
  let settle;
  const chrome = {
    management: { uninstall: (id, options) => { calls.push(['uninstall', id, options]); return new Promise((resolve, reject) => { settle = { resolve, reject }; }); } },
    tabs: { getCurrent: async () => ({ id: 6 }), remove: async (id) => { calls.push(['remove', id]); } },
  };
  const context = vm.createContext({
    // タイマーを渡さない。時間で閉じる処理が戻ると ReferenceError で落ちる。
    chrome, URLSearchParams,
    location: { search },
    window: { close: () => calls.push(['windowClose']) },
    document: { documentElement: { dataset }, getElementById: (id) => ({ addEventListener: (type, fn) => { if (id === 'uninstall' && type === 'click') listener = fn; } }) },
  });
  vm.runInContext(fs.readFileSync(path.join(projectRoot, 'extension/uninstall.js'), 'utf8'), context);
  return { calls, dataset, click: (event) => listener && listener(event), settle: () => settle, hasListener: () => Boolean(listener) };
}

test('uninstall.htmlは外部リソースを読まず、ボタンは実入力の1回目だけでuninstallを呼び、完了で自分を閉じる', async () => {
  const html = fs.readFileSync(path.join(projectRoot, 'extension/uninstall.html'), 'utf8');
  assert.equal(/https?:|\/\//.test(html), false);
  assert.match(html, /<script src="uninstall\.js" defer><\/script>/);
  assert.match(html, /id="uninstall"/);

  for (const search of ['', '?id=abc', `?id=${'q'.repeat(32)}`, `?id=${OTHER}x`]) {
    assert.equal(loadUninstallPage(search).hasListener(), false, search);
  }

  const page = loadUninstallPage(`?id=${OTHER}`);
  page.click({ isTrusted: false });
  assert.deepEqual(page.calls, []);
  const done = page.click({ isTrusted: true });
  page.click({ isTrusted: true });
  assert.deepEqual(plain(page.calls), [['uninstall', OTHER, { showConfirmDialog: true }]]);
  assert.equal(page.dataset.state, 'called');
  page.settle().resolve();
  await done;
  assert.equal(page.dataset.state, 'done');
  assert.deepEqual(page.calls.at(-1), ['remove', 6]);

  const canceled = loadUninstallPage(`?id=${OTHER}`);
  const failed = canceled.click({ isTrusted: true });
  canceled.settle().reject(new Error('User canceled uninstall'));
  await failed;
  assert.equal(canceled.dataset.state, 'failed:User canceled uninstall');
  assert.deepEqual(canceled.calls.at(-1), ['remove', 6]);
});

async function runCli(args, bridgeHome) {
  try {
    return { code: 0, ...(await execCli(args, { cwd: projectRoot, env: { ...process.env, CHROME_BRIDGE_HOME: bridgeHome } })) };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

test('CLIは引数を検証して転送し、helpは接続なしで成功する', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbx-'));
  fs.mkdirSync(path.join(temp, 'run'));
  const requests = [];
  const server = net.createServer((socket) => {
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      for (;;) {
        const newline = buffered.indexOf('\n');
        if (newline < 0) break;
        const request = JSON.parse(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        if (request.cmd !== 'hello') requests.push(request);
        const blocked = request.cmd === 'extensions' && request.args.action === 'disable' && !request.args.userInstructed;
        socket.write(`${JSON.stringify(blocked
          ? { id: request.id, ok: false, error: { code: 'INPUT_BLOCKED', message: 'blocked', detail: {} } }
          : { id: request.id, ok: true, result: request.cmd === 'hello' ? { instanceId: 'abababab-1', browserApp: 'Google Chrome', email: '', label: '', windows: {}, tabCount: 0 } : { echoed: true } })}\n`);
      }
    });
  });
  await listenAsHost(server, path.join(temp, 'run'), '1');
  t.after(() => { server.close(); fs.rmSync(temp, { recursive: true, force: true }); });

  const valid = [
    [[], { action: 'list' }],
    [['list', '--json'], { action: 'list' }],
    [['get', '--id', OTHER], { action: 'get', id: OTHER }],
    [['enable', '--id', OTHER, '--user-instructed'], { action: 'enable', id: OTHER, userInstructed: true }],
    [['disable', '-b', 'abab', '--id', OTHER, '--user-instructed'], { action: 'disable', id: OTHER, userInstructed: true }],
    [['uninstall', '--id', OTHER, '--user-instructed'], { action: 'uninstall', id: OTHER, userInstructed: true }],
    [['uninstall', '--id', OTHER], { action: 'uninstall', id: OTHER }],
    [['open', '--id', OTHER, '--details'], { action: 'open', id: OTHER, page: 'details' }],
    [['open', '--id', OTHER, '--options', '--front'], { action: 'open', id: OTHER, page: 'options', front: true }],
    [['open', '--id', OTHER, '--path', 'popup.html'], { action: 'open', id: OTHER, page: 'path', path: 'popup.html' }],
    [['open', '--id', OTHER, '--details', '--window'], { action: 'open', id: OTHER, page: 'details', window: true }],
  ];
  for (const [argv, expected] of valid) {
    const result = await runCli(['extensions', ...argv], temp);
    assert.equal(result.code, 0, `${argv.join(' ')}: ${result.stderr}`);
    assert.deepEqual(requests.at(-1).args, expected);
    assert.deepEqual(JSON.parse(result.stdout), argv[0] === 'uninstall' ? { echoed: true, foregroundChanged: null } : { echoed: true });
  }

  const blocked = await runCli(['extensions', 'disable', '--id', OTHER, '--json'], temp);
  assert.equal(blocked.code, 1);
  assert.equal(JSON.parse(blocked.stderr).code, 'INPUT_BLOCKED');

  const invalid = [
    ['remove'], ['list', 'extra'], ['list', '--id', OTHER], ['get'], ['get', '--id', OTHER, '--user-instructed'],
    ['enable', '--user-instructed'], ['disable', '--id', OTHER, '--front'], ['open', '--id', OTHER],
    ['open', '--id', OTHER, '--details', '--options'], ['open', '--id', OTHER, '--details', '--path', 'a.html'],
    ['uninstall', '--user-instructed'], ['uninstall', '--id', OTHER, '--window'], ['open', '--details'], ['open', '--id', OTHER, '--details', '--user-instructed'], ['list', '-t', '1'],
    ['open', '--id', OTHER, '--details', '--window', '--front'], ['get', '--id', OTHER, '--window'],
  ];
  const before = requests.length;
  for (const argv of invalid) {
    const result = await runCli(['extensions', ...argv], temp);
    assert.equal(result.code, 2, `${argv.join(' ')}: ${result.stderr}`);
  }
  assert.equal(requests.length, before);

  const missing = path.join(temp, 'missing');
  const help = await runCli(['extensions', '--help'], missing);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /^cb extensions /);
  assert.ok((await runCli(['--help'], missing)).stdout.includes('cb extensions '));
});
