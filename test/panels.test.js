const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const plain = value => JSON.parse(JSON.stringify(value));
function event() {
  const listeners = new Set();
  return { listeners, addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn), emit: (...args) => { for (const fn of listeners) fn(...args); } };
}
function setup(overrides = {}) {
  const calls = [];
  let sequence = 0;
  const chrome = { debugger: { onEvent: event(), onDetach: event(), attach: async () => calls.push(['attach']), detach: async target => { calls.push(['detach']); chrome.debugger.onDetach.emit(target); } }, tabs: { onRemoved: event() } };
  const emit = (method, params, tabId = 1) => chrome.debugger.onEvent.emit({ tabId }, method, params);
  class BridgeError extends Error { constructor(code, message, detail) { super(message); this.code = code; this.detail = detail; } }
  chrome.debugger.sendCommand = async (target, method, args) => {
    calls.push([method, args]);
    if (overrides[method]) return overrides[method](args, emit, target);
    if (method === 'Runtime.enable') {
      emit('Runtime.executionContextCreated', { context: { id: 1, auxData: { isDefault: true } } });
      emit('Runtime.executionContextCreated', { context: { id: 2, auxData: { isDefault: false } } });
    }
    if (method === 'Debugger.enable') {
      emit('Debugger.scriptParsed', { scriptId: 'good', url: 'https://example.com/app.js', length: 30, executionContextId: 1 });
      emit('Debugger.scriptParsed', { scriptId: 'extension', url: 'chrome-extension://abc/injected.js', length: 5 });
      emit('Debugger.scriptParsed', { scriptId: 'isolated', url: '', length: 5, executionContextId: 2 });
    }
    if (method === 'CSS.enable') emit('CSS.styleSheetAdded', { header: { styleSheetId: 'sheet', sourceURL: 'https://example.com/app.css', length: 10 } });
    if (method === 'Debugger.getScriptSource') return { scriptSource: 'console.log("source");' };
    if (method === 'CSS.getStyleSheetText') return { text: 'body { color: red; }' };
    if (method === 'Runtime.evaluate') return { result: { subtype: 'node', objectId: 'target' } };
    if (method === 'DOM.requestNode') return { nodeId: 9 };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'main-world' } };
    if (method === 'DOM.getOuterHTML') return { outerHTML: '<button>Hello</button>' };
    if (method === 'DOM.describeNode') return { node: { nodeName: 'BUTTON', nodeType: 1, childNodeCount: 1, children: [{ nodeName: '#text', nodeType: 3, nodeValue: 'Hello' }] } };
    if (method === 'DOMDebugger.getEventListeners') { assert.equal(args.objectId, 'main-world'); return { listeners: [{ type: 'click', useCapture: false, passive: true, once: false, scriptId: 'good', lineNumber: 1, columnNumber: 0, handler: { objectId: 'secret' } }] }; }
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'ax', role: { value: 'button' }, name: { value: 'Hello' }, properties: [{ name: 'focusable', value: { value: true } }] }] };
    if (method === 'Security.enable') emit('Security.visibleSecurityStateChanged', { visibleSecurityState: { securityState: 'secure', certificateSecurityState: { protocol: 'TLS 1.3', cipher: 'AES', subjectName: 'example.com', issuer: 'CA', validFrom: 1, validTo: 2 } } });
    if (method === 'Tracing.end') { emit('Tracing.dataCollected', { value: [{ name: 'test', ph: 'X', ts: 1, dur: 2, pid: 1, tid: 1 }] }); emit('Tracing.tracingComplete', {}); }
    return {};
  };
  const context = vm.createContext({ chrome, BridgeError, setTimeout, clearTimeout, TextDecoder, Uint8Array, atob, URL,
    crypto: { randomUUID: () => `token-${++sequence}` },
    getTab: async () => ({ id: 1, url: 'https://example.com/' }),
    badArgs: message => { throw new BridgeError('BAD_ARGS', message); },
    requireTabId: args => { if (!Number.isInteger(args.tabId) || args.tabId < 0) throw new BridgeError('BAD_ARGS', 'tab'); return args.tabId; },
    requireBooleanIfPresent: (args, key) => { if (args[key] !== undefined && typeof args[key] !== 'boolean') throw new BridgeError('BAD_ARGS', key); },
    executePage: async (tabId, operation) => [{ result: { result: operation === 'inspect' ? { count: 1, element: { tag: 'button' } } : {} } }],
  });
  for (const name of ['debugger.js', 'devtools.js', 'panels.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension', name), 'utf8'), context);
  return { context, calls, chrome, emit, run: (cmd, args = {}) => context[cmd]({ tabId: 1, ...args }) };
}

