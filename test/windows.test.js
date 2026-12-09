const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFileSync, spawn } = require('node:child_process');
const { platformValues } = require('../bin/cb');
const { endpoint, markerExtension, scriptCommand, browserQuery, parseBrowser } = require('../host/host.js');
const { projectRoot, cliPath, listenAsHost, execCli } = require('./fixtures/support.js.txt');

const windowsOnly = { skip: process.platform !== 'win32' && 'Windowsでだけ実行する' };
const hostName = 'com.o2yama.chrome_bridge';

function copyProject(temp) {
  const root = path.join(temp, 'project');
  for (const directory of ['bin', 'host', 'extension']) fs.mkdirSync(path.join(root, directory), { recursive: true });
  fs.copyFileSync(cliPath, path.join(root, 'bin/cb'));
  fs.copyFileSync(path.join(projectRoot, 'host/host.js'), path.join(root, 'host/host.js'));
  return root;
}

function waitFor(check, timeoutMs = 10_000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (check()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('timed out waiting for condition'));
      setTimeout(poll, 20);
    };
    poll();
  });
}

test('待ち受けの値: Windowsは名前付きパイプと目印ファイル、それ以外はソケット', () => {
  assert.deepEqual(endpoint('win32', 'C:\\Users\\a\\.chrome-bridge\\run', 4321), {
    marker: 'C:\\Users\\a\\.chrome-bridge\\run\\4321.pipe',
    address: '\\\\.\\pipe\\chrome-bridge-4321',
  });
  assert.deepEqual(endpoint('darwin', '/Users/a/.chrome-bridge/run', 4321), {
    marker: '/Users/a/.chrome-bridge/run/4321.sock',
    address: '/Users/a/.chrome-bridge/run/4321.sock',
  });
  assert.equal(markerExtension('win32'), '.pipe');
  assert.equal(markerExtension('darwin'), '.sock');
  assert.deepEqual(scriptCommand('win32', 'C:\\t\\driver.js'), [process.execPath, 'C:\\t\\driver.js']);
  assert.deepEqual(scriptCommand('win32', 'C:\\t\\driver.exe'), ['C:\\t\\driver.exe']);
  assert.deepEqual(scriptCommand('darwin', '/t/driver.js'), ['/t/driver.js']);
});

