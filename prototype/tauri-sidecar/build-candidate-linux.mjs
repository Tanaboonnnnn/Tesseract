// Build only the Ubuntu 24.04 amd64 package. Does not install or publish it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

assert(process.platform === 'linux' && process.arch === 'x64', 'Linux x64 runner required');
assert.equal(process.argv.length, 2, 'No package or build-directory overrides');
const osRelease = await fs.readFile('/etc/os-release', 'utf8');
assert(/(?:^|\n)ID="?ubuntu"?(?:\n|$)/.test(osRelease) && /(?:^|\n)VERSION_ID="?24\.04"?(?:\n|$)/.test(osRelease),
  'Build the shipping package on Ubuntu 24.04 to prevent unverified newer libc requirements');
const root = fileURLToPath(new URL('.', import.meta.url));
const app = path.join(root, 'src-tauri');
const configName = 'tauri.candidate-linux.conf.json';
const debVersion = '1.0.5';
const config = JSON.parse(await fs.readFile(path.join(app, configName), 'utf8'));
const cli = '@tauri-apps/cli@2.13.0';
const triple = 'x86_64-unknown-linux-gnu';
const debName = 'tesseract-desktop-candidate';
const fileName = 'Tesseract-Desktop-Candidate-ubuntu-24.04-amd64.deb';
const releaseTarget = path.join(app, 'target', 'candidate-linux');
const bundle = path.join(releaseTarget, triple, 'release', 'bundle', 'deb');
assert.equal(config.identifier, 'dev.tesseract.desktop-candidate');
assert.equal(config.mainBinaryName, debName);
assert.equal(config.version, debVersion, "Unexpected Tauri package version");
assert.deepEqual(config.bundle.targets, ['deb']);
assert.equal(config.bundle.createUpdaterArtifacts, false);
assert.deepEqual(config.bundle.externalBin, [], 'Do not install a generic global sidecar');

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const block of createReadStream(file)) hash.update(block);
  return hash.digest('hex');
}
async function stagedFile(file, executable = false) {
  const stat = await fs.lstat(file);
  assert(stat.isFile() && !stat.isSymbolicLink() && (!executable || (stat.mode & 0o111) !== 0),
    'Run stage.mjs first and provide a regular staged file: ' + file);
}
function run(file, args, opts = {}) {
  const p = spawnSync(file, args, { cwd: root, maxBuffer: 2 * 1024 * 1024, ...opts });
  if (p.error || p.status !== 0) {
    throw p.error ?? Error(file + ' exited ' + p.status + ': ' + (p.stderr?.toString() ?? ''));
  }
  return p.stdout;
}

const importBuild = spawnSync(process.execPath, [path.join(root, 'stage.mjs'), '--candidate-import-only'], {cwd:root, stdio:'inherit'});
if (importBuild.error || importBuild.status !== 0) throw importBuild.error ?? Error('Candidate import staging failed');
const resources = path.join(app, 'staged');
const nodePath = path.join(resources, 'node', 'node');
const nodeProof = JSON.parse(await fs.readFile(path.join(resources, 'node', 'provenance.json'), 'utf8'));
const sidecar = path.join(app, 'binaries', 'tesseract-sidecar-' + triple);
await stagedFile(sidecar, true);
await stagedFile(nodePath, true);
assert.match(nodeProof.version, /^24\./);
assert.equal(await sha256(nodePath), nodeProof.binarySha256, 'Staged Linux Node bytes changed');
const kept = ['backend/desktop-import.mjs', 'backend/server.mjs', 'backend/mcp-stdio.mjs', 'web/index.html', 'node/LICENSE', 'node/provenance.json',
  'licenses/TESSERACT-LICENSE', 'licenses/COMGU-LICENSE'];
for (const rel of kept) await stagedFile(path.join(resources, rel));
const previous = await fs.readdir(bundle).catch(e => {
  if (e.code === 'ENOENT') return [];
  throw e;
});
assert.equal(previous.length, 0, 'Refusing stale Debian output; use a fresh build directory');

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(TAURI_(CONFIG|SIGNING_.*|BUNDLER_.*)|CARGO_BUILD_TARGET|CARGO_TARGET_DIR)$/i.test(key)) delete env[key];
}
env.CARGO_TARGET_DIR = releaseTarget;
run('npm', ['exec', '--yes', '--package=' + cli, '--', 'tauri', 'build',
  '--config', 'src-tauri/' + configName, '--features', 'linux-candidate',
  '--target', triple, '--bundles', 'deb', '--', '--locked'], { env, stdio: 'inherit' });

