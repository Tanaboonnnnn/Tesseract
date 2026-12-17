//! Unlinked Windows lease primitive. No launcher/UI entry, writer changes, or provisioning.
#![cfg(windows)]

use std::{
    ffi::c_void,
    fs::{self, File, OpenOptions, TryLockError},
    io::{ErrorKind, Read},
    os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::{AsRawHandle, FromRawHandle, OwnedHandle}},
    path::{Path, PathBuf},
    ptr::{null_mut, addr_of},
    sync::Arc,
};

const GATE: &str = ".workspace-gate-v1";
const CONTROL: &str = "Tesseract Desktop Candidate Data";
const MAGIC: &[u8; 27] = b"TESSERACT-WORKSPACE-GATE/1\n";
const FILE_READ_ATTRIBUTES: u32 = 0x0080;
const READ_FILE_DATA_OR_LIST_DIRECTORY: u32 = 0x0000_0001;
const READ_CONTROL: u32 = 0x0002_0000;
const FILE_SHARE_READ: u32 = 0x0001;
const FILE_SHARE_WRITE: u32 = 0x0002;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
const FILE_ATTRIBUTE_DEVICE: u32 = 0x0040;
// Reparse, offline, recall-on-open and recall-on-data-access.
const UNSAFE_ATTRIBUTES: u32 = 0x0000_0400 | 0x0000_1000 | 0x0004_0000 | 0x0040_0000;
const OWNER_SECURITY_INFORMATION: u32 = 1;
const DACL_SECURITY_INFORMATION: u32 = 4;
const SE_FILE_OBJECT: u32 = 1;
const SE_DACL_PRESENT: u16 = 0x0004;
const SE_DACL_PROTECTED: u16 = 0x1000;
const FILE_ALL_ACCESS: u32 = 0x001f_01ff;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum GateError { UnsafeControl, MissingGate, UnsafeGate, BadProtocol, Busy, Io }

#[derive(Clone, Copy)]
pub(crate) enum GateMode { Shared, Exclusive }

#[derive(Clone, Copy, Eq, PartialEq)]
struct FileId { volume: u32, index: u64 }

#[repr(C)]
struct FileInfo {
    attributes: u32,
    created: [u32; 2],
    accessed: [u32; 2],
    written: [u32; 2],
    volume: u32,
    size_hi: u32,
    size_lo: u32,
    links: u32,
    index_hi: u32,
    index_lo: u32,
}
impl FileInfo {
    fn id(&self) -> FileId {
        FileId { volume: self.volume, index: (u64::from(self.index_hi) << 32) | u64::from(self.index_lo) }
    }
    fn bytes(&self) -> u64 { (u64::from(self.size_hi) << 32) | u64::from(self.size_lo) }
    fn safe(&self) -> bool {
        self.id().index != 0 && self.attributes & (UNSAFE_ATTRIBUTES | FILE_ATTRIBUTE_DEVICE) == 0
    }
    fn is_dir(&self) -> bool { self.attributes & FILE_ATTRIBUTE_DIRECTORY != 0 }
}

#[repr(C)]
struct TokenUser { sid: *mut c_void, _attributes: u32 }
#[repr(C)]
struct Acl { _revision: u8, _unknown: u8, size: u16, count: u16, _zero: u16 }
#[repr(C)]
struct AceHeader { kind: u8, flags: u8, size: u16 }
#[repr(C)]
struct AllowAce { _head: AceHeader, mask: u32, sid_start: u32 }
#[repr(C, align(4))]
struct SidBytes([u8; 12]);
static SYSTEM: SidBytes = SidBytes([1,1,0,0,0,0,0,5,18,0,0,0]); // S-1-5-18

#[link(name = "kernel32")]
extern "system" {
    fn GetFileInformationByHandle(file: *mut c_void, info: *mut FileInfo) -> i32;
    fn GetCurrentProcess() -> *mut c_void;
    fn GetDriveTypeW(root: *const u16) -> u32;
    fn CompareStringOrdinal(a: *const u16, na: i32, b: *const u16, nb: i32, ignore_case: i32) -> i32;
    fn LocalFree(ptr: *mut c_void) -> *mut c_void;
}
#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(process: *mut c_void, access: u32, token: *mut *mut c_void) -> i32;
    fn GetTokenInformation(token: *mut c_void, class: i32, data: *mut c_void, bytes: u32, actual: *mut u32) -> i32;
    fn IsValidSid(sid: *mut c_void) -> i32;
    fn EqualSid(a: *mut c_void, b: *mut c_void) -> i32;
    fn GetSecurityInfo(
        handle: *mut c_void, kind: u32, requested: u32, owner: *mut *mut c_void,
        group: *mut *mut c_void, dacl: *mut *mut Acl, sacl: *mut *mut Acl,
        descriptor: *mut *mut c_void,
    ) -> u32;
    fn GetSecurityDescriptorControl(descriptor: *mut c_void, control: *mut u16, revision: *mut u32) -> i32;
    fn GetAce(acl: *mut Acl, index: u32, ace: *mut *mut c_void) -> i32;
}