test('sources and stylesheets collect enable events, exclude extension worlds, and bound source text', async () => {
  const { run, calls, chrome } = setup();
  const baseline = chrome.debugger.onEvent.listeners.size;
  assert.deepEqual(plain(await run('sources')), { scripts: [{ scriptId: 'good', url: 'https://example.com/app.js', length: 30 }], total: 1, truncated: false });
  const source = await run('sources', { action: 'get', scriptId: 'good', maxChars: 0 });
  assert.equal(source.source, '');
  assert.equal(source.totalChars, 22);
  assert.equal(source.truncated, true);
  assert.equal((await run('stylesheets')).stylesheets[0].styleSheetId, 'sheet');
  assert.equal((await run('stylesheets', { action: 'get', url: 'https://example.com/app.css', maxChars: 4 })).source, 'body');
  await assert.rejects(run('sources', { action: 'get', scriptId: 'extension' }), { code: 'NO_SUCH_RESOURCE' });
  assert.equal(chrome.debugger.onEvent.listeners.size, baseline);
  for (const domain of ['Runtime', 'Debugger', 'DOM', 'CSS']) assert.ok(calls.some(([name]) => name === `${domain}.disable`));
});

test('source validation and duplicate URL errors happen with stable codes', async () => {
  const { run, calls } = setup({ 'Debugger.enable': (args, emit) => { for (const scriptId of ['1', '2']) emit('Debugger.scriptParsed', { scriptId, url: 'same' }); return {}; } });
  for (const args of [{ action: 'wrong' }, { action: 'get' }, { action: 'get', scriptId: 'x', url: 'x' }, { maxChars: -1 }, { scriptId: 'x' }]) await assert.rejects(run('sources', args), { code: 'BAD_ARGS' });
  assert.equal(calls.length, 0);
  await assert.rejects(run('sources', { action: 'get', url: 'same' }), { code: 'BAD_ARGS' });
});

test('panel elements share debugger/emulation and release temporary domains and objects', async () => {
  const { run, context, calls } = setup();
  await run('debugStart');
  vm.runInContext('emulationStates.set(1, {width:390})', context);
  const html = await run('dom', { ref: 0, maxChars: 8 });
  assert.equal(html.outerHTML, '<button>');
  assert.equal(html.truncated, true);
  const tree = await run('dom', { selector: 'button', depth: 0 });
  assert.equal(tree.total, 1);
  assert.deepEqual(plain(tree.tree.children), []);
  assert.equal((await run('dom', { selector: 'button', depth: 1 })).total, 2);
  assert.deepEqual(Object.keys((await run('listeners', { ref: 0 })).listeners[0]), ['type', 'useCapture', 'passive', 'once', 'scriptId', 'lineNumber', 'columnNumber']);
  const ax = await run('accessibility', { selector: 'button' });
  assert.equal(ax.nodes[0].role, 'button');
  assert.equal(ax.nodes[0].properties[0].value, true);
  assert.ok(calls.some(([method]) => method === 'Accessibility.disable'));
  assert.ok(calls.some(([method]) => method === 'Runtime.releaseObjectGroup'));
  assert.equal(calls.filter(([method]) => method === 'attach').length, 1);
  assert.ok(!calls.some(([method]) => method === 'Runtime.disable' || method === 'detach'));
});

test('element failures clean up without destroying persistent debugger', async () => {
  const { run, calls, chrome } = setup({ 'DOM.getOuterHTML': () => { throw new Error('gone'); } });
  await run('debugStart');
  const baseline = chrome.debugger.onEvent.listeners.size;
  await assert.rejects(run('dom', { selector: 'button' }), { code: 'DEBUGGER_FAILED' });
  assert.ok(calls.some(([method]) => method === 'DOM.disable'));
  assert.ok(!calls.some(([method]) => method === 'Runtime.disable' || method === 'detach'));
  assert.equal(chrome.debugger.onEvent.listeners.size, baseline);
  for (const args of [{}, { selector: 'x', ref: 0 }, { selector: 'x', depth: 11 }, { selector: 'x', depth: 1, maxChars: 1 }]) await assert.rejects(run('dom', args), { code: 'BAD_ARGS' });
});

test('security uses events and parses DNS/IP SAN from DER extensions', async () => {
  const { run, context, calls } = setup();
  const result = await run('security');
  assert.equal(result.securityState, 'secure');
  assert.equal(result.protocol, 'TLS 1.3');
  assert.equal(result.keyExchange, null);
  assert.equal(result.certificate.subject, 'example.com');
  assert.equal(result.certificate.san, null);
  const names = Buffer.from([0x30, 11, 0x82, 3, 97, 98, 99, 0x87, 4, 127, 0, 0, 1]);
  const oid = Buffer.from([6, 3, 85, 29, 17]);
  const ext = Buffer.concat([oid, Buffer.from([4, names.length]), names]);
  const der = Buffer.concat([Buffer.from([0x30, ext.length]), ext]).toString('base64');
  assert.deepEqual(plain(context.certificateSAN(der)), ['abc', '127.0.0.1']);
  assert.equal(context.certificateSAN('bad'), null);
  assert.ok(calls.some(([method]) => method === 'Security.disable'));
});

