/** Release test client: invokes the already installed Rust stdio launcher and its bundled Node.
 * Runs twice against a separate new CI-owned profile, never the retained pre-upgrade data. */
import assert from 'node:assert/strict';import {spawn} from 'node:child_process';import {once} from 'node:events';
import {createInterface} from 'node:readline';import fs from 'node:fs/promises';import path from 'node:path';import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';import {pathToFileURL} from 'node:url';
const pause=ms=>new Promise(r=>setTimeout(r,ms).unref());
async function open(exe,resources,data,home){
 const empty=path.join(home,'empty-path');await fs.mkdir(empty,{recursive:true});
 const env={PATH:empty,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TMP:home,TEMP:home,XDG_DATA_HOME:home,XDG_CONFIG_HOME:home,BRAIN_GIT_COMMIT:'0'};
 if(process.platform==='win32'){env.SystemRoot=process.env.SystemRoot;env.WINDIR=process.env.WINDIR??process.env.SystemRoot;env.ComSpec=process.env.ComSpec;}
 const child=spawn(exe,['mcp-stdio','--resources',resources,'--data',data,'--profile','classroom','--agent','installed-studio-qa'],{cwd:home,env,stdio:['pipe','pipe','pipe'],windowsHide:true});
 child.stderr.resume();const ended=once(child,'exit');let seq=0;const pending=new Map();
 const lines=createInterface({input:child.stdout,crlfDelay:Infinity});lines.on('line',line=>{if(line.length>1048576)throw Error('Unexpected oversized stdout');const m=JSON.parse(line);if(m.id===undefined)return;const done=pending.get(m.id);if(done)done(m);});
 function rpc(method,params){const id=++seq;return new Promise((resolve,reject)=>{
   const t=setTimeout(()=>{pending.delete(id);reject(Error('Timed out: '+method));},15000);
   pending.set(id,r=>{clearTimeout(t);pending.delete(id);if(r.error)reject(Error('Unexpected MCP error on '+method));else resolve(r.result);});
   child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
 });}
 const close=async()=>{lines.close();child.stdin.end();const result=await Promise.race([ended,pause(11000).then(()=>null)]);if(!result){child.kill();await ended;throw Error('Native MCP wrapper did not exit on EOF');}assert.equal(result[0],0);};
 try{const init=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'studio-ci',version:'1'}});assert(init.protocolVersion);
 child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
 return {rpc,close,call:async(name,args)=>{const r=await rpc('tools/call',{name,arguments:args});assert(!r.isError,'unexpected MCP method failure: '+name);return JSON.parse(r.content[0].text);}};}catch(e){await close();throw e;}
}
export async function stdioStudio(exe,resources,parent){
 assert(process.env.GITHUB_ACTIONS==='true' && process.env.RUNNER_ENVIRONMENT==='github-hosted' && process.env.TESSERACT_INSTALLER_SMOKE==='1');
 exe=await fs.realpath(exe);resources=await fs.realpath(resources);parent=await fs.realpath(parent);
 assert(path.isAbsolute(exe)&&path.isAbsolute(resources)&&path.isAbsolute(parent));
 const area=await fs.mkdtemp(path.join(parent,'model-mcp-')),data=path.join(area,'data'),home=path.join(area,'home');await fs.mkdir(data);await fs.mkdir(home);
 const course=JSON.parse(await fs.readFile(new URL('../../../../app/fixtures/studio-queue-course.json',import.meta.url),'utf8'));
 const short=randomUUID().slice(0,12);course.course_id='ci-queue-'+short;const scene=course.lessons[0].blocks[1].visual.data;
 scene.studio.nodes.tray.form.id='unbundled-'+short;scene.studio.nodes.tray.form.parts[0].outline[3][0]=.87;
 const ids={good:'good-'+short,bad:'bad-'+short,old:'old-'+short};let first,client;
 try{
  client=await open(exe,resources,data,home);
  const names=(await client.rpc('tools/list',{})).tools.map(t=>t.name);for(const n of ['classroom_format','validate_course_visual','submit_course_draft','get_draft_status'])assert(names.includes(n));assert(!names.includes('publish_course'));
  const guide=await client.call('classroom_format',{include_scene_schema:true});assert(guide.scene_schema.properties.studio&&guide.studio_example.version===1);assert.match(guide.studio_authoring,/no app rebuild/i);
  const broken=structuredClone(course);const bs=broken.lessons[0].blocks[1].visual.data;bs.studio.nodes.tray.form.parts[0].outline=[[0,0],[1,1],[1,0],[0,1]];
  const pre=await client.call('validate_course_visual',{scene:bs});assert.equal(pre.ok,false);assert(pre.issues.some(e=>e.path.includes('studio.nodes.tray.form.parts.0.outline')));
  const bad=await client.call('submit_course_draft',{request_id:ids.bad,bundle:broken});assert.equal(bad.ok,false);assert(bad.issues.some(i=>i.rule&&i.fix&&i.path.includes('studio.nodes.tray.form.parts.0.outline')));
  assert.equal((await client.call('get_draft_status',{request_id:ids.bad})).status,'unknown');
  assert.equal((await client.call('validate_course_visual',{scene})).ok,true);
  first=await client.call('submit_course_draft',{request_id:ids.good,bundle:course});assert(first.ok&&first.status==='staged'&&first.revision_id);
  const retry=await client.call('submit_course_draft',{request_id:ids.good,bundle:JSON.stringify(course)});assert.equal(retry.revision_id,first.revision_id);
  const older=structuredClone(course);older.course_id='ci-legacy-'+short;delete older.lessons[0].blocks[1].visual.data.studio;
  assert.equal((await client.call('submit_course_draft',{request_id:ids.old,bundle:older})).ok,true);
  await client.close();client=null;
  client=await open(exe,resources,data,home);const status=await client.call('get_draft_status',{request_id:ids.good});assert.equal(status.status,'staged');assert.equal(status.receipt.revision_id,first.revision_id);await client.close();client=null;
  const db=new DatabaseSync(path.join(data,'.classroom','classroom.sqlite'),{readOnly:true});
  try{assert.equal(db.prepare('SELECT COUNT(*) n FROM revisions').get().n,2);assert.equal(db.prepare('SELECT COUNT(*) n FROM published').get().n,0);assert.equal(db.prepare('SELECT COUNT(*) n FROM attempts').get().n,0);
   const saved=JSON.parse(db.prepare('SELECT body FROM revisions WHERE revision_id=?').get(first.revision_id).body);assert.deepEqual(saved.lessons[0].blocks[1].visual.data,scene);
   assert.equal(db.prepare('SELECT COUNT(*) n FROM revisions WHERE request_id=?').get(ids.bad).n,0);
  }finally{db.close();}
  return true;
 }finally{if(client)await client.close();}
}
if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){await stdioStudio(...process.argv.slice(2));console.log('Installed native MCP reopened the staged model, including its exact geometry; invalid content produced no revision.');}
