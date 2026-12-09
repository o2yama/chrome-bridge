const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const projectRoot = path.resolve(__dirname, '..');
const { listenAsHost, execCli } = require('./fixtures/support.js.txt');

// 模擬ドライバ。受け取った入力を1行ずつ記録し、DRIVER_MODE に応じた応答を返す。
const fakeDriver = `#!${process.execPath}
const fs = require('node:fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(process.env.DRIVER_LOG, JSON.stringify(input) + '\\n');
const mode = process.env.DRIVER_MODE || 'ok';
if (mode === 'hang') setTimeout(() => {}, 60000);
else if (mode === 'garbage') { process.stderr.write('execution error: boom\\n'); process.exit(1); }
else if (mode === 'ok' && input.op === 'foreground') process.stdout.write(JSON.stringify({ ok: true, result: input.action === 'get' ? { token: 77 } : { foregroundChanged: process.env.DRIVER_FRONT === 'stuck' } }));
else if (mode === 'ok') process.stdout.write(JSON.stringify({ ok: true, result: { op: input.op } }) + '\\n');
else process.stdout.write(JSON.stringify({ ok: false, error: { code: mode, message: 'driver said no', detail: { cause: 'AXError -1', hint: 'allow it' } } }));
`;

async function setup(t, hello = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbui-'));
  fs.mkdirSync(path.join(temp, 'run'));
  const driver = path.join(temp, 'driver.js');
  fs.writeFileSync(driver, fakeDriver, { mode: 0o755 });
  const log = path.join(temp, 'driver.log');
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
        socket.write(`${JSON.stringify({ id: request.id, ok: true, result: request.cmd === 'hello'
          ? { instanceId: 'abababab-1', browserApp: 'Google Chrome', chromeVersion: '158.0.0.0', email: '', label: '', windows: {}, tabCount: 0, browserPid: 4321, ...hello }
          : { echoed: true } })}\n`);
      }
    });
  });
  await listenAsHost(server, path.join(temp, 'run'), '1');
  t.after(() => { server.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const run = async (args, env = {}) => {
    try {
      return { code: 0, ...(await execCli(args, { cwd: projectRoot, env: { ...process.env, CHROME_BRIDGE_HOME: temp, CHROME_BRIDGE_OS_DRIVER: driver, DRIVER_LOG: log, ...env } })) };
    } catch (error) {
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
  };
  const inputs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  const failures = () => {
    const file = path.join(temp, 'log/failures.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  };
  return { temp, run, inputs, failures, requests };
}

test('uiは引数をドライバの入力に対応させ、browserPidを渡し、結果をJSONで出す', async (t) => {
  const { run, inputs, requests } = await setup(t);
  const valid = [
    [['windows'], { op: 'windows', pid: 4321 }],
    [['windows', '-b', 'abab', '--json'], { op: 'windows', pid: 4321 }],
    [['tree', '--window', '0'], { op: 'tree', pid: 4321, window: 0, area: 'all', role: '', name: '', id: '', max: 300 }],
    [['tree', '--window', '2', '--area', 'web', '--role', 'AXButton', '--name', '削除', '--id', 'removeButton', '--max', '2000'], { op: 'tree', pid: 4321, window: 2, area: 'web', role: 'AXButton', name: '削除', id: 'removeButton', max: 2000 }],
    [['press', '--window', '1', '--ref', '0.3.1:AXButton:9f2c', '--user-approved'], { op: 'press', pid: 4321, window: 1, ref: '0.3.1:AXButton:9f2c' }],
    [['select', '--window', '1', '--ref', '0.2.4:AXGroup:01ef', '--user-approved'], { op: 'select', pid: 4321, window: 1, ref: '0.2.4:AXGroup:01ef' }],
    [['set-value', '--window', '1', '--ref', '4:AXTextField:00ab', '--text', 'こんにちは', '--user-instructed'], { op: 'setValue', pid: 4321, window: 1, ref: '4:AXTextField:00ab', text: 'こんにちは' }],
    [['set-value', '--window', '1', '--ref', '4:AXTextField:00ab', '--text', '', '--user-instructed'], { op: 'setValue', pid: 4321, window: 1, ref: '4:AXTextField:00ab', text: '' }],
  ];
  for (const [argv, expected] of valid) {
    const result = await run(['ui', ...argv]);
    assert.equal(result.code, 0, `${argv.join(' ')}: ${result.stderr}`);
    assert.deepEqual(inputs().at(-1), expected);
    assert.deepEqual(JSON.parse(result.stdout), { op: expected.op });
  }
  assert.equal(requests.length, 0);
});

test('uiのガードはドライバを呼ぶ前に効く', async (t) => {
  const { run, inputs, failures } = await setup(t);
  let result = await run(['ui', 'press', '--window', '0', '--ref', '0:AXButton:9f2c', '--json']);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stderr).code, 'NEEDS_CONFIRMATION');
  result = await run(['ui', 'select', '--window', '0', '--ref', '0:AXRow:9f2c', '--json']);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stderr).code, 'NEEDS_CONFIRMATION');
  result = await run(['ui', 'set-value', '--window', '0', '--ref', '0:AXTextField:00ab', '--text', 'x']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /^INPUT_BLOCKED: /);
  assert.deepEqual(inputs(), []);
  assert.deepEqual(failures(), []);
});

