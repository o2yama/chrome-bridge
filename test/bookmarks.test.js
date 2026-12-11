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

function event() {
  const listeners = new Set();
  return { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn), emit: (...args) => { for (const fn of listeners) fn(...args); } };
}

function setup() {
  const calls = [];
  const nodes = new Map([
    ['0', { id: '0', title: '', children: ['1', '2', '3'] }],
    ['1', { id: '1', parentId: '0', index: 0, title: 'Bar', dateAdded: 1, children: [] }],
    ['2', { id: '2', parentId: '0', index: 1, title: 'Other', dateAdded: 2, children: ['10', '20', '30'] }],
    ['3', { id: '3', parentId: '0', index: 2, title: 'Mobile', dateAdded: 3, children: [] }],
    ['10', { id: '10', parentId: '2', index: 0, title: 'Folder', dateAdded: 10, children: ['11'] }],
    ['11', { id: '11', parentId: '10', index: 0, title: 'Nested', url: 'https://nested.example/', dateAdded: 11 }],
    ['20', { id: '20', parentId: '2', index: 1, title: 'Example', url: 'https://example.com/', dateAdded: 20 }],
    ['30', { id: '30', parentId: '2', index: 2, title: 'Managed', url: 'https://managed.example/', dateAdded: 30, unmodifiable: 'managed' }],
  ]);
  let nextId = 100;
  const cloneNode = (id, deep = false) => {
    const source = nodes.get(String(id));
    if (!source) return null;
    const result = { ...source };
    if (source.children) {
      if (deep) result.children = source.children.map((child) => cloneNode(child, true));
      else delete result.children;
    }
    return result;
  };
  const requireNode = (id) => {
    const node = nodes.get(String(id));
    if (!node) throw new Error(`Can't find bookmark for id ${id}`);
    return node;
  };
  const removeNode = (id) => {
    const node = requireNode(id);
    for (const child of [...(node.children || [])]) removeNode(child);
    if (node.parentId) {
      const parent = requireNode(node.parentId);
      parent.children = parent.children.filter((child) => child !== String(id));
      parent.children.forEach((child, index) => { nodes.get(child).index = index; });
    }
    nodes.delete(String(id));
  };
  const bookmarks = {
    get: async (id) => [cloneNode(requireNode(id).id)],
    getChildren: async (id) => requireNode(id).children.map((child) => cloneNode(child)),
    getSubTree: async (id) => [cloneNode(requireNode(id).id, true)],
    search: async (query) => [...nodes.values()].filter((node) => String(node.title).toLowerCase().includes(String(query).toLowerCase())).map((node) => cloneNode(node.id)),
    create: async (input) => {
      calls.push(['create', { ...input }]);
      const parent = requireNode(input.parentId === undefined ? '2' : input.parentId);
      const id = String(nextId++);
      const index = input.index === undefined ? parent.children.length : Math.min(input.index, parent.children.length);
      const node = { id, parentId: parent.id, index, title: input.title, dateAdded: 1000 };
      if (input.url === undefined) node.children = [];
      else node.url = input.url;
      nodes.set(id, node);
      parent.children.splice(index, 0, id);
      parent.children.forEach((child, childIndex) => { nodes.get(child).index = childIndex; });
      return cloneNode(id);
    },
    update: async (id, changes) => {
      calls.push(['update', String(id), { ...changes }]);
      Object.assign(requireNode(id), changes);
      return cloneNode(id);
    },
    move: async (id, destination) => {
      calls.push(['move', String(id), { ...destination }]);
      const node = requireNode(id);
      const oldParent = requireNode(node.parentId);
      oldParent.children = oldParent.children.filter((child) => child !== String(id));
      const parent = requireNode(destination.parentId === undefined ? node.parentId : destination.parentId);
      const index = destination.index === undefined ? parent.children.length : Math.min(destination.index, parent.children.length);
      parent.children.splice(index, 0, String(id));
      node.parentId = parent.id;
      for (const owner of [oldParent, parent]) owner.children.forEach((child, childIndex) => { nodes.get(child).index = childIndex; });
      return cloneNode(id);
    },
    remove: async (id) => { calls.push(['remove', String(id)]); removeNode(id); },
    removeTree: async (id) => { calls.push(['removeTree', String(id)]); removeNode(id); },
  };
  const chrome = {
    runtime: { id: 'a'.repeat(32), onMessage: event(), onStartup: event(), onInstalled: event(), connectNative: () => ({ onMessage: event(), onDisconnect: event(), postMessage() {} }), getManifest: () => ({ version: '1.0.0' }) },
    alarms: { onAlarm: event(), create() {} },
    storage: { local: { get: (key, cb) => cb({}), set: (data, cb) => cb() } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    tabGroups: { query: async () => [], update: async () => {} },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    tabs: { onRemoved: event(), onUpdated: event(), get: (id, cb) => cb(), remove: async () => {} },
    debugger: { onEvent: event(), onDetach: event() },
    management: { getAll: async () => [] },
    bookmarks,
  };
  const context = vm.createContext({ chrome, navigator: { userAgent: 'Chrome/142.0.0.0' }, crypto: { randomUUID: () => 'test-id' }, URL, setTimeout, clearTimeout });
  context.importScripts = (...files) => { for (const file of files) vm.runInContext(fs.readFileSync(path.join(projectRoot, 'extension', file), 'utf8'), context); };
  vm.runInContext(fs.readFileSync(path.join(projectRoot, 'extension/background.js'), 'utf8'), context);
  const run = (args = {}) => context.dispatch({ id: 'test', cmd: 'bookmarks', args });
  return { bookmarks, calls, chrome, context, nodes, run };
}

test('treeは親から子の順で整形し、深さと2000件の上限を守る', async () => {
  const { run, bookmarks } = setup();
  const result = plain(await run());
  assert.deepEqual(result.nodes.map((node) => node.id), ['1', '2', '10', '20', '30', '3']);
  assert.deepEqual(result.root, { id: '0', parentId: null, index: null, title: '', url: null, dateAdded: null, childCount: 3, locked: true });
  assert.equal(result.nodes.find((node) => node.id === '2').locked, true);
  assert.equal(result.nodes.find((node) => node.id === '10').childCount, 1);
  assert.equal(result.nodes.find((node) => node.id === '20').childCount, null);
  assert.deepEqual(plain(await run({ action: 'tree', folder: '2', depth: 1 })).nodes.map((node) => node.id), ['10', '20', '30']);

  bookmarks.getSubTree = async () => [{ id: '0', title: '', children: Array.from({ length: 2001 }, (_, index) => ({ id: String(10000 + index), parentId: '0', index, title: String(index), url: `https://example.com/${index}` })) }];
  const truncated = plain(await run({ action: 'tree', depth: 1 }));
  assert.equal(truncated.nodes.length, 2000);
  assert.equal(truncated.total, 2001);
  assert.equal(truncated.truncated, true);
});

test('searchはlimitで打ち切り、getは親フォルダのpathを返す', async () => {
  const { run, bookmarks } = setup();
  bookmarks.search = async () => [
    { id: '20', parentId: '2', index: 1, title: 'A', url: 'https://a.example/' },
    { id: '11', parentId: '10', index: 0, title: 'B', url: 'https://b.example/' },
  ];
  const result = plain(await run({ action: 'search', query: 'example', limit: 1 }));
  assert.equal(result.nodes.length, 1);
  assert.equal(result.total, 2);
  assert.equal(result.truncated, true);
  assert.deepEqual(plain(await run({ action: 'get', id: '11' })).path, ['Other', 'Folder']);
});

test('action、id、範囲、title、urlを副作用前に検証する', async () => {
  const { run, calls } = setup();
  await assert.rejects(run({ action: 'unknown' }), { code: 'BAD_ARGS' });
  for (const args of [
    { action: 'get', id: 'x' }, { action: 'get', id: 20 }, { action: 'get', id: '999' },
    { action: 'tree', depth: 0 }, { action: 'tree', depth: 11 }, { action: 'tree', folder: '20' },
    { action: 'search', query: '' }, { action: 'search', query: ' ' }, { action: 'search', query: 'x', limit: 0 }, { action: 'search', query: 'x', limit: 501 },
    { action: 'add', title: 'x', url: 'javascript:alert(1)' }, { action: 'add', title: 'x', url: 'file:///tmp/x' },
    { action: 'add', title: 'x'.repeat(1001) }, { action: 'add', title: 'x', url: `https://example.com/${'x'.repeat(2000)}` },
    { action: 'add', title: 'x', index: -1 }, { action: 'add', title: 'x', parent: '20' },
  ]) await assert.rejects(run(args), undefined, JSON.stringify(args));
  assert.equal(calls.length, 0);
});

test('update・move・removeのガードは存在確認や副作用より先に効く', async () => {
  const { run, calls } = setup();
  for (const action of ['update', 'move', 'remove']) {
    for (const id of ['20', '999', 'bad']) {
      await assert.rejects(run({ action, id }), { code: 'INPUT_BLOCKED' });
      await assert.rejects(run({ action, id, userInstructed: 'true' }), { code: 'INPUT_BLOCKED' });
    }
  }
  assert.equal(calls.length, 0);
});

test('lockedノードとルート直下への追加・移動をAPI呼び出し前に拒否する', async () => {
  const { run, calls } = setup();
  for (const id of ['0', '1', '30']) {
    await assert.rejects(run({ action: 'update', id, title: 'x', userInstructed: true }), { code: 'BOOKMARK_LOCKED' });
    await assert.rejects(run({ action: 'move', id, parent: '2', userInstructed: true }), { code: 'BOOKMARK_LOCKED' });
    await assert.rejects(run({ action: 'remove', id, userInstructed: true }), { code: 'BOOKMARK_LOCKED' });
  }
  await assert.rejects(run({ action: 'add', title: 'x', parent: '0' }), { code: 'BOOKMARK_LOCKED' });
  await assert.rejects(run({ action: 'move', id: '20', parent: '0', userInstructed: true }), { code: 'BOOKMARK_LOCKED' });
  assert.equal(calls.length, 0);
});

test('add・update・move・removeを整形し、既定parentと削除件数を扱う', async () => {
  const { run, calls } = setup();
  const added = plain(await run({ action: 'add', title: 'Added', url: 'https://added.example/' }));
  assert.equal(added.parentId, '2');
  assert.equal(added.url, 'https://added.example/');
  assert.equal(Object.hasOwn(calls.find((call) => call[0] === 'create')[1], 'parentId'), false);
  const updated = plain(await run({ action: 'update', id: '20', title: 'Changed', userInstructed: true }));
  assert.equal(updated.before.title, 'Example');
  assert.equal(updated.after.title, 'Changed');
  const moved = plain(await run({ action: 'move', id: '20', parent: '10', index: 0, userInstructed: true }));
  assert.equal(moved.after.parentId, '10');
  await assert.rejects(run({ action: 'remove', id: '10', userInstructed: true }), (error) => error.code === 'BAD_ARGS' && error.detail.childCount === 2);
  const removed = plain(await run({ action: 'remove', id: '10', recursive: true, userInstructed: true }));
  assert.equal(removed.removedCount, 3);
  assert.ok(calls.some((call) => call[0] === 'removeTree'));
});

test('update・moveの必須項目、フォルダurl、自分の配下への移動を拒否する', async () => {
  const { run, calls } = setup();
  await assert.rejects(run({ action: 'update', id: '20', userInstructed: true }), { code: 'BAD_ARGS' });
  await assert.rejects(run({ action: 'update', id: '10', url: 'https://example.com/', userInstructed: true }), { code: 'BAD_ARGS' });
  await assert.rejects(run({ action: 'move', id: '20', userInstructed: true }), { code: 'BAD_ARGS' });
  await assert.rejects(run({ action: 'move', id: '10', parent: '10', userInstructed: true }), { code: 'BAD_ARGS' });
  assert.equal(calls.length, 0);
});

test('chrome.bookmarksの失敗をBOOKMARK_LOCKEDとcauseへ変換する', async () => {
  const { run, bookmarks } = setup();
  bookmarks.update = async () => { throw new Error('Bookmarks are managed by policy'); };
  await assert.rejects(
    run({ action: 'update', id: '20', title: 'x', userInstructed: true }),
    (error) => error.code === 'BOOKMARK_LOCKED' && error.detail.cause === 'Bookmarks are managed by policy',
  );
});

async function runCli(args, bridgeHome) {
  try {
    return { code: 0, ...(await execCli(args, { cwd: projectRoot, env: { ...process.env, CHROME_BRIDGE_HOME: bridgeHome } })) };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

test('CLIは引数を検証して転送し、helpは接続なしで成功する', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbb-'));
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
        const blocked = request.cmd === 'bookmarks' && request.args.action === 'remove' && !request.args.userInstructed;
        socket.write(`${JSON.stringify(blocked
          ? { id: request.id, ok: false, error: { code: 'INPUT_BLOCKED', message: 'blocked', detail: {} } }
          : { id: request.id, ok: true, result: request.cmd === 'hello' ? { instanceId: 'abababab-1', browserApp: 'Google Chrome', email: '', label: '', windows: {}, tabCount: 0 } : { echoed: true } })}\n`);
      }
    });
  });
  await listenAsHost(server, path.join(temp, 'run'), '1');
  t.after(() => { server.close(); fs.rmSync(temp, { recursive: true, force: true }); });

  const valid = [
    [[], { action: 'tree' }],
    [['tree', '--folder', '2', '--depth', '3', '--json'], { action: 'tree', folder: '2', depth: 3 }],
    [['search', 'term', '--limit', '10'], { action: 'search', query: 'term', limit: 10 }],
    [['get', '--id', '20'], { action: 'get', id: '20' }],
    [['add', '--title', 'Title'], { action: 'add', title: 'Title' }],
    [['add', '--title', 'Title', '--url', 'https://example.com/', '--parent', '2', '--index', '1'], { action: 'add', title: 'Title', url: 'https://example.com/', parent: '2', index: 1 }],
    [['update', '--id', '20', '--title', 'New', '--user-instructed'], { action: 'update', id: '20', title: 'New', userInstructed: true }],
    [['move', '--id', '20', '--parent', '10', '--index', '0', '--user-instructed'], { action: 'move', id: '20', parent: '10', index: 0, userInstructed: true }],
    [['remove', '--id', '10', '--recursive', '--user-instructed'], { action: 'remove', id: '10', recursive: true, userInstructed: true }],
  ];
  for (const [argv, expected] of valid) {
    const result = await runCli(['bookmarks', ...argv], temp);
    assert.equal(result.code, 0, `${argv.join(' ')}: ${result.stderr}`);
    assert.deepEqual(requests.at(-1).args, expected);
    assert.deepEqual(JSON.parse(result.stdout), { echoed: true });
  }

  const blocked = await runCli(['bookmarks', 'remove', '--id', '20', '--json'], temp);
  assert.equal(blocked.code, 1);
  assert.equal(JSON.parse(blocked.stderr).code, 'INPUT_BLOCKED');

  const invalid = [
    ['unknown'], ['tree', 'extra'], ['tree', '--id', '1'], ['tree', '--depth', 'x'], ['tree', '--depth', '0'], ['tree', '--depth', '11'],
    ['search'], ['search', 'a', 'b'], ['search', 'a', '--limit', '0'], ['search', 'a', '--limit', '501'], ['get'], ['get', '--id', '1', '--title', 'x'],
    ['add'], ['add', '--title', 'x', '--user-instructed'], ['add', '--title', 'x', '--index', '-1'],
    ['update', '--id', '1'], ['update', '--id', '1', '--user-instructed'], ['update', '--title', 'x'],
    ['move', '--id', '1', '--user-instructed'], ['move', '--parent', '2'],
    ['remove'], ['remove', '--id', '1', '--recursive', '--title', 'x'], ['get', '-t', '1'],
  ];
  const before = requests.length;
  for (const argv of invalid) {
    const result = await runCli(['bookmarks', ...argv], temp);
    assert.equal(result.code, 2, `${argv.join(' ')}: ${result.stderr}`);
  }
  assert.equal(requests.length, before);

  const missing = path.join(temp, 'missing');
  const help = await runCli(['bookmarks', '--help'], missing);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /^cb bookmarks /);
  assert.ok((await runCli(['--help'], missing)).stdout.includes('cb bookmarks '));
});
