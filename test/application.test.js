const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function event() {
  const listeners = new Set();
  return { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn), emit: (...args) => { for (const fn of listeners) fn(...args); } };
}

function setup() {
  const calls = [];
  const tab = { id: 1, windowId: 10, active: true, url: 'https://example.com', status: 'complete' };
  const port = { onMessage: event(), onDisconnect: event(), postMessage() {} };
  const chrome = {
    runtime: { id: 'ext', onMessage: event(), onStartup: event(), onInstalled: event(), connectNative: () => port, getManifest: () => ({ version: '1' }) },
    alarms: { onAlarm: event(), create() {} },
    storage: { local: { get: (key, cb) => cb({}), set: (data, cb) => cb() } },
    identity: { getProfileUserInfo: (args, cb) => cb({}) },
    extension: { isAllowedIncognitoAccess: (cb) => cb(false) },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    windows: { getAll: (args, cb) => cb([{ tabs: [tab] }]) },
    tabs: {
      onRemoved: event(), onUpdated: event(), get: (id, cb) => cb(tab),
      captureVisibleTab: (id, args, cb) => { calls.push(['visible']); cb('visible-png'); },
      reload: async (id) => { calls.push(['reload']); chrome.tabs.onUpdated.emit(id, { status: 'complete' }); },
    },
    debugger: {
      onDetach: event(), onEvent: event(),
      attach: async () => { calls.push(['attach']); },
      detach: async (target) => { calls.push(['detach']); chrome.debugger.onDetach.emit(target); },
      sendCommand: async (target, method, params) => {
        calls.push([method, params]);
        if (method === 'Runtime.evaluate') return { result: { value: { innerWidth: 390, innerHeight: 844 } } };
        if (method === 'Page.captureScreenshot') return { data: 'cG5n' };
        if (method === 'Page.getLayoutMetrics') return { cssContentSize: { x: 0, y: 0, width: 390, height: 3000 }, contentSize: { x: 0, y: 0, width: 1170, height: 9000 } };
        if (method === 'Page.reload') chrome.tabs.onUpdated.emit(target.tabId, { status: 'complete' });
        if (method === 'Network.getResponseBody') return { body: 'hello world', base64Encoded: false };
        return {};
      },
    },
  };
  const context = vm.createContext({ chrome, URL, setTimeout, clearTimeout, navigator: { userAgent: 'Chrome/142.0' }, crypto: { randomUUID: () => 'id' }, TextDecoder, Uint8Array, atob });
  context.importScripts = (...files) => { for (const file of files) vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension', file), 'utf8'), context); };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/background.js'), 'utf8'), context);
  if (typeof context.cookies !== 'function') vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/application.js'), 'utf8'), context);
  return { chrome, context, tab, calls, app: (name, args = {}) => context[name]({ tabId: 1, ...args }), run: (cmd, args = {}) => context.dispatch({ id: 'test', cmd, args: { tabId: 1, ...args } }) };
}

const plain = (value) => JSON.parse(JSON.stringify(value));