const built = (await fs.readdir(bundle)).filter(f => f.endsWith('.deb'));
assert.deepEqual(built, [config.productName + '_' + config.version + '_amd64.deb'], 'Unexpected Debian build output');
const raw = path.join(bundle, built[0]);
const artifact = path.join(bundle, fileName);
// Stable uses the native Debian version. Preserve Tauri's exact package bytes.
await fs.copyFile(raw, artifact, fs.constants.COPYFILE_EXCL);
assert.equal(await sha256(raw), await sha256(artifact), "Staged Debian package differs from raw output");
for (const old of ['1.0.1', '1.0.2~rc.2', '1.0.2', '1.0.3', '1.0.4']) run('dpkg', ['--compare-versions', old, 'lt', debVersion]);
const controlField = field => run('dpkg-deb', ['--field', artifact, field], { encoding: 'utf8' }).trim();
assert.deepEqual([controlField('Package'), controlField('Architecture'), controlField('Version')],
  [debName, 'amd64', debVersion], 'Wrong Debian package identity');
for (const field of ['Conflicts', 'Replaces', 'Provides']) assert.equal(controlField(field), '', 'No package overrides');
const depends = controlField('Depends');
for (const dep of ['libwebkit2gtk-4.1-0', 'libgtk-3-0', 'libc6 (>= 2.39)', 'libstdc++6', 'libgcc-s1']) {
  assert(depends.split(',').map(x => x.trim()).includes(dep), 'Missing Debian runtime dependency: ' + dep);
}
assert(!/\bnodejs\b/.test(depends), 'Do not depend on a host Node.js install');
const scripts = run('tar', ['-tf', '-'], { input: run('dpkg-deb', ['--ctrl-tarfile', artifact]), encoding: 'utf8' });
assert(!/(^|\/)(?:preinst|postinst|prerm|postrm)\s*$/m.test(scripts), 'Package must not run maintainer scripts');
const listing = run('dpkg-deb', ['--contents', artifact], {
  encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
}).trimEnd().split('\n');
const members = new Map();
for (const line of listing) {
  const entry = /^([d-][rwx-]{9})\s+(0\/0|root\/root)\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.+)$/.exec(line);
  assert(entry, 'Unexpected Debian member type, owner or listing: ' + line);
  const [, mode, , archivePath] = entry;
  // Tauri stores paths relative to the data directory with no dot prefix.
  // Some other Debian tools print the same name as "./usr/...".
  let name = archivePath.replace(/^\.\//, '');
  if (mode[0] === 'd') name = name.replace(/\/$/, '');
  if (mode[0] === 'd' && (archivePath === './' || archivePath === '.')) continue;
  assert(name.split('/').every(part => part && part !== '.' && part !== '..'),
    'Refusing a noncanonical Debian member: ' + line);
  assert(mode[5] !== 'w' && mode[8] !== 'w', 'Group- or world-writable Debian member: ' + line);
  assert(!members.has(name), 'Duplicate normalized Debian member: ' + line);
  members.set(name, { mode, line });
}
const packageRoot = 'usr/lib/' + config.productName + '/p5';
function required(name, executable = false) {
  const member = members.get(name);
  assert(member && member.mode[0] === '-' && (!executable || member.mode[3] === 'x'),
    'Missing or invalid Debian file: ' + name + ' (observed ' + (member?.line ?? 'no matching member') + ')');
}
required('usr/bin/' + debName, true);
required('usr/share/applications/' + config.productName + '.desktop');
required(packageRoot + '/tesseract-candidate-sidecar', true);
required(packageRoot + '/node/node', true);
for (const rel of kept) required(packageRoot + '/' + rel);
assert(!members.has('usr/bin/tesseract-sidecar'), 'Generic sidecar leaked into /usr/bin');

const bytes = (await fs.stat(artifact)).size;
const hash = await sha256(artifact);
const report = { type: 'ubuntu-24.04-amd64-deb-candidate', product: config.productName, package: debName,
  version: config.version, debVersion, filename: fileName, architecture: 'amd64', target: triple, defaultCandidatePort: 24320,
  setupBytes: bytes, setupSha256: hash, node: nodeProof.version, tauriCli: cli };
await fs.writeFile(path.join(bundle, 'candidate-linux-build.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(report, null, 2));
