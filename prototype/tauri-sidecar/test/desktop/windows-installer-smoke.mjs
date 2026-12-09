// Actual NSIS preview package; restricted to disposable GitHub-hosted Windows CI.
// Follow the installed Start Menu link's exact executable, working directory and
// empty argument list via spawn so isolation and process ownership are explicit.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, realpath } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const { values } = parseArgs({ options: { installer: { type: 'string' }, 'product-name': { type: 'string' } } });
assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
assert(process.env.TESSERACT_INSTALLER_SMOKE === '1' && process.env.CI === 'true' &&
  process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
  'Installer smoke requires an explicitly enabled, disposable GitHub-hosted Windows runner');
const product = values['product-name'];
assert.equal(product, 'Tesseract Preview', 'Refusing a non-preview package');
assert(values.installer && path.isAbsolute(values.installer), 'Pass the absolute CI-built NSIS installer path');
const realWindowsPath = promisify(realpath.native);
const localPath = input => {
  if (typeof input !== 'string') return null;
  let p = input.replaceAll('/', '\\');
  // Namespace prefix is only a spelling difference for an absolute DOS path.
  // Do not admit device paths, UNC paths, drive-relative inputs or NTFS streams.
  if (/^\\\\\?\\[a-z]:\\/i.test(p)) p = p.slice(4);
  if (!/^[a-z]:\\/i.test(p) || /[:\0]/.test(p.slice(2))) return null;
  return path.resolve(p);
};
const equalPath = (a, b) => !!localPath(a) && !!localPath(b) &&
  localPath(a).toLowerCase() === localPath(b).toLowerCase();
async function physicalPath(location) {
  assert(localPath(location), 'Expected an absolute local Windows path: ' + JSON.stringify(location));
  const resolved = await realWindowsPath(location);
  const physical = localPath(resolved);
  assert(physical, 'Native result is not a local drive path: ' + JSON.stringify({ requested: location, resolved }));
  return physical;
}
const installer = await physicalPath(values.installer);
const expectedOutput = await physicalPath(fileURLToPath(new URL('../../src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis', import.meta.url)));
assert(equalPath(path.dirname(installer), expectedOutput), 'Refusing an installer outside the preview build output');
assert.match(path.basename(installer), /-setup\.exe$/i);
const proof = JSON.parse(await fs.readFile(path.join(expectedOutput, 'preview-build.json'), 'utf8'));
assert.deepEqual([proof.type, proof.product, proof.filename, proof.target, proof.defaultPreviewPort],
  ['unsigned-nsis-test-preview', product, path.basename(installer), 'x86_64-pc-windows-msvc', 14320]);
assert.match(proof.version, /^0\.6\.8-desktop-preview\.\d+$/);
const shellName = 'tesseract-prototype.exe';
const oldPort = 4320, previewPort = 14320, host = '127.0.0.1';
const pwsh = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const exec = promisify(execFile);
const runPS = async (command, vars = {}) => {
  // Windows PowerShell 5.1 host/pipe code pages vary. Pass UTF-16LE source and
  // return ASCII-armored UTF-8 so no drive path crosses a locale-dependent codec.
  const script = "$ErrorActionPreference='Stop'; $out = (& {\n" + command +
    "\n} | Out-String); [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$out)))";
  const { stdout } = await exec(pwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')],
  { env: { ...process.env, ...vars }, encoding: 'ascii', windowsHide: true, timeout: 20000, maxBuffer: 512 * 1024 });
  const payload = stdout.trim();
  const bytes = Buffer.from(payload, 'base64');
  assert.equal(bytes.toString('base64'), payload, 'Unexpected PowerShell observation framing');
  return bytes.toString('utf8').trim();
};

async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
}

async function hashes(file) {
  const digest = createHash('sha256');
  for await (const block of createReadStream(file)) digest.update(block);
  return digest.digest('hex');
}

async function until(label, probe, timeout = 12000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const result = await probe();
    if (result) return result;
    await sleep(125);
  }
  throw Error('Timed out: ' + label);
}

