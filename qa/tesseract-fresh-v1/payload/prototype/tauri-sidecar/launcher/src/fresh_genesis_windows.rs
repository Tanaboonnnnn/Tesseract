//! Windows native fresh-workspace staging. Keep unlinked until the protected
//! enrollment, active-record consumer, and installed tests are ready.
//! No existing workspace is ever copied, made active, or removed here.
use super::*;
use std::{fs,io::{Read,Write},os::windows::io::FromRawHandle,ptr::{null,null_mut}};
use crate::workspace_gate::{CurrentUser, LocalMemory, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_SHARE_READ, authenticated_owner, file_info, FileId, GATE, MAGIC};

#[repr(C)]
struct SecurityAttributes { size:u32, descriptor:*mut c_void, inherit:i32 }
#[link(name="kernel32")]
extern "system" {
    fn CreateDirectoryW(name:*const u16,attrs:*const SecurityAttributes)->i32;
    fn CreateFileW(name:*const u16, access:u32, share:u32, attrs:*const SecurityAttributes,
        action:u32, flags:u32, template:*mut c_void)->*mut c_void;
}
#[link(name="advapi32")]
extern "system" {
    fn ConvertSidToStringSidW(sid:*mut c_void,text:*mut *mut u16)->i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(source:*const u16, revision:u32,
        result:*mut *mut c_void,bytes:*mut u32)->i32;
}
#[link(name="bcrypt")]
extern "system" {
    fn BCryptGenRandom(handle:*mut c_void, bytes:*mut u8, len:u32, flags:u32)->i32;
}
const PROVISION_PENDING:&str=".genesis-pending-v1";
const PREPARED_LOCATION:&str=".genesis-prepared-location-v1";
const ACTIVE_SEAL:&str=".genesis-active-sealed-v1";
const ACTIVE_COMMIT:&str=".genesis-active-commit-v1";
const RETIRED_SEAL:&str=".genesis-retired-sealed-v1";
const RETIRED_COMMIT:&str=".genesis-retired-commit-v1";
const JOURNAL:&str=".workspace-writer-journal-v2";
const ENROLL:&str=".writer-enrollment-v2";
const START_ENROLL:&str=".writer-start-enrollment-v1";
const START_LOCK:&str=".writer-start-admission-v1";
const JOURNAL_HEAD:&[u8]=b"TESSERACT-WRITER-JOURNAL/2\n";
const ENROLL_HEAD:&[u8]=b"TESSERACT-WRITER-ENROLLMENT/2\n";
const START_ENROLL_HEAD:&[u8]=b"TESSERACT-WRITER-START-ENROLL/1\n";
const START_LOCK_HEAD:&[u8]=b"TESSERACT-WRITER-START-LOCK/1\n";
const WORKSPACE_MARKER:&str=".tesseract-prototype-workspace";
const MAX_PATH_FIELDS:usize=4000;
const ACTIVE_HEAD:&[u8]=b"TESSERACT-FRESH-ACTIVE/2\n";
const ACTIVE_COMMIT_HEAD:&[u8]=b"TESSERACT-FRESH-COMMIT/2\n";
const ID_BYTES:usize=8;
const WRITER_IDENTITIES:usize=5*ID_BYTES;
const PROFILE_CHILDREN:[(&str,&str);6]=[("APPDATA","roaming"),("LOCALAPPDATA","local"),
    ("XDG_CONFIG_HOME","config"),("XDG_DATA_HOME","share"),("XDG_CACHE_HOME","cache"),("XDG_STATE_HOME","state")];
const ENROLLMENT_IDENTITIES:usize=WRITER_IDENTITIES+(2+PROFILE_CHILDREN.len())*ID_BYTES;
const FRESH_HOME:&str="fresh-provider-profile-v1";
const FRESH_WEBVIEW:&str="fresh-webview-profile-v1";

