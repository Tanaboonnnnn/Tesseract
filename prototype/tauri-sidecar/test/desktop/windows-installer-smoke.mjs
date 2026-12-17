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
import { fixturePaths, seed, changeLater, assertSource, assertInstalled, assertCandidateAPI, reopenOriginal, withActiveLegacy } from '../migration/installed-import-oracle.mjs';
import { candidateNativeShellEnv } from './candidate-native-shell-env.mjs';
import { installedStudio } from './installed-studio-contract.mjs';
import { stdioStudio } from './installed-stdio-studio.mjs';

const { values } = parseArgs({ options: { installer: { type: 'string' }, 'product-name': { type: 'string' },
  candidate: { type: 'boolean' }, 'candidate-phase': { type: 'string' } } });
assert.equal(process.platform, 'win32');
assert.equal(process.arch, 'x64');
assert(process.env.TESSERACT_INSTALLER_SMOKE === '1' && process.env.CI === 'true' &&
  process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
  'Installer smoke requires an explicitly enabled, disposable GitHub-hosted Windows runner');
const isCandidate = values.candidate === true;
const phase = values['candidate-phase'];
assert(isCandidate ? ['migration', 'clean'].includes(phase) : phase === undefined,
  'Candidate QA requires exactly one migration or fresh-VM phase; published Preview has neither');
const migrationPhase = isCandidate && phase === 'migration';
const cleanPhase = isCandidate && phase === 'clean';
if (isCandidate) {
  assert.equal(process.env.GITHUB_REPOSITORY_ID, '1471748703');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/fix/drive-stable');
  assert.equal(process.env.GITHUB_EVENT_NAME, 'push');
  assert.equal(process.env.GITHUB_RUN_ATTEMPT, '1');
  assert.match(process.env.GITHUB_RUN_ID ?? '', /^[1-9][0-9]*$/);
  assert.match(process.env.GITHUB_SHA ?? '', /^[0-9a-f]{40}$/);
  assert.equal(process.env.GITHUB_JOB, migrationPhase ? 'verify' : 'windows-candidate-runtime');
}
const product = values['product-name'];
assert.equal(product, isCandidate ? 'Tesseract Desktop Candidate' : 'Tesseract Preview', 'Refusing the wrong package');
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
const expectedOutput = await physicalPath(fileURLToPath(new URL('../../src-tauri/target/' + (isCandidate ? 'candidate/' : '') + 'x86_64-pc-windows-msvc/release/bundle/nsis', import.meta.url)));
assert(equalPath(path.dirname(installer), expectedOutput), 'Refusing an installer outside the preview build output');
assert.match(path.basename(installer), /-setup\.exe$/i);
const proof = JSON.parse(await fs.readFile(path.join(expectedOutput, isCandidate ? 'candidate-build.json' : 'preview-build.json'), 'utf8'));
assert.deepEqual([proof.type, proof.product, proof.filename, proof.target, (isCandidate ? proof.defaultCandidatePort : proof.defaultPreviewPort)],
  [isCandidate ? 'unsigned-nsis-desktop-candidate' : 'unsigned-nsis-test-preview', product, path.basename(installer), 'x86_64-pc-windows-msvc', isCandidate ? 24320 : 14320]);
