import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const boot = new URL('../../src-tauri/candidate-bootstrap/', import.meta.url);
const html=await readFile(new URL('index.html',boot),'utf8');
test('first-run has explicit, accessible selection, offline assurance, confirmation and deferral',()=>{
  for(const id of ['source-path','preview','choose','summary','offline','source-kind','confirm','fresh','later','status']){
    assert.match(html,new RegExp('id="'+id+'"'));
  }
  assert.match(html,/aria-live="polite"/);
  assert.doesNotMatch(html,/<input[^>]+type="file"|https?:\/\/[^\s"]+\.js/i);
});
async function setup(settings={}){
  const elements=new Map();
  class El {
    constructor(id){this.id=id;this.value='';this.checked=false;this.hidden=false;this.disabled=false;this.textContent='';this.fns={};}
    addEventListener(name,f){this.fns[name]=f}
    fire(name='click'){return this.fns[name]?.({preventDefault(){},target:this});}
    focus(){}
  }
  const document={getElementById:id=>{if(!elements.has(id))elements.set(id,new El(id));return elements.get(id)}};
  const calls=[];
  const counts={files:9,bytes:12450,records:3,assets:1,courses:1,revisions:2,attempts:2,excluded:1};
  const invoke=async(command,arg={})=>{calls.push({command,arg});if(command==='import_preview')return {token:'ticket',eligible:true,counts,classroom:true,...settings.preview};if(command==='import_choose')return '/chosen';return null};
  const window={__TAURI_INTERNALS__:{invoke},addEventListener(){}};
  vm.runInNewContext(await readFile(new URL('setup.js',boot),'utf8'),{window,document,Intl,console});
  return {el:document.getElementById,calls,window};
}
test('type and preview never apply; editing the path invalidates consent and receipt',async()=>{
  const {el,calls}=await setup();
  el('source-path').value='/synthetic/offline data'; await el('source-path').fire('input');
  await el('preview').fire();
  assert.equal(calls.filter(x=>x.command==='import_preview').length,1);
  assert.equal(calls.filter(x=>x.command==='import_confirm').length,0);
  assert.equal(el('confirm').disabled,true);
  el('source-kind').value='original';await el('source-kind').fire('change');
  el('offline').checked=true; await el('offline').fire('change');
  assert.equal(el('confirm').disabled,false);
  el('source-path').value='/other'; await el('source-path').fire('input');
  assert.equal(el('offline').checked,false); assert.equal(el('confirm').disabled,true);
});
test('confirm sends typed attestation and opaque token, never a source or target path',async()=>{
  const {el,calls}=await setup();
  el('source-path').value='/synthetic/offline data'; await el('preview').fire();
  el('source-kind').value='offline-backup'; await el('source-kind').fire('change');
  el('offline').checked=true;await el('offline').fire('change');
  await el('confirm').fire();
  assert.equal(JSON.stringify(calls.at(-1)),JSON.stringify({command:'import_confirm',arg:{token:'ticket',sourceKind:'offline-backup',offlineConfirmed:true}}));
});

test('a records-only import needs its own explicit acknowledgment',async()=>{
  const {el,calls}=await setup({preview:{classroom:false}});
  el('source-path').value='/synthetic';await el('preview').fire();
  assert.equal(el('no-classroom-note').hidden,false);
  el('source-kind').value='original';await el('source-kind').fire('change');
  el('offline').checked=true;await el('offline').fire('change');assert.equal(el('confirm').disabled,true);
  el('no-classroom').checked=true;await el('no-classroom').fire('change');assert.equal(el('confirm').disabled,false);
  await el('confirm').fire();assert.equal(calls.at(-1).arg.noClassroomAcknowledged,true);
});
test('native picker, native drop and paste share preview; whole multi-drop is rejected',async()=>{
  const {el,calls,window}=await setup();await el('choose').fire();
  await window.tesseractFolderDropped('/dropped',null);el('source-path').value='/typed';await el('preview').fire();
  assert.deepEqual(calls.filter(i=>i.command==='import_preview').map(v=>v.arg.path),['/chosen','/dropped','/typed']);
  await window.tesseractFolderDropped(null,'MULTIPLE');assert.equal(el('confirm').disabled,true);
  assert.equal(el('source-path').value,'');assert.match(el('status').textContent,/one folder/);
});
test('blocked eligible=false preview shows counts without consent or import',async()=>{
  const {el,calls}=await setup({preview:{eligible:false,reason:'ACTIVE_VISUALS_UNSUPPORTED'}});
  el('source-path').value='/synthetic';await el('preview').fire();
  assert.equal(el('review').hidden,false);assert.equal(el('consent').hidden,true);assert.equal(el('confirm').disabled,true);
  assert.match(el('status').textContent,/active HTML/);assert.match(el('summary').textContent,/9 files/);
  await el('confirm').fire();assert.equal(calls.filter(x=>x.command==='import_confirm').length,0);
});