function applicationFixture() {
  const harness = setup();
  const { chrome, calls } = harness;
  const original = chrome.debugger.sendCommand;
  const store = new Map([['visible', 'hello'], ['auth_token', 'secret'], ['data', '{"nested":{"password":"hidden","safe":"yes"}}'], ['jwt', 'eyJabc.def.ghi']]);
  const cookies = [{ name: 'httpOnly', value: 'private', domain: 'example.com', path: '/', httpOnly: true, secure: true, sameSite: 'Lax', expires: -1, size: 15 }];
  const entry = { requestURL: 'https://example.com/data', requestMethod: 'GET', requestHeaders: [{ name: 'Authorization', value: 'secret' }], responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], responseStatus: 200 };
  const handlers = {
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'frame', url: 'https://example.com/page' } } }),
    'Storage.getStorageKeyForFrame': () => ({ storageKey: 'https://example.com/' }),
    'Network.getCookies': () => ({ cookies }),
    'Network.getAllCookies': () => ({ cookies }),
    'Network.setCookie': () => ({ success: true }),
    'DOMStorage.getDOMStorageItems': () => ({ entries: [...store] }),
    'DOMStorage.setDOMStorageItem': params => { store.set(params.key, params.value); return {}; },
    'DOMStorage.removeDOMStorageItem': params => { store.delete(params.key); return {}; },
    'DOMStorage.clear': () => { store.clear(); return {}; },
    'IndexedDB.requestDatabaseNames': () => ({ databaseNames: ['db'] }),
    'IndexedDB.requestDatabase': () => ({ databaseWithObjectStores: { name: 'db', version: 1, objectStores: [{ name: 'items', indexes: [{ name: 'by_name' }] }] } }),
    'IndexedDB.requestData': () => ({ objectStoreDataEntries: [{ key: { value: 'safe' }, primaryKey: { value: 'safe' }, value: { objectId: 'row' } }], hasMore: true }),
    'Runtime.callFunctionOn': () => ({ result: { value: { nested: { secret: 'hidden', safe: 'shown' } } } }),
    'CacheStorage.requestCacheNames': () => ({ caches: [{ cacheId: 'cache', cacheName: 'test', securityOrigin: 'https://example.com', storageKey: 'https://example.com/' }] }),
    'CacheStorage.requestEntries': () => ({ cacheDataEntries: [entry], returnCount: 1 }),
    'CacheStorage.requestCachedResponse': () => ({ response: { body: Buffer.from('{"safe":"hello","password":"hidden"}').toString('base64') } }),
    'Storage.getUsageAndQuota': () => ({ usage: 12, quota: 10000, usageBreakdown: [{ storageType: 'indexeddb', usage: 12 }] }),
    'ServiceWorker.enable': () => {
      chrome.debugger.onEvent.emit({ tabId: 1 }, 'ServiceWorker.workerRegistrationUpdated', { registrations: [{ registrationId: 'sw', scopeURL: 'https://example.com/', isDeleted: false }, { registrationId: 'other', scopeURL: 'https://other.example/' }] });
      chrome.debugger.onEvent.emit({ tabId: 1 }, 'ServiceWorker.workerVersionUpdated', { versions: [{ versionId: 'v', registrationId: 'sw', scriptURL: 'https://example.com/sw.js', status: 'activated', runningStatus: 'running' }] });
      return {};
    },
  };
  chrome.debugger.sendCommand = async (target, method, params) => {
    if (handlers[method]) { calls.push([method, params, target]); return handlers[method](params, target); }
    return original(target, method, params);
  };
  return { ...harness, handlers, store, cookies, entry };
}

test('Applicationの全変更は明示フラグがなければCDP接続前に拒否する', async () => {
  const { app, calls } = applicationFixture();
  const mutations = [
    ['cookies', { action: 'set', name: 'n', value: 'v' }], ['cookies', { action: 'delete', name: 'n' }], ['cookies', { action: 'clear' }],
    ['storage', { area: 'local', action: 'set', key: 'k', value: '' }], ['storage', { area: 'session', action: 'delete', key: 'k' }], ['storage', { area: 'local', action: 'clear' }],
    ['indexeddb', { action: 'clear', database: 'db', store: 's' }], ['indexeddb', { action: 'delete', database: 'db' }],
    ['cache', { action: 'delete', cacheId: 'cache' }], ['cache', { action: 'delete-entry', cacheId: 'cache', url: 'https://example.com/data' }],
    ['serviceWorker', { action: 'unregister', scope: 'https://example.com/' }], ['serviceWorker', { action: 'update', scope: 'https://example.com/' }], ['storageClear', {}],
  ];
  for (const [name, args] of mutations) {
    for (const value of [undefined, false]) await assert.rejects(app(name, { ...args, userInstructed: value }), { code: 'INPUT_BLOCKED' });
    await assert.rejects(app(name, { ...args, userInstructed: 'true' }), { code: 'BAD_ARGS' });
  }
  assert.equal(calls.length, 0);
});

test('CookieはHttpOnly含む属性を保持し、値だけ伏せてURL/allと変更をCDPへ渡す', async () => {
  const { app, calls } = applicationFixture();
  const result = await app('cookies');
  assert.deepEqual(plain(result.cookies[0].value), { length: 7 });
  assert.equal(result.cookies[0].httpOnly, true);
  assert.equal(result.cookies[0].sameSite, 'Lax');
  assert.deepEqual(plain(calls.find(([method]) => method === 'Network.getCookies')[1]), { urls: ['https://example.com'] });
  assert.equal((await app('cookies', { all: true, reveal: true })).cookies[0].value, 'private');
  await app('cookies', { action: 'set', name: 'n', value: '', domain: 'example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Strict', expires: 99, userInstructed: true });
  assert.deepEqual(plain(calls.find(([method]) => method === 'Network.setCookie')[1]), { name: 'n', value: '', domain: 'example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Strict', expires: 99 });
  await app('cookies', { action: 'delete', name: 'n', url: 'https://example.com/path', userInstructed: true });
  await app('cookies', { action: 'clear', userInstructed: true });
  assert.ok(calls.some(([name]) => name === 'Storage.clearCookies'));
  assert.ok(!calls.some(([name]) => name === 'Target.attachToBrowserTarget'));
});