struct LocalMemory(*mut c_void);
impl Drop for LocalMemory {
    fn drop(&mut self) { if !self.0.is_null() { unsafe { LocalFree(self.0); } } }
}

struct CurrentUser { _storage: Vec<usize>, sid: *mut c_void }
impl CurrentUser {
    fn read() -> Result<Self, GateError> {
        let mut raw = null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), 8, &mut raw) } == 0 || raw.is_null() {
            return Err(GateError::Io);
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut required = 0;
        unsafe { GetTokenInformation(handle.as_raw_handle(), 1, null_mut(), 0, &mut required); }
        if !(std::mem::size_of::<TokenUser>() as u32..=4096).contains(&required) {
            return Err(GateError::Io);
        }
        let mut storage = vec![0usize; (required as usize).div_ceil(std::mem::size_of::<usize>())];
        let mut actual = 0;
        if unsafe { GetTokenInformation(handle.as_raw_handle(), 1, storage.as_mut_ptr().cast(), required, &mut actual) } == 0
            || !(std::mem::size_of::<TokenUser>() as u32..=required).contains(&actual)
        {
            return Err(GateError::Io);
        }
        let sid = unsafe { (*storage.as_ptr().cast::<TokenUser>()).sid };
        let remaining = (sid as usize).checked_sub(storage.as_ptr() as usize)
            .and_then(|offset| (actual as usize).checked_sub(offset)).unwrap_or(0);
        if !valid_sid(sid, remaining) || unsafe { EqualSid(sid, system_sid()) } != 0 {
            return Err(GateError::UnsafeControl);
        }
        Ok(Self { _storage: storage, sid })
    }
}
fn system_sid() -> *mut c_void { SYSTEM.0.as_ptr() as *mut c_void }

// The caller's bounds come from an OS-owned allocation, not an arbitrary pointer.
fn valid_sid(sid: *mut c_void, available: usize) -> bool {
    if sid.is_null() || available < 8 || (sid as usize) % 4 != 0 { return false; }
    let p = sid.cast::<u8>();
    let n = unsafe { *p.add(1) } as usize;
    n <= 15 && 8 + n * 4 <= available && unsafe { IsValidSid(sid) } != 0
}
fn file_info(f: &File) -> Result<FileInfo, GateError> {
    let mut v = std::mem::MaybeUninit::<FileInfo>::uninit();
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), v.as_mut_ptr()) } == 0 {
        return Err(GateError::Io);
    }
    Ok(unsafe { v.assume_init() })
}
fn authenticated_owner(f: &File, user: &CurrentUser, private_gate: bool) -> bool {
    authenticated_owner_acl(f,user,private_gate.then_some(0))
}
fn authenticated_owner_acl(f: &File, user: &CurrentUser, required_ace_flags: Option<u8>) -> bool {
    let mut owner = null_mut();
    let mut dacl = null_mut();
    let mut sd = null_mut();
    let request = OWNER_SECURITY_INFORMATION | if required_ace_flags.is_some() { DACL_SECURITY_INFORMATION } else { 0 };
    let status = unsafe { GetSecurityInfo(
        f.as_raw_handle(), SE_FILE_OBJECT, request, &mut owner, null_mut(), &mut dacl, null_mut(), &mut sd,
    ) };
    let _descriptor = LocalMemory(sd);
    if status != 0 || sd.is_null() || owner.is_null() || unsafe { EqualSid(owner, user.sid) } == 0 {
        return false;
    }
    let Some(expected_flags) = required_ace_flags else {return true;};
    let mut control = 0;
    let mut revision = 0;
    if dacl.is_null() || unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) } == 0
        || (control & (SE_DACL_PRESENT | SE_DACL_PROTECTED)) != (SE_DACL_PRESENT | SE_DACL_PROTECTED)
        || unsafe { (*dacl).count } != 2
    {
        return false;
    }
    // A gate may be read and locked only by the current ordinary user and
    // SYSTEM, with exact scope flags and no callback, inherited or object ACEs.
    let mut me_seen = false;
    let mut system_seen = false;
    let acl_start = dacl as usize;
    let acl_size = usize::from(unsafe { (*dacl).size });
    for index in 0..2 {
        let mut ace = null_mut();
        if unsafe { GetAce(dacl, index, &mut ace) } == 0 || ace.is_null() || (ace as usize) % 4 != 0 {
            return false;
        }
        let available = (ace as usize).checked_sub(acl_start)
            .and_then(|offset| acl_size.checked_sub(offset)).unwrap_or(0);
        if available < std::mem::size_of::<AceHeader>() { return false; }
        let header = unsafe { &*ace.cast::<AceHeader>() };
        if header.kind != 0 || header.flags != expected_flags || header.size < 16 || usize::from(header.size) > available {
            return false;
        }
        let entry = unsafe { &*ace.cast::<AllowAce>() };
        let sid = addr_of!(entry.sid_start) as *mut c_void;
        if entry.mask != FILE_ALL_ACCESS || !valid_sid(sid, usize::from(header.size) - 8) { return false; }
        if unsafe { EqualSid(sid, user.sid) } != 0 && !me_seen { me_seen = true; }
        else if unsafe { EqualSid(sid, system_sid()) } != 0 && !system_seen { system_seen = true; }
        else { return false; }
    }
    me_seen && system_seen
}