test('Windowsの値: 起動スクリプト、マニフェスト、レジストリ、Local State、ドライバ', () => {
  const input = { home: 'C:\\Users\\a b', root: 'C:\\apps\\chrome-bridge', nodePath: 'C:\\Program Files\\nodejs\\node.exe', env: {} };
  const values = platformValues('win32', input);
  assert.deepEqual(values.runner, {
    path: 'C:\\apps\\chrome-bridge\\host\\run-host.bat',
    content: '@echo off\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\apps\\chrome-bridge\\host\\host.js"\r\n',
  });
  assert.equal(
    platformValues('win32', { ...input, root: 'C:\\apps\\日本語 パス' }).runner.content,
    '@echo off\r\nchcp 65001 >nul\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\apps\\日本語 パス\\host\\host.js"\r\n',
  );
  const manifestPath = `C:\\Users\\a b\\.chrome-bridge\\${hostName}.json`;
  assert.deepEqual(values.manifests, [{ path: manifestPath }]);
  assert.deepEqual(values.registry, { key: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${hostName}`, value: manifestPath });
  assert.equal(values.extensionDir, 'C:\\apps\\chrome-bridge\\extension');
  assert.deepEqual(values.driver.command, ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\apps\\chrome-bridge\\os\\win.ps1']);
  assert.equal(values.driver.file, 'C:\\apps\\chrome-bridge\\os\\win.ps1');

  assert.equal(values.userDataDir({ browserApp: 'Google Chrome' }), 'C:\\Users\\a b\\AppData\\Local\\Google\\Chrome\\User Data');
  assert.equal(values.userDataDir({ browserApp: 'Google Chrome', userDataDir: 'D:\\profiles\\work' }), 'D:\\profiles\\work');
  assert.equal(values.userDataDir({ browserApp: 'msedge' }), null);
  assert.equal(values.localState('D:\\profiles\\work'), 'D:\\profiles\\work\\Local State');

  const overridden = platformValues('win32', { ...input, nodePath: 'C:\\100%\\node.exe', env: { LOCALAPPDATA: 'E:\\Local', CHROME_BRIDGE_REGISTRY_KEY: 'HKCU\\Software\\test' } });
  assert.equal(overridden.userDataDir({ browserApp: 'Google Chrome' }), 'E:\\Local\\Google\\Chrome\\User Data');
  assert.equal(overridden.registry.key, 'HKCU\\Software\\test');
  assert.match(overridden.runner.content, /^@echo off\r\n"C:\\100%%\\node\.exe" /);
});

test('macOSの値: 起動スクリプト、マニフェストの置き場所、Local State、ドライバ', () => {
  const values = platformValues('darwin', { home: '/Users/a', root: '/opt/chrome-bridge', nodePath: "/opt/it's/node", env: {} });
  assert.deepEqual(values.runner, {
    path: '/opt/chrome-bridge/host/run-host.sh',
    content: "#!/bin/sh\nexec '/opt/it'\\''s/node' '/opt/chrome-bridge/host/host.js'\n",
    mode: 0o755,
  });
  assert.deepEqual(values.manifests, [
    { path: `/Users/a/Library/Application Support/Google/Chrome/NativeMessagingHosts/${hostName}.json`, requires: '/Users/a/Library/Application Support/Google/Chrome' },
    { path: `/Users/a/Library/Application Support/Arc/User Data/NativeMessagingHosts/${hostName}.json`, requires: '/Users/a/Library/Application Support/Arc/User Data' },
  ]);
  assert.equal(values.registry, null);
  assert.equal(values.extensionDir, '/opt/chrome-bridge/extension');
  assert.equal(values.localState(values.userDataDir({ browserApp: 'Google Chrome' })), '/Users/a/Library/Application Support/Google/Chrome/Local State');
  assert.equal(values.userDataDir({ browserApp: 'Arc' }), '/Users/a/Library/Application Support/Arc/User Data');
  assert.equal(values.userDataDir({ browserApp: 'Safari' }), null);
  assert.deepEqual(values.driver, { file: '/opt/chrome-bridge/os/mac.js', command: ['/usr/bin/osascript', '-l', 'JavaScript', '/opt/chrome-bridge/os/mac.js'] });
  assert.equal(platformValues('linux', { home: '/home/a', root: '/opt/chrome-bridge', nodePath: '/usr/bin/node' }).driver, null);
});

test('ブラウザのプロセス: Windowsはcmd.exeの親、macOSはhostの親', () => {
  const query = browserQuery('win32', 777);
  assert.equal(query.file, 'powershell.exe');
  assert.deepEqual(query.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  const script = Buffer.from(query.args[3], 'base64').toString('utf16le');
  assert.equal(script.match(/Get-CimInstance Win32_Process/g).length, 1);
  assert.match(script, /\$id = 777\n/);
  assert.deepEqual(browserQuery('darwin', 777), { file: '/bin/ps', args: ['-p', '777', '-o', 'command='] });

  const shell = { pid: 20, name: 'cmd.exe', commandLine: 'C:\\WINDOWS\\system32\\cmd.exe /d /c "C:\\p\\host\\run-host.bat" chrome-extension://x/' };
  const chrome = (commandLine) => ({ pid: 10, name: 'chrome.exe', commandLine });
  const parse = (chain) => parseBrowser('win32', 20, JSON.stringify(chain));
  assert.deepEqual(parse([shell, chrome('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"')]), { browserApp: 'Google Chrome', browserPid: 10 });
  assert.deepEqual(parse([shell, chrome('"C:\\x\\chrome.exe" --user-data-dir="D:\\my profiles\\work" --flag')]), { browserApp: 'Google Chrome', browserPid: 10, userDataDir: 'D:\\my profiles\\work' });
  assert.deepEqual(parse([shell, chrome('chrome.exe --user-data-dir=D:\\work --flag')]), { browserApp: 'Google Chrome', browserPid: 10, userDataDir: 'D:\\work' });
  assert.deepEqual(parse([shell, chrome('chrome.exe "--user-data-dir=D:\\my profiles\\work"')]), { browserApp: 'Google Chrome', browserPid: 10, userDataDir: 'D:\\my profiles\\work' });
  assert.deepEqual(parse([{ pid: 30, name: 'node.exe', commandLine: 'node.exe test' }, shell]), { browserApp: 'node', browserPid: 30 });
  assert.deepEqual(parse({ pid: 30, name: 'msedge.exe', commandLine: null }), { browserApp: 'msedge', browserPid: 30 });
  assert.deepEqual(parse([shell]), { browserApp: 'Unknown' });
  assert.deepEqual(parseBrowser('win32', 20, ''), { browserApp: 'Unknown' });

  assert.deepEqual(parseBrowser('darwin', 5, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag\n'), { browserApp: 'Google Chrome', browserPid: 5 });
  assert.deepEqual(parseBrowser('darwin', 5, '/usr/local/bin/node host.js\n'), { browserApp: 'node', browserPid: 5 });
});

test('ドライバのファイルがないOSは OS_UNSUPPORTED', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbwin-driver-'));
  const root = copyProject(temp);
  const runDir = path.join(temp, 'bridge', 'run');
  fs.mkdirSync(runDir, { recursive: true });
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      const request = JSON.parse(chunk.toString('utf8'));
      socket.write(`${JSON.stringify({ id: request.id, ok: true, result: { instanceId: 'abababab-1', browserApp: 'Google Chrome', email: '', label: '', browserPid: 4321 } })}\n`);
    });
  });
  await listenAsHost(server, runDir, '1');
  t.after(() => { server.close(); fs.rmSync(temp, { recursive: true, force: true }); });

  for (const osName of ['win32', 'darwin']) {
    const error = await execCli(['ui', 'windows', '--json'], {
      env: { ...process.env, CHROME_BRIDGE_HOME: path.join(temp, 'bridge'), CHROME_BRIDGE_OS_DRIVER: '', CHROME_BRIDGE_OS: osName },
    }, path.join(root, 'bin/cb')).then(() => null, (failure) => failure);
    assert.equal(error?.code, 1, osName);
    assert.deepEqual(JSON.parse(error.stderr), { code: 'OS_UNSUPPORTED', message: 'このOSに対応するドライバがありません', detail: { platform: osName } });
  }
});

test('Windows: installは起動スクリプトとマニフェストを書き、レジストリに登録する', windowsOnly, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbwin-install-'));
  const root = copyProject(temp);
  const home = path.join(temp, 'home');
  fs.mkdirSync(home);
  const key = `HKCU\\Software\\chrome-bridge-test-${process.pid}\\${hostName}`;
  t.after(() => {
    try { execFileSync('reg.exe', ['delete', `HKCU\\Software\\chrome-bridge-test-${process.pid}`, '/f'], { stdio: 'ignore' }); } catch {}
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const extensionId = 'abcdefghijklmnopqrstuvwxyzabcdef';
  fs.writeFileSync(path.join(root, 'extension/EXTENSION_ID'), extensionId);
  const install = () => execCli(['install'], { env: { ...process.env, USERPROFILE: home, CHROME_BRIDGE_REGISTRY_KEY: key } }, path.join(root, 'bin/cb'));

  const first = await install();
  const runnerPath = path.join(root, 'host', 'run-host.bat');
  const manifestPath = path.join(home, '.chrome-bridge', `${hostName}.json`);
  const runner = fs.readFileSync(runnerPath, 'utf8');
  assert.equal(runner, `@echo off\r\n"${process.execPath}" "${path.join(root, 'host', 'host.js')}"\r\n`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.path, runnerPath);
  assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${extensionId}/`]);
  assert.ok(execFileSync('reg.exe', ['query', key, '/ve'], { encoding: 'utf8' }).includes(manifestPath));
  assert.ok(first.stdout.includes(manifestPath) && first.stdout.includes(key) && first.stdout.includes(path.join(root, 'extension')));

  await install();
  assert.equal(fs.readFileSync(runnerPath, 'utf8'), runner);
});

