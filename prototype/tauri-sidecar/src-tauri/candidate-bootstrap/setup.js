'use strict';
(() => {
  const el=id=>document.getElementById(id);
  const sourceOptions=['source-original','source-offline-backup','source-unknown'].map(el);
  const selectedSource=()=>sourceOptions.find(option=>option.checked)?.value;
  const invoke=(cmd,args)=>window.__TAURI_INTERNALS__.invoke(cmd,args);
  let receipt=null,busy=false,generation=0,needsNoClassroom=false;
  const messages={
    INVALID_SOURCE:'Choose one absolute local data folder. Network paths, links and the Candidate’s own storage are not supported.',
    MULTIPLE:'Drop one folder at a time. Nothing was copied.',
    DESTINATION_EXISTS:'A Candidate workspace already exists. Nothing was overwritten. Close setup and reopen the Candidate.',
    SOURCE_CHANGED:'The folder changed. Stop all writers and preview the entire data folder again.',
    SOURCE_BUSY:'A writer or database companion was detected. Stop the old app, separate MCP servers and sync; then preview again.',
    START_FAILED:'The workspace was saved, but the Candidate could not open. Close this window and reopen the Candidate.',
    STALE:'This preview is no longer valid. Preview the folder again.',
    SOURCE_INELIGIBLE:'This is not a complete supported layout. Choose the original data folder or an intact offline backup.',
    LIMIT_EXCEEDED:'The folder exceeds the supported import limits. Nothing was imported.',
    HELPER_FAILED:'The bundled importer did not finish. No workspace was activated. Close setup, reopen it and preview again.',
    PICKER_FAILED:'The folder picker could not open. Enter the full local folder path instead.',
    ACTIVE_VISUALS_UNSUPPORTED:'This folder contains active HTML visuals, which this version cannot safely import. Your original is unchanged.',
    UNSUPPORTED_CLASSROOM_JOURNAL:'Setup cannot verify this Classroom database journal mode. Do not delete journal files. Keep the old folder unchanged and choose the intact original or a supported complete offline backup.',
    UNSUPPORTED_CLASSROOM:'The Classroom database is missing, unsupported or cannot be verified. Use the complete original or an intact offline backup.',
    MISSING_REFERENCE:'A referenced lesson, record or asset is missing. Select a complete original or intact offline backup.',
    PATH_COLLISION:'Two names would collide on the destination. The original has not been changed.',
    ACCESS_DENIED:'Setup could not read every required item. Choose a local folder you can read in full.',
    NOT_ENOUGH_SPACE:'There is not enough free space to verify and prepare a new workspace. The original was not changed.',
    UNSAFE_PATH:'A link, cloud placeholder or unsupported filesystem entry was found. Use an intact ordinary local folder.',
    INVALID_RECORD:'A workspace record is invalid or uses an unsupported format. No workspace was activated.',
    INCOMPATIBLE:'The selected folder could not be verified. Choose the original data folder or an intact offline backup.',
  };
  const note=text=>{el('status').textContent=text;};
  function update(){
    for(const id of ['choose','source-path','preview','fresh','later','offline','source-kind'])el(id).disabled=busy;
    el('no-classroom').disabled=busy;
    el('confirm').disabled=(needsNoClassroom&&!el('no-classroom').checked)||busy||!receipt||!['original','offline-backup'].includes(selectedSource())||!el('offline').checked;
  }
  function clear(){generation++;needsNoClassroom=false;el('no-classroom').checked=false;el('no-classroom-note').hidden=true;receipt=null;el('offline').checked=false;sourceOptions.forEach(option=>{option.checked=false;});el('review').hidden=true;el('summary').textContent='';update();}
  const fail=code=>note(messages[code]||'Setup could not finish safely. Preview the complete original or an intact offline backup again.');
  async function preview(path){
    if(busy||!path)return;clear();const turn=generation;busy=true;update();note('Inspecting the folder. Setup only reads this folder…');
    try{
      const p=await invoke('import_preview',{path});
      if(turn!==generation)return;
      receipt=p.eligible?p.token:null;needsNoClassroom=!p.classroom;el('no-classroom-note').hidden=!needsNoClassroom;
      const c=p.counts,number=n=>new Intl.NumberFormat('en').format(n);
      el('summary').textContent=['files','bytes','records','assets','courses','revisions','attempts'].map(k=>number(c[k])+' '+k).concat(number(c.excluded)+' excluded entries or folders',number(c.clearedCalendarLinks||0)+' detached calendar links',number(c.activeVisuals||0)+' active HTML visuals').join(' · ');
      el('review').hidden=false;el('consent').hidden=!p.eligible;if(p.eligible)note('Ready to import.');else fail(p.reason||'SOURCE_INELIGIBLE');
    }catch(e){if(turn===generation)fail(String(e));}finally{busy=false;update();}
  }
  el('source-path').addEventListener('input',()=>{clear();note('Preview this folder before importing.');});
  el('preview').addEventListener('click',()=>preview(el('source-path').value));
  el('path-form').addEventListener('submit',e=>{e.preventDefault();return preview(el('source-path').value);});
  el('choose').addEventListener('click',async()=>{
    if(busy)return;clear();busy=true;update();
    try{const p=await invoke('import_choose');busy=false;if(p){el('source-path').value=p;await preview(p);}else note('No folder selected.');}
    catch(e){fail(String(e));}finally{busy=false;update();}
  });
  // OS drop is delivered only to the isolated local setup window. No HTML File uploads.
  window.tesseractFolderDropped=(path,problem)=>{
    if(busy)return;clear();
    if(problem){el('source-path').value='';fail(problem);return;}
    el('source-path').value=path;return preview(path);
  };
  for(const option of sourceOptions)option.addEventListener('change',()=>{el('offline').checked=false;update();});
  el('no-classroom').addEventListener('change',update);
  el('offline').addEventListener('change',update);
  el('confirm').addEventListener('click',async()=>{
    if(el('confirm').disabled)return;const token=receipt;receipt=null;busy=true;update();note('Checking the source again and preparing the new workspace…');
    try{await invoke('import_confirm',{token,sourceKind:selectedSource(),offlineConfirmed:el('offline').checked,...(needsNoClassroom?{noClassroomAcknowledged:el('no-classroom').checked}:{})});}
    catch(e){clear();fail(String(e));}finally{busy=false;update();}
  });
  el('fresh').addEventListener('click',async()=>{
    if(busy)return;clear();busy=true;update();note('Opening your new Candidate workspace…');
    try{await invoke('import_fresh');}catch(e){fail(String(e));}finally{busy=false;update();}
  });
  el('later').addEventListener('click',async()=>{if(busy)return;try{await invoke('import_later');}catch(e){fail(String(e));}});
  update();
})();
