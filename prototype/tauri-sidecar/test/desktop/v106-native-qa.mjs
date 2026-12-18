import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const candidate = '1.0.6';
const previous = '1.0.4';
const scope = 'qa/tesseract-drive-1.0.6-calendar-safety';
const product = 'Tesseract Desktop Candidate';
const packageName = 'tesseract-desktop-candidate';
const win = process.platform === 'win32';
const platform = win ? 'Windows-x64' : 'Ubuntu-24.04-amd64';
const temp = process.env.RUNNER_TEMP;
const sha = process.env.GITHUB_SHA;
assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted');
assert.equal(process.env.GITHUB_REPOSITORY_ID, '1471748703');
assert.equal(process.env.GITHUB_REF, 'refs/heads/' + scope);
assert.equal(process.env.GITHUB_EVENT_NAME, 'push');
assert.match(sha ?? '', /^[a-f0-9]{40}$/);
assert.equal(process.arch, 'x64');
assert(win || (process.platform === 'linux' && /(?:^|\n)VERSION_ID="24\.04"(?:\n|$)/.test(readFileSync('/etc/os-release', 'utf8'))));
assert(temp && isAbsolute(temp));
const args = process.argv.slice(2);
assert(args.length === 1 && ['collect', 'install'].includes(args[0]));
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const git = (...argv) => cmd('git', argv, { cwd: root }).trim();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const inspected = f => ({ bytes: statSync(f).size, sha256: digest(readFileSync(f)) });
const input = join(temp, 'tesseract-v106-native-inputs');
const out = join(temp, 'tesseract-v106-native-proof');
const fileName = version => win ? 'Tesseract-' + version + '-Windows-x64-Setup.exe' :
  'Tesseract-' + version + '-Ubuntu-24.04-amd64.deb';
const target = win ? 'x86_64-pc-windows-msvc' : 'x86_64-unknown-linux-gnu';
const actual = join(input, fileName(candidate));