test('trace uses bounded chunk transfers rather than returning its body', async () => {
  const { run, calls, chrome } = setup();
  const baseline = chrome.debugger.onEvent.listeners.size;
  const metadata = await run('trace', { seconds: 0.001 });
  assert.deepEqual(Object.keys(metadata), ['transferId', 'totalChars']);
  const read = await run('exportRead', { transferId: metadata.transferId });
  assert.equal(read.nextOffset, metadata.totalChars);
  assert.equal(read.done, true);
  assert.ok(JSON.parse(read.chunk).traceEvents.length);
  await run('exportRelease', { transferId: metadata.transferId });
  assert.throws(() => run('exportRead', { transferId: metadata.transferId }), { code: 'NO_SUCH_RESOURCE' });
  assert.equal(chrome.debugger.onEvent.listeners.size, baseline);
  assert.equal(calls.filter(([method]) => method === 'detach').length, 1);
});

test('exports preserve Unicode at chunk boundaries, are tab-bound, and expire', () => {
  const { context, run, chrome } = setup();
  const data = 'a'.repeat(65535) + '😀日本語' + 'b'.repeat(65536);
  const meta = context.storePanelTransfer(1, data);
  const first = run('exportRead', meta);
  assert.equal(first.nextOffset, 65535);
  let result = Buffer.alloc(0), offset = 0;
  for (;;) {
    const read = run('exportRead', { ...meta, offset });
    result = Buffer.concat([result, Buffer.from(read.chunk)]);
    if (read.done) break;
    offset = read.nextOffset;
  }
  assert.equal(result.toString(), data);
  assert.throws(() => run('exportRead', { ...meta, tabId: 2 }), { code: 'NO_SUCH_RESOURCE' });
  assert.throws(() => run('exportRead', { ...meta, offset: -1 }), { code: 'BAD_ARGS' });
  vm.runInContext(`panelTransfers.get('${meta.transferId}').expires=0`, context);
  assert.throws(() => run('exportRead', meta), { code: 'NO_SUCH_RESOURCE' });
  const other = context.storePanelTransfer(1, 'x');
  chrome.tabs.onRemoved.emit(1);
  assert.throws(() => run('exportRead', other), { code: 'NO_SUCH_RESOURCE' });
});

test('trace failures and disconnects release listeners and leave no exported partial data', async () => {
  const { run, context, calls, chrome } = setup({ 'Tracing.end': (args, emit) => { emit('Tracing.tracingComplete', { dataLossOccurred: true }); return {}; } });
  for (const seconds of [undefined, 0, -1, 11, Infinity, '1']) await assert.rejects(run('trace', { seconds }), { code: 'BAD_ARGS' });
  const baseline = chrome.debugger.onEvent.listeners.size;
  await assert.rejects(run('trace', { seconds: 0.001 }), { code: 'RESOURCE_LIMIT' });
  assert.equal(vm.runInContext('panelTransfers.size', context), 0);
  assert.equal(chrome.debugger.onEvent.listeners.size, baseline);
  assert.ok(calls.some(([method]) => method === 'detach'));
  const broken = setup({ 'Tracing.start': () => { broken.chrome.debugger.onDetach.emit({ tabId: 1 }); return new Promise(() => {}); } });
  const eventCount = broken.chrome.debugger.onEvent.listeners.size;
  await assert.rejects(broken.run('trace', { seconds: 0.001 }), { code: 'DEBUGGER_FAILED' });
  assert.equal(broken.chrome.debugger.onEvent.listeners.size, eventCount);
  assert.equal(vm.runInContext('panelCaptureSizes.size + panelTransfers.size', broken.context), 0);
});