#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub(crate) enum FreshMode { Fresh, Legacy, Protected }

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum FreshError { LegacyPresent, Pending, Retired, Refused }
fn fail<T>(_:T)->FreshError{FreshError::Refused}
fn must_be_absent(path:&Path)->Result<(),FreshError>{
    match fs::symlink_metadata(path){
        Err(e) if e.kind()==std::io::ErrorKind::NotFound=>Ok(()),
        Ok(_)=>Err(FreshError::LegacyPresent),
        Err(e)=>Err(fail(e)),
    }
}
fn owner_sddl(user:&CurrentUser, directory:bool)->Result<LocalMemory,FreshError>{
    let mut sid=null_mut();
    if unsafe { ConvertSidToStringSidW(user.sid,&mut sid) }==0 || sid.is_null(){
        return Err(FreshError::Refused)
    }
    let _keep=LocalMemory(sid.cast());
    let len=(0..184).find(|&n| unsafe{*sid.add(n)}==0).ok_or(FreshError::Refused)?;
    let sid=String::from_utf16(unsafe{std::slice::from_raw_parts(sid,len)}).map_err(fail)?;
    if !sid.starts_with("S-1-")||!sid[2..].bytes().all(|b|b.is_ascii_digit()||b==b'-'){
        return Err(FreshError::Refused)
    }
    // Explicit owner and protected OICI FILE_ALL_ACCESS owner/SYSTEM only.
    let inheritance=if directory{"OICI"}else{""};
    let s=format!("O:{sid}D:P(A;{inheritance};FA;;;SY)(A;{inheritance};FA;;;{sid})");
    let text:Vec<u16>=s.encode_utf16().chain(Some(0)).collect();
    let mut native=LocalMemory(null_mut());
    if unsafe{ConvertStringSecurityDescriptorToSecurityDescriptorW(text.as_ptr(),1,&mut native.0,null_mut())}==0
       || native.0.is_null(){return Err(FreshError::Refused)}
    Ok(native)
}
fn recheck(dir:&PinnedLocalDir)->Result<(),FreshError>{
    let check=pin_local_dir(&dir.path).map_err(fail)?;
    if check.identity!=dir.identity||check.physical_chain!=dir.physical_chain||!same_spelling(&check.path,&dir.path){
        return Err(FreshError::Refused)
    }
    Ok(())
}
fn new_private_dir(parent:&PinnedLocalDir,name:&str)->Result<PinnedLocalDir,FreshError>{
    recheck(parent)?;
    if Path::new(name).file_name().and_then(|x|x.to_str())!=Some(name){return Err(FreshError::Refused)}
    let path=parent.path.join(name);
    strict_local_path(&path).map_err(fail)?;
    let descriptor=owner_sddl(&CurrentUser::read().map_err(fail)?,true)?;
    let sa=SecurityAttributes{
        size:std::mem::size_of::<SecurityAttributes>() as u32,descriptor:descriptor.0,inherit:0
    };
    if unsafe{CreateDirectoryW(terminated(&path).as_ptr(),&sa)}==0{
        return match std::io::Error::last_os_error().raw_os_error(){
            Some(80|183)=>Err(FreshError::Pending), _=>Err(FreshError::Refused),
        }
    }
    // The no-delete pins and exact physical path/parent prevent a redirect.
    let child=protect_exact_child(parent,name).map_err(fail)?;
    if fs::read_dir(&child.path).map_err(fail)?.next().is_some(){return Err(FreshError::Refused)}
    Ok(child)
}
fn new_verified_file(dir:&PinnedLocalDir,name:&str,body:&[u8])->Result<FileId,FreshError>{
    recheck(dir)?;
    let path=dir.path.join(name);
    let descriptor=owner_sddl(&CurrentUser::read().map_err(fail)?,false)?;
    let sa=SecurityAttributes{
        size:std::mem::size_of::<SecurityAttributes>() as u32,descriptor:descriptor.0,inherit:0
    };
    const GENERIC_READ_WRITE:u32=0xc0000000;
    const CREATE_NEW:u32=1;
    const FILE_ATTRIBUTE_NORMAL:u32=0x80;
    let raw=unsafe{CreateFileW(terminated(&path).as_ptr(),GENERIC_READ_WRITE,FILE_SHARE_READ,&sa,CREATE_NEW,
       FILE_FLAG_OPEN_REPARSE_POINT|FILE_ATTRIBUTE_NORMAL,null_mut())};
    if raw.is_null()||raw as isize== -1{return Err(FreshError::Refused)}
    let mut f=unsafe{File::from_raw_handle(raw)};
    let info=file_info(&f).map_err(fail)?;
    if !info.safe()||info.links!=1||info.is_dir()||info.id().volume!=dir.identity.file.volume||
       !authenticated_owner(&f,&CurrentUser::read().map_err(fail)?,true)||
       !same_spelling(&strict_local_path(Path::new(&handle_path(&f,VOLUME_NAME_DOS).map_err(fail)?)).map_err(fail)?,&path){
        return Err(FreshError::Refused)
    }
    let id=info.id();
    f.write_all(body).and_then(|()|f.sync_all()).map_err(fail)?;
    drop(f);
    recheck(dir)?;
    Ok(id)
}
fn random_destination_name()->Result<String,FreshError>{
    let mut nonce=[0u8;16];
    if unsafe{BCryptGenRandom(null_mut(),nonce.as_mut_ptr(),16,2)}!=0{return Err(FreshError::Refused)}
    Ok(format!("Tesseract Workspace {}",nonce.iter().map(|b|format!("{b:02x}")).collect::<String>()))
}
fn protected_candidate()->Result<PinnedLocalDir,FreshError>{
    let app=known(&LOCAL_APP_DATA).map_err(fail)?;
    let profile=known(&PROFILE).map_err(fail)?;
    if !same_spelling(&app,&profile.join("AppData").join("Local")){return Err(FreshError::Refused)}
    let local=pin_local_dir(&app).map_err(fail)?;
    let candidate=pin_local_dir(&local.path.join(CONTROL)).map_err(fail)?;
    if candidate.physical_chain.iter().rev().nth(1)!=Some(&local.identity)||
       !authenticated_owner(candidate.leaf().map_err(fail)?,&CurrentUser::read().map_err(fail)?,false){
        return Err(FreshError::Refused)
    }
    Ok(candidate)
}
pub(crate) struct PinnedNativeProfile {
    home: PinnedLocalDir,
    webview: PinnedLocalDir,
    children: Vec<(&'static str,PinnedLocalDir)>,
}
impl PinnedNativeProfile {
    fn provision(control:&PinnedLocalDir)->Result<(),FreshError>{
        let home=new_private_dir(control,FRESH_HOME)?;
        let webview=new_private_dir(control,FRESH_WEBVIEW)?;
        if fs::read_dir(&webview.path).map_err(fail)?.next().is_some() {return Err(FreshError::Pending)}
        for (_,name) in PROFILE_CHILDREN{
            let child=new_private_dir(&home,name)?;
            if fs::read_dir(&child.path).map_err(fail)?.next().is_some(){return Err(FreshError::Pending)}
        }
        Ok(())
    }

