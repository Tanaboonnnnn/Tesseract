// Measure the disposable, unpacked #5 prototype (not a shipping installer).
// Linux CI: xvfb-run -a dbus-run-session -- node <this script>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { measureOwned } from './profile-processes.mjs';

const { values } = parseArgs({ options: {
  exe: { type: 'string' },
  resources: { type: 'string' },
  trials: { type: 'string', default: '3' },
} });
const trials = Number(values.trials);
assert(Number.isInteger(trials) && trials >= 1 && trials <= 5, 'Choose one to five trials');
const win = process.platform === 'win32';
assert(process.arch === 'x64' && (win || process.platform === 'linux'), 'Windows/Linux x64 only');
if (!win) assert(process.env.DISPLAY && process.env.DBUS_SESSION_BUS_ADDRESS,
  'Use an isolated Xvfb display and dbus-run-session');

const ext = win ? '.exe' : '';
const tauri = fileURLToPath(new URL('../../src-tauri', import.meta.url));
const shell = path.resolve(values.exe ?? path.join(tauri, 'target', 'debug', 'tesseract-prototype' + ext));
const launcher = path.join(path.dirname(shell), 'tesseract-sidecar' + ext);
const resources = await fs.realpath(path.resolve(values.resources ?? path.join(path.dirname(shell), 'p5')));
const runtime = await fs.realpath(path.join(resources, 'node', 'node' + ext));
const version = JSON.parse(await fs.readFile(path.join(resources, 'node', 'provenance.json'), 'utf8')).version;
assert.match(version, /^24\./);

async function bytes(dir) {
  let total = 0;
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const loc = path.join(dir, entry.name);
    if (entry.isFile()) total += (await fs.stat(loc)).size;
    else if (entry.isDirectory()) total += await bytes(loc);
    else throw Error('Nonregular file in staged prototype payload: ' + entry.name);
  }
  return total;
}

async function sha256(file) {
  const digest = createHash('sha256');
  for await (const data of createReadStream(file)) digest.update(data);
  return digest.digest('hex');
}

const artifact = {
  portableNodeDirectoryBytes: await bytes(path.join(resources, 'node')),
  backendBytes: await bytes(path.join(resources, 'backend')),
  webBytes: await bytes(path.join(resources, 'web')),
  noticesBytes: await bytes(path.join(resources, 'licenses')),
  completeResourcesBytes: await bytes(resources),
  launcherBytes: (await fs.stat(launcher)).size,
  debugShellBytes: (await fs.stat(shell)).size,
  launcherSha256: await sha256(launcher),
  debugShellSha256: await sha256(shell),
  nodeBinarySha256: await sha256(runtime),
  installerBytes: null,
};
artifact.stagedPayloadWithLauncherBytes = artifact.completeResourcesBytes + artifact.launcherBytes;
assert.equal(artifact.completeResourcesBytes, artifact.portableNodeDirectoryBytes + artifact.backendBytes +
  artifact.webBytes + artifact.noticesBytes, 'Unexpected staged resource category');
const hash = createHash('sha256');
for (const f of ['backend/server.mjs', 'web/index.html']) {
  const b = await fs.readFile(path.join(resources, f));
  hash.update(b.length + ':').update(b);
}
const build = hash.digest('hex');
const launchIds = new Set();
const outcomes = [];

function open(file, args, env, cwd, stdio) {
  const child = spawn(file, args, { env, cwd, stdio, windowsHide: true });
  child.diag = '';
  child.stderr.on('data', b => { child.diag = (child.diag + b).slice(-3000); });
  child.stdin?.on('error', () => {});
  child.done = new Promise((res, rej) => {
    child.once('error', rej);
    child.once('exit', (code, signal) => res({ code, signal }));
  });
  child.done.catch(error => { child.failure = error; });
  return child;
}

async function bounded(work, ms, name) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(name)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function freePort() {
  const socket = createServer();
  await new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', ok));
  const { port } = socket.address();
  await new Promise((ok, fail) => socket.close(error => error ? fail(error) : ok()));
  return port;
}

function alive(child) {
  if (child.failure) throw child.failure;
  assert(child.exitCode === null && child.signalCode === null, 'Owned test process stopped: ' + child.diag);
}

