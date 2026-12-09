// CI-only comparator. The bundled RC3 test app is never put in either installer.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildLegacyProbe } from './legacy-rc3.mjs';

assert.equal(process.argv.length,3,'Expected a new, private CI comparator path');
const output=path.resolve(process.argv[2]), temporary=await fs.mkdtemp(path.join(os.tmpdir(),'tess-rc3-comparator-'));
await fs.mkdir(path.dirname(output),{recursive:true});
let archived;
try {
  archived=await buildLegacyProbe(temporary);
  const resolve=createRequire(path.resolve(import.meta.dirname,'../../../../app/package.json'));
  const {outputFiles,metafile}=await resolve('esbuild').build({
    entryPoints:[archived.entry], write:false, bundle:true, platform:'node', format:'esm',
    target:'node24', metafile:true, logLevel:'warning',
    banner:{js:"import { createRequire as __rc3Require } from 'node:module'; const require=__rc3Require(import.meta.url);"}
  });
  for(const file of Object.keys(metafile.inputs)) {
    const resolved=path.resolve(file);
    // No locally edited app workspace source may get into the comparator.
    assert(!resolved.startsWith(path.resolve(import.meta.dirname,'../../../../app')+path.sep) ||
      resolved.includes(path.sep+'node_modules'+path.sep), 'Candidate source in the RC3 comparator');
  }
  assert.equal(outputFiles.length,1);
  await fs.writeFile(output,outputFiles[0].contents,{flag:'wx'});
  console.log('Built test-only comparator from pinned RC3 e88e38e4, including pinned workspace runtime sources.');
} finally {
  if(archived) await archived.close();
  await fs.rm(temporary,{force:true,recursive:true,maxRetries:4});
}