test('Security fallback reads cached DER and existing document TLS details without reload or fetch', async () => {
  const der = (tag, ...parts) => {
    const bytes = Buffer.concat(parts.map(part => Buffer.isBuffer(part) ? part : Buffer.from(part)));
    const length = bytes.length < 128 ? [bytes.length] : [0x81, bytes.length];
    return Buffer.concat([Buffer.from([tag, ...length]), bytes]);
  };
  const dn = value => der(0x30, der(0x31, der(0x30, der(6, [85, 4, 3]), der(12, value))));
  const san = der(0x30, der(6, [85, 29, 17]), der(4, der(0x30, der(0x82, 'example.com'))));
  const tbs = der(0x30, der(0xa0, der(2, [2])), der(2, [1]), der(0x30), dn('Example CA'), der(0x30, der(23, '260101000000Z'), der(23, '271231235959Z')), dn('example.com'), der(0x30), der(0xa3, der(0x30, san)));
  const certificate = der(0x30, tbs, der(0x30), der(3, [0])).toString('base64');
  const { run, context, calls } = setup({
    'Security.enable': () => { throw new Error("'Security.enable' wasn't found"); },
    'Network.getCertificate': () => ({ tableNames: [certificate] }),
  });
  let result = await run('security');
  assert.equal(result.securityState, null);
  assert.equal(result.certificate.subject, 'example.com');
  assert.equal(result.certificate.issuer, 'Example CA');
  assert.equal(result.certificate.validFrom, Date.UTC(2026, 0, 1) / 1000);
  assert.equal(result.certificate.validTo, Date.UTC(2027, 11, 31, 23, 59, 59) / 1000);
  assert.deepEqual(plain(result.certificate.san), ['example.com']);
  assert.equal(result.protocol, null);
  await run('debugStart');
  vm.runInContext(`debugConnections.get(1).requests.push({url:'https://example.com/',type:'Document',securityState:'secure',securityDetails:{protocol:'TLS 1.3',cipher:'AES',subjectName:'example.com',sanList:['recorded.example.com']}})`, context);
  result = await run('security');
  assert.equal(result.securityState, 'secure');
  assert.equal(result.protocol, 'TLS 1.3');
  assert.deepEqual(plain(result.certificate.san), ['recorded.example.com']);
  assert.ok(!calls.some(([method]) => /reload|navigate|fetch/i.test(method)));
  context.getTab = async () => ({ url: 'http://example.com/' });
  result = await run('security');
  assert.equal(result.securityState, 'insecure');
  assert.equal(result.certificate.subject, null);
});

test('failed trace start creates no partial export and cleans the capture listeners', async () => {
  const { run, context, chrome, calls } = setup({ 'Tracing.start': () => { throw new Error('another trace is running'); } });
  const events = chrome.debugger.onEvent.listeners.size;
  const detaches = chrome.debugger.onDetach.listeners.size;
  await assert.rejects(run('trace', { seconds: 0.001 }), { code: 'DEBUGGER_FAILED' });
  assert.equal(vm.runInContext('panelTransfers.size', context), 0);
  assert.equal(chrome.debugger.onEvent.listeners.size, events);
  assert.equal(chrome.debugger.onDetach.listeners.size, detaches);
  assert.ok(calls.some(([method]) => method === 'detach'));
});

test('exports coexist on the same tab and enforce a total retained limit without eviction', () => {
  const { context, run } = setup();
  const first = context.storePanelTransfer(1, 'first');
  const second = context.storePanelTransfer(1, 'second');
  assert.equal(run('exportRead', first).chunk, 'first');
  assert.equal(run('exportRead', second).chunk, 'second');
  vm.runInContext("panelTransfers.set('budget', {tabId:2,data:{length:PANEL_EXPORT_LIMIT},expires:Date.now()+1000})", context);
  assert.throws(() => context.storePanelTransfer(1, 'third'), { code: 'RESOURCE_LIMIT' });
  assert.equal(run('exportRead', first).chunk, 'first');
  run('exportRelease', first);
  run('exportRelease', second);
});

test('sources excludes existing isolated contexts when sharing debug Runtime', async () => {
  const { run } = setup();
  await run('debugStart');
  const result = await run('sources');
  assert.deepEqual(plain(result.scripts.map(script => script.scriptId)), ['good']);
});

test('TLS 1.3 key exchange uses the group when empty and returns null when unavailable', async () => {
  for (const group of ['X25519', '']) {
    const visible = setup({ 'Security.enable': (args, emit) => {
      emit('Security.visibleSecurityStateChanged', { visibleSecurityState: { securityState: 'secure', certificateSecurityState: { keyExchange: '', keyExchangeGroup: group } } });
      return {};
    } });
    assert.equal((await visible.run('security')).keyExchange, group || null);
    const cached = setup({ 'Security.enable': () => { throw new Error("'Security.enable' wasn't found"); } });
    await cached.run('debugStart');
    vm.runInContext(`debugConnections.get(1).requests.push({url:'https://example.com/',type:'Document',securityDetails:{keyExchange:'',keyExchangeGroup:${JSON.stringify(group)}}})`, cached.context);
    assert.equal((await cached.run('security')).keyExchange, group || null);
  }
});
