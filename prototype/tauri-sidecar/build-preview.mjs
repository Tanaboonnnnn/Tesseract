// Build only the unsigned Windows x64 test setup. Never installs or uploads it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

assert(process.platform === 'win32' && process.arch === 'x64', 'Windows x64 runner required');
assert.equal(process.argv.length, 2, 'No user-supplied install or package parameters');
const root = fileURLToPath(new URL('.', import.meta.url));
const app = path.join(root, 'src-tauri');
const installerConfig = path.join(app, 'tauri.preview.conf.json');
const config = JSON.parse(await fs.readFile(installerConfig, 'utf8'));
assert(config.version.includes('-desktop-preview.'));
const resources = path.join(app, 'staged');
const runtime = path.join(resources, 'node', 'node.exe');
const sidecar = path.join(app, 'binaries', 'tesseract-sidecar-x86_64-pc-windows-msvc.exe');
const exeVersion = JSON.parse(await fs.readFile(path.join(resources, 'node', 'provenance.json'), 'utf8'));
const targetDir = path.join(app, 'target');
const bundleDir = path.join(targetDir, 'x86_64-pc-windows-msvc', 'release', 'bundle', 'nsis');
const cli = '@tauri-apps/cli@2.13.0';

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const block of createReadStream(file)) hash.update(block);
  return hash.digest('hex');
}
function run(command, args, env = process.env) {
  const r = spawnSync(command, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
  if (r.error || r.status !== 0) throw r.error ?? Error('Builder exit: ' + r.status);
}
assert.match(exeVersion.version, /^24\./);
assert.equal(await sha256(runtime), exeVersion.binarySha256);
for (const f of [sidecar, path.join(resources, 'backend', 'server.mjs'),
  path.join(resources, 'backend', 'mcp-stdio.mjs'), path.join(resources, 'web', 'index.html')]) {
  assert((await fs.stat(f)).isFile(), 'Run stage.mjs first: ' + f);
}
const old = await fs.readdir(bundleDir).catch(e => {
  if (e.code === 'ENOENT') return [];
  throw e;
});
assert(!old.some(x => /-setup\.exe$/i.test(x)),
  'Stale setup found; use a fresh checkout/output directory instead of silently replacing one');

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(TAURI_(CONFIG|SIGNING_.*|BUNDLER_.*)|CARGO_BUILD_TARGET|CARGO_TARGET_DIR)$/i.test(key)) delete env[key];
}
env.CARGO_TARGET_DIR = targetDir;
// npm's pinned official platform CLI supplies Tauri bundler, not an installer
// bootstrap script. Only literal arguments enter cmd.exe; no path interpolation.
const cmd = process.env.ComSpec ?? path.join(process.env.SystemRoot, 'System32', 'cmd.exe');
run(cmd, ['/d', '/s', '/c',
  'npm.cmd exec --yes --package=' + cli + ' -- tauri build --config src-tauri/tauri.preview.conf.json ' +
  '--features windows-preview --target x86_64-pc-windows-msvc --bundles nsis -- --locked'], env);
const files = (await fs.readdir(bundleDir)).filter(x => /-setup\.exe$/i.test(x));
assert.equal(files.length, 1, 'Expected exactly one fresh setup');
assert(files[0].includes(config.version) && /x64-setup\.exe$/i.test(files[0]),
  'Unexpected installer version or architecture: ' + files[0]);
const installer = path.join(bundleDir, files[0]);
const digest = await sha256(installer);
await fs.writeFile(installer + '.sha256', digest + '  ' + files[0] + '\n', { flag: 'wx' });
const report = { type: 'unsigned-nsis-test-preview', product: config.productName, version: config.version,
  filename: files[0], target: 'x86_64-pc-windows-msvc', defaultPreviewPort: 14320, setupBytes: (await fs.stat(installer)).size,
  setupSha256: digest, node: exeVersion.version, tauriCli: cli };
await fs.writeFile(path.join(bundleDir, 'preview-build.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(report, null, 2));