function ownedSpawn(file, args, options) {
  const child = spawn(file, args, options);
  child.diag = '';
  child.on('error', err => { child.error = err; });
  child.stdout?.resume();
  child.stderr?.on('data', v => { child.diag = (child.diag + v).slice(-5000); });
  child.done = new Promise(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', err => resolve({ err }));
  });
  return child;
}

async function waitOwned(child, label, timeout) {
  let timer;
  try {
    const result = await Promise.race([child.done, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(label + ' timed out')), timeout);
    })]);
    if (result.err) throw result.err;
    assert.equal(result.code, 0, label + ': ' + child.diag);
    return result;
  } finally { clearTimeout(timer); }
}

async function runNSIS(file, args, label) {
  // NSIS expects a raw final /D= or _?= argument even if the path has spaces;
  // quote only argv[0] (program name) and leave those path arguments unquoted.
  assert(![file, ...args].some(s => /["\r\n]/.test(s)), 'Invalid installer command argument');
  const child = ownedSpawn(file, args, { argv0: '"' + file + '"', windowsVerbatimArguments: true,
    cwd: path.dirname(file), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  try { await waitOwned(child, label, 150000); }
  finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await child.done;
    }
  }
}

async function registry() {
  const command = `
    $sub='Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\'+$env:P5_INSTALLER_NAME;
    $rows=@(foreach($h in @('CurrentUser','LocalMachine')){
      foreach($v in @('Registry64','Registry32')){
        $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]$h,[Microsoft.Win32.RegistryView]$v);
        try {
          $key=$base.OpenSubKey($sub);
          if($null -ne $key){
            try {[pscustomobject]@{hive=$h;view=$v;name=[string]$key.GetValue('DisplayName');
              location=[string]$key.GetValue('InstallLocation');command=[string]$key.GetValue('UninstallString')}}
            finally {$key.Close()}
          }
        } finally {$base.Close()}
      }
    }); ConvertTo-Json -InputObject $rows -Compress;`;
  return JSON.parse(await runPS(command, { P5_INSTALLER_NAME: product }));
}

const special = JSON.parse(await runPS(`
  $names=@('Programs','CommonPrograms','DesktopDirectory','CommonDesktopDirectory');
  $result=@{}; foreach($name in $names){$result[$name]=[Environment]::GetFolderPath([Environment+SpecialFolder]$name)};
  ConvertTo-Json $result -Compress;`));
assert(special.Programs && special.DesktopDirectory && special.CommonPrograms && special.CommonDesktopDirectory,
  'An ordinary Windows shell folder layout is required');
const linkName = product + '.lnk';
const shortcuts = Object.values(special).map(folder => path.join(folder, linkName));
const startLink = path.join(special.Programs, linkName);
const desktopLink = path.join(special.DesktopDirectory, linkName);
assert(!(await registry()).length && !(await Promise.all(shortcuts.map(exists))).some(Boolean),
  'Preview registry entry or shortcuts already exist; refusing to install over anything');

// The automation wrapper WScript.Shell is not a reliable source of Unicode
// target paths. Read the actual .lnk with the Windows Shell's wide interface,
// without Resolve(), search/fixup, rewriting it, or substituting a guessed path.
const shellLinkReader = `
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

[ComImport, Guid("00021401-0000-0000-C000-000000000046")]
internal class PreviewShellLink {}
[ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IPreviewShellLinkW {
  void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int cch, IntPtr findData, uint flags);
  void GetIDList(out IntPtr list);
  void SetIDList(IntPtr list);
  void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder description, int cch);
  void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string description);
  void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder cwd, int cch);
  void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string cwd);
  void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int cch);
}
public static class PreviewReadShellLink {
  public static string[] Read(string path) {
    object obj = new PreviewShellLink();
    try {
      ((IPersistFile)obj).Load(path, 0); // STGM_READ
      IPreviewShellLinkW link = (IPreviewShellLinkW)obj;
      var target = new StringBuilder(32768);
      var args = new StringBuilder(32768);
      var cwd = new StringBuilder(32768);
      link.GetPath(target, target.Capacity, IntPtr.Zero, 0);
      link.GetArguments(args, args.Capacity);
      link.GetWorkingDirectory(cwd, cwd.Capacity);
      return new string[] { target.ToString(), args.ToString(), cwd.ToString() };
    } finally { Marshal.FinalReleaseComObject(obj); }
  }
}
`;
async function readShortcut(link) {
  assert(await exists(link), 'Installer did not create expected shortcut: ' + link);
  return JSON.parse(await runPS(`
Add-Type -TypeDefinition @'
${shellLinkReader}
'@
$fields=[PreviewReadShellLink]::Read($env:P5_START_LINK);
[pscustomobject]@{target=$fields[0];arguments=$fields[1];cwd=$fields[2]}|ConvertTo-Json -Compress;`,
  { P5_START_LINK: link }));
}

const namedTemp = os.tmpdir();
const canonicalTemp = await physicalPath(namedTemp);
const createdRoot = await fs.mkdtemp(path.join(canonicalTemp, 'Tesseract preview smoke ไทย '));
const root = await physicalPath(createdRoot);
assert.equal(await runPS('$env:P5_REFERENCE', { P5_REFERENCE: root }), root, 'PowerShell lost the Unicode fixture path');
const rootIdentity = await fs.lstat(root, { bigint: true });
assert(rootIdentity.isDirectory() && !rootIdentity.isSymbolicLink() && equalPath(root, createdRoot) &&
  equalPath(path.dirname(root), canonicalTemp), 'Refusing a redirected private installer root');
console.log('NSIS smoke isolated root: ' + JSON.stringify({ reportedTemp: namedTemp, canonicalTemp, root }));
const installation = path.join(root, 'Installed Preview');
const app = path.join(installation, shellName);
const launcher = path.join(installation, 'tesseract-sidecar.exe');
const resources = path.join(installation, 'p5');
const runtime = path.join(resources, 'node', 'node.exe');
const uninstaller = path.join(installation, 'uninstall.exe');
const data = path.join(root, 'synthetic working courses ไทย');
const oldData = path.join(root, 'synthetic original RC3 ไทย');
const privateTemp = path.join(root, 'isolated temp');
const profile = path.join(root, 'isolated profile');
const roaming = path.join(root, 'isolated roaming');
const local = path.join(root, 'isolated local');
const home = path.join(root, 'isolated home');
const empty = path.join(root, 'empty PATH');
const env = { PATH: empty, TMP: privateTemp, TEMP: privateTemp, TMPDIR: privateTemp,
  APPDATA: roaming, LOCALAPPDATA: local, USERPROFILE: home, HOME: home };
for (const key of ['SystemRoot', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'ComSpec', 'PATHEXT']) {
  if (process.env[key]) env[key] = process.env[key];
}
const unwrap = txt => txt.trim().replace(/^"(.*)"$/, '$1');
const launchIds = new Set();
let ownsRegistration = false, installAttempted = false, current, primaryError, byteSize, sha256, build;

async function checkRoot() {
  const now = await fs.lstat(root, { bigint: true });
  assert(now.isDirectory() && !now.isSymbolicLink() && now.ino === rootIdentity.ino && now.dev === rootIdentity.dev &&
    equalPath(await physicalPath(root), root), 'Private installer root moved or changed identity');
}

async function ownedNative(entry, type = 'file') {
  await checkRoot();
  const relative = path.relative(root, entry);
  const levels = relative.split(path.sep);
  assert(!path.isAbsolute(relative) && levels[0] === path.basename(installation),
    'Probed path is not under the private install root: ' + JSON.stringify(entry));
  let part = root;
  for (const [index, segment] of levels.entries()) {
    const wanted = index === levels.length - 1 ? type : 'directory';
    part = path.join(part, segment);
    let info, observed;
    try { info = await fs.lstat(part); observed = await physicalPath(part); }
    catch (err) { throw Error('Cannot inspect installed ' + wanted + ': ' + JSON.stringify({ expected: part, code: err.code, detail: err.message }), { cause: err }); }
    const regular = wanted === 'file' ? info.isFile() && info.nlink === 1 : info.isDirectory();
    if (!regular || info.isSymbolicLink() || !equalPath(part, observed)) {
      throw Error('Missing or redirected installed ' + wanted + ': ' + JSON.stringify({
        expected: part, native: observed, legacy: await fs.realpath(part).catch(() => null),
        isFile: info.isFile(), isDirectory: info.isDirectory(), reparseLink: info.isSymbolicLink(), nlink: info.nlink,
      }));
    }
  }
  return part;
}

async function exactReference(raw, expected, label) {
  let actual;
  try { actual = await physicalPath(raw); }
  catch (err) { throw Error(label + ': ' + JSON.stringify({ expected, supplied: raw, detail: err.message }), { cause: err }); }
  assert(equalPath(actual, expected), label + ': ' + JSON.stringify({ expected, supplied: raw, actual }));
}

async function checkRegistration() {
  await ownedNative(uninstaller);
  const regs = await registry();
  assert(regs.length > 0 && regs.every(row => row.hive === 'CurrentUser' && row.name === product),
    'Expected only per-user preview registration: ' + JSON.stringify(regs.map(({hive,view,name}) => ({hive,view,name}))));
  for (const row of regs) {
    await exactReference(unwrap(row.location), installation, 'Unexpected installed registry location');
    await exactReference(unwrap(row.command), uninstaller, 'Unexpected registered uninstaller');
  }
  ownsRegistration = true;
}

async function verifyGuiBinary(file) {
  const fd = await fs.open(file, 'r');
  try {
    const dos = Buffer.alloc(64);
    assert.equal((await fd.read(dos, 0, dos.length, 0)).bytesRead, dos.length);
    assert.equal(dos.toString('ascii', 0, 2), 'MZ');
    const off = dos.readUInt32LE(60);
    assert(off >= 64 && off < 1_000_000);
    const pe = Buffer.alloc(94);
    assert.equal((await fd.read(pe, 0, pe.length, off)).bytesRead, pe.length);
    assert.equal(pe.readUInt32LE(0), 0x4550);
    assert.equal(pe.readUInt16LE(4), 0x8664, 'Installed shell must be x64');
    assert.equal(pe.readUInt16LE(24 + 68), 2, 'Installed app must be a Windows GUI binary, not a console app');
  } finally { await fd.close(); }
}

async function install() {
  await checkRoot();
  assert(!(await exists(app)) && !(await registry()).length && !(await exists(startLink)), 'Before install, expected absence');
  if (await exists(installation)) {
    await ownedNative(installation, 'directory');
    assert(!(await fs.readdir(installation)).length, 'Refusing a nonempty preview install target');
  }
  installAttempted = true;
  await runNSIS(installer, ['/S', '/D=' + installation], 'Silent per-user preview install');
  await checkRegistration();
  for (const file of [app, launcher, runtime, path.join(resources, 'node', 'provenance.json'),
    path.join(resources, 'backend', 'server.mjs'), path.join(resources, 'web', 'index.html')]) await ownedNative(file);
  await verifyGuiBinary(app);
  assert(!(await exists(path.join(special.CommonPrograms, linkName))) && !(await exists(path.join(special.CommonDesktopDirectory, linkName))),
    'Preview must not create a system-wide shortcut');
  const nodeProof = JSON.parse(await fs.readFile(path.join(resources, 'node', 'provenance.json'), 'utf8'));
  assert.match(nodeProof.version, /^24\./);
  assert.equal(await hashes(runtime), nodeProof.binarySha256, 'Installed Node bytes do not match verified staging');
  const digest = createHash('sha256');
  for (const f of ['backend/server.mjs', 'web/index.html']) {
    const bytes = await fs.readFile(path.join(resources, f));
    digest.update(bytes.length + ':').update(bytes);
  }
  const candidate = digest.digest('hex');
  assert(!build || build === candidate, 'Reinstall used different app assets');
  build = candidate;
  const menu = await readShortcut(startLink);
  await exactReference(menu.target, app, 'Unexpected Start shortcut target');
  assert(!menu.arguments.trim(), 'Start shortcut must not have arguments');
  if (menu.cwd) await exactReference(menu.cwd, installation, 'Start shortcut working directory escaped the isolated install');
  if (await exists(desktopLink)) await exactReference((await readShortcut(desktopLink)).target, app, 'Unexpected desktop link target');
  return menu;
}

async function uninstall() {
  if (!ownsRegistration) return;
  await checkRegistration();
  // The documented _?= switch disables NSIS's asynchronous self-copy. Run a
  // private copy ourselves so the original installed executable can be deleted.
  const runner = path.join(root, 'owned uninstaller ' + randomUUID() + '.exe');
  await fs.copyFile(uninstaller, runner);
  await runNSIS(runner, ['/S', '_?=' + installation], 'Silent preview uninstall');
  await until('uninstaller removes registered preview and shortcuts', async () =>
    !(await registry()).length && !(await exists(startLink)) && !(await exists(desktopLink)) && !(await exists(app)));
  for (const file of [launcher, runtime, uninstaller]) assert(!(await exists(file)), 'Preview left installed package files');
  ownsRegistration = false;
  installAttempted = false;
}

const oldBody = 'fake legacy port ' + randomUUID();
const legacy = createServer((_, res) => res.end(oldBody));
const listen = (server, port) => new Promise((ok, fail) => server.once('error', fail).listen(port, host, ok));
const close = server => new Promise((ok, fail) => server.close(err => err ? fail(err) : ok()));
async function checkOldPort() {
  const r = await fetch(`http://${host}:${oldPort}/`, { signal: AbortSignal.timeout(2500), redirect: 'error' });
  assert.equal(await r.text(), oldBody, 'Unrelated existing listener identity changed');
}

async function closed(port) {
  return new Promise(ok => {
    const s = net.connect(port, host);
    s.once('connect', () => { s.destroy(); ok(false); });
    s.once('error', e => ok(e.code === 'ECONNREFUSED'));
    s.setTimeout(450, () => { s.destroy(); ok(false); });
  });
}

async function start(menu, custom = false) {
  assert(!current && await closed(previewPort), 'Preview port must be free before using it');
  const args = custom ? ['--data', data, '--profile-dir', profile] : [];
  current = ownedSpawn(menu.target, args, { cwd: menu.cwd || installation, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const origin = `http://${host}:${previewPort}`;
  const state = await until('installed app verified session', async () => {
    if (current.error) throw current.error;
    assert.equal(current.exitCode, null, 'Installed app exited before verification: ' + current.diag);
    let response;
    try { response = await fetch(origin + '/api/session', { redirect: 'error', signal: AbortSignal.timeout(1500) }); }
    catch { return false; }
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual([result.app, result.ok, result.local], ['tesseract', true, true]);
    assert.equal(result.desktop.version, '0.6.8-rc.3', 'Unexpected backend compatibility version');
    assert.equal(result.desktop.build, build, 'Installed web/backend identity mismatch');
    assert.match(result.desktop.workspace, /^[a-f0-9]{64}$/i);
    assert.match(result.desktop.launchId, /^[0-9a-f-]{36}$/i);
    assert(!launchIds.has(result.desktop.launchId), 'A launch reused another process identity');
    launchIds.add(result.desktop.launchId);
    return result;
  }, 45000);
  if (custom) {
    const expected = createHash('sha256').update((await realWindowsPath(data)).toLowerCase()).digest('hex');
    assert.equal(state.desktop.workspace, expected, 'Explicit synthetic workspace escaped test copy');
  } else {
    // Check that the session's actual storage is under this fixture, not the user's or RC3's.
    const candidates = (await fs.readdir(privateTemp, { withFileTypes: true }))
      .filter(dir => dir.isDirectory() && !dir.isSymbolicLink() && dir.name.startsWith(product + ' '))
      .map(dir => path.join(privateTemp, dir.name, 'workspace'));
    const keys = [];
    for (const dir of candidates) {
      if (!(await exists(path.join(dir, '.tesseract-prototype-workspace')))) continue;
      keys.push(createHash('sha256').update((await realWindowsPath(dir)).toLowerCase()).digest('hex'));
    }
    assert(keys.includes(state.desktop.workspace), 'No-args default workspace must resolve inside isolated test paths');
  }
  await checkOldPort();
  return origin;
}

async function quit() {
  const child = current;
  const vars = { P5_SMOKE_PID: String(child.pid), P5_SMOKE_WINDOW: product };
  const window = await until('native installed Tauri window', async () => {
    const observation = await runPS(`
      $p=Get-Process -Id ([int]$env:P5_SMOKE_PID);
      if($p.MainWindowHandle -ne 0 -and $p.MainWindowTitle -eq $env:P5_SMOKE_WINDOW){
        [pscustomobject]@{executable=$p.Path;birth=[string]$p.StartTime.ToUniversalTime().Ticks}|ConvertTo-Json -Compress
      }`, vars);
    return observation && JSON.parse(observation);
  }, 30000);
  await ownedNative(app);
  await exactReference(window.executable, app, 'Native window does not belong to installed preview');
  await runPS(`
    $p=Get-Process -Id ([int]$env:P5_SMOKE_PID);
    if($p.Path -ne $env:P5_SMOKE_EXE -or [string]$p.StartTime.ToUniversalTime().Ticks -ne $env:P5_SMOKE_BIRTH -or $p.MainWindowHandle -eq 0 -or $p.MainWindowTitle -ne $env:P5_SMOKE_WINDOW){throw 'Not the owned installed window'};
    if(-not $p.CloseMainWindow()){throw 'Failed to close owned native window'}`,
  { ...vars, P5_SMOKE_EXE: window.executable, P5_SMOKE_BIRTH: window.birth });
  await waitOwned(child, 'Native installed window quit', 15000);
  await until('preview backend port released after window quit', () => closed(previewPort));
  current = null;
}

const oldDB = path.join(oldData, '.classroom', 'classroom.sqlite');
const oldNote = path.join(oldData, 'original retained.txt');
let oldDigest, noteDigest;
async function checkOldData() {
  assert.equal(await hashes(oldDB), oldDigest, 'The preview modified the synthetic legacy storage');
  assert.equal(await hashes(oldNote), noteDigest);
}

try {
  assert(await closed(oldPort) && await closed(previewPort), 'Existing app detected on 4320/14320; refusing to interfere');
  await listen(legacy, oldPort);
  await Promise.all([data, profile, privateTemp, roaming, local, home, empty, path.dirname(oldDB)].map(d => fs.mkdir(d, { recursive: true })));
  const db = new DatabaseSync(oldDB);
  try { db.exec(await fs.readFile(new URL('../migration/rc3-classroom.sql', import.meta.url), 'utf8')); }
  finally { db.close(); }
  await fs.writeFile(oldNote, 'legacy snapshot untouched ' + randomUUID(), { flag: 'wx' });
  oldDigest = await hashes(oldDB); noteDigest = await hashes(oldNote);
  byteSize = (await fs.stat(installer)).size; sha256 = await hashes(installer);
  assert.equal(byteSize, proof.setupBytes, 'Installer size changed after preview build');
  assert.equal(sha256, proof.setupSha256, 'Installer bytes changed after preview build');
  const menu = await install();
  const defaultOrigin = await start(menu); // exact Start shortcut target and empty argument list, on 14320
  const initial = await fetch(defaultOrigin + '/api/classroom/published', {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), [], 'No-args preview must use an empty disposable classroom');
  await quit();
  const origin = await start(menu, true);
  const course = { schema_version: 1, course_id: 'installer-classroom-proof', title: 'Synthetic installer proof', language: 'en',
    sources: [{ id: 'source', title: 'Synthetic', url: 'https://example.invalid/course', accessed_on: '2026-01-01', rights: 'reference-only', summary: 'Fixture only.' }],
    lessons: [{ id: 'lesson', title: 'First lesson', objective: 'Verify data outside the install', source_ids: ['source'],
      blocks: [{ type: 'text', markdown: 'This is a synthetic course.' }],
      questions: [{ id: 'q', type: 'single', prompt: 'Choose A.', choices: ['A', 'B'], correct: [0], explanation: 'A is the fixture answer.' }] }] };
  const create = await fetch(origin + '/api/classroom/import', { method: 'POST', redirect: 'error',
    headers: { 'content-type': 'application/json', origin }, signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ format: 'json', contents: Buffer.from(JSON.stringify(course)).toString('base64'),
      confirm: true, request_id: 'nsis-smoke-' + randomUUID() }) });
  assert.equal(create.status, 201, 'Installed app could not write its isolated workspace: ' + (await create.clone().text()).slice(0, 500));
  const { revision_id: revision } = await create.json();
  assert(revision);
  await quit();
  const dbFile = path.join(data, '.classroom', 'classroom.sqlite');
  const before = await hashes(dbFile);
  await uninstall();
  assert.equal(await hashes(dbFile), before, 'Uninstall changed the separate workspace');
  await checkOldData(); await checkOldPort();
  const again = await install();
  await start(again, true);
  const restored = await fetch(origin + '/api/classroom/drafts', { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(restored.status, 200);
  assert((await restored.json()).some(draft => draft.revision_id === revision), 'Reinstall did not reopen the saved course draft');
  await quit();
  await uninstall();
  await checkOldData(); await checkOldPort();
  assert.equal(await hashes(installer), sha256, 'Tested installer bytes changed during verification');
  console.log(JSON.stringify({ result: 'PASS', os: os.version(), previewVersion: proof.version, installerBytes: byteSize, installerSha256: sha256, build,
    checks: ['Current-user and disposable install root', 'Exact Start Menu shortcut target launched without arguments', 'Empty PATH and verified bundled Node/assets',
      'Preview listener 14320 and independent legacy listener 4320 untouched', 'No-args default workspace is isolated and empty', 'Native window quit and port release',
      'Synthetic legacy database and note untouched', 'Course draft survives uninstall and reinstall in separate workspace', 'Final uninstall removes preview binaries/links/registration'],
    limits: 'Hosted Windows Server; unsigned preview; no existing legacy installer or live data; shortcut target executed directly to retain process ownership; no update/rollback claim.' }, null, 2));
} catch (err) {
  primaryError = err;
  throw err;
} finally {
  try {
    if (current?.pid && current.exitCode === null && current.signalCode === null) current.kill('SIGKILL');
    if (current?.pid) await until('owned shell process exited after failure', () => current.exitCode !== null || current.signalCode !== null, 6000);
    if (current?.pid) await until('owned preview port released after failure', () => closed(previewPort), 10000);
    if (installAttempted && !ownsRegistration && (await registry()).length) await checkRegistration();
    if (ownsRegistration) await uninstall();
  } catch (cleanupError) {
    if (!primaryError) throw cleanupError;
    console.error('Secondary installer cleanup issue: ' + cleanupError.message);
  } finally {
    if (legacy.listening) { legacy.closeAllConnections(); await close(legacy); }
    // If our targeted uninstall failed, leave the disposable runner state for diagnostics.
    if (!ownsRegistration && !installAttempted) await checkRoot().then(() =>
      fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })).catch(err => {
      if (!primaryError) throw err;
      console.error('Secondary fixture cleanup issue: ' + err.message);
    });
  }
}
