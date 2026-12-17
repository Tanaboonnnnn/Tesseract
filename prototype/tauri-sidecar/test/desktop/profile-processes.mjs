import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const win = process.platform === 'win32';
function imageKey(p) {
  if (!win) return p;
  const key = p.toLowerCase();
  if (key.startsWith('\\\\?\\unc\\')) return '\\\\' + key.slice(8);
  if (key.startsWith('\\\\?\\')) return key.slice(4);
  return key;
}

async function linuxProcess(pid) {
  try {
    const proc = '/proc/' + pid;
    const [stat, status, args, exe, rollup] = await Promise.all([
      fs.readFile(proc + '/stat', 'utf8'), fs.readFile(proc + '/status', 'utf8'),
      fs.readFile(proc + '/cmdline', 'utf8'), fs.readlink(proc + '/exe').catch(() => ''),
      fs.readFile(proc + '/smaps_rollup', 'utf8').catch(() => ''),
    ]);
    const [state, parent, ...rest] = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    if (state === 'Z') return null;
    const mem = (text, key) => {
      const value = text.match(new RegExp('^' + key + ':\\s+(\\d+) kB', 'm'))?.[1];
      return value ? Number(value) * 1024 : null;
    };
    return { pid, parent: Number(parent), birth: Number(rest[17]), args: args.split('\0').filter(Boolean),
      exe, name: path.basename(exe || args.split('\0', 1)[0]),
      residentBytes: mem(rollup, 'Rss') ?? mem(status, 'VmRSS'), pssBytes: mem(rollup, 'Pss') };
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error.code)) return null;
    throw error;
  }
}

async function linuxTree(roots) {
  // Some CI kernels omit /proc/<pid>/task/<tid>/children. Collect only
  // PID/PPID from the process table; inspect argv/exe/memory only for descendants.
  const { stdout } = await run('/usr/bin/ps', ['-e', '-o', 'pid=,ppid='],
    { timeout: 3000, maxBuffer: 1024 * 1024 });
  const byParent = new Map();
  for (const line of stdout.trim().split('\n')) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(pid);
  }
  const seen = new Map();
  let queue = roots.map(pid => [pid, null]);
  while (queue.length) {
    const batch = queue;
    queue = [];
    assertTreeBound(seen.size + batch.length);
    await Promise.all(batch.map(async ([pid, parent]) => {
      if (seen.has(pid)) return;
      const row = await linuxProcess(pid);
      if (!row || (parent && (row.parent !== parent.pid || row.birth < parent.birth))) return;
      seen.set(pid, row);
      queue.push(...(byParent.get(pid) ?? []).map(id => [id, row]));
    }));
  }
  return [...seen.values()];
}

function assertTreeBound(count) {
  if (count > 128) throw Error('Unexpectedly large disposable process tree');
}

// Windows .NET/WMI can overrun its own command deadline on a cold hosted
// runner. Only that one observed failure shape permits a fresh owned read.
const CIM_DEADLINE_MS = 12_000;
const CIM_RETRY_MS = 18_000;
const noOutputDeadline = (error, elapsedMs, limit) =>
  error?.killed === true && error.signal === 'SIGTERM' && error.code === null &&
  error.stdout === '' && error.stderr === '' && elapsedMs >= limit;

function parseWindowsCimRows(stdout) {
  const rows = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw Error('Windows census did not return a process array');
  const seen = new Set();
  for (const row of rows) {
    if (!row || !Number.isSafeInteger(row.pid) || row.pid <= 0 || seen.has(row.pid) ||
        typeof row.birth !== 'string' || !/^[1-9][0-9]*$/.test(row.birth)) {
      throw Error('Malformed or duplicate Windows census process identity');
    }
    seen.add(row.pid);
  }
  return rows;
}

export function createWindowsCimReader({
  execute = run,
  now = () => performance.now(),
  report = x => console.error(JSON.stringify(x)),
} = {}) {
  let usedRecovery = false;
  return async function read(executable, script, {beforeRetry, onAttemptStarted} = {}) {
    const args = ['-NoProfile', '-NonInteractive', '-Command', script];
    const options = {windowsHide:true, timeout:CIM_DEADLINE_MS, maxBuffer:256*1024};
    const first = now();
    onAttemptStarted?.(first,1);
    let stdout;
    try {
      ({stdout} = await execute(executable,args,options));
    } catch(error) {
      const elapsedMs=now()-first;
      if(!noOutputDeadline(error,elapsedMs,CIM_DEADLINE_MS)) throw error;
      report({phase:'owned-windows-cim',attempt:1,outcome:'deadline',elapsedMs:Math.round(elapsedMs)});
      if(usedRecovery || typeof beforeRetry!=='function') {
        throw Error('Owned Windows census timed out with no verified owned retry available');
      }
      beforeRetry();
      usedRecovery=true; // one fresh recovery for this entire profiler invocation
      const second=now();
      onAttemptStarted?.(second,2);
      try {
        ({stdout}=await execute(executable,args,{...options,timeout:CIM_RETRY_MS}));
      }catch(retryError){
        const elapsedMs=now()-second;
        if (!noOutputDeadline(retryError,elapsedMs,CIM_RETRY_MS)) throw retryError;
        report({phase:'owned-windows-cim',attempt:2,outcome:'deadline',elapsedMs:Math.round(elapsedMs)});
        throw Error('Owned Windows census retry exceeded its deadline');
      }
      // Parse errors must fail immediately, not trigger another query.
      const rows=parseWindowsCimRows(stdout);
      report({phase:'owned-windows-cim',attempt:2,outcome:'reply',elapsedMs:Math.round(now()-second)});
      return rows;
    }
    return parseWindowsCimRows(stdout);
  };
}
const readWindowsCim=createWindowsCimReader();