    fn readback(control:&PinnedLocalDir,empty:bool)->Result<Self,FreshError>{
        let home=protect_exact_child(control,FRESH_HOME).map_err(fail)?;
        let webview=protect_exact_child(control,FRESH_WEBVIEW).map_err(fail)?;
        let mut children=Vec::new();
        for (key,name) in PROFILE_CHILDREN{
            children.push((key,protect_exact_child(&home,name).map_err(fail)?));
        }
        let profile=Self{home,webview,children};
        profile.revalidate()?;
        if empty{
            // On first activation before any process can start, only the exact
            // known empty subdirs can exist. Stale provider settings are not used.
            let mut seen=Vec::new();
            for entry in fs::read_dir(&profile.home.path).map_err(fail)? {
                let name=entry.map_err(fail)?.file_name();
                let matched=PROFILE_CHILDREN.iter().position(|(_,rel)|name==*rel)
                    .ok_or(FreshError::Pending)?;
                if seen.contains(&matched){return Err(FreshError::Pending)}
                seen.push(matched);
            }
            if seen.len()!=PROFILE_CHILDREN.len(){return Err(FreshError::Pending)}
            for dir in std::iter::once(&profile.webview).chain(profile.children.iter().map(|(_,p)|p)){
                if fs::read_dir(&dir.path).map_err(fail)?.next().is_some(){return Err(FreshError::Pending)}
            }
        }
        Ok(profile)
    }

    fn identities(&self)->Vec<u8>{
        std::iter::once(&self.home).chain(std::iter::once(&self.webview))
            .chain(self.children.iter().map(|(_,child)|child))
            .flat_map(|dir|dir.identity.file.index.to_le_bytes()).collect()
    }

    pub(crate) fn revalidate(&self)->Result<(),FreshError>{
        let user=CurrentUser::read().map_err(fail)?;
        for dir in std::iter::once(&self.home).chain(std::iter::once(&self.webview))
            .chain(self.children.iter().map(|(_,child)|child)){
            recheck(dir)?;
            if !authenticated_owner_acl(dir.leaf().map_err(fail)?,&user,Some(DIRECTORY_ACES)){
                return Err(FreshError::Refused)
            }
        }
        Ok(())
    }