test('uiの使い方の誤りは終了コード2で、ドライバを呼ばない', async (t) => {
  const { run, inputs } = await setup(t);
  const invalid = [
    [], ['list'], ['windows', 'extra'], ['windows', '--window', '0'], ['windows', '-t', '1'],
    ['tree'], ['tree', '--window', '-1'], ['tree', '--window', 'a'], ['tree', '--window', '0', '--area', 'page'],
    ['tree', '--window', '0', '--max', '0'], ['tree', '--window', '0', '--max', '2001'], ['tree', '--window', '0', '--ref', '0:AXButton:9f2c'],
    ['press', '--ref', '0:AXButton:9f2c', '--user-approved'], ['press', '--window', '0', '--user-approved'],
    ['press', '--window', '0', '--ref', '0.3.1', '--user-approved'], ['press', '--window', '0', '--ref', '0.3.1:AXButton', '--user-approved'], ['press', '--window', '0', '--ref', '0.3.1:AXButton:9F2C', '--user-approved'], ['press', '--window', '0', '--ref', '0:AXButton:9f2c', '--id', 'x', '--user-approved'], ['press', '--window', '0', '--ref', 'a.b:AXButton', '--user-approved'],
    ['press', '--window', '0', '--ref', '0:AXButton:9f2c', '--user-instructed'], ['press', '--window', '0', '--ref', '0:AXButton:9f2c', '--text', 'x', '--user-approved'],
    ['select', '--window', '0', '--user-approved'], ['select', '--window', '0', '--ref', '0:AXRow', '--user-approved'], ['select', '--window', '0', '--ref', '0:AXRow:9f2c', '--user-instructed'], ['select', '--window', '0', '--ref', '0:AXRow:9f2c', '--text', 'x', '--user-approved'],
    ['set-value', '--window', '0', '--ref', '0:AXTextField:00ab', '--user-instructed'], ['set-value', '--window', '0', '--ref', '0:AXTextField:00ab', '--text', 'x', '--user-approved'],
  ];
  for (const argv of invalid) {
    const result = await run(['ui', ...argv]);
    assert.equal(result.code, 2, `${argv.join(' ')}: ${result.stderr}`);
  }
  assert.deepEqual(inputs(), []);
});