test('Windows: 生成した起動スクリプトからhostが立ち、パイプと目印を作って、終了時に目印を消す', windowsOnly, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbwin-runner-'));
  const runnerPath = path.join(temp, 'run-host.bat');
  fs.writeFileSync(runnerPath, platformValues('win32', { home: temp, root: projectRoot, nodePath: process.execPath, env: {} }).runner.content);
  const bridgeHome = path.join(temp, 'bridge');
  const runDir = path.join(bridgeHome, 'run');
  const child = spawn('cmd.exe', ['/d', '/c', runnerPath], {
    env: { ...process.env, CHROME_BRIDGE_HOME: bridgeHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const markers = () => (fs.existsSync(runDir) ? fs.readdirSync(runDir).filter((name) => name.endsWith('.pipe')) : []);
  await waitFor(() => markers().length === 1);
  const hostPid = path.basename(markers()[0], '.pipe');
  const target = endpoint('win32', runDir, hostPid);
  const socket = net.createConnection(target.address);
  await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject));

  const received = new Promise((resolve) => {
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      if (buffered.includes('\n')) resolve(JSON.parse(buffered.slice(0, buffered.indexOf('\n'))));
    });
  });
  socket.write(`${JSON.stringify({ id: 'hello-1', cmd: 'hello', args: {} })}\n`);
  await new Promise((resolve) => child.stdout.once('data', resolve));
  const body = Buffer.from(JSON.stringify({ id: 'hello-1', ok: true, result: { instanceId: 'instance-a' } }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  child.stdin.write(Buffer.concat([header, body]));
  const hello = await received;
  assert.equal(String(hello.result.hostPid), hostPid);
  assert.equal(hello.result.browserPid, process.pid);
  assert.equal(hello.result.browserApp, 'node');

  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.stdin.end();
  await exited;
  assert.deepEqual(markers(), []);
});