async function session(origin, gui, workspace) {
  const end = performance.now() + 30000;
  while (performance.now() < end) {
    alive(gui);
    // This native shell marker is emitted only after validating its own
    // one-off launch ID, on-disk resource digest and physical workspace.
    if (/^verified_session_ms=\d+$/m.test(gui.diag)) {
      const r = await fetch(origin + '/api/session', {
        redirect: 'error', signal: AbortSignal.timeout(1500),
      });
      assert.equal(r.status, 200);
      const state = await r.json();
      assert.deepEqual([state.app, state.ok, state.local], ['tesseract', true, true]);
      assert.equal(state.desktop.build, build);
      assert.equal(state.desktop.workspace, workspace);
      assert.match(state.desktop.launchId,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      assert(!launchIds.has(state.desktop.launchId), 'Repeated prototype launch ID');
      launchIds.add(state.desktop.launchId);
      return;
    }
    await sleep(25);
  }
  throw Error('No verified native session: ' + gui.diag);
}

async function verifyStdio(client) {
  const lines = createInterface({ input: client.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let protocolError;
  lines.on('line', line => {
    try {
      const reply = JSON.parse(line);
      assert.equal(reply.jsonrpc, '2.0');
      pending.get(reply.id)?.(reply);
    } catch (err) { protocolError ??= err; }
  });
  const send = obj => client.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
  const call = async (id, method, params = {}) => {
    const waiting = new Promise(resolve => pending.set(id, resolve));
    send({ id, method, params });
    try {
      const response = await bounded(Promise.race([
        waiting, client.done.then(() => { throw Error('stdio stopped: ' + client.diag); }),
      ]), 10000, 'No MCP stdio reply for ' + method);
      assert(!protocolError && !response.error, protocolError?.message ?? JSON.stringify(response.error));
      return response.result;
    } finally { pending.delete(id); }
  };
  const init = await call(1, 'initialize', { protocolVersion: '2025-03-26',
    capabilities: {}, clientInfo: { name: 'prototype-runtime-profile', version: '1' } });
  assert(init.serverInfo.name);
  send({ method: 'notifications/initialized' });
  assert((await call(2, 'tools/list')).tools.length > 0);
}

async function terminate(gui, client, origin) {
  let clientError = null;
  if (client?.pid && client.exitCode === null && client.signalCode === null) {
    client.stdin.end();
    try {
      const done = await bounded(client.done, 5000, 'Standalone MCP did not stop on EOF');
      assert.equal(done.code, 0);
    } catch (err) {
      client.kill('SIGKILL');
      await bounded(client.done, 4000, 'Cannot reap owned stdio launcher').catch(() => {});
      clientError = err;
    }
  }
  if (gui?.pid && gui.exitCode === null && gui.signalCode === null) gui.kill('SIGKILL');
  if (gui?.pid) {
    await bounded(gui.done, 5000, 'Owned GUI did not terminate');
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(origin + '/api/session', { redirect: 'error', signal: AbortSignal.timeout(150) });
        await r.body?.cancel();
      } catch (e) {
        if (e.cause?.code === 'ECONNREFUSED') return clientError;
      }
      await sleep(150);
    }
    throw Error('Owned GUI quit but backend port still responds');
  }
  return clientError;
}

for (let index = 0; index < trials; index++) {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'tesseract profile วัดจริง '));
  const guiData = path.join(fixture, 'GUI workspace ไทย');
  const clientData = path.join(fixture, 'MCP workspace ไทย');
  const profile = path.join(fixture, 'isolated profile ไทย');
  const home = path.join(fixture, 'isolated-home');
  const temp = path.join(fixture, 'tmp');
  const empty = path.join(fixture, 'empty-path');
  const run = path.join(fixture, 'run');
  let gui, client, origin, failure;
  try {
    await Promise.all([guiData, clientData, profile, home, temp, empty, run].map(
      p => fs.mkdir(p, { mode: 0o700 })));
    const actual = await fs.realpath(guiData);
    const workspace = createHash('sha256').update(win ? actual.toLowerCase() : actual).digest('hex');
    const env = { PATH: empty, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      TEMP: temp, TMP: temp, TMPDIR: temp, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
      XDG_CACHE_HOME: home, XDG_STATE_HOME: home, XDG_RUNTIME_DIR: run };
    const propagate = win ?
      ['SystemRoot', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'ComSpec', 'PATHEXT'] :
      ['DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS'];
    for (const key of propagate) if (process.env[key]) env[key] = process.env[key];
    if (!win) {
      env.LANG = 'C.UTF-8';
      env.LIBGL_ALWAYS_SOFTWARE = '1';
      env.WEBKIT_DISABLE_DMABUF_RENDERER = '1';
    }
    const port = await freePort();
    origin = 'http://127.0.0.1:' + port;
    const start = performance.now();
    gui = open(shell, ['--data', guiData, '--profile-dir', profile, '--port', String(port)],
      env, fixture, ['ignore', 'ignore', 'pipe']);
    await session(origin, gui, workspace);
    const observedSessionMs = Math.round(performance.now() - start);
    const nativeSetupToSessionMs = Number(gui.diag.match(/^verified_session_ms=(\d+)$/m)[1]);
    client = open(launcher, ['mcp-stdio', '--resources', resources, '--data', clientData, '--profile', 'classroom'],
      env, fixture, ['pipe', 'pipe', 'pipe']);
    await verifyStdio(client);
    const startIdle = performance.now(), samples = [];
    const ids = new Map();
    for (const offset of [5000, 7500, 10000]) {
      await sleep(Math.max(0, offset - (performance.now() - startIdle)));
      alive(gui); alive(client);
      let atMs = Math.round(performance.now() - startIdle), observerAttempts=1;
      const shellPID=gui.pid, stdioPID=client.pid;
      const observation=win ? {
        beforeRetry() {
          // Never send a second observer at a replaced or already closed root.
          alive(gui); alive(client);
          assert(gui.pid===shellPID && client.pid===stdioPID,'Owned process handles changed before observer recovery');
        },
        onAttemptStarted(started,attempt) {
          atMs=Math.round(started-startIdle);
          observerAttempts=attempt;
        },
      } : undefined;
      const measured = await measureOwned(shellPID, stdioPID, runtime, ids, observation);
      alive(gui); alive(client);
      assert(measured.shell && measured.server && measured.stdio,
        'Could not attribute the owned shell and both portable Node processes');
      samples.push({ atMs, completedAtMs: Math.round(performance.now() - startIdle),
        ...(win ? {nominalAtMs:offset,observerAttempts} : {}), ...measured });
    }
    outcomes.push({ trial: index + 1, observedSessionMs, nativeSetupToSessionMs, samples });
  } catch (err) { failure = err; throw err; }
  finally {
    try {
      const err = await terminate(gui, client, origin);
      if (err) throw err;
    } catch (err) {
      if (!failure) throw err;
      console.error('Secondary cleanup issue:', err.message);
    } finally {
      await fs.rm(fixture, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 }).catch(error => {
        if (!failure) throw error;
        console.error('Secondary fixture removal issue:', error.message);
      });
    }
  }
}