test('Storageは最上位storageKeyとareaを使い、get/set/delete/clearと再帰redactionに対応する', async () => {
  const { app, calls, store } = applicationFixture();
  const result = await app('storage', { area: 'local' });
  const values = Object.fromEntries(result.entries.map(item => [item.key, item.value]));
  assert.equal(values.visible, 'hello');
  assert.deepEqual(plain(values.auth_token), { length: 6 });
  assert.deepEqual(JSON.parse(values.data), { nested: { password: { length: 6 }, safe: 'yes' } });
  assert.deepEqual(plain(calls.find(([method]) => method === 'DOMStorage.getDOMStorageItems')[1]), { storageId: { storageKey: 'https://example.com/', isLocalStorage: true } });
  assert.equal((await app('storage', { area: 'session', action: 'get', key: 'auth_token', reveal: true })).value, 'secret');
  assert.equal((await app('storage', { area: 'session', action: 'get', key: 'missing' })).found, false);
  await app('storage', { area: 'local', action: 'set', key: '', value: '', userInstructed: true });
  assert.equal(store.get(''), '');
  await app('storage', { area: 'local', action: 'delete', key: 'visible', userInstructed: true });
  assert.equal(store.has('visible'), false);
  await app('storage', { area: 'local', action: 'clear', userInstructed: true });
  assert.equal(store.size, 0);
  assert.equal(calls.filter(([name]) => name === 'DOMStorage.enable').length, calls.filter(([name]) => name === 'DOMStorage.disable').length);
});

test('共通redactionはJWT/キー名を判定しrevealで解除、深いJSONと大きい値の長さを維持する', async () => {
  const { context, app, store } = applicationFixture();
  assert.deepEqual(plain(context.applicationRedact({ normal: 'eyJabc.def.ghi', api_key: 'secret', safe: 'visible' })), { normal: { length: 14 }, api_key: { length: 6 }, safe: 'visible' });
  const data = { normal: 'eyJabc.def.ghi', api_key: 'secret' };
  assert.deepEqual(plain(context.applicationRedact(data, '', true)), data);
  store.set('huge', 'x'.repeat(300000));
  const result = await app('storage', { area: 'local' });
  assert.equal(result.total, 5);
  assert.equal(result.truncated, true);
  assert.equal(result.entries.find(item => item.key === 'huge').value.totalChars, 300000);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024 * 1024);
  let nested = { password: 'hidden' };
  for (let index = 0; index < 100; index++) nested = { nested };
  store.clear(); store.set('deep', JSON.stringify(nested));
  const deep = await app('storage', { area: 'local' });
  assert.ok(!JSON.stringify(deep).includes('hidden'));
});

test('IndexedDBはstore/index/schema/ページングを返し、RemoteObjectを解放する', async () => {
  const { app, calls, handlers } = applicationFixture();
  assert.deepEqual(plain((await app('indexeddb')).databases), ['db']);
  assert.equal((await app('indexeddb', { action: 'schema', database: 'db' })).database.objectStores[0].indexes[0].name, 'by_name');
  const result = await app('indexeddb', { action: 'records', database: 'db', store: 'items', index: 'by_name', skip: 2, limit: 3 });
  assert.equal(result.hasMore, true);
  assert.deepEqual(plain(result.entries[0].value), { nested: { secret: { length: 6 }, safe: 'shown' } });
  assert.deepEqual(plain(calls.find(([method]) => method === 'IndexedDB.requestData')[1]), { storageKey: 'https://example.com/', databaseName: 'db', objectStoreName: 'items', indexName: 'by_name', skipCount: 2, pageSize: 3 });
  assert.ok(calls.some(([name, args]) => name === 'Runtime.releaseObject' && args.objectId === 'row'));
  handlers['Runtime.callFunctionOn'] = () => { throw new Error('failure'); };
  const before = calls.filter(([name]) => name === 'Runtime.releaseObject').length;
  await assert.rejects(app('indexeddb', { action: 'records', database: 'db', store: 'items' }), { code: 'DEBUGGER_FAILED' });
  assert.equal(calls.filter(([name]) => name === 'Runtime.releaseObject').length, before + 1);
  assert.equal(calls.filter(([name]) => name === 'IndexedDB.enable').length, calls.filter(([name]) => name === 'IndexedDB.disable').length);
});

