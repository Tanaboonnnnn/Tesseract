// Windows-only experimental comparison of exact separately proven installer bytes.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const {values} = parseArgs({options: {
  preview: {type:'string'}, candidate:{type:'string'}, 'candidate-sums':{type:'string'}, report:{type:'string'},
}});
assert(process.platform === 'win32' && process.arch === 'x64' &&
  process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
  'Measure only on a disposable Windows x64 runner');
for (const [key, value] of Object.entries(values)) assert(value && path.isAbsolute(value), 'Expected absolute ' + key);
assert(values.preview && values.candidate && values['candidate-sums'] && values.report);
const digest = async (file) => {
  const sha = createHash('sha256');
  for await (const val of createReadStream(file)) sha.update(val);
  return sha.digest('hex');
};
const previewSha = '11fdb84d50d04086d78e4f5b1078d8c4a6c7b6df52c9c9a4a565edfa61945cc7';
const candidateFile = 'Tesseract-Desktop-Candidate-windows-x64-setup.exe';
const candidateProof = (await fs.readFile(values['candidate-sums'], 'ascii')).trim().split(/ +/);
assert(candidateProof.length === 2 && candidateProof[1] === candidateFile && /^[a-f0-9]{64}$/.test(candidateProof[0]));
const files = [
  {label:'preview', product:'Tesseract Preview', executable:'tesseract-prototype.exe', setup:values.preview, sha:previewSha, port:14320},
  {label:'candidate', product:'Tesseract Desktop Candidate', executable:'tesseract-desktop-candidate.exe', setup:values.candidate, sha:candidateProof[0], port:24320},
];
const pwsh = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const exec = promisify(execFile);
const script = fileURLToPath(new URL('./windows-paired-probe.ps1', import.meta.url));
const dirQuery = String.raw`
  $ErrorActionPreference='Stop'
  $p=[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
  $d=[Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)
  $s=[Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
  if (!$p -or !$d -or !$s) { throw 'Expected fresh Windows shell folders' }
  foreach ($hive in @('CurrentUser', 'LocalMachine')) {
    foreach ($view in @('Registry64', 'Registry32')) {
      $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]$hive,[Microsoft.Win32.RegistryView]$view)
      try {
        foreach ($product in @('Tesseract Preview', 'Tesseract Desktop Candidate')) {
          $paths=@(('Software\Microsoft\Windows\CurrentVersion\Uninstall\'+$product),
            ('Software\'+$product+'\'+$product))
          foreach ($location in $paths) {
            $existing=$base.OpenSubKey($location)
            if ($existing) {
              $existing.Close()
              throw 'Refusing existing installer registration or remembered install path'
            }
          }
        }
      } finally { $base.Close() }
    }
  }
  [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((@{local=$p;desktop=$d;start=$s}|ConvertTo-Json -Compress))))
`;
const execPS = args => exec(pwsh, ['-NoProfile', '-NoLogo', '-NonInteractive', ...args],
  {windowsHide:true, timeout:100_000, maxBuffer:256*1024});
const {stdout} = await execPS(['-EncodedCommand', Buffer.from(dirQuery, 'utf16le').toString('base64')]);
const folders = JSON.parse(Buffer.from(stdout.trim(), 'base64'));
const physicalLocal = await fs.realpath(folders.local);
const candidateState = path.join(physicalLocal, 'Tesseract Desktop Candidate Data');
const exists = async (p) => fs.lstat(p).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; });
assert(!(await exists(candidateState)), 'Refusing a runner with previous Candidate state');
const ownedPorts = [...files.map(d => d.port), 4320, 43821];
const closed = (port) => new Promise(resolve => {
  const client = net.connect(port, '127.0.0.1');
  client.once('connect', () => {client.destroy(); resolve(false);});
  client.once('error', err => resolve(err.code === 'ECONNREFUSED'));
  client.setTimeout(300, () => {client.destroy(); resolve(false);});
});
async function requireIdle() {
  for (let retry = 0; retry < 20; retry++) {
    if ((await Promise.all(ownedPorts.map(closed))).every(Boolean)) return;
    await sleep(150);
  }
  throw Error('A comparison port is busy; no processes were stopped');
}
function rawNSIS(file, args) {
  assert(![file,...args].some(x => /["\r\n]/.test(x)));
  return new Promise((resolve,reject) => {
    const child = spawn(file,args,{argv0:'"'+file+'"',windowsHide:true,windowsVerbatimArguments:true,cwd:path.dirname(file),stdio:'ignore'});
    const timer = setTimeout(() => { if (child.pid && child.exitCode === null) child.kill(); }, 150_000);
    child.once('error', e => {clearTimeout(timer); reject(e);});
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(Error('Owned installer/uninstaller did not exit normally: ' + (code ?? signal)));
    });
  });
}
async function tree(dir) {
  const entries = [];
  async function scan(base) {
    for (const file of await fs.readdir(base,{withFileTypes:true})) {
      const item = path.join(base,file.name);
      if (file.isDirectory() && !file.isSymbolicLink()) await scan(item);
      else if (file.isFile() && !file.isSymbolicLink())
        entries.push([path.relative(dir,item).replaceAll('\\','/'),(await fs.stat(item)).size]);
      else throw Error('Unexpected redirected installer content');
    }
  }
  await scan(dir);
  return entries;
}
async function measureDisk(entry) {
  const data = await tree(entry.dir);
  assert.equal(data.filter(([p])=>p.endsWith('/node.exe')).length,1);
  const by = {};
  for (const [p,size] of data) {
    const type = p === 'p5/node/node.exe' ? 'bundledNode' : p.startsWith('p5/backend/') ? 'backend' :
      p.startsWith('p5/web/') ? 'web' : p.startsWith('p5/licenses/') || p.startsWith('p5/node/') ? 'noticesAndProvenance' :
      p === entry.executable || p === 'tesseract-sidecar.exe' ? 'nativeExecutables' : 'otherPackageFiles';
    by[type] = (by[type] ?? 0) + size;
  }
  return {installedBytes:data.reduce((s,[,size])=>s+size,0), fileCount:data.length, by,
    setupBytes:(await fs.stat(entry.setup)).size, setupSha256:entry.sha,
    packagedMapBytes:data.filter(([p])=>p.endsWith('.map')).reduce((s,[,size])=>s+size,0)};
}
const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'Tesseract paired test '));
const report = {configuration:{runner:os.version(),hosted:true,run:process.env.GITHUB_RUN_ID,profileWarmPairs:5,
  firstPair:'non-comparable diagnostics: Candidate starts timing after explicit first-run setup; Preview starts at process launch. Not a cold-machine pair.',
  restartPairs:'close app between runs, alternate order, Preview recreates ephemeral profile; Candidate retains profile',
  memory:'Process working sets may include shared pages; class sums are not unique system resident memory. Private working set may be unavailable',
  performance:'35ms UI/API polling interval plus observation overhead; no GPU/FPS measurement and no active MCP client',
  commit:process.env.GITHUB_SHA}, package:{}, pairs:[]};
