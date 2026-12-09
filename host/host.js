const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFileSync, spawn } = require('node:child_process');

const bridgeHome = process.env.CHROME_BRIDGE_HOME || path.join(os.homedir(), '.chrome-bridge');
const runDir = path.join(bridgeHome, 'run');
const timeoutMs = Number(process.env.CHROME_BRIDGE_TIMEOUT_MS) || 30_000;
const clients = new Set();
const pending = new Map();
let nativeBuffer = Buffer.alloc(0);
let shuttingDown = false;
let server;
let listening;
let knownBrowser;

// cbとhostが待ち受けを見つけるための値。markerは実行ディレクトリに置くファイル、addressは接続先。
function endpoint(osName, directory, id) {
  if (osName === 'win32') {
    return { marker: path.win32.join(directory, `${id}.pipe`), address: `\\\\.\\pipe\\chrome-bridge-${id}` };
  }
  const socket = path.posix.join(directory, `${id}.sock`);
  return { marker: socket, address: socket };
}

function markerExtension(osName) {
  return osName === 'win32' ? '.pipe' : '.sock';
}

// Windowsはシバン行でスクリプトを起動できないので、差し替え用の .js はnodeに渡す。
function scriptCommand(osName, file) {
  return osName === 'win32' && /\.js$/i.test(file) ? [process.execPath, file] : [file];
}

function browserQuery(osName, parentPid) {
  if (osName !== 'win32') return { file: '/bin/ps', args: ['-p', String(parentPid), '-o', 'command='] };
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    '$all = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine',
    '$chain = @()',
    `$id = ${Number(parentPid)}`,
    'for ($i = 0; $i -lt 2; $i++) {',
    '  $p = $all | Where-Object { $_.ProcessId -eq $id } | Select-Object -First 1',
    '  if (-not $p) { break }',
    '  $chain += @{ pid = [int]$p.ProcessId; name = [string]$p.Name; commandLine = [string]$p.CommandLine }',
    '  $id = $p.ParentProcessId',
    '}',
    'ConvertTo-Json -InputObject $chain -Compress',
  ].join('\n');
  // 引用符や改行をコマンドラインの解釈に巻き込まないよう、UTF-16LEのbase64で渡す。
  return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')] };
}

function parseBrowser(osName, parentPid, output) {
  if (osName !== 'win32') {
    const command = output.trim();
    const app = command.match(/\/([^/]+)\.app(?:\/|$)/);
    return { browserApp: app ? app[1] : path.basename(command.split(/\s+/)[0] || 'Unknown'), browserPid: parentPid };
  }
  const chain = [].concat(JSON.parse(output.trim() || '[]'));
  const browser = /^cmd\.exe$/i.test(chain[0]?.name || '') ? chain[1] : chain[0];
  if (!browser) return { browserApp: 'Unknown' };
  const name = browser.name.replace(/\.exe$/i, '');
  const result = { browserApp: name.toLowerCase() === 'chrome' ? 'Google Chrome' : name, browserPid: browser.pid };
  const dir = /"--user-data-dir=([^"]*)"|--user-data-dir=(?:"([^"]*)"|(\S+))/.exec(browser.commandLine || '');
  if (dir) result.userDataDir = dir[1] ?? dir[2] ?? dir[3];
  return result;
}

