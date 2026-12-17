//! Unlinked Windows location verifier. Read-only: it provisions nothing,
//! changes no ACL, and exposes no public IPC or executable entry.
#![cfg(windows)]
use super::{authenticated_owner, authenticated_owner_acl, bind_directory, file_info,
    same_spelling, CurrentUser, FileId, GateError, CONTROL};
use std::{ffi::{c_void, OsString}, fs::File, os::windows::{ffi::{OsStrExt, OsStringExt},
    io::AsRawHandle}, path::{Path, PathBuf}, ptr::null_mut};

const CONTROL_CHILD: &str = ".workspace-location-v1";
const VOLUME_NAME_DOS: u32 = 0;
const VOLUME_NAME_GUID: u32 = 1;
const NATIVE_MAX: usize = 4096;
const DRIVE_FIXED: u32 = 3;
const DIRECTORY_ACES: u8 = 0x03; // OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE

#[repr(C)]
struct Guid { a: u32, b: u16, c: u16, d: [u8; 8] }
const LOCAL_APP_DATA: Guid = Guid {a:0xf1b32785,b:0x6fba,c:0x4fcf,d:[0x9d,0x55,0x7b,0x8e,0x7f,0x15,0x70,0x91]};
const PROFILE: Guid = Guid {a:0x5e6c858f,b:0x0e22,c:0x4760,d:[0x9a,0xfe,0xea,0x33,0x17,0xb6,0x71,0x73]};
const WINDOWS: Guid = Guid {a:0xf38bf404,b:0x1d43,c:0x42f2,d:[0x93,0x05,0x67,0xde,0x0b,0x28,0xfc,0x23]};
const PROGRAM_DATA: Guid = Guid {a:0x62ab5d82,b:0xfdc1,c:0x4dc3,d:[0xa9,0xdd,0x07,0x0d,0x1d,0x49,0x5d,0x97]};
const PROGRAM_FILES: Guid = Guid {a:0x905e63b6,b:0xc1bf,c:0x494e,d:[0xb2,0x9c,0x65,0xb7,0x32,0xd3,0xd2,0x1a]};
const PROGRAM_FILES_X86: Guid = Guid {a:0x7c5a40ef,b:0xa0fb,c:0x4bfc,d:[0x87,0x4a,0xc0,0xf2,0xe0,0xb9,0xfa,0x8e]};