try {
  await requireIdle();
  for (const d of files) {
    d.dir = path.join(physicalLocal,d.product);
    d.bin = path.join(d.dir,d.executable);
    assert.equal(await digest(d.setup),d.sha,'Installer digest mismatch: '+d.label);
    if (d.label === 'preview') assert.equal((await fs.stat(d.setup)).size,27_644_910);
    for (const item of [d.dir,path.join(folders.start,d.product+'.lnk'),path.join(folders.desktop,d.product+'.lnk')]) {
      assert(!(await exists(item)),'Refusing an existing installation or shortcut');
    }
    await rawNSIS(d.setup,['/S']);
    const ownedInstall = await fs.realpath(d.dir);
    assert.equal(ownedInstall.toLowerCase(),d.dir.toLowerCase());
    assert.equal((await fs.realpath(d.bin)).toLowerCase(),d.bin.toLowerCase());
    const h = createHash('sha256');
    for (const f of ['backend/server.mjs','web/index.html']) {
      const bytes = await fs.readFile(path.join(d.dir,'p5',f));
      h.update(bytes.length+':').update(bytes);
    }
    d.build = h.digest('hex');
    d.owned = true;
    report.package[d.label] = await measureDisk(d);
  }
  for (let i=0;i<6;i++) {
    const order = i%2 ? [...files].reverse() : files;
    const pair = {condition:i?'restart':'post-setup-diagnostic-not-comparable', order:order.map(d=>d.label), observations:{}};
    for (const d of order) {
      await requireIdle();
      const {stdout} = await execPS(['-STA','-File',script,'-Binary',d.bin,'-Title',d.product,'-Port',String(d.port),'-Build',d.build]);
      pair.observations[d.label] = JSON.parse(stdout.trim());
      await requireIdle();
    }
    report.pairs.push(pair);
  }
} finally {
  for (const d of files.filter(d=>d.owned).reverse()) {
    await requireIdle();
    const uninstaller = path.join(d.dir,'uninstall.exe');
    assert.equal((await fs.realpath(uninstaller)).toLowerCase(),uninstaller.toLowerCase());
    const privateCopy = path.join(base,d.label+' uninstall.exe');
    await fs.copyFile(uninstaller,privateCopy);
    await rawNSIS(privateCopy,['/S','_?='+d.dir]);
    assert(!(await exists(d.bin)) && !(await exists(path.join(folders.start,d.product+'.lnk'))));
  }
}
const median = samples => [...samples].sort((a,b)=>a-b)[Math.floor(samples.length/2)];
for (const field of ['apiMs','hwndMs','usableHomeMs']) {
  const restarts = report.pairs.filter(pair=>pair.condition==='restart').map(pair=>pair.observations);
  const sameMarker = field !== 'usableHomeMs' ||
    new Set(restarts.flatMap(x=>[x.preview.usableHomeEvidence, x.candidate.usableHomeEvidence])).size === 1;
  report[field] = sameMarker && restarts.every(x=>Number.isFinite(x.preview[field]) && Number.isFinite(x.candidate[field]))
    ? {preview:median(restarts.map(x=>x.preview[field])), candidate:median(restarts.map(x=>x.candidate[field])),
      pairedCandidateMinusPreview:median(restarts.map(x=>x.candidate[field]-x.preview[field]))}
    : {status: sameMarker ? 'not measured for every pair' : 'Home accessibility markers differ across samples'};
}
await fs.writeFile(values.report,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({package:report.package,api:report.apiMs,window:report.hwndMs,home:report.usableHomeMs},null,2));