if(isCandidate)assert.equal(proof.version,"1.0.2");else assert.match(proof.version,/^0\.6\.8-desktop-preview\.\d+$/);
const oldVersions = new Map();
let previous, rc2, installedVersion, actualCandidateLauncherSha;
let transfer, importedUpgrade;
if (cleanPhase) {
  const transferRoot = path.join(process.env.RUNNER_TEMP, 'tesseract-windows-migrated-handoff');
  const digest = b => createHash('sha256').update(b).digest('hex');
  assert.match(process.env.WINDOWS_ARTIFACT_ID ?? '', /^[1-9][0-9]*$/);
  assert.match(process.env.WINDOWS_ARTIFACT_SHA256 ?? '', /^[a-f0-9]{64}$/);
  const manifest = await fs.readFile(path.join(transferRoot,'windows-transfer.json'));
  const receipt = await fs.readFile(path.join(transferRoot,'windows-upgrade.json'));
  assert.equal(digest(manifest), process.env.WINDOWS_TRANSFER_SHA256, 'Fresh runner must consume the official migration handoff');
  transfer = JSON.parse(manifest);
  importedUpgrade = JSON.parse(receipt);
  assert.deepEqual([transfer.commit,transfer.run,transfer.attempt,transfer.job],
    [process.env.GITHUB_SHA,process.env.GITHUB_RUN_ID,1,'verify']);
  assert.equal(digest(receipt),transfer.upgradeSha256);
  assert.deepEqual([proof.filename,proof.setupBytes,proof.setupSha256],
    [transfer.installer.filename,transfer.installer.bytes,transfer.installer.sha256]);
  assert.equal(importedUpgrade.commit,process.env.GITHUB_SHA);
  assert.equal(importedUpgrade.sha256,proof.setupSha256);
  assert(transfer.nativeImportPassed === true && transfer.importedStatePreserved === true);
}
if(migrationPhase) {
  assert.equal(process.env.GITHUB_REF_NAME, "fix/drive-stable");
  for (const [version, bytes, digest, variable] of [
    ["1.0.1", 27851474, "424767b2a2d920651855a378fd6eb9398721f2cfa330fcc7092c98805e4c8eee", "TESSERACT_UPGRADE_FROM"],
    ["1.0.2-rc.2", 27855174, "461a81569d1b1033016172d2c83f2d15a0c23051da0a656b7f22d73dd99f2a09", "TESSERACT_UPGRADE_FROM_RC2"],
  ]) {
    const file = await physicalPath(path.join(process.env.RUNNER_TEMP,"qa-release-reference","Tesseract-"+version+"-Windows-x64-Setup.exe"));
    assert(equalPath(await physicalPath(process.env[variable]), file));
    assert.equal((await fs.stat(file)).size, bytes);
    assert.equal(await hashes(file), digest);
    oldVersions.set(file, {version, digest});
    if(version==="1.0.1") previous=file; else rc2=file;
  }
}
const shellName = isCandidate ? 'tesseract-desktop-candidate.exe' : 'tesseract-prototype.exe';
const oldPort = 4320, previewPort = isCandidate ? 24320 : 14320, host = '127.0.0.1';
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

async function waitOwned(child, label, timeout, expectedExit = 0) {
  let timer;
  try {
    const result = await Promise.race([child.done, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(label + ' timed out')), timeout);
    })]);
    if (result.err) throw result.err;
    assert.equal(result.code, expectedExit, label + ': ' + child.diag);
    return result;
  } finally { clearTimeout(timer); }
}