#[link(name="shell32")]
extern "system" {
    fn SHGetKnownFolderPath(folder: *const Guid, flags: u32, user: *mut c_void, out: *mut *mut u16) -> i32;
}
#[link(name="ole32")]
extern "system" { fn CoTaskMemFree(p: *mut c_void); }
#[link(name="kernel32")]
extern "system" {
    fn GetDriveTypeW(root: *const u16) -> u32;
    fn QueryDosDeviceW(name: *const u16, target: *mut u16, size: u32) -> u32;
    fn GetVolumeNameForVolumeMountPointW(root: *const u16, volume: *mut u16, size: u32) -> i32;
    fn GetFinalPathNameByHandleW(h: *mut c_void, path: *mut u16, size: u32, flags: u32) -> u32;
    fn GetVolumeInformationByHandleW(h: *mut c_void, name: *mut u16, name_size: u32,
        serial: *mut u32, max_component: *mut u32, flags: *mut u32, filesystem: *mut u16, size: u32) -> i32;
}
fn refuse() -> GateError { GateError::UnsafeControl }
fn terminated(s: &Path) -> Vec<u16> { s.as_os_str().encode_wide().chain(Some(0)).collect() }
fn zbuf(buf: &[u16]) -> Result<String,GateError> {
    let end = buf.iter().position(|&c| c==0).ok_or_else(refuse)?;
    if end == 0 { return Err(refuse()); }
    String::from_utf16(&buf[..end]).map_err(|_| refuse())
}
struct ShellAlloc(*mut u16);
impl Drop for ShellAlloc {
    fn drop(&mut self) { if !self.0.is_null() { unsafe { CoTaskMemFree(self.0.cast()) }; } }
}
fn known(folder: &Guid) -> Result<PathBuf,GateError> {
    let mut out = ShellAlloc(null_mut());
    // No create flag; NULL token is the current user, never environment text.
    if unsafe { SHGetKnownFolderPath(folder, 0, null_mut(), &mut out.0) } != 0 || out.0.is_null() {
        return Err(refuse());
    }
    let mut buf = Vec::new();
    for offset in 0..NATIVE_MAX {
        // COM documents a valid nul-terminated result; do not build a slice
        // past its terminator and free the returned memory even on failure.
        let unit = unsafe { *out.0.add(offset) };
        if unit == 0 { return strict_local_path(Path::new(&OsString::from_wide(&buf))); }
        buf.push(unit);
    }
    Err(refuse())
}
fn reserved_name(part: &str) -> bool {
    let stem=part.split('.').next().unwrap_or("").trim_end_matches(' ').to_ascii_uppercase();
    if matches!(stem.as_str(), "CON"|"PRN"|"AUX"|"NUL"|"CONIN$"|"CONOUT$") {return true;}
    for prefix in ["COM","LPT"] {
        if stem.strip_prefix(prefix).is_some_and(|s| matches!(s,"1"|"2"|"3"|"4"|"5"|"6"|"7"|"8"|"9"|"¹"|"²"|"³")){
            return true;
        }
    }
    false
}
pub(super) fn strict_local_path(p: &Path) -> Result<PathBuf,GateError> {
    let s = p.to_str().ok_or_else(refuse)?;
    // DOS-only, not UNC/device/GUID/relative or a path trick. The private
    // normalized DOS API spelling may place the standard extended prefix.
    let s = s.strip_prefix(r"\\?\").unwrap_or(s);
    let b = s.as_bytes();
    if b.len()<3 || s.encode_utf16().count()>=NATIVE_MAX || !b[0].is_ascii_alphabetic() || b[1]!=b':' || b[2]!=b'\\' {
        return Err(refuse());
    }
    let rest = &s[3..];
    if rest.chars().any(|c| c.is_control() || matches!(c, ':'|'/'|'"'|'<'|'>'|'|'|'?'|'*')) ||
        (!rest.is_empty() && rest.split('\\').any(|p|p.is_empty()||p=="."||p==".."||p.ends_with('.')||p.ends_with(' ')||reserved_name(p))){
        return Err(refuse());
    }
    Ok(PathBuf::from(s))
}
pub(super) fn direct_harddisk_mapping(s: &str) -> bool {
    let s = s.to_ascii_lowercase();
    s.strip_prefix(r"\device\harddiskvolume")
        .is_some_and(|x| !x.is_empty() && x.len()<=10 && x.bytes().all(|c|c.is_ascii_digit()))
}
fn guid_prefix(s: &str) -> Result<&str,GateError> {
    let b = s.as_bytes();
    if b.len()<49 || !b[..11].eq_ignore_ascii_case(br"\\?\Volume{") || b[47]!=b'}' || b[48]!=b'\\' {
        return Err(refuse());
    }
    for (i,c) in b[11..47].iter().enumerate() {
        if if [8,13,18,23].contains(&i) {*c!=b'-'} else {!c.is_ascii_hexdigit()} {return Err(refuse());}
    }
    Ok(&s[..49])
}
fn direct_volume(dos_path: &Path) -> Result<String,GateError> {
    let spelling=dos_path.to_str().ok_or_else(refuse)?;
    let root=terminated(Path::new(&spelling[..3]));
    let letter=terminated(Path::new(&spelling[..2]));
    if unsafe { GetDriveTypeW(root.as_ptr()) } != DRIVE_FIXED {return Err(refuse());}
    let mut target = [0u16; NATIVE_MAX];
    let n=unsafe { QueryDosDeviceW(letter.as_ptr(), target.as_mut_ptr(), target.len() as u32) } as usize;
    if n<2 || n>target.len() || !direct_harddisk_mapping(&zbuf(&target[..n])?) {
        return Err(refuse());
    }
    let mut guid=[0u16;64];
    if unsafe { GetVolumeNameForVolumeMountPointW(root.as_ptr(),guid.as_mut_ptr(),guid.len() as u32) }==0 {
        return Err(refuse());
    }
    let guid=zbuf(&guid)?;
    if guid_prefix(&guid)?.len()!=guid.len() {return Err(refuse());}
    Ok(guid)
}
fn handle_path(f: &File, kind: u32) -> Result<String,GateError> {
    let mut data = [0u16; NATIVE_MAX];
    let count=unsafe { GetFinalPathNameByHandleW(f.as_raw_handle(),data.as_mut_ptr(),data.len() as u32,kind) } as usize;
    if count==0 || count>=data.len() { return Err(refuse()); }
    String::from_utf16(&data[..count]).map_err(|_| refuse())
}
fn require_ntfs(f: &File) -> Result<(),GateError> {
    let mut fs=[0u16;32];
    let ok=unsafe {GetVolumeInformationByHandleW(f.as_raw_handle(),null_mut(),0,null_mut(),null_mut(),
                                         null_mut(),fs.as_mut_ptr(),fs.len() as u32)};
    if ok==0 || !zbuf(&fs)?.eq_ignore_ascii_case("NTFS") {return Err(refuse());}
    Ok(())
}
fn prefix(a: &Path, b: &Path) -> bool {
    let mut bs=b.components();
    a.components().all(|ac| bs.next().is_some_and(|bc|same_spelling(Path::new(ac.as_os_str()),Path::new(bc.as_os_str()))))
}
pub(super) fn path_overlap(a: &Path,b: &Path) -> bool { prefix(a,b) || prefix(b,a) }

#[derive(Clone,Eq,PartialEq)]
pub(super) struct PhysicalIdentity { volume_guid:String, file:FileId }
#[cfg(test)]
pub(super) fn synthetic_identity(volume:&str, index:u64)->PhysicalIdentity{
    PhysicalIdentity{volume_guid:volume.to_owned(),file:FileId{volume:1,index}}
}
/// Compare each exact active or excluded leaf with the other physical chain;
/// two direct DOS letters can refer to one mounted volume.
pub(super) fn physical_overlap(a:&[PhysicalIdentity],b:&[PhysicalIdentity])->bool{
    match (a.last(),b.last()) {
        (Some(a_leaf),Some(b_leaf))=>a.contains(b_leaf)||b.contains(a_leaf),
        _=>true,
    }
}
pub(super) struct PinnedLocalDir {
    path: PathBuf, identity: PhysicalIdentity, physical_chain: Vec<PhysicalIdentity>, _chain: Vec<File>,
}
impl PinnedLocalDir {
    fn leaf(&self) -> Result<&File, GateError> { self._chain.last().ok_or_else(refuse) }
}
pub(super) fn pin_local_dir(path: &Path) -> Result<PinnedLocalDir,GateError> {
    let path=strict_local_path(path)?;
    let volume_guid=direct_volume(&path)?;
    let mut chain=Vec::new();
    for ancestor in path.ancestors().filter(|x|x.is_absolute()).collect::<Vec<_>>().into_iter().rev() {
        let f=bind_directory(ancestor,true)?;
        if !same_spelling(&strict_local_path(Path::new(&handle_path(&f,VOLUME_NAME_DOS)?))?,ancestor) ||
           !guid_prefix(&handle_path(&f,VOLUME_NAME_GUID)?)?.eq_ignore_ascii_case(&volume_guid) {
            return Err(refuse());
        }
        chain.push(f);
    }
    let leaf=chain.last().ok_or_else(refuse)?;
    require_ntfs(leaf)?;
    // Check the mapping again before any future caller uses this capability.
    if !volume_guid.eq_ignore_ascii_case(&direct_volume(&path)?) {return Err(refuse());}
    let physical_chain = chain.iter().map(|entry| file_info(entry).map(|info|PhysicalIdentity{
        volume_guid:volume_guid.to_ascii_lowercase(),file:info.id()
    })).collect::<Result<Vec<_>,_>>()?;
    let identity=physical_chain.last().ok_or_else(refuse)?.clone();
    Ok(PinnedLocalDir {path,identity,physical_chain,_chain:chain})
}
pub(super) fn protect_exact_child(parent:&PinnedLocalDir,name:&str) -> Result<PinnedLocalDir,GateError> {
    let named=Path::new(name);
    if name.is_empty() || named.file_name().and_then(|s|s.to_str())!=Some(name) {return Err(refuse());}
    let current=pin_local_dir(&parent.path)?;
    if current.identity!=parent.identity {return Err(refuse());}
    let child=pin_local_dir(&parent.path.join(name))?;
    if child.identity.volume_guid!=parent.identity.volume_guid ||
        child.physical_chain.iter().rev().nth(1)!=Some(&parent.identity) ||
        !authenticated_owner_acl(child.leaf()?,&CurrentUser::read()?,Some(DIRECTORY_ACES)) {
        return Err(refuse());
    }
    Ok(child)
}

pub(super) struct ProtectedControl {
    candidate:PinnedLocalDir, control:PinnedLocalDir, workspace:Option<PinnedLocalDir>,
    #[cfg(any(feature="workspace-native-fresh",feature="workspace-native-fresh-shell"))]
    _fresh_state_pins:Vec<File>,
}
#[cfg(any(feature="workspace-native-fresh",feature="workspace-native-fresh-shell"))]
#[path = "fresh_genesis_windows.rs"]
pub(crate) mod fresh_genesis;
impl ProtectedControl {
    pub(super) fn protected_handle(&self)->Result<&File,GateError>{self.control.leaf()}
    pub(super) fn candidate_handle(&self)->Result<&File,GateError>{self.candidate.leaf()}

    /// Derive the currently supported original path by the Shell, never from
    /// USERPROFILE or a possibly overridden child LOCALAPPDATA.
    pub(super) fn bind_existing_launcher(workspace: &Path) -> Result<Self,GateError> {
        let local = pin_local_dir(&known(&LOCAL_APP_DATA)?)?;
        let candidate = pin_local_dir(&local.path.join(CONTROL))?;
        let mut retained = verify_fixed_control(&candidate.path, candidate.leaf()?)?;
        let expected = pin_local_dir(&retained.candidate.path.join("workspace"))?;
        let passed = pin_local_dir(workspace)?;
        if !same_spelling(&expected.path,&passed.path) ||
            expected.identity!=passed.identity ||
            expected.physical_chain.iter().rev().nth(1)!=Some(&retained.candidate.identity) {
            return Err(refuse());
        }
        retained.workspace=Some(expected);
        Ok(retained)
    }

    fn is_fresh_scope(&self)->bool{
        #[cfg(any(feature="workspace-native-fresh",feature="workspace-native-fresh-shell"))]
        { return !self._fresh_state_pins.is_empty() }
        #[cfg(not(any(feature="workspace-native-fresh",feature="workspace-native-fresh-shell")))]
        { false }
    }
    pub(super) fn enrolled_workspace_path(&self)->Result<&Path,GateError>{
        self.revalidate_enrolled_workspace()?;
        Ok(&self.workspace.as_ref().ok_or_else(refuse)?.path)
    }

    pub(super) fn revalidate_enrolled_workspace(&self)->Result<(), GateError>{
        let held=self.workspace.as_ref().ok_or_else(refuse)?;
        let current=pin_local_dir(&held.path)?;
        if current.identity!=held.identity || current.physical_chain!=held.physical_chain ||
           !same_spelling(&current.path,&held.path) ||
           // Original workspace checked its direct parent during construction.
           // Fresh path has its own retained authenticated full chain.
           (!self.is_fresh_scope() && current.physical_chain.iter().rev().nth(1)!=Some(&self.candidate.identity)) {
            return Err(refuse());
        }
        Ok(())
    }
}
/// Never adopt a supplied path merely because its last component matches.
pub(super) fn verify_fixed_control(expected_candidate:&Path,already_held:&File)->Result<ProtectedControl,GateError>{
    let expected=strict_local_path(expected_candidate)?;
    let local=pin_local_dir(&known(&LOCAL_APP_DATA)?)?;
    let inside_profile=known(&PROFILE)?.join("AppData").join("Local");
    if !same_spelling(&local.path,&inside_profile) || !same_spelling(&expected,&local.path.join(CONTROL)){
        return Err(refuse());
    }
    let candidate=pin_local_dir(&expected)?;
    let held=file_info(already_held)?;
    if !held.safe() || !held.is_dir() || held.id()!=candidate.identity.file ||
       candidate.physical_chain.iter().rev().nth(1)!=Some(&local.identity) ||
       !guid_prefix(&handle_path(already_held,VOLUME_NAME_GUID)?)?.eq_ignore_ascii_case(&candidate.identity.volume_guid) ||
       !same_spelling(&strict_local_path(Path::new(&handle_path(already_held,VOLUME_NAME_DOS)?))?,&expected) ||
       !authenticated_owner(candidate.leaf()?,&CurrentUser::read()?,false) {
        return Err(refuse());
    }
    let control=protect_exact_child(&candidate,CONTROL_CHILD)?;
    Ok(ProtectedControl{candidate,control,workspace:None,
        #[cfg(any(feature="workspace-native-fresh",feature="workspace-native-fresh-shell"))]
        _fresh_state_pins:Vec::new()})
}
/// Candidate-selection scope only. A provisioning caller still must create a
/// fresh protected child exclusively on this volume, then pin that exact child.
/// This accepts no ACL-inherited/unowned child as part of the workspace.
pub(super) fn verify_destination_parent(selected:&Path,blocked_managed:&[&Path])->Result<PinnedLocalDir,GateError>{
    if blocked_managed.is_empty(){return Err(refuse());}
    let item=pin_local_dir(selected)?;
    let home=pin_local_dir(&known(&PROFILE)?)?;
    if item.path.parent().is_none() || item.identity==home.identity || same_spelling(&item.path,&home.path) ||
       !authenticated_owner(item.leaf()?,&CurrentUser::read()?,false) {
        return Err(refuse());
    }
    for system in [&WINDOWS,&PROGRAM_DATA,&PROGRAM_FILES,&PROGRAM_FILES_X86] {
        let blocked=pin_local_dir(&known(system)?)?;
        if path_overlap(&item.path,&blocked.path) || physical_overlap(&item.physical_chain,&blocked.physical_chain){
            return Err(refuse());
        }
    }
    for blocked in blocked_managed {
        let blocked=pin_local_dir(blocked)?;
        if path_overlap(&item.path,&blocked.path) || physical_overlap(&item.physical_chain,&blocked.physical_chain){
            return Err(refuse());
        }
    }
    Ok(item)
}

/// Exact journal files under the already verified protected child.
#[derive(Clone, Copy)]
pub(super) enum WriterFile {
    Enrollment, JournalPin, JournalWrite, AdmissionEnrollment, AdmissionLock,
}

impl ProtectedControl {
    pub(super) fn writer_gate(&self) -> Result<super::WorkspaceGate, GateError> {
        super::WorkspaceGate::bind_verified_control(&self.candidate.path, self.candidate.leaf()?)
    }

    pub(super) fn control_id(&self) -> FileId { self.control.identity.file }

    pub(super) fn open_writer_file(&self, which: WriterFile) -> Result<(File,FileId), GateError> {
        use super::{FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
                    FILE_SHARE_READ, FILE_SHARE_WRITE, READ_CONTROL, READ_FILE_DATA_OR_LIST_DIRECTORY};
        use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt};
        let current = pin_local_dir(&self.control.path)?;
        if current.identity != self.control.identity
            || !authenticated_owner_acl(current.leaf()?, &CurrentUser::read()?, Some(DIRECTORY_ACES)) {
            return Err(refuse());
        }
        let journal = ".workspace-writer-journal-v2";
        let mut options = OpenOptions::new();
        let name = match which {
            WriterFile::Enrollment => { options.read(true).share_mode(FILE_SHARE_READ); ".writer-enrollment-v2" }
            WriterFile::JournalPin => {
                // FILE_READ_DATA makes the no-delete share apply throughout
                // the journal lifetime, including between writer transactions.
                options.access_mode(READ_FILE_DATA_OR_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | READ_CONTROL)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
                journal
            }
            WriterFile::JournalWrite => { options.read(true).write(true).share_mode(FILE_SHARE_READ); journal }
            WriterFile::AdmissionEnrollment => { options.read(true).share_mode(FILE_SHARE_READ); ".writer-start-enrollment-v1" }
            WriterFile::AdmissionLock => { options.read(true).share_mode(FILE_SHARE_READ); ".writer-start-admission-v1" }
        };
        let path = self.control.path.join(name);
        let f = options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(&path).map_err(|e| {
            match e.raw_os_error() {
                Some(32) | Some(33) => GateError::Busy,
                Some(2) | Some(3) => GateError::MissingGate,
                _ => GateError::Io,
            }
        })?;
        let info = file_info(&f)?;
        if !info.safe() || info.is_dir() || info.links != 1 ||
            info.volume != self.control_id().volume || !authenticated_owner(&f, &CurrentUser::read()?, true) ||
            !guid_prefix(&handle_path(&f,VOLUME_NAME_GUID)?)?.eq_ignore_ascii_case(&self.control.identity.volume_guid) ||
            !same_spelling(&strict_local_path(Path::new(&handle_path(&f,VOLUME_NAME_DOS)?))?,&path) {
            return Err(GateError::UnsafeGate);
        }
        Ok((f,info.id()))
    }
}