async function windowsTree(roots, observation) {
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Query only the two owned roots and their descendants, not arbitrary processes.
  const script = [
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $roots=@(" + roots.join(',') + ");",
    "$fields='ProcessId','ParentProcessId','CreationDate','Name','ExecutablePath','CommandLine','WorkingSetSize';",
    '$all=@{}; $front=@(Get-CimInstance Win32_Process -Property $fields -Filter (($roots | ForEach-Object { "ProcessId = $_" }) -join " OR "));',
    'while ($front.Count -gt 0) {',
    '  foreach($p in $front) { $all[[int]$p.ProcessId]=$p }; if($all.Count -gt 128){throw "Unexpectedly large disposable process tree"};',
    '  $filter=($front | ForEach-Object { "ParentProcessId = "+$_.ProcessId }) -join " OR ";',
    '  $front=@(Get-CimInstance Win32_Process -Property $fields -Filter $filter | Where-Object {',
    '    $parent=$all[[int]$_.ParentProcessId]; $parent -and $_.CreationDate -ge $parent.CreationDate -and -not $all.ContainsKey([int]$_.ProcessId)',
    '  });',
    '};',
    '$rows=@($all.Values | ForEach-Object {[pscustomobject]@{ pid=[int]$_.ProcessId; parent=[int]$_.ParentProcessId;',
    "  birth=([datetime]$_.CreationDate).ToUniversalTime().ToFileTimeUtc().ToString(); name=$_.Name; exe=$_.ExecutablePath; command=$_.CommandLine;",
    '  residentBytes=[long]$_.WorkingSetSize }});',
    'ConvertTo-Json -InputObject $rows -Compress;',
  ].join(' ');
  return readWindowsCim(powershell,script,observation);
}

function descendants(rows, root) {
  const ids = new Set([root]);
  for (let last = -1; last !== ids.size;) {
    last = ids.size;
    for (const r of rows) if (ids.has(r.parent)) ids.add(r.pid);
  }
  return rows.filter(r => ids.has(r.pid) && r.pid !== root);
}

function entry(row, runtime, entryName) {
  if (!row.exe || imageKey(row.exe) !== imageKey(runtime)) return false;
  if (win) {
    // Win32_Process supplies raw command line. ESM entry always has this
    // suffix, independent of whether spaces in a path required quoting.
    return new RegExp('(?:^|[\\\\/])' + entryName.replace('.', '\\.') + '"?(?:\\s|$)', 'i').test(row.command ?? '');
  }
  return row.args.slice(1).some(a => path.basename(a) === entryName);
}

const sample = row => row && Number.isFinite(row.residentBytes) && row.residentBytes > 0 ? {
  residentBytes: row.residentBytes,
  ...(win ? {} : { pssBytes: row.pssBytes }),
} : null;

export async function measureOwned(shellPID, stdioPID, runtime, previousIdentities, observation) {
  const rows = await (win ? windowsTree([shellPID,stdioPID],observation) : linuxTree([shellPID,stdioPID]));
  const shell = rows.find(r => r.pid === shellPID);
  const stdioRoot = rows.find(r => r.pid === stdioPID);
  const app = descendants(rows, shellPID);
  const mcp = [stdioRoot, ...descendants(rows, stdioPID)].filter(Boolean);
  const unique = (list, expect) => {
    const found = list.filter(row => entry(row, runtime, expect));
    return found.length === 1 ? found[0] : null;
  };
  const server = unique(app, 'server.mjs');
  const stdio = unique(mcp, 'mcp-stdio.mjs');
  for (const [key, row] of Object.entries({ shell, stdioRoot, server, stdio })) {
    if (!row) continue;
    const id = String(row.pid) + ':' + row.birth;
    if (previousIdentities.has(key) && previousIdentities.get(key) !== id) {
      throw Error('Owned process identity changed during idle sampling: ' + key);
    }
    previousIdentities.set(key, id);
  }
  // Scoped, attributable View helpers only. Some platform helpers run outside
  // the native process ancestry; do not guess their ownership or include them.
  const helpers = app.filter(r => win ? /^msedgewebview2\.exe$/i.test(r.name) :
    /^WebKit(Web|Network|GPU)Process$/.test(r.name));
  const valid = helpers.filter(sample);
  const total = key => valid.length > 0 && valid.every(r => Number.isFinite(r[key])) ?
    valid.reduce((n, r) => n + r[key], 0) : null;
  const rendererSeen = win ? valid.some(r => /--type=renderer(?:\s|"|$)/.test(r.command ?? '')) :
    valid.some(r => r.name === 'WebKitWebProcess');
  return {
    shell: sample(shell), server: sample(server), stdio: sample(stdio),
    webViewDescendants: rendererSeen ? {
      count: valid.length,
      residentBytes: total('residentBytes'),
      ...(win ? {} : { pssBytes: total('pssBytes') }),
    } : null,
  };
}