const host = { platform: process.platform, architecture: process.arch, kernel: os.release(),
  os: os.version(), runnerImage: process.env.ImageOS ?? null, node: version,
  view: win ? 'WebView2; Windows hosted runner is Windows Server, not Windows 11 desktop' :
    'WebKitGTK under Xvfb, Mesa software path (not native GPU benchmark)' };
const scope = {
  boot: 'New native process, empty synthetic workspace and fresh WebView profile per trial; host/OS cache uncontrolled. Readiness is verified HTTP, not visual readiness.',
  idle: 'Default Home navigation, no user interaction or DOM-ready check; two isolated synthetic workspaces. Early idle samples start 5/7.5/10s after verified session plus successful MCP stdio initialize and tools/list (actual query timing logged). No live integrations or MCP HTTP session activated.',
  memory: win ? 'Win32_Process WorkingSetSize; shared pages may occur in multiple working sets.' :
    'Linux RSS and optional PSS; shared pages may occur in multiple RSS values.',
  view: 'Only attributable, native descendants of the disposable Tauri shell; subset, not a total or unique GPU memory. Unmeasured when renderer not positively attributed.',
  size: 'Uncompressed staged bytes; debug shell separately, no compressed installer/signed payload built.',
};
console.log(JSON.stringify({ host, build, scope, artifact, trials: outcomes }, null, 2));
const all = outcomes.flatMap(t => t.samples);
const median = values => {
  if (!values.length) return null;
  const ordered = [...values].sort((a,b) => a-b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
};
const mib = n => n === null ? 'unmeasured' : (n / 1024 ** 2).toFixed(2);
const memory = (role,key) => {
  const values = all.map(x => x[role]?.[key]).filter(Number.isFinite);
  return values.length ? mib(median(values)) + ' (' + values.length + '/' + all.length + ' samples)' : 'unmeasured';
};
const boot = key => outcomes.map(t => t[key]).join(', ') + ' ms (median ' +
  median(outcomes.map(t => t[key])) + ' ms)';
const summary = [
  '### Scoped prototype profile (' + host.platform + ' ' + host.architecture + ')',
  '- Host: ' + [host.runnerImage, host.os, host.view, 'portable Node ' + host.node].filter(Boolean).join(' • '),
  '- New native process → observed verified `/api/session`: ' + boot('observedSessionMs'),
  '- Native Tauri setup → internally verified session: ' + boot('nativeSetupToSessionMs'),
  '- Staged raw MiB: Node ' + mib(artifact.portableNodeDirectoryBytes) + ', backend ' + mib(artifact.backendBytes) +
    ', web ' + mib(artifact.webBytes) + ', notices ' + mib(artifact.noticesBytes) +
    '; staged tree + launcher ' + mib(artifact.stagedPayloadWithLauncherBytes) +
    '; debug shell ' + mib(artifact.debugShellBytes) + ' separately. Installer: **unmeasured**.',
  '| Idle role | ' + (win ? 'working set MiB' : 'RSS MiB | PSS MiB') + ' |',
  '|---|' + (win ? '---|' : '---|---|'),
  ...Object.entries({ shell: 'Tauri shell', server: 'Portable Node server', stdio: 'Portable Node MCP stdio',
    webViewDescendants: 'Attributable WebView descendants only' }).map(([key,label]) =>
    '| ' + label + ' | ' + memory(key,'residentBytes') + ' |' + (win ? '' : ' ' + memory(key,'pssBytes') + ' |')),
  ...Object.values(scope).map(note => '- ' + note),
  '',
].join('\n');
if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, '\n' + summary + '\n');