function browserProcess() {
  if (knownBrowser) return knownBrowser;
  try {
    const query = browserQuery(process.platform, process.ppid);
    const output = execFileSync(query.file, query.args, { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    knownBrowser = parseBrowser(process.platform, process.ppid, output);
    return knownBrowser;
  } catch {
    return { browserApp: 'Unknown', browserPid: process.platform === 'win32' ? undefined : process.ppid };
  }
}

function writeNative(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
}

function writeLine(socket, message) {
  if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
}

function forwardRequest(socket, request) {
  const requestTimeout = Number(process.env.CHROME_BRIDGE_TIMEOUT_MS) || (request.cmd === 'trace' ? 120_000 : timeoutMs);
  const timer = setTimeout(() => {
    pending.delete(request.id);
    writeLine(socket, {
      id: request.id,
      ok: false,
      error: { code: 'TIMEOUT', message: `拡張機能から${requestTimeout / 1000}秒以内に応答がありませんでした` },
    });
  }, requestTimeout);
  pending.set(request.id, { socket, command: request.cmd, timer });
  writeNative(request);
}

function acceptClient(socket) {
  clients.add(socket);
  let buffered = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffered += chunk;
    for (;;) {
      const newline = buffered.indexOf('\n');
      if (newline < 0) break;
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (!line) continue;
      try {
        forwardRequest(socket, JSON.parse(line));
      } catch (error) {
        writeLine(socket, {
          id: null,
          ok: false,
          error: { code: 'INTERNAL', message: error.message },
        });
      }
    }
  });
  socket.on('close', () => {
    clients.delete(socket);
    for (const [id, entry] of pending) {
      if (entry.socket !== socket) continue;
      clearTimeout(entry.timer);
      pending.delete(id);
    }
  });
  socket.on('error', () => {});
}

function startSelftest(instanceId) {
  const override = process.env.CHROME_BRIDGE_SELFTEST_COMMAND;
  const [command, ...leading] = override
    ? scriptCommand(process.platform, override)
    : [process.execPath, path.resolve(__dirname, '../bin/cb')];
  const child = spawn(command, [...leading, 'selftest', '-b', instanceId], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
    windowsHide: true,
  });
  child.on('error', (error) => {
    process.stderr.write(`selftestを起動できません: ${error.message}\n`);
  });
  child.unref();
}

function handleNativeMessage(message) {
  if (!message.id) {
    if (message.event === 'selftestRequested' && typeof message.instanceId === 'string') {
      startSelftest(message.instanceId);
    }
    return;
  }
  const entry = pending.get(message.id);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(message.id);
  if (entry.command === 'hello' && message.ok && message.result) {
    message.result = {
      ...message.result,
      hostPid: process.pid,
      ...browserProcess(),
    };
  }
  writeLine(entry.socket, message);
}

function consumeNative(chunk) {
  nativeBuffer = Buffer.concat([nativeBuffer, chunk]);
  while (nativeBuffer.length >= 4) {
    const size = nativeBuffer.readUInt32LE(0);
    if (nativeBuffer.length < size + 4) return;
    const body = nativeBuffer.subarray(4, size + 4);
    nativeBuffer = nativeBuffer.subarray(size + 4);
    try {
      handleNativeMessage(JSON.parse(body.toString('utf8')));
    } catch (error) {
      process.stderr.write(`Native Messaging応答を解析できません: ${error.message}\n`);
    }
  }
}

function removeMarker() {
  try {
    fs.unlinkSync(listening.marker);
  } catch (error) {
    if (error.code !== 'ENOENT') process.stderr.write(`待ち受けの目印を削除できません: ${error.message}\n`);
  }
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const entry of pending.values()) clearTimeout(entry.timer);
  pending.clear();
  for (const socket of clients) socket.destroy();
  server.close(() => {
    removeMarker();
    process.exit(0);
  });
  removeMarker();
}

function listen() {
  if (process.platform === 'win32') {
    fs.mkdirSync(runDir, { recursive: true });
    removeMarker();
    server.listen(listening.address, () => fs.writeFileSync(listening.marker, ''));
    return;
  }
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(runDir, 0o700);
  removeMarker();
  // 作成後のchmodだけでは、作成からchmodまでの間ソケットが既定権限で見える。
  const previousUmask = process.umask(0o077);
  try {
    server.listen(listening.address, () => fs.chmodSync(listening.marker, 0o600));
  } finally {
    process.umask(previousUmask);
  }
}

function start() {
  listening = endpoint(process.platform, runDir, process.pid);
  server = net.createServer(acceptClient);
  server.on('error', (error) => {
    process.stderr.write(`${error.message}\n`);
    removeMarker();
    process.exit(1);
  });
  listen();
  process.stdin.on('data', consumeNative);
  process.stdin.on('end', shutdown);
  process.stdin.on('error', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) start();

module.exports = { endpoint, markerExtension, scriptCommand, browserQuery, parseBrowser };
