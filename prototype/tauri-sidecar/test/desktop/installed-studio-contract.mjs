/** Read-only capability proof against the new, fingerprinted installed backend; no writes or credentials. */
import assert from 'node:assert/strict';
import { assertDriveDisconnected } from '../drive-contract.mjs';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';import {resolve} from 'node:path';
export async function installedStudio(build) {
 assert(process.env.GITHUB_ACTIONS==='true'&&process.env.TESSERACT_INSTALLER_SMOKE==='1'&&/^[a-f0-9]{64}$/.test(build));
 const origin='http://127.0.0.1:24320',get=async p=>{const r=await fetch(origin+p,{redirect:'error',signal:AbortSignal.timeout(6000)});assert.equal(r.status,200);return r.json();};
 const s=await get('/api/session');assert.equal(s.desktop.release,'1.0.4');assert.equal(s.desktop.build,build);assert.equal(s.local,true);
 await assertDriveDisconnected(origin, {expectPublicationPending:true});
 const before=await get('/api/classroom/drafts'),course=JSON.parse(readFileSync(new URL('../../../../app/fixtures/studio-queue-course.json',import.meta.url)));
 const preview=async course=>await fetch(origin+'/api/classroom/import',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({format:'json',contents:Buffer.from(JSON.stringify(course)).toString('base64')}),redirect:'error',signal:AbortSignal.timeout(6000)});
 course.course_id='ci-installed-studio-new';const data=course.lessons[0].blocks[1].visual.data;
 data.studio.nodes.tray.form.id='ci-installed-authored-tray';
 const valid=await preview(course);assert.equal(valid.status,200);
 assert.deepEqual((await valid.json()).bundle.lessons[0].blocks[1].visual.data.studio,data.studio);
 data.studio.nodes.tray.form.parts[0].outline=[[0,0],[1,1],[1,0],[0,1]];const invalid=await preview(course);assert.equal(invalid.status,400);assert.match((await invalid.json()).message,/outline/);
 assert.deepEqual(await get('/api/classroom/drafts'),before,'Preview touched the retained workspace');
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){await installedStudio(process.argv[2]);console.log('Drive was disconnected at launch. Installed 1.0.4 backend accepted an unbundled Studio model and refused malformed geometry; no revisions changed.');}