fn normalize_local(p: &Path) -> Result<PathBuf, GateError> {
    let s = p.to_str().ok_or(GateError::UnsafeControl)?;
    let s = s.strip_prefix(r"\\?\").unwrap_or(s);
    let b = s.as_bytes();
    if b.len() < 3 || b.len() > 4096 || !b[0].is_ascii_alphabetic() || b[1] != b':' || b[2] != b'\\'
        || s[3..].chars().any(|c| c.is_control() || matches!(c, ':'|'/'|'"'|'<'|'>'|'|'|'?'|'*'))
        || (!s[3..].is_empty() && s[3..].split('\\').any(|part|
            part.is_empty() || part == "." || part == ".." || part.ends_with('.') || part.ends_with(' ')))
    {
        return Err(GateError::UnsafeControl);
    }
    let volume = [u16::from(b[0]), 58, 92, 0];
    if unsafe { GetDriveTypeW(volume.as_ptr()) } != 3 { return Err(GateError::UnsafeControl); }
    Ok(PathBuf::from(s))
}
fn same_spelling(a: &Path, b: &Path) -> bool {
    let a = a.as_os_str().encode_wide().collect::<Vec<_>>();
    let b = b.as_os_str().encode_wide().collect::<Vec<_>>();
    let order = unsafe { CompareStringOrdinal(a.as_ptr(), a.len() as i32, b.as_ptr(), b.len() as i32, 1) };
    order == 2
}
fn bind_directory(p: &Path, hw: bool) -> Result<File, GateError> {
    // Attribute-only opens do not establish sharing against a rename.
    // FILE_LIST_DIRECTORY (read-only) plus deny-delete pins the actual
    // namespace entry; ACL checks still use READ_CONTROL when needed.
    let f = OpenOptions::new().access_mode(READ_FILE_DATA_OR_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | if hw { READ_CONTROL } else { 0 })
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(p).map_err(|_| GateError::UnsafeControl)?;
    let info = file_info(&f)?;
    if !info.safe() || !info.is_dir() { return Err(GateError::UnsafeControl); }
    Ok(f)
}
fn open_regular(p: &Path) -> Result<File, GateError> {
    // No write or delete sharing and never OPEN_ALWAYS. This mode can lock with
    // GENERIC_READ, and won't use a reparse target or create an absent protocol.
    OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(p).map_err(|e| match (e.kind(), e.raw_os_error()) {
            (ErrorKind::NotFound, _) => GateError::MissingGate,
            (_, Some(32) | Some(33)) => GateError::Busy,
            _ => GateError::Io,
        })
}
fn verify_gate(f: &File, user: &CurrentUser, control_id: FileId) -> Result<FileId, GateError> {
    let info = file_info(f)?;
    if !info.safe() || info.is_dir() || info.links != 1 || info.volume != control_id.volume ||
        !authenticated_owner(f, user, true)
    {
        return Err(GateError::UnsafeGate);
    }
    if info.bytes() != MAGIC.len() as u64 { return Err(GateError::BadProtocol); }
    Ok(info.id())
}

struct Pinned {
    control: PathBuf,
    control_id: FileId,
    gate_id: FileId,
    _dirs: Vec<File>,
    _marker: File,
    _gate_pin: File,
}
pub(crate) struct WorkspaceGate(Arc<Pinned>);
pub(crate) struct WorkspaceLease { _lock: File, _pinned: Arc<Pinned> }

impl WorkspaceGate {
    /// Only for a future native caller passing its verified fixed LocalAppData
    /// Candidate control directory and its live directory handle. A path from
    /// the WebView, command line or environment is not such a capability.
    /// The caller must positively attest the actual KnownFolder root with a
    /// protected control ACL; this does not prove NTFS, rule out all SUBST or
    /// cloud-backed roots, or fence non-participating legacy writers.
    pub(crate) fn bind_verified_control(path: &Path, held: &File) -> Result<Self, GateError> {
        let control = normalize_local(path)?;
        if !control.file_name().and_then(|s| s.to_str()).is_some_and(|s| s.eq_ignore_ascii_case(CONTROL)) {
            return Err(GateError::UnsafeControl);
        }
        let ancestors = control.ancestors().filter(|p| p.is_absolute()).collect::<Vec<_>>();
        let mut dirs = Vec::with_capacity(ancestors.len());
        for candidate in ancestors.into_iter().rev() {
            dirs.push(bind_directory(candidate, candidate == control.as_path())?);
        }
        let leaf = dirs.last().ok_or(GateError::UnsafeControl)?;
        let held_info = file_info(held)?;
        let control_id = file_info(leaf)?.id();
        let canonical = fs::canonicalize(&control).map_err(|_| GateError::UnsafeControl)?;
        if !held_info.safe() || !held_info.is_dir() || held_info.id() != control_id
            || !same_spelling(&normalize_local(&canonical)?, &control)
        {
            return Err(GateError::UnsafeControl);
        }
        let user = CurrentUser::read()?;
        if !authenticated_owner(leaf, &user, false) { return Err(GateError::UnsafeControl); }
        let marker = open_regular(&control.join(".candidate-state-v1")).map_err(|_| GateError::UnsafeControl)?;
        let m = file_info(&marker)?;
        if !m.safe() || m.is_dir() || m.links != 1 || m.bytes() != 0 || m.volume != control_id.volume {
            return Err(GateError::UnsafeControl);
        }
        let gate = open_regular(&control.join(GATE))?;
        let gate_id = verify_gate(&gate, &user, control_id)?;
        Ok(Self(Arc::new(Pinned { control, control_id, gate_id, _dirs: dirs, _marker: marker, _gate_pin: gate })))
    }

    pub(crate) fn try_acquire(&self, mode: GateMode) -> Result<WorkspaceLease, GateError> {
        let p = &self.0;
        // A new handle per lease; no duplicate-handle locking or manual
        // unlock. The pins stay alive even if the scope is dropped first.
        let mut f = open_regular(&p.control.join(GATE))?;
        let user = CurrentUser::read()?;
        if verify_gate(&f, &user, p.control_id)? != p.gate_id { return Err(GateError::UnsafeGate); }
        let status = match mode {
            GateMode::Shared => f.try_lock_shared(),
            GateMode::Exclusive => f.try_lock(),
        };
        status.map_err(|e| match e { TryLockError::WouldBlock => GateError::Busy, TryLockError::Error(_) => GateError::Io })?;
        // A Windows exclusive range lock blocks another handle from reading.
        // Validate the actual bounded bytes only AFTER the OS lock succeeds.
        let mut bytes = [0; MAGIC.len()];
        f.read_exact(&mut bytes).map_err(|e| if e.kind() == ErrorKind::UnexpectedEof { GateError::BadProtocol } else { GateError::Io })?;
        if &bytes != MAGIC || f.read(&mut [0]).map_err(|_| GateError::Io)? != 0 {
            return Err(GateError::BadProtocol);
        }
        Ok(WorkspaceLease { _lock: f, _pinned: p.clone() })
    }
}

#[path = "workspace_native_location.rs"]
pub(crate) mod native_location;

#[cfg(test)]
#[path = "workspace_gate_tests.rs"]
mod tests;

#[cfg(not(feature = "workspace-native-fresh-shell"))]
#[path = "workspace_drain.rs"]
pub(crate) mod writer_journal;
