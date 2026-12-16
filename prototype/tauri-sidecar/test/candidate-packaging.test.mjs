import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { candidateNativeShellEnv } from './desktop/candidate-native-shell-env.mjs';
import { patchCandidateTemplate } from '../candidate-template.mjs';

test('candidate has a distinct per-user Windows identity, no updater, and no silent downgrade', async () => {
  const read = async name => JSON.parse(await fs.readFile(new URL('../src-tauri/tauri.' + name + '.conf.json', import.meta.url), 'utf8'));
  const [preview, candidate, ubuntu] = await Promise.all([read('preview'), read('candidate'), read('candidate-linux')]);
  assert.deepEqual([candidate.productName, candidate.identifier, candidate.mainBinaryName],
    ['Tesseract Desktop Candidate', 'dev.tesseract.desktop-candidate', 'tesseract-desktop-candidate']);
  for (const field of ['productName', 'identifier', 'version']) assert.notEqual(candidate[field], preview[field]);
  assert.equal(candidate.version, '1.0.2-rc.1');
  assert.deepEqual([ubuntu.version, ubuntu.identifier, ubuntu.productName, ubuntu.mainBinaryName],
    [candidate.version, candidate.identifier, candidate.productName, candidate.mainBinaryName]);
  assert.deepEqual(candidate.bundle.targets, ['nsis']);
  assert.equal(candidate.bundle.createUpdaterArtifacts, false);
  assert.equal(candidate.bundle.windows.allowDowngrades, false);
  assert.equal(candidate.bundle.windows.nsis.installMode, 'currentUser');
});

test('template refuses unreviewed upstream bytes before processing installer hooks', () => {
  assert.throws(() => patchCandidateTemplate(Buffer.from('unreviewed upstream')), /Unexpected upstream NSIS template digest/);
});

test('NSIS path guards use LogicLib integer comparisons for Windows attributes', async () => {
  const source = await fs.readFile(new URL('../candidate-template.mjs', import.meta.url), 'utf8');
  assert.equal(source.match(/IntOp \$0 \$2 & 1040/g)?.length, 2);
  assert.match(source, /\$0 <> 16/);
  assert.match(source, /\$0 <> .*expectedType/);
  assert.doesNotMatch(source, /\$0 != (?:0x10|.*expectedType)/);
});

test('Candidate outer shell preserves only the native known-folder environment', () => {
  const fixture = { PATH: 'empty-path', TMP: 'thai-temp', HOME: 'standalone-home',
    USERPROFILE: 'fixture-user', LOCALAPPDATA: 'fixture-local', APPDATA: 'fixture-roaming' };
  const native = { USERPROFILE: 'native-user', LOCALAPPDATA: 'native-local', APPDATA: 'native-roaming',
    HOME: 'native-home', TMP: 'native-temp', PATH: 'includes-node', USER_TOKEN: 'must-not-inherit' };
  const actual = candidateNativeShellEnv(fixture, native);
  assert.deepEqual(actual, { PATH: 'empty-path', TMP: 'thai-temp', HOME: 'standalone-home',
    USERPROFILE: 'native-user', LOCALAPPDATA: 'native-local', APPDATA: 'native-roaming' });
  assert.equal(fixture.USERPROFILE, 'fixture-user');
  assert.throws(() => candidateNativeShellEnv(fixture, { ...native, USERPROFILE: '' }), /missing USERPROFILE/);
});