    pub(crate) fn apply(&self,command:&mut std::process::Command){
        command.env("HOME",&self.home.path).env("USERPROFILE",&self.home.path);
        for (key,child) in &self.children {command.env(key,&child.path);}
    }
}
pub(crate) struct PreparedFresh {
    candidate:PinnedLocalDir,
    control:PinnedLocalDir,
    destination:PinnedLocalDir,
}
impl PreparedFresh {
    pub(crate) fn destination(&self)->&Path{&self.destination.path}
    pub(crate) fn revalidate(&self)->Result<(),FreshError>{
        recheck(&self.candidate)?;recheck(&self.control)?;recheck(&self.destination)?;
        must_be_absent(&self.candidate.path.join("workspace"))
    }
}
/// Called only from native first-run route after explicit destination selection.
/// Never repairs, replaces, or reuses partial control files. After any failure,
/// preserve the inert directories; explicit recovery must be a separate action.
/// This does not issue an active/stable record or start writers.
pub(crate) fn prepare_fresh(selected_parent:&Path)->Result<PreparedFresh,FreshError>{
    let candidate=protected_candidate()?;
    must_be_absent(&candidate.path.join("workspace"))?;
    let selected=verify_destination_parent(selected_parent,&[&candidate.path]).map_err(fail)?;
    if selected.identity.volume_guid!=candidate.identity.volume_guid
       || selected.path.as_os_str().encode_wide().count()>MAX_PATH_FIELDS{
        return Err(FreshError::Refused);
    }
    // Creation is exclusive: a concurrently provisioned or prior interrupted
    // generation cannot be mistaken for this attempt.
    let control=new_private_dir(&candidate,CONTROL_CHILD)?;
    new_verified_file(&control,PROVISION_PENDING,b"TESSERACT-FRESH-PENDING/1\n")?;
    must_be_absent(&candidate.path.join("workspace"))?;
    let destination=new_private_dir(&selected,&random_destination_name()?)?;
    new_verified_file(&destination,WORKSPACE_MARKER,b"")?;
    let prepared=PreparedFresh{candidate,control,destination};
    prepared.revalidate()?;
    // A bounded durable proposal only. No active record is written by this
    // producer; a qualified enrolled consumer must re-pin the exact record
    // and store independently proven writer registration before use.
    let encoded=prepared_record(&prepared)?;
    new_verified_file(&prepared.control,PREPARED_LOCATION,&encoded)?;
    prepare_enrollment(&prepared)?;
    PinnedNativeProfile::provision(&prepared.control)?;
    prepared.revalidate()?;
    Ok(prepared)
}

fn prepared_record(prepared:&PreparedFresh)->Result<Vec<u8>,FreshError>{
    let mut out=b"TESSERACT-FRESH-PREPARED/1\n".to_vec();
    let control=prepared.control.identity.file;
    let destination=prepared.destination.identity.file;
    if control==destination||control.volume!=destination.volume||control.index==0||destination.index==0{
        return Err(FreshError::Refused);
    }
    let root=prepared.destination.path.as_os_str().encode_wide().collect::<Vec<_>>();
    if root.is_empty()||root.len()>MAX_PATH_FIELDS||root.contains(&0){
        return Err(FreshError::Refused);
    }
    let volume=prepared.destination.identity.volume_guid.as_bytes();
    if volume.len()!=49{return Err(FreshError::Refused)}
    out.extend(control.volume.to_le_bytes());
    out.extend(control.index.to_le_bytes());
    out.extend(destination.index.to_le_bytes());
    out.push(volume.len() as u8);
    out.extend(volume);
    out.extend((root.len() as u32).to_le_bytes());
    for unit in root { out.extend(unit.to_le_bytes()); }
    Ok(out)
}

fn prepare_enrollment(stage:&PreparedFresh)->Result<(),FreshError>{
    stage.revalidate()?;
    let c=stage.control.identity.file;
    let gate=new_verified_file(&stage.candidate,GATE,MAGIC)?;
    let journal=new_verified_file(&stage.control,JOURNAL,JOURNAL_HEAD)?;
    let start=new_verified_file(&stage.control,START_LOCK,START_LOCK_HEAD)?;
    if gate.volume!=c.volume||journal.volume!=c.volume||start.volume!=c.volume
       || gate==journal||journal==start||gate==start||c==gate||c==journal||c==start{
        return Err(FreshError::Refused)
    }
    let descriptor=[ENROLL_HEAD,&c.volume.to_le_bytes(),&c.index.to_le_bytes(),
        &gate.index.to_le_bytes(),&journal.index.to_le_bytes()].concat();
    new_verified_file(&stage.control,ENROLL,&descriptor)?;
    let descriptor=[START_ENROLL_HEAD,&c.volume.to_le_bytes(),&c.index.to_le_bytes(),
        &gate.index.to_le_bytes(),&journal.index.to_le_bytes(),&start.index.to_le_bytes()].concat();
    new_verified_file(&stage.control,START_ENROLL,&descriptor)?;
    Ok(())
}

// Open exact content with authenticated no-write/delete sharing; retain the
// file capability for every record used to resolve a startup location.
fn record_file(dir:&PinnedLocalDir,name:&str,limit:usize)->Result<(Vec<u8>,File),FreshError>{

    use std::os::windows::fs::OpenOptionsExt;
    recheck(dir)?;
    let path=dir.path.join(name);
    let mut file=fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ)
       .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(&path).map_err(fail)?;
    let info=file_info(&file).map_err(fail)?;
    if !info.safe()||info.is_dir()||info.links!=1||info.bytes()>limit as u64||
       info.id().volume!=dir.identity.file.volume||
       !authenticated_owner(&file,&CurrentUser::read().map_err(fail)?,true)||
       !same_spelling(&strict_local_path(Path::new(&handle_path(&file,VOLUME_NAME_DOS).map_err(fail)?)).map_err(fail)?,&path){
        return Err(FreshError::Refused)
    }
    let mut content=Vec::new();
    (&mut file).take(limit as u64+1).read_to_end(&mut content).map_err(fail)?;
    if content.len()>limit{return Err(FreshError::Refused)}
    recheck(dir)?;
    Ok((content,file))
}
fn optional_absent(dir:&PinnedLocalDir,name:&str)->Result<bool,FreshError>{
    recheck(dir)?;
    match fs::symlink_metadata(dir.path.join(name)){
       Ok(_)=>Ok(false),Err(e) if e.kind()==std::io::ErrorKind::NotFound=>Ok(true),Err(e)=>Err(fail(e))
    }
}
struct VerifiedEnrollment {
    identities: [u8;WRITER_IDENTITIES],
    pins:Vec<File>,
}
fn verify_enrollment(stage:&PreparedFresh,gate:&crate::workspace_gate::WorkspaceGate,empty:bool)
   ->Result<VerifiedEnrollment,FreshError>{
    use std::os::windows::fs::OpenOptionsExt;
    stage.revalidate()?;
    let c=stage.control.identity.file;
    let g=gate.0.gate_id;
    // A writable journal is allowed to append after initial publication.
    // Keep its name/file identity pinned but do not deny subsequent writers.
    let mut journal=fs::OpenOptions::new().read(true)
        .share_mode(FILE_SHARE_READ|crate::workspace_gate::FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(stage.control.path.join(JOURNAL)).map_err(fail)?;
    let ji=file_info(&journal).map_err(fail)?;
    let j=ji.id();
    if !ji.safe()||ji.is_dir()||ji.links!=1||j.volume!=c.volume
        ||!authenticated_owner(&journal,&CurrentUser::read().map_err(fail)?,true)
        ||!same_spelling(&strict_local_path(Path::new(&handle_path(&journal,VOLUME_NAME_DOS).map_err(fail)?)).map_err(fail)?,&stage.control.path.join(JOURNAL)){
        return Err(FreshError::Refused);
    }
    let mut header=[0;JOURNAL_HEAD.len()];
    journal.read_exact(&mut header).map_err(fail)?;
    if header!=*JOURNAL_HEAD||(empty&&ji.bytes()!=JOURNAL_HEAD.len() as u64){return Err(FreshError::Pending)}
    let mut start=fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(stage.control.path.join(START_LOCK)).map_err(fail)?;
    let si=file_info(&start).map_err(fail)?;
    let k=si.id();
    if !si.safe()||si.is_dir()||si.links!=1||k.volume!=c.volume ||
        !authenticated_owner(&start,&CurrentUser::read().map_err(fail)?,true)||
        !same_spelling(&strict_local_path(Path::new(&handle_path(&start,VOLUME_NAME_DOS).map_err(fail)?)).map_err(fail)?,&stage.control.path.join(START_LOCK)){
        return Err(FreshError::Refused)
    }
    if empty{start.try_lock().map_err(fail)?}else{start.try_lock_shared().map_err(fail)?}
    let mut start_head=[0;START_LOCK_HEAD.len()];
    start.read_exact(&mut start_head).map_err(fail)?;
    if start_head!=*START_LOCK_HEAD||start.read(&mut [0]).map_err(fail)?!=0{
        return Err(FreshError::Refused)
    }
    let (writer,enroll)=record_file(&stage.control,ENROLL,128)?;
    let (admission,start_enroll)=record_file(&stage.control,START_ENROLL,128)?;
    let expected=[ENROLL_HEAD,&c.volume.to_le_bytes(),&c.index.to_le_bytes(),
        &g.index.to_le_bytes(),&j.index.to_le_bytes()].concat();
    let expected_start=[START_ENROLL_HEAD,&c.volume.to_le_bytes(),&c.index.to_le_bytes(),
        &g.index.to_le_bytes(),&j.index.to_le_bytes(),&k.index.to_le_bytes()].concat();
    let e=file_info(&enroll).map_err(fail)?.id();
    let a=file_info(&start_enroll).map_err(fail)?.id();
    let ids=[c,g,j,k,e,a];
    if writer!=expected||admission!=expected_start||ids.iter().enumerate().any(|(i,id)|
        id.volume!=c.volume||ids[..i].contains(id)) {return Err(FreshError::Refused)}
    let identities=[g,j,k,e,a].iter().flat_map(|id|id.index.to_le_bytes()).collect::<Vec<_>>()
        .try_into().map_err(fail)?;
    let mut pins=vec![journal,enroll,start_enroll];
    if empty {
        // Carry the exclusive start lock through commit, together with
        // the exclusive writer lease acquired immediately after it.
        pins.push(start);
    }else{
        let (_,pin)=record_file_shared_admission(&stage.control,k)?;
        pins.push(pin);
    }
    stage.revalidate()?;
    Ok(VerifiedEnrollment{identities,pins})
}
fn record_file_shared_admission(control:&PinnedLocalDir,expected:FileId)->Result<(FileId,File),FreshError>{
    // Caller holds a shared lock on the validated same immutable bytes.
    let (_,pin)=record_file(control,START_LOCK,START_LOCK_HEAD.len())?;
    let id=file_info(&pin).map_err(fail)?.id();
    if id!=expected{return Err(FreshError::Refused)}
    Ok((id,pin))
}
fn root_from_record(data:&[u8])->Result<PathBuf,FreshError>{
    let b=data.strip_prefix(b"TESSERACT-FRESH-PREPARED/1\n").ok_or(FreshError::Refused)?;
    // control volume (4), control/destination index (8 each), 49-byte GUID, path count
    if b.len()<74||b[20]!=49{return Err(FreshError::Refused)}
    let n=u32::from_le_bytes(b[70..74].try_into().map_err(fail)?) as usize;
    if n==0||n>MAX_PATH_FIELDS||b.len()!=74+2*n{return Err(FreshError::Refused)}
    let words=b[74..].chunks_exact(2).map(|c|u16::from_le_bytes([c[0],c[1]])).collect::<Vec<_>>();
    if words.contains(&0){return Err(FreshError::Refused)}
    // A strict re-encode comparison binds all numeric identity fields,
    // normalized path and volume bytes to independently pinned handles.
    strict_local_path(Path::new(&OsString::from_wide(&words))).map_err(fail)
}
impl PreparedFresh{
    /// One-shot positive stage activation for fresh *only*. The source does
    /// not exist; both intentionally enrolled admission and journal must
    /// still be complete and empty. Existing-release legacy refuses.
    pub(crate) fn activate_fresh(self)->Result<ActiveFresh,FreshError>{
        use crate::workspace_gate::{WorkspaceGate,GateMode};
        self.revalidate()?;
        let gate=WorkspaceGate::bind_verified_control(&self.candidate.path,self.candidate.leaf().map_err(fail)?)
           .map_err(fail)?;
        // Win32 lock order is admission first, workspace second. The
        // complete empty journal and immutable descriptors stay pinned.
        let enrollment=verify_enrollment(&self,&gate,true)?;
        let exclusive=gate.try_acquire(GateMode::Exclusive).map_err(fail)?;
        self.revalidate()?;
        let journal_info=file_info(&enrollment.pins[0]).map_err(fail)?;
        if journal_info.bytes()!=JOURNAL_HEAD.len() as u64{return Err(FreshError::Pending)}
        let content=prepared_record(&self)?;
        let (saved,_saved)=record_file(&self.control,PREPARED_LOCATION,8300)?;
        if saved!=content||!optional_absent(&self.control,ACTIVE_SEAL)?||!optional_absent(&self.control,ACTIVE_COMMIT)?{
            return Err(FreshError::Pending)
        }
        let profiles=PinnedNativeProfile::readback(&self.control,true)?;
        let sealed=[ACTIVE_HEAD,&enrollment.identities,&profiles.identities(),&content].concat();
        let seal_id=new_verified_file(&self.control,ACTIVE_SEAL,&sealed)?;
        let (sealed_readback,_sealed_pin)=record_file(&self.control,ACTIVE_SEAL,8400)?;
        if sealed_readback!=sealed||file_info(&_sealed_pin).map_err(fail)?.id()!=seal_id{
            return Err(FreshError::Refused)
        }
        self.revalidate()?;
        let commit=[ACTIVE_COMMIT_HEAD,&seal_id.index.to_le_bytes()].concat();
        new_verified_file(&self.control,ACTIVE_COMMIT,&commit)?;
        // Reopen takes a fresh admission read capability after we release
        // ours. It independently validates the same identities again.
        drop(exclusive);
        drop(enrollment);
        let active=open_active()?;
        if active.destination.identity!=self.destination.identity{
            return Err(FreshError::Refused)
        }
        Ok(active)
    }
}

pub(crate) struct ActiveFresh{
    candidate:PinnedLocalDir,
    control:PinnedLocalDir,
    destination:PinnedLocalDir,
    _pins:Vec<File>,
    profiles:PinnedNativeProfile,
}
impl ActiveFresh{
    pub(crate) fn workspace(&self)->&Path{&self.destination.path}
    pub(crate) fn home_path(&self)->&Path{&self.profiles.home.path}
    pub(crate) fn webview_path(&self)->&Path{&self.profiles.webview.path}
    #[cfg(feature="workspace-native-fresh")]
    pub(crate) fn into_profiles(self)->PinnedNativeProfile{self.profiles}
    pub(crate) fn matches_workspace(&self,path:&Path)->Result<bool,FreshError>{
        let readback=pin_local_dir(path).map_err(fail)?;
        Ok(same_spelling(&readback.path,&self.destination.path)&&
           readback.identity==self.destination.identity&&readback.physical_chain==self.destination.physical_chain)
    }
    pub(crate) fn into_protected(self)->ProtectedControl{
        // Carry the immutable active-state pins when binding the writer;
        // the outer launcher also retains them through launch and shutdown.
        ProtectedControl{candidate:self.candidate,control:self.control,
            workspace:Some(self.destination),_fresh_state_pins:self._pins}
    }
    /// Retirement only after the integrated supervisor supplies an affine
    /// independently held quiescence callback. The future GUI can't call this
    /// with a bare boolean/path; its concrete capability is still not wired.
    pub(crate) fn retire_under<F>(self,proof:F)->Result<(),FreshError>
      where F: FreshRetirementAuthority
    {
       self.revalidate_proof(&proof)?;
       let data=b"TESSERACT-FRESH-RETIRED/1\n";
       new_verified_file(&self.control,RETIRED_SEAL,data)?;
       self.revalidate_proof(&proof)?;
       new_verified_file(&self.control,RETIRED_COMMIT,data)?;
       Ok(())
    }
    fn revalidate_proof<F: FreshRetirementAuthority>(&self,proof:&F)->Result<(),FreshError>{
       recheck(&self.candidate)?;recheck(&self.control)?;recheck(&self.destination)?;
       if proof.holds_exact_retirement(self){Ok(())}else{Err(FreshError::Pending)}
    }
}
/// SAFETY: implementing requires actual held *same* installed native exclusive
/// startup+workspace gates, independently clean writer/descendant proof, and
/// exact control, destination and identity binding retained for every call.
/// Deliberately no blanket implementation for Fns/booleans/PIDs.
pub(crate) unsafe trait FreshRetirementAuthority{
    fn holds_exact_retirement(&self,active:&ActiveFresh)->bool;
}

pub(crate) fn inspect_mode()->Result<FreshMode,FreshError>{
    let local=known(&LOCAL_APP_DATA).map_err(fail)?;
    let candidate_path=local.join(CONTROL);
    match fs::symlink_metadata(&candidate_path) {
        Err(e) if e.kind()==std::io::ErrorKind::NotFound=>return Ok(FreshMode::Fresh),
        Ok(_)=>{},
        Err(e)=>return Err(fail(e)),
    }
    let candidate=protected_candidate()?;
    let legacy= !optional_absent(&candidate,"workspace")?;
    let protected= !optional_absent(&candidate,CONTROL_CHILD)?;
    // Treat both-present as protected/conflicting; never fall back to old.
    Ok(classify_mode(legacy,protected))
}
fn classify_mode(legacy:bool,protected:bool)->FreshMode{
    match (legacy,protected) {
        (_,true)=>FreshMode::Protected,
        (true,false)=>FreshMode::Legacy,
        (false,false)=>FreshMode::Fresh,
    }
}
fn open_seal<'a>(prepared:&[u8],seal:&'a [u8],commit:&[u8],sid:FileId)->Result<&'a [u8],FreshError>{
    if commit!=[ACTIVE_COMMIT_HEAD,&sid.index.to_le_bytes()].concat(){return Err(FreshError::Pending)}
    let payload=seal.strip_prefix(ACTIVE_HEAD).ok_or(FreshError::Pending)?;
    let ids=payload.get(..ENROLLMENT_IDENTITIES).ok_or(FreshError::Pending)?;
    if payload.get(ENROLLMENT_IDENTITIES..)!=Some(prepared){return Err(FreshError::Pending)}
    Ok(ids)
}
pub(crate) fn open_active()->Result<ActiveFresh,FreshError>{
    let candidate=protected_candidate()?;
    must_be_absent(&candidate.path.join("workspace"))?;
    let control=protect_exact_child(&candidate,CONTROL_CHILD).map_err(fail)?;
    let retired_seal=optional_absent(&control,RETIRED_SEAL)?;
    let retired_commit=optional_absent(&control,RETIRED_COMMIT)?;
    if !retired_seal||!retired_commit{
       if retired_seal||retired_commit{return Err(FreshError::Pending)}
       let (a,_)=record_file(&control,RETIRED_SEAL,128)?;
       let (b,_)=record_file(&control,RETIRED_COMMIT,128)?;
       if a!=b"TESSERACT-FRESH-RETIRED/1\n"||b!=a{return Err(FreshError::Pending)}
       return Err(FreshError::Retired);
    }
    let (prepared,_prepared)=record_file(&control,PREPARED_LOCATION,8300)?;
    let (seal,_seal)=record_file(&control,ACTIVE_SEAL,8400)?;
    let (commit,_commit)=record_file(&control,ACTIVE_COMMIT,128)?;
    let sid=file_info(&_seal).map_err(fail)?.id();
    let ids=open_seal(&prepared,&seal,&commit,sid)?;
    let chosen=root_from_record(&prepared)?;
    let leaf=chosen.file_name().and_then(|x|x.to_str()).ok_or(FreshError::Refused)?;
    let suffix=leaf.strip_prefix("Tesseract Workspace ").ok_or(FreshError::Refused)?;
    if suffix.len()!=32||!suffix.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)){
        return Err(FreshError::Refused)
    }
    let parent=verify_destination_parent(chosen.parent().ok_or(FreshError::Refused)?,&[&candidate.path]).map_err(fail)?;
    let destination=protect_exact_child(&parent,leaf).map_err(fail)?;
    let staged=PreparedFresh{candidate,control,destination};
    if prepared_record(&staged)?!=prepared{return Err(FreshError::Refused)}
    let (marker,_marker)=record_file(&staged.destination,WORKSPACE_MARKER,0)?;
    if !marker.is_empty(){return Err(FreshError::Refused)}
    staged.revalidate()?;
    let gate=crate::workspace_gate::WorkspaceGate::bind_verified_control(
        &staged.candidate.path,staged.candidate.leaf().map_err(fail)?).map_err(fail)?;
    let enrollment=verify_enrollment(&staged,&gate,false)?;
    let profiles=PinnedNativeProfile::readback(&staged.control,false)?;
    if ids!=[enrollment.identities.as_slice(),&profiles.identities()].concat(){return Err(FreshError::Refused)}
    let mut pins=vec![_prepared,_seal,_commit,_marker];
    pins.extend(enrollment.pins);
    // Keep the real gate's no-delete pin for the whole ActiveFresh lifetime.
    let gate_pin=gate.0._gate_pin.try_clone().map_err(fail)?;
    pins.push(gate_pin);
    Ok(ActiveFresh{candidate:staged.candidate,control:staged.control,destination:staged.destination,_pins:pins,profiles})
}