test('ドライバのエラーはcodeをそのまま返し、OS_PERMISSIONとOS_FAILEDとTIMEOUTだけ記録する', async (t) => {
  const { run, failures } = await setup(t);
  let result = await run(['ui', 'windows', '--json'], { DRIVER_MODE: 'OS_PERMISSION' });
  assert.equal(result.code, 1);
  assert.deepEqual(JSON.parse(result.stderr), { code: 'OS_PERMISSION', message: 'driver said no', detail: { cause: 'AXError -1', hint: 'allow it' } });
  result = await run(['ui', 'windows'], { DRIVER_MODE: 'OS_PERMISSION' });
  assert.match(result.stderr, /^OS_PERMISSION: driver said no\n.*allow it/);

  for (const code of ['STALE_REF', 'BAD_ARGS', 'OS_FAILED']) {
    result = await run(['ui', 'press', '--window', '0', '--ref', '0:AXButton:9f2c', '--user-approved', '--json'], { DRIVER_MODE: code });
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr).code, code);
  }

  result = await run(['ui', 'windows', '--json'], { DRIVER_MODE: 'garbage' });
  assert.equal(result.code, 1);
  assert.deepEqual(JSON.parse(result.stderr), { code: 'OS_FAILED', message: 'OSドライバを実行できません', detail: { cause: 'execution error: boom' } });

  result = await run(['ui', 'windows', '--json'], { DRIVER_MODE: 'hang', CHROME_BRIDGE_TIMEOUT_MS: '200' });
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stderr).code, 'TIMEOUT');

  result = await run(['ui', 'windows', '--json'], { CHROME_BRIDGE_OS_DRIVER: path.join(os.tmpdir(), 'cbui-no-such-driver') });
  assert.equal(JSON.parse(result.stderr).code, 'OS_FAILED');

  const recorded = failures();
  assert.deepEqual(recorded.map((item) => item.code), ['OS_PERMISSION', 'OS_PERMISSION', 'STALE_REF', 'OS_FAILED', 'OS_FAILED', 'TIMEOUT', 'OS_FAILED']);
  assert.ok(recorded.every((item) => item.cmd === 'ui' && item.browserApp === 'Google Chrome' && item.chromeVersion === '158.0.0.0'));
  assert.equal(recorded[3].cause, 'AXError -1');
});

test('ドライバの選択: 対応しないOSはOS_UNSUPPORTED、browserPidがなければOS_FAILED', async (t) => {
  const { run, inputs } = await setup(t, { browserPid: undefined });
  let result = await run(['ui', 'windows', '--json'], { CHROME_BRIDGE_OS_DRIVER: '', CHROME_BRIDGE_OS: 'linux' });
  assert.equal(result.code, 1);
  const error = JSON.parse(result.stderr);
  assert.equal(error.code, 'OS_UNSUPPORTED');
  assert.equal(error.detail.platform, 'linux');

  result = await run(['ui', 'windows', '--json']);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stderr).code, 'OS_FAILED');
  assert.deepEqual(inputs(), []);
});

test('uiのhelpとopen --windowのCLI検証', async (t) => {
  const { temp, run, requests } = await setup(t);
  const missing = path.join(temp, 'missing');
  const help = await run(['ui', '--help'], { CHROME_BRIDGE_HOME: missing });
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /^cb ui /);
  assert.ok((await run(['--help'], { CHROME_BRIDGE_HOME: missing })).stdout.includes('cb ui '));

  const opened = await run(['open', 'https://example.com/', '--window']);
  assert.equal(opened.code, 0, opened.stderr);
  assert.deepEqual(requests.at(-1), { id: requests.at(-1).id, cmd: 'open', args: { url: 'https://example.com/', window: true } });
  const before = requests.length;
  for (const extra of [['--front'], ['--new'], ['--tab', '5']]) {
    assert.equal((await run(['open', 'https://example.com/', '--window', ...extra])).code, 2);
  }
  assert.equal(requests.length, before);
});