test('Cacheは所属originを検証し、一覧/本文/削除・MIME・redaction・切詰めに対応する', async () => {
  const { app, calls, entry } = applicationFixture();
  assert.equal((await app('cache')).caches[0].cacheId, 'cache');
  const entries = await app('cache', { action: 'entries', cacheId: 'cache' });
  assert.equal(entries.total, 1);
  assert.deepEqual(plain(entries.entries[0].requestHeaders[0].value), { length: 6 });
  const body = await app('cache', { action: 'body', cacheId: 'cache', url: entry.requestURL });
  assert.deepEqual(JSON.parse(body.body), { safe: 'hello', password: { length: 6 } });
  assert.equal(body.totalChars, 36);
  const revealed = await app('cache', { action: 'body', cacheId: 'cache', url: entry.requestURL, reveal: true, maxChars: 0 });
  assert.equal(revealed.body, ''); assert.equal(revealed.truncated, true);
  entry.responseHeaders[0].value = 'image/png';
  assert.equal((await app('cache', { action: 'body', cacheId: 'cache', url: entry.requestURL })).bodyUnavailable, 'non-text');
  const before = calls.filter(([method]) => method === 'CacheStorage.deleteCache').length;
  await assert.rejects(app('cache', { action: 'delete', cacheId: 'other-origin', userInstructed: true }), { code: 'NO_SUCH_RESOURCE' });
  assert.equal(calls.filter(([method]) => method === 'CacheStorage.deleteCache').length, before);
  await app('cache', { action: 'delete-entry', cacheId: 'cache', url: entry.requestURL, userInstructed: true });
  await app('cache', { action: 'delete', cacheId: 'cache', userInstructed: true });
});

test('ServiceWorkerはイベントを取得し同originだけ返す。更新/解除後もdomainとlistenerを解除する', async () => {
  const { app, calls } = applicationFixture();
  const result = await app('serviceWorker');
  assert.equal(result.total, 1);
  assert.deepEqual(plain(result.registrations[0]), { registrationId: 'sw', scope: 'https://example.com/', scriptURL: 'https://example.com/sw.js', status: 'activated', runningStatus: 'running' });
  await assert.rejects(app('serviceWorker', { action: 'unregister', scope: 'https://other.example/', userInstructed: true }), { code: 'BAD_ARGS' });
  await app('serviceWorker', { action: 'update', scope: 'https://example.com/', userInstructed: true });
  await app('serviceWorker', { action: 'unregister', scope: 'https://example.com/', userInstructed: true });
  assert.equal(calls.filter(([name]) => name === 'ServiceWorker.enable').length, 3);
  assert.equal(calls.filter(([name]) => name === 'ServiceWorker.disable').length, 3);
});

test('usage/clearはページのoriginに限定しtypesを検証する', async () => {
  const { app, calls } = applicationFixture();
  assert.equal((await app('storageUsage')).usage, 12);
  const result = await app('storageClear', { types: 'indexeddb,cache_storage', userInstructed: true });
  assert.deepEqual(plain(result), { origin: 'https://example.com', types: 'indexeddb,cache_storage', cleared: true });
  assert.deepEqual(plain(calls.find(([method]) => method === 'Storage.clearDataForOrigin')[1]), { origin: 'https://example.com', storageTypes: 'indexeddb,cache_storage' });
  await assert.rejects(app('storageClear', { types: 'all,unknown', userInstructed: true }), { code: 'BAD_ARGS' });
});

test('Applicationはdebug/emulateとの共有接続を維持し、失敗時も自分のdomainだけdisableする', async () => {
  const { app, run, calls, handlers } = applicationFixture();
  await run('debugStart');
  await run('emulate', { preset: 'sp' });
  await app('storage', { area: 'local' });
  handlers['IndexedDB.requestDatabaseNames'] = () => { throw new Error('failure'); };
  await assert.rejects(app('indexeddb'), { code: 'DEBUGGER_FAILED' });
  assert.equal(calls.filter(([name]) => name === 'attach').length, 1);
  assert.equal(calls.filter(([name]) => name === 'detach').length, 0);
  assert.equal(calls.filter(([name]) => name === 'Runtime.disable').length, 0);
  assert.ok(calls.some(([name]) => name === 'IndexedDB.disable'));
  await run('debugStop');
  assert.equal(calls.filter(([name]) => name === 'detach').length, 0);
  await run('emulate', { reset: true });
  assert.equal(calls.filter(([name]) => name === 'detach').length, 1);
});