test('Windows: PowerShellの問い合わせが実際のプロセスの親子を返す', windowsOnly, () => {
  const query = browserQuery('win32', process.pid);
  const output = execFileSync(query.file, query.args, { encoding: 'utf8', windowsHide: true });
  assert.deepEqual(parseBrowser('win32', process.pid, output), { browserApp: 'node', browserPid: process.pid });
});

test('os/win.ps1 はASCIIだけで書く', () => {
  const source = fs.readFileSync(path.join(projectRoot, 'os/win.ps1'));
  assert.equal(source.findIndex((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a)), -1);
});

function runWinDriver(input) {
  const { command } = platformValues('win32', { home: os.homedir(), root: projectRoot, nodePath: process.execPath, env: process.env }).driver;
  return JSON.parse(execFileSync(command[0], command.slice(1), { input: JSON.stringify(input), encoding: 'utf8', windowsHide: true }));
}

test('Windows: ドライバは不正な入力をBAD_ARGSで返し、日本語をUTF-8で出す', windowsOnly, () => {
  assert.deepEqual(runWinDriver({ op: 'windows', pid: 0 }), { ok: false, error: { code: 'BAD_ARGS', message: 'pidが不正です', detail: {} } });
  assert.deepEqual(runWinDriver({ op: 'windows' }).error.code, 'BAD_ARGS');
  assert.deepEqual(runWinDriver({ op: 'nope', pid: process.pid }), { ok: false, error: { code: 'BAD_ARGS', message: 'opが不正です', detail: {} } });
  for (const input of [{ action: 'restore' }, { action: 'restore', token: 'x' }, { action: 'nope', token: '1' }, { token: '1' }]) {
    assert.deepEqual(runWinDriver({ op: 'foreground', pid: process.pid, ...input }), { ok: false, error: { code: 'BAD_ARGS', message: 'actionかtokenが不正です', detail: {} } });
  }
});

test('Windows: ドライバはウィンドウのないpidに空の一覧を返す。セッション0ではOS_PERMISSION', windowsOnly, () => {
  const listed = runWinDriver({ op: 'windows', pid: process.pid });
  if (listed.ok) {
    assert.deepEqual(listed.result, { windows: [], total: 0 });
    const front = runWinDriver({ op: 'foreground', action: 'get', pid: process.pid });
    assert.match(front.result.token, /^\d+$/);
    assert.deepEqual(runWinDriver({ op: 'foreground', action: 'restore', pid: process.pid, token: front.result.token }).result, { foregroundChanged: false });
    assert.equal(runWinDriver({ op: 'tree', pid: process.pid, window: 0 }).error.code, 'BAD_ARGS');
    assert.equal(runWinDriver({ op: 'press', pid: process.pid, window: 0, ref: '0:Button' }).error.code, 'BAD_ARGS');
  } else {
    assert.equal(listed.error.code, 'OS_PERMISSION');
    assert.equal(runWinDriver({ op: 'foreground', action: 'get', pid: process.pid }).error.code, 'OS_PERMISSION');
    assert.match(listed.error.detail.hint, /ログオン中のデスクトップ/);
  }
});
