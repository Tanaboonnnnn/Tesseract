import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { patchCandidateTemplate } from '../candidate-template.mjs';

test('candidate has a distinct per-user Windows identity, no updater, and no silent downgrade', async () => {
  const read = async name => JSON.parse(await fs.readFile(new URL('../src-tauri/tauri.' + name + '.conf.json', import.meta.url), 'utf8'));
  const [preview, candidate] = await Promise.all([read('preview'), read('candidate')]);
  assert.deepEqual([candidate.productName, candidate.identifier, candidate.mainBinaryName],
    ['Tesseract Desktop Candidate', 'dev.tesseract.desktop-candidate', 'tesseract-desktop-candidate']);
  for (const field of ['productName', 'identifier', 'version']) assert.notEqual(candidate[field], preview[field]);
  assert.match(candidate.version, /^0\.6\.8-desktop-candidate\.[1-9]\d*$/);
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