test('不正な引数はCDPに触れず拒否する', async () => {
  const { app, calls } = applicationFixture();
  for (const [name, args] of [
    ['cookies', { all: true, url: 'https://example.com' }], ['cookies', { sameSite: 'invalid' }], ['cookies', { reveal: 'true' }],
    ['cookies', { action: 'set', name: 'n', value: 1, userInstructed: true }], ['storage', { area: 'other' }],
    ['indexeddb', { action: 'records', database: 'db', store: 's', limit: 101 }], ['indexeddb', { skip: -1 }],
    ['cache', { action: 'body', cacheId: 'c', url: 'file:///tmp/a' }], ['cache', { maxChars: -1 }],
  ]) await assert.rejects(app(name, args), { code: 'BAD_ARGS' });
  assert.equal(calls.length, 0);
});

function isolatedFixture(harness, page) {
  harness.handlers['Page.createIsolatedWorld'] = () => ({ executionContextId: 42 });
  harness.handlers['Runtime.evaluate'] = async params => {
    assert.equal(params.contextId, 42);
    assert.equal(params.awaitPromise, true);
    const value = await vm.runInNewContext(params.expression, { location: { origin: 'https://example.com' }, URL, setTimeout, clearTimeout, ...page });
    return { result: { value } };
  };
}

test('DOMStorage未対応時はisolated world標準Storageへ切替え、同じguard/redactionを適用する', async () => {
  const harness = applicationFixture();
  const { app, handlers, calls } = harness;
  handlers['DOMStorage.enable'] = () => { throw new Error("'DOMStorage.enable' wasn't found"); };
  const values = new Map([['safe', 'visible'], ['secret', 'hidden']]);
  const storage = { get length() { return values.size; }, key: index => [...values.keys()][index], getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key), clear: () => values.clear() };
  isolatedFixture(harness, { localStorage: storage, sessionStorage: storage });
  assert.deepEqual(plain((await app('storage', { area: 'local' })).entries[1]), { key: 'secret', value: { length: 6 } });
  await app('storage', { action: 'set', area: 'session', key: 'created', value: 'new', userInstructed: true });
  assert.equal((await app('storage', { action: 'get', area: 'session', key: 'created' })).value, 'new');
  await app('storage', { action: 'delete', area: 'session', key: 'created', userInstructed: true });
  assert.equal((await app('storage', { action: 'get', area: 'session', key: 'created' })).found, false);
  await app('storage', { action: 'clear', area: 'local', userInstructed: true });
  assert.equal(values.size, 0);
  assert.ok(!calls.some(([name]) => name === 'DOMStorage.disable'));
});

test('IndexedDB未対応時はdatabases()で不存在を確認し、読み取りでDBを作らない', async () => {
  const harness = applicationFixture();
  harness.handlers['IndexedDB.enable'] = () => { throw new Error("'IndexedDB.enable' wasn't found"); };
  let opened = 0;
  isolatedFixture(harness, { indexedDB: { databases: async () => [{ name: 'existing' }], open: () => { opened++; } } });
  assert.deepEqual(plain((await harness.app('indexeddb')).databases), ['existing']);
  await assert.rejects(harness.app('indexeddb', { action: 'schema', database: 'missing' }), { code: 'NO_SUCH_RESOURCE' });
  assert.equal(opened, 0);
});

test('ServiceWorker未対応時はisolated worldの登録を使いrunningStatusを捏造しない', async () => {
  const harness = applicationFixture();
  harness.handlers['ServiceWorker.enable'] = () => { throw new Error("'ServiceWorker.enable' wasn't found"); };
  let updated = 0, unregistered = 0;
  isolatedFixture(harness, { navigator: { serviceWorker: { getRegistrations: async () => [{ scope: 'https://example.com/', active: { scriptURL: 'https://example.com/sw.js', state: 'activated' }, update: async () => updated++, unregister: async () => { unregistered++; return true; } }] } } });
  const result = await harness.app('serviceWorker');
  assert.equal(result.registrations[0].status, 'activated');
  assert.equal(result.registrations[0].runningStatus, null);
  await harness.app('serviceWorker', { action: 'update', scope: 'https://example.com/', userInstructed: true });
  await harness.app('serviceWorker', { action: 'unregister', scope: 'https://example.com/', userInstructed: true });
  assert.equal(updated, 1); assert.equal(unregistered, 1);
});
