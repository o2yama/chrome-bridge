const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { writeExport } = require('./export-file');

async function runDevtoolsSelftest({ call, raw, check, evaluate, tabId, url, cookieName }) {
  const origin = new URL(url).origin;
  const cookieURL = `${origin}/bridge-panels/cookie`;
  const write = { tabId, userInstructed: true };
  let cacheId;
  const local = (action, extra = {}) => call('storage', { tabId, area: 'local', action, ...extra });
  const retry = async (action, accept) => {
    let result;
    for (let attempt = 0; attempt < 30; attempt++) {
      result = await action();
      if (accept(result)) return result;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('イベントの記録が期限内に届きません');
  };
  try {
    await check('application-guards', async () => {
      const cases = [
        ['cookies', { action: 'set', name: cookieName, value: 'blocked', url: cookieURL }],
        ['cookies', { action: 'delete', name: cookieName, url: cookieURL }], ['cookies', { action: 'clear' }],
        ...['local', 'session'].flatMap(area => [
          ['storage', { area, action: 'set', key: 'bridge-test', value: 'blocked' }],
          ['storage', { area, action: 'delete', key: 'bridge-test' }], ['storage', { area, action: 'clear' }],
        ]),
        ['indexeddb', { action: 'clear', database: 'bridge-selftest', store: 'items' }],
        ['indexeddb', { action: 'delete', database: 'bridge-selftest' }],
        ['cache', { action: 'delete', cacheId: 'does-not-exist' }],
        ['cache', { action: 'delete-entry', cacheId: 'does-not-exist', url: `${origin}/bridge-panels/data` }],
        ['serviceWorker', { action: 'update', scope: `${origin}/bridge-panels/` }],
        ['serviceWorker', { action: 'unregister', scope: `${origin}/bridge-panels/` }],
        ['storageClear', { types: 'local_storage' }],
      ];
      for (const [cmd, args] of cases) for (const flag of [{}, { userInstructed: false }]) {
        const result = await raw(cmd, { tabId, ...args, ...flag });
        assert.equal(result.error?.code, 'INPUT_BLOCKED', `${cmd}/${args.action}: ${JSON.stringify(result.error)}`);
      }
    });
    await check('cookies-http-only', async () => {
      await evaluate(`fetch(${JSON.stringify(cookieURL)}).then(r => r.text())`);
      const hidden = (await call('cookies', { tabId, url: cookieURL })).cookies.find(item => item.name === cookieName);
      assert.equal(hidden?.httpOnly, true);
      assert.deepEqual(hidden.value, { length: 'http-only-fixture'.length });
      const shown = (await call('cookies', { tabId, url: cookieURL, reveal: true })).cookies.find(item => item.name === cookieName);
      assert.equal(shown.value, 'http-only-fixture');
      assert.equal(await evaluate(`document.cookie.includes(${JSON.stringify(cookieName)})`), false);
      assert((await call('cookies', { tabId, all: true })).cookies.some(item => item.name === cookieName));
    });
    await check('cookies-set-delete', async () => {
      await call('cookies', { ...write, action: 'set', name: `${cookieName}_set`, value: 'set-fixture', url: cookieURL, path: '/bridge-panels/', httpOnly: true, sameSite: 'Lax' });
      assert((await call('cookies', { tabId, url: cookieURL, reveal: true })).cookies.some(item => item.name === `${cookieName}_set` && item.value === 'set-fixture'));
      await call('cookies', { ...write, action: 'delete', name: `${cookieName}_set`, url: cookieURL });
      assert(!(await call('cookies', { tabId, url: cookieURL })).cookies.some(item => item.name === `${cookieName}_set`));
    });
    for (const area of ['local', 'session']) await check(`storage-${area}`, async () => {
      const storage = (action, args = {}) => call('storage', { tabId, area, action, ...args });
      for (const [key, value] of [['ordinary', 'visible-fixture'], ['api-key', 'private-fixture'], ['jwt-value', 'eyJhbGciOiJub25lIn0.e30.signature']]) await storage('set', { key, value, userInstructed: true });
      const entries = (await storage('list')).entries;
      assert.equal(entries.find(item => item.key === 'ordinary')?.value, 'visible-fixture');
      assert.deepEqual(entries.find(item => item.key === 'api-key')?.value, { length: 'private-fixture'.length });
      assert.equal((await storage('get', { key: 'api-key', reveal: true })).value, 'private-fixture');
      await storage('delete', { key: 'ordinary', userInstructed: true });
      assert.equal((await storage('get', { key: 'ordinary' })).found, false);
      await storage('clear', { userInstructed: true });
      assert.equal((await storage('list')).entries.length, 0);
    });
    await check('application-fixtures', async () => {
      assert.equal(await evaluate('window.prepareBridgePanels()'), true);
    });
    await check('indexeddb', async () => {
      const databases = (await call('indexeddb', { tabId })).databases;
      assert(databases.some(item => (typeof item === 'string' ? item : item.name) === 'bridge-selftest'));
      const schema = (await call('indexeddb', { tabId, action: 'schema', database: 'bridge-selftest' })).database;
      const store = schema.objectStores.find(item => item.name === 'items');
      assert(store.indexes.some(item => item.name === 'label'));
      const result = await call('indexeddb', { tabId, action: 'records', database: 'bridge-selftest', store: 'items', limit: 1 });
      assert.equal(result.entries.length, 1);
      assert.equal(result.hasMore, true);
      assert(!JSON.stringify(result).includes('private-fixture'));
      const revealed = await call('indexeddb', { tabId, action: 'records', database: 'bridge-selftest', store: 'items', reveal: true });
      assert(JSON.stringify(revealed).includes('private-fixture'));
      const second = await call('indexeddb', { tabId, action: 'records', database: 'bridge-selftest', store: 'items', index: 'label', skip: 1, limit: 1 });
      assert.equal(second.entries.length, 1);
      await call('indexeddb', { ...write, action: 'clear', database: 'bridge-selftest', store: 'items' });
      assert.equal((await call('indexeddb', { tabId, action: 'records', database: 'bridge-selftest', store: 'items' })).entries.length, 0);
      await call('indexeddb', { ...write, action: 'delete', database: 'bridge-selftest' });
      assert(!(await call('indexeddb', { tabId })).databases.some(item => (typeof item === 'string' ? item : item.name) === 'bridge-selftest'));
    });
    await check('cache-storage', async () => {
      const cache = (await call('cache', { tabId })).caches.find(item => item.cacheName === 'bridge-selftest');
      assert(cache);
      cacheId = cache.cacheId;
      const entries = await call('cache', { tabId, action: 'entries', cacheId, limit: 1 });
      assert.equal(entries.entries.length, 1);
      assert(entries.total >= 2);
      const text = await call('cache', { tabId, action: 'body', cacheId, url: `${origin}/bridge-panels/data` });
      assert(JSON.stringify(text.body).includes('visible-fixture'));
      assert(!JSON.stringify(text.body).includes('private-fixture'));
      const revealed = await call('cache', { tabId, action: 'body', cacheId, url: `${origin}/bridge-panels/data`, reveal: true });
      assert(JSON.stringify(revealed.body).includes('private-fixture'));
      const truncated = await call('cache', { tabId, action: 'body', cacheId, url: `${origin}/bridge-panels/data`, maxChars: 0 });
      assert.equal(truncated.body, '');
      assert.equal(truncated.truncated, true);
      const binary = await call('cache', { tabId, action: 'body', cacheId, url: `${origin}/bridge-panels/binary` });
      assert.equal(binary.body, null);
      assert.equal(binary.bodyUnavailable, 'non-text');
      await call('cache', { ...write, action: 'delete-entry', cacheId, url: `${origin}/bridge-panels/data` });
      assert.equal((await call('cache', { tabId, action: 'entries', cacheId })).entries.length, 1);
      await call('cache', { ...write, action: 'delete', cacheId });
      assert(!(await call('cache', { tabId })).caches.some(item => item.cacheId === cacheId));
    });
    await check('service-worker', async () => {
      const scope = `${origin}/bridge-panels/`;
      const found = await retry(() => call('serviceWorker', { tabId }), result => result.registrations.some(item => item.scope === scope && item.scriptURL));
      assert(found.registrations.some(item => item.scope === scope && item.status));
      await call('serviceWorker', { ...write, action: 'update', scope });
      await call('serviceWorker', { ...write, action: 'unregister', scope });
      await retry(() => call('serviceWorker', { tabId }), result => !result.registrations.some(item => item.scope === scope));
    });
    await check('storage-usage-clear', async () => {
      const usage = await call('storageUsage', { tabId });
      assert.equal(usage.origin, origin);
      assert.equal(typeof usage.usage, 'number');
      assert.equal(typeof usage.quota, 'number');
      await local('set', { key: 'clear-me', value: 'fixture', userInstructed: true });
      await call('storageClear', { ...write, types: 'local_storage' });
      assert.equal((await local('get', { key: 'clear-me' })).found, false);
    });
    await check('sources', async () => {
      const sourceURL = `${origin}/bridge-panels/panels.js`;
      const scripts = (await call('sources', { tabId })).scripts;
      const script = scripts.find(item => item.url === sourceURL);
      assert(script && script.scriptId && script.length > 0);
      assert(scripts.every(item => !item.url.startsWith('chrome-extension:')));
      const source = await call('sources', { tabId, action: 'get', url: sourceURL });
      assert(source.source.includes('bridgePanelsFixture'));
      const cut = await call('sources', { tabId, action: 'get', scriptId: script.scriptId, maxChars: 5 });
      assert.equal(cut.source.length, 5);
      assert.equal(cut.truncated, true);
    });
    await check('stylesheets', async () => {
      const sheetURL = `${origin}/bridge-panels/panels.css`;
      const sheet = (await call('stylesheets', { tabId })).stylesheets.find(item => item.url === sheetURL);
      assert(sheet && sheet.styleSheetId);
      const source = await call('stylesheets', { tabId, action: 'get', url: sheetURL });
      assert(source.source.includes('bridge stylesheet fixture'));
      const cut = await call('stylesheets', { tabId, action: 'get', styleSheetId: sheet.styleSheetId, maxChars: 0 });
      assert.equal(cut.source, '');
      assert.equal(cut.truncated, true);
    });
    await check('security', async () => {
      const result = await call('security', { tabId });
      assert(Object.hasOwn(result, 'securityState'));
      for (const key of ['protocol', 'keyExchange', 'cipher', 'certificate']) assert(Object.hasOwn(result, key));
      assert.equal(result.protocol, null);
    });
    await check('dom', async () => {
      const target = (await call('elements', { tabId })).elements.find(item => item.text === '表示切替');
      assert(target);
      const html = await call('dom', { tabId, ref: target.ref });
      assert(html.outerHTML.includes('id="toggle"'));
      const cut = await call('dom', { tabId, selector: '#toggle', maxChars: 0 });
      assert.equal(cut.outerHTML, '');
      assert.equal(cut.truncated, true);
      assert((await call('dom', { tabId, selector: 'body', depth: 1 })).tree);
    });
    await check('listeners', async () => {
      const result = await call('listeners', { tabId, selector: '#toggle' });
      assert(result.listeners.some(item => item.type === 'click'));
    });
    await check('accessibility', async () => {
      const result = await call('accessibility', { tabId, selector: '#toggle' });
      assert(result.nodes.some(item => item.role === 'button' && item.name === '表示切替'));
    });
    await check('console-exception-log', async () => {
      await call('debugStart', { tabId });
      await evaluate('window.emitBridgeException(); fetch("/bridge-panels/missing-resource").then(() => true)');
      await retry(() => call('console', { tabId }), result => result.messages.some(item => item.text.includes('bridge-uncaught-fixture')) && result.messages.some(item => /404|Failed to load resource/.test(item.text)));
    });
    await check('network-reveal', async () => {
      await evaluate('fetch("/bridge-panels/probe?token=fixture-secret").then(r => r.text())');
      const hidden = await retry(() => call('network', { tabId }), result => result.requests.some(item => item.url.includes('/bridge-panels/probe')));
      const record = hidden.requests.find(item => item.url.includes('/bridge-panels/probe'));
      assert(!record.url.includes('fixture-secret'));
      assert((await call('network', { tabId, reveal: true })).requests.some(item => item.url.includes('token=fixture-secret')));
      const detail = await call('network', { tabId, detail: record.requestId });
      assert.equal(detail.responseHeaders['x-api-key'], '[redacted]');
      const revealed = await call('network', { tabId, detail: record.requestId, reveal: true });
      assert.equal(revealed.responseHeaders['x-api-key'], 'fixture-secret');
    });
    await check('panels-shared-debugger', async () => {
      await call('emulate', { tabId, colorScheme: 'dark' });
      try {
        await call('sources', { tabId });
        await call('storage', { tabId, area: 'local' });
        await call('listeners', { tabId, selector: '#toggle' });
        await call('inspect', { tabId, selector: '#toggle', rules: true });
        await call('perf', { tabId });
        await evaluate('console.log("bridge-shared-connection")');
        assert((await call('console', { tabId })).messages.some(item => item.text.includes('bridge-shared-connection')));
        assert.equal(await evaluate('matchMedia("(prefers-color-scheme: dark)").matches'), true);
      } finally { await call('emulate', { tabId, reset: true }); }
    });
    await check('trace-export', async () => {
      const directory = path.resolve(__dirname, '../tmp');
      fs.mkdirSync(directory, { recursive: true });
      const target = path.join(directory, `selftest-trace-${tabId}-${Date.now()}.json`);
      try {
        const result = await writeExport(call, 'trace', { tabId, seconds: 0.2 }, target);
        assert(result.size > 0);
        const json = JSON.parse(fs.readFileSync(result.path, 'utf8'));
        assert(Array.isArray(json.traceEvents));
      } finally {
        if (fs.existsSync(target)) fs.unlinkSync(target);
      }
    });
  } finally {
    await raw('cookies', { ...write, action: 'delete', name: cookieName, url: cookieURL }).catch(() => {});
    await raw('cookies', { ...write, action: 'delete', name: `${cookieName}_set`, url: cookieURL }).catch(() => {});
    await raw('storageClear', { ...write, types: 'local_storage,indexeddb,cache_storage,service_workers' }).catch(() => {});
  }
}

module.exports = { runDevtoolsSelftest };