test('macOS: 照合値は直近の祖先3つ分の名前とidで変わる', { skip: process.platform !== 'darwin' && 'macOS専用' }, () => {
  const { execFileSync } = require('node:child_process');
  const source = fs.readFileSync(path.join(projectRoot, 'os/mac.js'), 'utf8');
  const probe = `
function run() {
  let ancestors = [];
  for (const [name, id] of [['一覧', 'list'], ['', ''], ['拡張A', ''], ['', 'card'], ['', 'actions']]) ancestors = withAncestor(ancestors, name, id);
  return JSON.stringify({
    ancestors,
    plain: checksum('削除', 'removeButton', []),
    first: checksum('削除', 'removeButton', withAncestor([], '拡張A', '')),
    second: checksum('削除', 'removeButton', withAncestor([], '拡張B', '')),
    again: checksum('削除', 'removeButton', withAncestor([], '拡張A', '')),
  });
}`;
  const result = JSON.parse(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', source + probe], { encoding: 'utf8' }));
  assert.deepEqual(result.ancestors, ['\u0000actions', '\u0000card', '拡張A\u0000']);
  assert.match(result.plain, /^[0-9a-f]{4}$/);
  assert.equal(result.first, result.again);
  assert.notEqual(result.first, result.second);
  assert.notEqual(result.first, result.plain);
});

test('extensions uninstallは要求の前に最前面を覚え、結果のあとに戻して、foregroundChangedを足す', async (t) => {
  const { run, inputs, requests, failures } = await setup(t);
  const id = 'abcdefghijklmnopabcdefghijklmnop';
  let result = await run(['extensions', 'uninstall', '--id', id, '--user-instructed', '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { echoed: true, foregroundChanged: false });
  assert.deepEqual(inputs(), [
    { op: 'foreground', action: 'get', pid: 4321 },
    { op: 'foreground', action: 'restore', token: 77, pid: 4321 },
  ]);
  assert.deepEqual(requests.map((request) => request.args), [{ action: 'uninstall', id, userInstructed: true }]);

  result = await run(['extensions', 'uninstall', '--id', id, '--user-instructed'], { DRIVER_FRONT: 'stuck' });
  assert.equal(JSON.parse(result.stdout).foregroundChanged, true);

  // ガードで止まる要求では、ドライバを呼ばない。
  const before = inputs().length;
  result = await run(['extensions', 'uninstall', '--id', id, '--json']);
  assert.deepEqual(JSON.parse(result.stdout), { echoed: true, foregroundChanged: null });
  result = await run(['extensions', 'disable', '--id', id, '--user-instructed', '--json']);
  assert.deepEqual(JSON.parse(result.stdout), { echoed: true });
  assert.equal(inputs().length, before);
  assert.deepEqual(failures(), []);
});

test('extensions uninstallは、ドライバが使えなくても要求を通し、foregroundChangedをnullにする', async (t) => {
  const { run, inputs, requests, failures } = await setup(t);
  const id = 'abcdefghijklmnopabcdefghijklmnop';
  const argv = ['extensions', 'uninstall', '--id', id, '--user-instructed', '--json'];
  const cases = [
    { DRIVER_MODE: 'OS_PERMISSION' }, { DRIVER_MODE: 'OS_FAILED' }, { DRIVER_MODE: 'garbage' },
    { CHROME_BRIDGE_OS_DRIVER: '', CHROME_BRIDGE_OS: 'linux' },
  ];
  for (const env of cases) {
    const result = await run(argv, env);
    assert.equal(result.code, 0, `${JSON.stringify(env)}: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), { echoed: true, foregroundChanged: null });
  }
  // 最前面を覚えられなかったときは、戻す呼び出しもしない。
  assert.deepEqual(inputs().map((input) => input.action), ['get', 'get', 'get']);
  assert.equal(requests.length, cases.length);
  assert.deepEqual(failures(), []);
});

test('extensions uninstallは、browserPidがなければドライバを呼ばない', async (t) => {
  const { run, inputs } = await setup(t, { browserPid: undefined });
  const result = await run(['extensions', 'uninstall', '--id', 'abcdefghijklmnopabcdefghijklmnop', '--user-instructed', '--json']);
  assert.deepEqual(JSON.parse(result.stdout), { echoed: true, foregroundChanged: null });
  assert.deepEqual(inputs(), []);
});