// Retain read/name/write exclusion on these exact installed bundle entries.
// SHA-256 is supplied by the reviewed build, not runtime env/argv/manifest.
pub(crate) struct PinnedBundleFile { path:PathBuf, file:File, id:PhysicalIdentity, parent:PinnedLocalDir }
impl PinnedBundleFile {
    pub(crate) fn open(path:&Path)->Result<Self,GateError>{
        use super::{FILE_FLAG_OPEN_REPARSE_POINT,FILE_SHARE_READ};
        use std::{fs::OpenOptions,os::windows::fs::OpenOptionsExt};
        let path=strict_local_path(path)?;
        let parent=pin_local_dir(path.parent().ok_or_else(refuse)?)?;
        let file=OpenOptions::new().read(true).share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(&path).map_err(|_| refuse())?;
        let info=file_info(&file)?;
        if !info.safe()||info.is_dir()||info.links!=1||
           !same_spelling(&strict_local_path(Path::new(&handle_path(&file,VOLUME_NAME_DOS)?))?,&path)||
           !guid_prefix(&handle_path(&file,VOLUME_NAME_GUID)?)?.eq_ignore_ascii_case(&parent.identity.volume_guid){
            return Err(refuse());
        }
        let id=PhysicalIdentity{volume_guid:parent.identity.volume_guid.clone(),file:info.id()};
        Ok(Self{path,file,id,parent})
    }
    pub(crate) fn handle(&self)->&File{&self.file}
    pub(crate) fn revalidate(&self)->Result<(),GateError>{
        let path=Self::open(&self.path)?;
        if path.id==self.id && path.parent.physical_chain==self.parent.physical_chain {Ok(())} else {Err(refuse())}
    }
}

#[cfg(any(feature="workspace-native-fresh",feature="workspace-native-fresh-shell"))]
#[path = "p5_closure_windows.rs"]
pub(crate) mod p5_closure;