async function runNSIS(file, args, label, expectedExit = 0) {
  // NSIS expects a raw final /D= or _?= argument even if the path has spaces;
  // quote only argv[0] (program name) and leave those path arguments unquoted.
  assert(![file, ...args].some(s => /["\r\n]/.test(s)), 'Invalid installer command argument');
  const child = ownedSpawn(file, args, { argv0: '"' + file + '"', windowsVerbatimArguments: true,
    cwd: path.dirname(file), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  try { await waitOwned(child, label, 150000, expectedExit); }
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
  $names=@('Programs','CommonPrograms','DesktopDirectory','CommonDesktopDirectory','Startup');
  $result=@{}; foreach($name in $names){$result[$name]=[Environment]::GetFolderPath([Environment+SpecialFolder]$name)};
  ConvertTo-Json $result -Compress;`));
assert(special.Programs && special.DesktopDirectory && special.CommonPrograms && special.CommonDesktopDirectory,
  'An ordinary Windows shell folder layout is required');
const linkName = product + '.lnk';
const shortcuts = [special.Programs, special.CommonPrograms, special.DesktopDirectory, special.CommonDesktopDirectory]
  .map(folder => path.join(folder, linkName));
const unrelatedShortcuts = isCandidate ? [
  path.join(special.Programs, 'Tesseract.lnk'), path.join(special.Startup, 'Tesseract.lnk'),
  path.join(special.Programs, 'Tesseract Preview.lnk'), path.join(special.DesktopDirectory, 'Tesseract Preview.lnk'),
] : [];
if (isCandidate) assert(special.Startup && !(await Promise.all(unrelatedShortcuts.map(exists))).some(Boolean),
  'Refusing to overwrite existing legacy/Preview shortcuts');
const shortcutSentinel = 'synthetic legacy shortcut sentinel ' + randomUUID();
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
const localAppData = isCandidate ? await physicalPath(await runPS(
  '[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)')) : null;
const candidateState = isCandidate ? path.join(localAppData, 'Tesseract Desktop Candidate Data') : null;
const installation = isCandidate ? path.join(localAppData, product) : path.join(root, 'Installed Preview');
if (isCandidate) assert(!(await exists(candidateState)) && !(await exists(installation)),
  'Refusing preexisting Candidate data or binaries on the disposable runner');
const app = path.join(installation, shellName);
const launcher = path.join(installation, 'tesseract-sidecar.exe');
const resources = path.join(installation, 'p5');
const runtime = path.join(resources, 'node', 'node.exe');
const uninstaller = path.join(installation, 'uninstall.exe');
const data = isCandidate ? path.join(candidateState, 'workspace') : path.join(root, 'synthetic working courses ไทย');
const oldData = path.join(root, 'synthetic original RC3 ไทย');
const privateTemp = path.join(root, 'isolated temp');
const profile = isCandidate ? path.join(candidateState, 'sidecar-profile') : path.join(root, 'isolated profile');
const roaming = path.join(root, 'isolated roaming');
const local = path.join(root, 'isolated local');
const home = path.join(root, 'isolated home');
const empty = path.join(root, 'empty PATH');
const env = { PATH: empty, TMP: privateTemp, TEMP: privateTemp, TMPDIR: privateTemp,
  APPDATA: roaming, LOCALAPPDATA: local, USERPROFILE: home, HOME: home };
for (const key of ['SystemRoot', 'WINDIR', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'ComSpec', 'PATHEXT']) {
  if (process.env[key]) env[key] = process.env[key];
}
// Match a real Candidate Start Menu process's OS KnownFolder context on this
// disposable runner. Preview and independent MCP keep their existing fake env.
const shellEnv = isCandidate ? candidateNativeShellEnv(env, process.env) : env;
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
  const base = isCandidate ? localAppData : root;
  if (isCandidate) assert(equalPath(await physicalPath(base), base), 'Candidate install parent changed');
  const relative = path.relative(base, entry);
  const levels = relative.split(path.sep);
  assert(!path.isAbsolute(relative) && levels[0] === path.basename(installation),
    'Probed path is not under the private install root: ' + JSON.stringify(entry));
  let part = base;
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

async function install(binary=installer, transition=false) {
  assert(binary===installer||(isCandidate&&oldVersions.has(binary)));
  await checkRoot();
  assert(!(await exists(app)) && !(await registry()).length && !(await exists(startLink)), 'Before install, expected absence');
  if (await exists(installation)) {
    await ownedNative(installation, 'directory');
    assert(!(await fs.readdir(installation)).length, 'Refusing a nonempty preview install target');
  }
  installAttempted = true;
  assert.equal(await hashes(binary), binary===installer ? proof.setupSha256 : oldVersions.get(binary).digest);
  await runNSIS(binary, isCandidate ? ['/S'] : ['/S', '/D=' + installation], 'Silent per-user installer');
  installedVersion=binary===installer ? proof.version : oldVersions.get(binary).version;
  await checkRegistration();
  for (const file of [app, launcher, runtime, path.join(resources, 'node', 'provenance.json'),
    path.join(resources, 'backend', 'server.mjs'), path.join(resources, 'web', 'index.html')]) await ownedNative(file);
  if (isCandidate && binary===installer) {
    // The app's backend fingerprint omits the external native DPAPI helper.
    // Windows migration uses the actual preflighted build; the separate clean
    // VM verifies the installed helper against its official handoff hash/size.
    const installedSha = await hashes(launcher);
    if (migrationPhase) {
      const stagedHelper=fileURLToPath(new URL('../../src-tauri/binaries/tesseract-sidecar-x86_64-pc-windows-msvc.exe',import.meta.url));
      const stagedInfo=await fs.lstat(stagedHelper);
      assert(stagedInfo.isFile() && !stagedInfo.isSymbolicLink() && stagedInfo.nlink===1 &&
        equalPath(await physicalPath(stagedHelper),stagedHelper),'Expected a regular preflighted Windows launcher');
      assert.equal(installedSha,await hashes(stagedHelper),'Installed Windows DPAPI launcher differs from preflighted staging');
    } else {
      assert.equal(installedSha,transfer.helper.sha256,'Fresh launcher differs from the official migration handoff');
      assert.equal((await fs.stat(launcher)).size,transfer.helper.bytes);
    }
    if (actualCandidateLauncherSha) assert.equal(installedSha,actualCandidateLauncherSha);
    actualCandidateLauncherSha = installedSha;
    console.log('Installed Candidate launcher matches its preflighted Windows DPAPI helper SHA-256.');
  }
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
  if(transition){assert(isCandidate&&build&&build!==candidate,'Pinned old and new payload must actually differ');}else assert(!build || build === candidate, 'Reinstall used different app assets');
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
  await runNSIS(runner, ['/S', '_?=' + installation], 'Silent isolated binary-only uninstall');
  await until('uninstaller removes registered preview and shortcuts', async () =>
    !(await registry()).length && !(await exists(startLink)) && !(await exists(desktopLink)) && !(await exists(app)));
  for (const file of [launcher, runtime, uninstaller]) assert(!(await exists(file)), 'Preview left installed package files');
  ownsRegistration = false;
  installAttempted = false;
}

async function assertLiveUninstallRefused(label) {
  const held = path.join(root, 'test held installer ' + randomUUID() + '.exe');
  await fs.copyFile(uninstaller, held);
  await runNSIS(held, ['/S', '_?=' + installation], label, 4);
  await checkRegistration();
  await ownedNative(app);
  assert(await exists(startLink), 'Rejected uninstall removed the Start Menu shortcut');
}

async function candidateStdioUninstallRefusal() {
  const child = ownedSpawn(launcher, ['mcp-stdio', '--resources', resources, '--data', data],
    { cwd: installation, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'installer-ownership-smoke', version: '1' } } };
  let text = '';
  child.stdout.setEncoding('utf8').on('data', value => { text += value; });
  child.stdin.on('error', error => { child.error = error; });
  try {
    child.stdin.write(JSON.stringify(init) + '\n');
    await until('installed Candidate MCP stdio initialization', () => {
      if (child.error || child.exitCode !== null) throw child.error ?? Error(child.diag);
      return text.split('\n').some(line => {
        if (!line.trim()) return false;
        try { return JSON.parse(line).result?.serverInfo?.name; } catch { return false; }
      });
    });
    await assertLiveUninstallRefused('Uninstall refuses a running Candidate MCP client');
    assert.equal(child.exitCode, null, 'Uninstaller stopped the independent MCP launcher');
  } finally {
    child.stdin.end();
    try { await waitOwned(child, 'Independent MCP client shuts down after EOF', 15000); }
    finally {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await child.done;
      }
    }
  }
}

const oldBody = 'fake legacy port ' + randomUUID();
const legacy = createServer((_, res) => res.end(oldBody));
const previewSentinel = createServer((_, res) => res.end('preview ' + oldBody));
const listen = (server, port) => new Promise((ok, fail) => server.once('error', fail).listen(port, host, ok));
const close = server => new Promise((ok, fail) => server.close(err => err ? fail(err) : ok()));
async function checkOldPort() {
  const r = await fetch(`http://${host}:${oldPort}/`, { signal: AbortSignal.timeout(2500), redirect: 'error' });
  assert.equal(await r.text(), oldBody, 'Unrelated existing listener identity changed');
  if (isCandidate) {
    const preview = await fetch('http://127.0.0.1:14320/', { signal: AbortSignal.timeout(2500), redirect: 'error' });
    assert.equal(await preview.text(), 'preview ' + oldBody, 'Unrelated Preview listener identity changed');
  }
}

async function closed(port) {
  return new Promise(ok => {
    const s = net.connect(port, host);
    s.once('connect', () => { s.destroy(); ok(false); });
    s.once('error', e => ok(e.code === 'ECONNREFUSED'));
    s.setTimeout(450, () => { s.destroy(); ok(false); });
  });
}

async function begin(menu, custom = false) {
  assert(!current && await closed(previewPort), 'Preview port must be free before using it');
  const args = !isCandidate && custom ? ['--data', data, '--profile-dir', profile] : [];
  current = ownedSpawn(menu.target, args, { cwd: menu.cwd || installation, env: shellEnv, stdio: ['ignore', 'pipe', 'pipe'] });
}

async function wizard(mode, fixture = undefined, chosen = null) {
  const p=fixture ? fixturePaths(fixture):null;
  const script=fileURLToPath(new URL('./windows-import-wizard.ps1',import.meta.url));
  const {stdout}=await exec(pwsh,['-NoLogo','-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',
    script,'-OwnedPid',String(current.pid),'-Mode',mode,...(p?['-Source',chosen||p.source,'-Wal',p.wal]:[])],
    {env:process.env,timeout:150000,maxBuffer:512*1024});
  if(stdout.trim())console.log(stdout.trim());
}

async function noCandidateSidecar() {
  const found=await runPS('$p=@(Get-CimInstance Win32_Process | Where-Object {$_.ExecutablePath -eq $env:QA_LAUNCHER -or $_.ExecutablePath -eq $env:QA_NODE});$p.Count',
    {QA_LAUNCHER:launcher,QA_NODE:runtime});assert.equal(found,'0','Candidate backend or helper started before consent');
}
async function start(menu, custom = false, setup = () => wizard('fresh')) {
  const needsChoice=isCandidate && !(await exists(data));
  await begin(menu,custom);
  if(needsChoice) await setup();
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
    if(isCandidate) assert.equal(result.desktop.release,installedVersion,'Wrong installed product, not just protocol');
    assert.equal(result.desktop.build, build, 'Installed web/backend identity mismatch');
    assert.match(result.desktop.workspace, /^[a-f0-9]{64}$/i);
    assert.match(result.desktop.launchId, /^[0-9a-f-]{36}$/i);
    assert(!launchIds.has(result.desktop.launchId), 'A launch reused another process identity');
    launchIds.add(result.desktop.launchId);
    return result;
  }, 45000);
  if (isCandidate || custom) {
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
  for (const file of unrelatedShortcuts) {
    assert.equal(await fs.readFile(file, 'utf8'), shortcutSentinel, 'Candidate changed an unrelated shortcut');
  }
  assert.equal(await hashes(oldDB), oldDigest, 'The preview modified the synthetic legacy storage');
  assert.equal(await hashes(oldNote), noteDigest);
}

try {
  byteSize = (await fs.stat(installer)).size; sha256 = await hashes(installer);
  assert.equal(byteSize, proof.setupBytes, 'Installer size changed after preview build');
  assert.equal(sha256, proof.setupSha256, 'Installer bytes changed after preview build');
  assert(await closed(oldPort) && await closed(previewPort), 'Existing app detected on 4320/14320; refusing to interfere');
  await listen(legacy, oldPort);
  if (isCandidate) {
    assert(await closed(14320), 'Unexpected listener on the Preview port');
    await listen(previewSentinel, 14320);
    for (const file of unrelatedShortcuts) await fs.writeFile(file, shortcutSentinel, { flag: 'wx' });
    // A path with Thai text ensures this rejects the real unquoted /D input before SetOutPath.
    const forbidden = path.join(root, 'Install here ไทย would escape');
    await runNSIS(installer, ['/S', '/D=' + forbidden], 'Candidate refuses alternate destination', 4);
    assert(!(await exists(forbidden)) && !(await registry()).length, 'Rejected /D modified its target or registrations');
  }
  await Promise.all([...(isCandidate ? [] : [data, profile]), privateTemp, roaming, local, home, empty, path.dirname(oldDB)].map(d => fs.mkdir(d, { recursive: true })));
  if (isCandidate) {
    const probe = await runPS('[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)', shellEnv);
    await exactReference(probe, localAppData, 'Candidate shell cannot resolve hosted LocalAppData');
  }
  const db = new DatabaseSync(oldDB);
  try { db.exec(await fs.readFile(new URL('../migration/rc3-classroom.sql', import.meta.url), 'utf8')); }
  finally { db.close(); }
  await fs.writeFile(oldNote, 'legacy snapshot untouched ' + randomUUID(), { flag: 'wx' });
  oldDigest = await hashes(oldDB); noteDigest = await hashes(oldNote);
  let menu = await install(migrationPhase?previous:installer);
  if (cleanPhase) {
    assert.equal(build, importedUpgrade.newBuild, 'Fresh installer resolved a different app than the migrated one');
    assert(!(await exists(data)) && await closed(previewPort), 'Fresh job encountered a preexisting workspace or listener');
  }
  if (migrationPhase) {
    const setupDigest = await hashes(app);
    await runNSIS(installer, ['/S'], 'Refuse installing over an existing Candidate', 4);
    assert.equal(await hashes(app), setupDigest, 'Rejected replacement altered the Candidate executable');
    const relocated = path.join(installation, 'verified staged payload');
    const outside = path.join(root, 'unrelated payload ไทย');
    const sentinel = path.join(outside, 'node', 'node.exe');
    await fs.mkdir(path.dirname(sentinel), { recursive: true });
    await fs.writeFile(sentinel, 'unrelated payload must survive');
    const negativeUninstaller = path.join(root, 'test rejected junction ' + randomUUID() + '.exe');
    await fs.copyFile(uninstaller, negativeUninstaller);
    await fs.rename(resources, relocated);
    let linked = false;
    try {
      await fs.symlink(outside, resources, 'junction');
      linked = true;
      await runNSIS(negativeUninstaller, ['/S', '_?=' + installation], 'Uninstall refuses a redirected package subtree', 4);
      assert.equal(await fs.readFile(sentinel, 'utf8'), 'unrelated payload must survive');
      assert.equal(await hashes(app), setupDigest, 'Redirected uninstall modified the installed application');
      assert((await registry()).length && await exists(startLink), 'Redirected uninstall modified other installation state');
    } finally {
      if (linked) {
        assert((await fs.lstat(resources)).isSymbolicLink(), 'Unexpected replacement of the test junction');
        await fs.rm(resources);
      }
      await fs.rename(relocated, resources);
    }
  }
  if (migrationPhase) {
    const reference=process.env.TESSERACT_RC3_COMPARATOR;
    assert(reference && (await fs.stat(reference)).isFile(),'Missing test-only pinned RC3 comparator');
    const fx=await fs.mkdtemp(path.join(root,'tess-installed-import-'));
    await seed(fx,runtime,reference);
    // First boot, including cancellation, must neither create a workspace nor bind its backend.
    await begin(menu);
    await close(legacy); // Temporarily replace only our own synthetic sentinel with a real RC3 process.
    try {await withActiveLegacy(fx,runtime,reference,active=>wizard('active',fx,active));}
    finally {await listen(legacy,oldPort);}
    await wizard('prepare',fx,path.join(fx,'later changed'));await changeLater(fx);
    await wizard('stale',fx);assert(!(await exists(data))&&await closed(previewPort));
    await wizard('precheck',fx);await noCandidateSidecar();
    assert(!(await exists(data)) && await closed(previewPort),'Preview opened the Candidate workspace or listener');
    await assertSource(fx);
    // Create an unrelated destination AFTER preview, immediately before confirmation.
    // It belongs to the test, not to the application.
    await fs.mkdir(data);
    const sentinel=path.join(data,'existing-target.txt'), value=randomUUID();await fs.writeFile(sentinel,value,{flag:'wx'});
    await wizard('conflict',fx);
    assert.deepEqual(await fs.readdir(data),['existing-target.txt']);assert.equal(await fs.readFile(sentinel,'utf8'),value);
    assert(await closed(previewPort));await assertSource(fx);
    await wizard('later');
    await waitOwned(current,'Close setup without activating the target',15000);current=undefined;
    await fs.rename(data,path.join(candidateState,'qa-refused-target-'+randomUUID()));
    // Relaunch without arguments. Only an explicit real user control commits.
    await start(menu,false,async()=>{
      await wizard('prepare',fx);
      assert(!(await exists(data))&&await closed(previewPort));await assertSource(fx);
      await wizard('commit');
    });
    await assertCandidateAPI(fx,data,build);
    await quit();await assertInstalled(fx,data);
    await start(menu);await assertCandidateAPI(fx,data,build);await quit();
    await assertInstalled(fx,data);await reopenOriginal(fx,runtime,reference);
    // Use exact released binaries, no copying the workspace, no purge, no live account.
    const coldDB=path.join(data,'.classroom','classroom.sqlite');
    const marker=path.join(profile,'test-only-retained-session-marker.txt'),markerBody='synthetic '+randomUUID();await fs.writeFile(marker,markerBody,{flag:'wx'});
    async function switchBuild(binary) {
      assert(!current && await closed(previewPort),'Stop the old app before replacing binaries');
      const disk = await hashes(coldDB);
      const keep=async()=>{assert.equal(await hashes(coldDB),disk);assert.equal(await fs.readFile(marker,'utf8'),markerBody);};
      await runNSIS(binary,['/S'],'Refuse direct replacement of installed Candidate',4);await keep();
      await uninstall();await keep();menu=await install(binary,true);await keep();
      await start(menu,false,()=>{throw Error('Retained workspace missing after binary replacement');});
      await assertCandidateAPI(fx,data,build);
    }
    async function stopAndVerify() {
      await quit();await assertInstalled(fx,data);await assertSource(fx);
      assert.equal(await fs.readFile(marker,'utf8'),markerBody);
    }
    const baselines={};
    const baseline1Build=build;
    let qualifiedBuild;
    for (const binary of [previous, rc2]) {
      const {version,digest}=oldVersions.get(binary);
      if(binary!==previous){await switchBuild(binary);await stopAndVerify();}
      const oldBuild=build;
      await switchBuild(installer);
      if(!qualifiedBuild){
        qualifiedBuild=build;
        await installedStudio(build);await stdioStudio(launcher,resources,root);
        await stopAndVerify();
        const driveTest=fileURLToPath(new URL('./installed-drive-smoke.mjs', import.meta.url));
        const {stdout}=await exec(runtime,[driveTest,resources,build],{windowsHide:true,timeout:240000,maxBuffer:64000});
        console.log(stdout.trim());
      } else {
        await stopAndVerify();
      }
      assert.equal(build,qualifiedBuild);
      await switchBuild(binary);
      assert.equal(build,oldBuild,'Rollback must reopen the exact old binaries');
      await stopAndVerify();
      baselines[version]={sha256:digest,build:oldBuild,rollback:true};
    }
    assert.notEqual(baseline1Build,baselines['1.0.2-rc.2'].build);
    await switchBuild(installer);assert.equal(build,qualifiedBuild);await stopAndVerify();

    // Keep the imported state at its real KnownFolder location on this VM.
    // A different fresh hosted job will prove the empty-workspace lifecycle.
    assert(equalPath(await physicalPath(candidateState),candidateState));
    const preserved = await hashes(coldDB);
    await uninstall();
    assert.equal(await hashes(coldDB),preserved,'Uninstall modified imported courses');
    assert.equal(await fs.readFile(marker,'utf8'),markerBody,'Uninstall modified the migrated profile');
    await assertInstalled(fx,data); await assertSource(fx); await checkOldData(); await checkOldPort();
    assert.equal(await hashes(installer),sha256,'Tested migration installer changed');
    const dest=path.join(path.dirname(previous),'windows-upgrade.json');
    assert(equalPath(process.env.TESSERACT_UPGRADE_RECEIPT,dest));
    const releaseUpgrade={platform:'windows',to:'1.0.2',mode:'binary-only uninstall then same-state install',directOverwrite:'refused exit 4',baselines,installedNewModelPreview:true,installedStdioReopen:true,installedDriveDisconnected:true,installedDrivePayloadSynthetic:true,retainedWorkspace:true,retainedProfile:true,newBuild:build,sha256,commit:process.env.GITHUB_SHA};
    await fs.writeFile(dest,JSON.stringify(releaseUpgrade)+'\n',{flag:'wx'});
    assert.match(actualCandidateLauncherSha,/^[a-f0-9]{64}$/);
    const migration={nativeImportPassed:true,importedStatePreserved:true,installedLauncherSha256:actualCandidateLauncherSha};
    await fs.writeFile(path.join(path.dirname(dest),'windows-migration-proof.json'),JSON.stringify(migration)+'\n',{flag:'wx'});
    console.log('PASS exact installed Windows Candidate: real picker, OLE drop, pasted path, no early write/listener, WAL and occupied-target refusal, RC3 content, source privacy, restart and RC3 reopen.');
  } else {
  const defaultOrigin = await start(menu); // exact Start shortcut target and empty argument list, on 14320
  const initial = await fetch(defaultOrigin + '/api/classroom/published', {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), [], 'A fresh install must use an empty isolated classroom');
  if (isCandidate) {
    await assertLiveUninstallRefused('Uninstall refuses a running Candidate window');
    assert.equal(current.exitCode, null, 'Uninstaller stopped the running Candidate window');
    const live = await fetch(defaultOrigin + '/api/session', { signal: AbortSignal.timeout(2500) });
    assert.equal(live.status, 200, 'Uninstaller interrupted the owned Candidate session');
  }
  await quit();
  if (isCandidate) await candidateStdioUninstallRefusal();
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
  const profileProof = isCandidate ? path.join(profile, 'profile survives ไทย.txt') : null;
  if (isCandidate) {
    await fs.writeFile(profileProof, 'isolated profile proof', { flag: 'wx' });
    const reopened = await start(menu);
    const prior = await fetch(reopened + '/api/classroom/drafts', { redirect: 'error', signal: AbortSignal.timeout(5000) });
    assert.equal(prior.status, 200);
    assert((await prior.json()).some(draft => draft.revision_id === revision), 'No-args Start Menu reopen lost the draft');
    assert.equal(await fs.readFile(profileProof, 'utf8'), 'isolated profile proof');
    await quit();
  }
  const dbFile = path.join(data, '.classroom', 'classroom.sqlite');
  const before = await hashes(dbFile);
  await uninstall();
  assert.equal(await hashes(dbFile), before, 'Uninstall changed the separate workspace');
  if (isCandidate) assert.equal(await fs.readFile(profileProof, 'utf8'), 'isolated profile proof');
  await checkOldData(); await checkOldPort();
  const again = await install();
  await start(again, true);
  const restored = await fetch(origin + '/api/classroom/drafts', { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(restored.status, 200);
  assert((await restored.json()).some(draft => draft.revision_id === revision), 'Reinstall did not reopen the saved course draft');
  await quit();
  const beforeFinalUninstall = isCandidate ? await hashes(dbFile) : null;
  await uninstall();
  await checkOldData(); await checkOldPort();
  if (isCandidate) {
    assert.equal(await fs.readFile(profileProof, 'utf8'), 'isolated profile proof');
    assert.equal(await hashes(dbFile), beforeFinalUninstall, 'Final uninstall changed persisted workspace');
  }
  assert.equal(await hashes(installer), sha256, 'Tested installer bytes changed during verification');
  if (cleanPhase) {
    assert.equal(build,importedUpgrade.newBuild);
    assert.equal(actualCandidateLauncherSha,transfer.installedLauncherSha256);
    const proof = {type:'tesseract-windows-clean-v1',commit:process.env.GITHUB_SHA,run:process.env.GITHUB_RUN_ID,
      attempt:1,job:'windows-candidate-runtime',artifactId:process.env.WINDOWS_ARTIFACT_ID,
      artifactSha256:process.env.WINDOWS_ARTIFACT_SHA256,transferSha256:process.env.WINDOWS_TRANSFER_SHA256,
      upgradeSha256:transfer.upgradeSha256,installerBytes:byteSize,installerSha256:sha256,
      launcherSha256:actualCandidateLauncherSha,newBuild:build,freshWorkspace:true,installedNoArgs:true,
      liveUninstallRefused:true,independentStdioUninstallRefused:true,uninstallPreservedData:true,
      reinstallReopened:true,finalUninstall:true,profileRetained:true};
    await fs.writeFile(path.join(process.env.RUNNER_TEMP,'tesseract-candidate-windows-x64','windows-clean.json'),
      JSON.stringify(proof)+'\n',{flag:'wx'});
  }
  console.log(JSON.stringify({ result: 'PASS', os: os.version(), packageVersion: proof.version, installerBytes: byteSize, installerSha256: sha256, build,
    checks: ['Current-user and disposable install root', 'Exact Start Menu shortcut target launched without arguments', 'Empty PATH and verified bundled Node/assets',
      'Preview listener 14320 and independent legacy listener 4320 untouched', isCandidate ? 'No-args persistent Candidate workspace and runtime profile are separate from the installer' : 'No-args default workspace is isolated and empty', 'Native window quit and port release',
      'Synthetic legacy database and note untouched', 'Course draft survives uninstall and reinstall in separate workspace', 'Final uninstall removes preview binaries/links/registration'],
    limits: 'Hosted Windows Server; unsigned installer; synthetic data. Fresh lifecycle is independent of the migration runner.' }, null, 2));
  }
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
    if (previewSentinel.listening) { previewSentinel.closeAllConnections(); await close(previewSentinel); }
    if (legacy.listening) { legacy.closeAllConnections(); await close(legacy); }
    // If our targeted uninstall failed, leave the disposable runner state for diagnostics.
    if (!ownsRegistration && !installAttempted) await checkRoot().then(() =>
      fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })).catch(err => {
      if (!primaryError) throw err;
      console.error('Secondary fixture cleanup issue: ' + err.message);
    });
  }
}