function cmd(program, argv, options = {}) {
  const r = spawnSync(program, argv, { encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...options });
  if (r.error) throw r.error;
  assert.equal(r.status, 0, program + ' failed: ' + (r.stderr ?? '').slice(-2000));
  return r.stdout ?? '';
}
function nsis(file, argv) {
  assert(![file, ...argv].some(s => /["\r\n]/.test(s)));
  cmd(file, argv, { argv0: '"' + file + '"', windowsVerbatimArguments: true });
}
function fields(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

assert.equal(git('rev-parse', 'HEAD'), sha);
const policy = git('rev-parse', 'HEAD:docs/RELEASING.md');
const run = process.env.GITHUB_RUN_ID + '/' + process.env.GITHUB_RUN_ATTEMPT;

if (args[0] === 'collect') {
  const bundle = join(root, 'prototype/tauri-sidecar/src-tauri/target', win ? 'candidate' : 'candidate-linux', target,
    'release', 'bundle', win ? 'nsis' : 'deb');
  const proof = fields(join(bundle, win ? 'candidate-build.json' : 'candidate-linux-build.json'));
  assert.equal(proof.version, candidate);
  assert.equal(proof.target, target);
  assert.match(proof.filename, win ? /^[A-Za-z0-9_. -]+_x64-setup\.exe$/i : /^Tesseract-Desktop-Candidate-ubuntu-24\.04-amd64\.deb$/);
  const pkg = join(bundle, proof.filename);
  const bytes = inspected(pkg);
  assert.deepEqual(bytes, { bytes: proof.setupBytes, sha256: proof.setupSha256 });
  mkdirSync(input);
  copyFileSync(pkg, actual, constants.COPYFILE_EXCL);
  assert.deepEqual(inspected(actual), bytes);
  writeFileSync(join(input, 'input.json'), JSON.stringify({ source: sha, policy, run, target, candidate, ...bytes }) + '\n');
} else {
  assert.deepEqual(readdirSync(input).sort(), [fileName(candidate), 'input.json'].sort());
  const receipt = fields(join(input, 'input.json'));
  assert.deepEqual(receipt, { source: sha, policy, run, target, candidate, ...inspected(actual) });

  // Published older package is only the previous-install comparator; never an output.
  const oldPin = win ? { bytes: 27888010, sha256: '2f3769cae94302a5ffeb1b08957c3a6caec1bbe2fe854ebc31beada080a0c059' }
    : { bytes: 52100320, sha256: '994de7dfa048c341d079da4441c498a239f670b3293f265ce25c0bb4aa150c71' };
  const scratch = mkdtempSync(join(temp, 'tesseract-native-v106-fixture-'));
  const old = join(scratch, fileName(previous));
  const url = new URL('https://github.com/Tanaboonnnnn/Tesseract/releases/download/v' + previous + '/' + fileName(previous));
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
  assert(response.ok && response.body);
  const chunks = [];
  let received = 0;
  for await (const part of response.body) {
    received += part.length;
    assert(received <= oldPin.bytes, 'Prior published package exceeds accepted pin');
    chunks.push(part);
  }
  const bytes = Buffer.concat(chunks);
  assert.deepEqual({ bytes: bytes.length, sha256: digest(bytes) }, oldPin);
  writeFileSync(old, bytes, { flag: 'wx' });

  const installedDir = win ? join(process.env.LOCALAPPDATA, product) : join('/usr/lib', product);
  const app = win ? join(installedDir, packageName + '.exe') : '/usr/bin/' + packageName;
  const stateDir = win ? join(process.env.LOCALAPPDATA, product + ' Data') :
    join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), packageName);
  const payload = join(installedDir, 'p5');
  const node = join(payload, 'node', win ? 'node.exe' : 'node');
  const workspace = join(stateDir, 'workspace');
  const mark = join(workspace, 'synthetic-ci-marker.txt');
  const marker = 'Synthetic candidate install preservation fixture.\n';
  assert(!existsSync(app) && !existsSync(stateDir), 'Refusing pre-existing Tesseract or profile');

  function install(file, version, rollback = false) {
    assert.deepEqual(inspected(file), version === previous ? oldPin : { bytes: receipt.bytes, sha256: receipt.sha256 });
    if (win) {
      assert(!existsSync(app));
      nsis(file, ['/S']);
    } else {
      for (const [key, expected] of [['Package', packageName], ['Architecture', 'amd64'], ['Version', version]]) {
        assert.equal(cmd('dpkg-deb', ['-f', file, key]).trim(), expected);
      }
      cmd('sudo', ['env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get', '-y', ...(rollback ? ['--allow-downgrades'] : []), 'install', file]);
      assert.equal(cmd('dpkg-query', ['-W', '-f=${Version}', packageName]).trim(), version);
    }
    for (const file of [app, node, join(payload, 'backend/server.mjs'), join(payload, 'web/index.html')]) assert(statSync(file).isFile());
    const provenance = fields(join(payload, 'node/provenance.json'));
    assert.equal(inspected(node).sha256, provenance.binarySha256);
    assert.equal(cmd(node, ['--version']).trim(), 'v' + provenance.version);
  }
  function removeWindows() {
    if (!win) return;
    const file = join(scratch, 'owned-uninstall.exe');
    copyFileSync(join(installedDir, 'uninstall.exe'), file);
    nsis(file, ['/S', '_?=' + installedDir]);
    assert(!existsSync(app));
  }
  install(old, previous);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { mode: 0o700 });
  writeFileSync(mark, marker, { flag: 'wx' });
  function retained() { assert.equal(readFileSync(mark, 'utf8'), marker); }
  removeWindows();
  retained();
  install(actual, candidate);
  retained();
  // Run existing clean-PATH packaged server/MCP and fixture checks from the actually installed candidate payload.
  cmd(process.execPath, [join(root, 'prototype/tauri-sidecar/test/backend-smoke.mjs'), payload, candidate],
    { cwd: scratch, stdio: 'inherit' });
  removeWindows();
  retained();
  install(old, previous, true);
  retained();

  mkdirSync(out);
  writeFileSync(join(out, 'installer-proof.json'), JSON.stringify({ ...receipt, scope: 'native installer and installed local backend',
    upgradeFrom: previous, rollbackTo: previous, retainedSyntheticWorkspace: true, liveGoogleDrive: 'NOT_RUN',
    liveGoogleOAuth: 'NOT_RUN', releasePublished: false }) + '\n');
  const proofPackage = join(out, fileName(candidate));
  copyFileSync(actual, proofPackage, constants.COPYFILE_EXCL);
  assert.deepEqual(inspected(proofPackage), { bytes: receipt.bytes, sha256: receipt.sha256 });
}