#[cfg(test)]
mod genesis_transition_tests {
    use super::*;

    #[test]
    fn first_run_legacy_and_interrupted_fresh_have_distinct_routes() {
        assert_eq!(classify_mode(false,false),FreshMode::Fresh);
        assert_eq!(classify_mode(true,false),FreshMode::Legacy);
        assert_eq!(classify_mode(false,true),FreshMode::Protected);
        assert_eq!(classify_mode(true,true),FreshMode::Protected);
    }

    #[test]
    fn exact_current_seal_prepared_bytes_and_expected_id_are_required_on_restart() {
        let prepared=b"some-pinned-destination-name-and-filesystem-id";
        let ids=[7u8;ENROLLMENT_IDENTITIES];
        let sid=FileId{volume:8,index:123};
        let seal=[ACTIVE_HEAD,&ids,prepared].concat();
        let commit=[ACTIVE_COMMIT_HEAD,&sid.index.to_le_bytes()].concat();
        assert_eq!(open_seal(prepared,&seal,&commit,sid).unwrap(),ids);
        assert!(open_seal(b"other prepared",&seal,&commit,sid).is_err());
        assert!(open_seal(prepared,&seal,b"",sid).is_err());
        assert!(open_seal(prepared,&seal,&commit,FileId{index:124,..sid}).is_err());
        assert!(open_seal(prepared,&seal[..seal.len()-1],&commit,sid).is_err());
    }
}
